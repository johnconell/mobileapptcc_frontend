import { STORAGE_KEYS } from '@/shared/constants';
import { ApiError, apiRequest, getAuthApiBaseUrl } from '@/shared/services/api';
import { OfflineStore } from '@/features/synchronization/services/offlineStore';
import { PeerExamClient } from '@/features/examinations/services/peerExamClient';
import { PeerExamServer } from '@/features/examinations/services/peerExamServer';
import {
  ExamSecurityService,
  isPinned,
  stopExamLock,
} from '@/features/examinations/services/ExamSecurityService';
import { ExamKeepAwakeService } from '@/features/examinations/services/examKeepAwake';
import { appStorage } from '@/shared/services/storage';
import { useProctorStore } from '@/features/proctors/stores/proctorStore';
import { useStudentStore } from '@/features/applicants/stores/studentStore';
import { useExamStore } from '@/features/examinations/stores/examStore';
import { useLobbyStore } from '@/features/lobby/stores/lobbyStore';
import { LobbyRepository } from '@/features/lobby/repositories/LobbyRepository';
import { ExamLifecycle } from '@/features/examinations/services/examLifecycle';
import { stopProctorHostIpSync } from '@/features/monitoring/services/proctorHostIpSync';
import type { AuthResult, ProctorProfile } from '@/shared/types';
import { authStorageKeys, isLocalApiMode } from '@/features/local-testing/localMode';
import { ProctorAuthCache } from '@/features/authentication/services/proctorAuthCache';
import { userFacingError } from '@/shared/utils/userFacingError';
import { traceEvent } from '@/shared/utils/debugDiagnostics';
import {
  beginProctorLogout,
  canRestoreProctorSession,
  completeProctorLogout,
  getProctorSessionRevision,
  releaseProctorLogoutFlagAfter,
  isLocallyValidProctorSession,
  markProctorLoginSucceeded,
  runSingleFlightProctorLogout,
  runProctorLogoutPhases,
  withProctorLogoutTimeout,
} from '@/features/authentication/services/proctorSessionBootstrap';
import * as Network from 'expo-network';

type LoginResponse = {
  success: boolean;
  message?: string;
  data?: {
    token: string;
    profile: ProctorProfile;
    user?: unknown;
  };
};

async function persistSession(profile: ProctorProfile, token: string): Promise<AuthResult> {
  const authKeys = authStorageKeys();
  const stored: ProctorProfile = { ...profile, token };
  await appStorage.setItem(authKeys.session, JSON.stringify(stored));
  await appStorage.setItem(authKeys.token, token);

  const verified = await appStorage.getItem(authKeys.token);
  if (verified !== token) {
    return {
      success: false,
      message: 'Could not save your session. Please try again.',
    };
  }

  await appStorage.deleteItem(STORAGE_KEYS.participationToken);
  await appStorage.deleteItem(STORAGE_KEYS.examinationCode);
  await appStorage.deleteItem(STORAGE_KEYS.studentProgress);
  await PeerExamClient.clear(); // Role transition: clear any student peer target on Proctor login

  return { success: true, profile: stored, token };
}

async function closeRoomsForLogout(profile: ProctorProfile | null): Promise<void> {
  const failures: string[] = [];
  const closeRoom = async (scheduleId: string | number, roomId: string | number) => {
    try {
      await LobbyRepository.closeLobby(String(scheduleId), String(roomId));
      return true;
    } catch (error) {
      failures.push(error instanceof Error ? error.message : 'Room cleanup failed');
      return false;
    }
  };

  if (!PeerExamServer.info().code) {
    try {
      await PeerExamServer.restore();
    } catch (error) {
      failures.push(error instanceof Error ? error.message : 'Peer room restore failed');
    }
  }

  let closedPeerKey: string | null = null;
  const peerInfo = PeerExamServer.info();
  if (peerInfo.code) {
    try {
      const peerSnapshot = await PeerExamServer.snapshot();
      const scheduleId = peerSnapshot?.session?.scheduleId ?? peerSnapshot?.schedule?.id;
      const roomId = peerSnapshot?.roomId ?? peerSnapshot?.session?.roomId;
      if (scheduleId != null && roomId != null) {
        if (peerInfo.status === 'in_progress') await PeerExamServer.endExam();
        await PeerExamServer.closeLobby();
        closedPeerKey = OfflineStore.roomKey(scheduleId, roomId);
      } else {
        if (peerInfo.status === 'in_progress') await PeerExamServer.endExam();
        await PeerExamServer.closeLobby();
      }
    } catch (error) {
      failures.push(error instanceof Error ? error.message : 'Peer room shutdown failed');
      if (PeerExamServer.info().code) {
        try {
          if (PeerExamServer.info().status === 'in_progress') await PeerExamServer.endExam();
          await PeerExamServer.closeLobby();
        } catch (fallbackError) {
          failures.push(fallbackError instanceof Error ? fallbackError.message : 'Peer room fallback shutdown failed');
        }
      }
    }
  }

  const lobby = useLobbyStore.getState().snapshot;
  const liveScheduleId = lobby?.session?.scheduleId ?? lobby?.schedule?.id;
  const liveRoomId = lobby?.roomId;
  if (liveScheduleId != null && liveRoomId != null) {
    const liveKey = OfflineStore.roomKey(liveScheduleId, liveRoomId);
    if (liveKey !== closedPeerKey) {
      if (await closeRoom(liveScheduleId, liveRoomId)) closedPeerKey = liveKey;
    }
  }

  let openedRooms: Awaited<ReturnType<typeof OfflineStore.getOpenedRooms>> = {};
  try {
    openedRooms = await OfflineStore.getOpenedRooms();
  } catch (error) {
    failures.push(error instanceof Error ? error.message : 'Opened room lookup failed');
  }

  for (const [key, room] of Object.entries(openedRooms)) {
    const [scheduleId, roomId] = key.split(':').map(Number);
    if (!Number.isInteger(scheduleId) || !Number.isInteger(roomId) || scheduleId <= 0 || roomId <= 0) continue;
    if (profile && room.ownerId != null && String(room.ownerId) !== String(profile.id)) continue;
    if (key === closedPeerKey) continue;
    await closeRoom(scheduleId, roomId);
  }

  if (failures.length) {
    throw new Error(`Some room cleanup steps failed: ${failures.join('; ')}`);
  }
}

/**
 * AuthRepository — online-only Laravel Sanctum proctor login.
 * Offline use starts after the logged-in proctor downloads an exam pack
 * (the pack stores this session so the phone can reopen later without internet).
 */
export const AuthRepository = {
  async login(username: string, password: string): Promise<AuthResult> {
    try {
      const json = await apiRequest<LoginResponse>('/proctor/login', {
        method: 'POST',
        auth: false,
        baseUrl: getAuthApiBaseUrl(),
        body: {
          username: username.trim(),
          password,
        },
      });

      const profile = json.data?.profile;
      const token = json.data?.token;
      if (!profile || !token) {
        return { success: false, message: json.message || 'Login failed.' };
      }

      await OfflineStore.setOfflineMode(false);
      const result = await persistSession({ ...profile, offlineSession: false }, token);
      if (result.success) markProctorLoginSucceeded();
      return result;
    } catch (error) {
      if (error instanceof ApiError) {
        const unreachable = error.status === 0;
        if (unreachable) {
          try {
            const account = await ProctorAuthCache.verify(username, password);
            const pack = await OfflineStore.getPack();
            const actorId = Number(pack?.authorization?.actor_id ?? 0);
            if (account && Number(account.id) === actorId) {
              const token = `offline-local-${String(account.id)}`;
              const profile: ProctorProfile = {
                id: String(account.id),
                username: account.email,
                displayName: account.name,
                roleLabel: 'Proctor',
                token,
                offlineSession: true,
              };
              await OfflineStore.setOfflineMode(true);
              const result = await persistSession(profile, token);
              if (result.success) markProctorLoginSucceeded();
              return result;
            }
          } catch {
            // Fall through to the normal unreachable message; the downloaded
            // pack and cached credentials remain untouched.
          }
        }
        return {
          success: false,
          message: unreachable
            ? 'Cannot connect to the sign-in server. Check your internet connection and try again.'
            : error.status === 401
              ? 'Incorrect username or password. Please try again.'
            : error.message,
        };
      }

      return {
        success: false,
        message: userFacingError(
          error,
          'Unable to reach the sign-in server. Check your internet connection and try again.',
        ),
      };
    }
  },

  /**
   * Fast synchronous-like storage check for app initialization.
   * Returns immediately without attempting any network requests (/proctor/me).
   */
  async getCachedSessionFast(): Promise<ProctorProfile | null> {
    const revision = getProctorSessionRevision();
    if (!canRestoreProctorSession(revision)) return null;
    try {
      const authKeys = authStorageKeys();
      const token = await appStorage.getItemStrict(authKeys.token);
      const raw = await appStorage.getItemStrict(authKeys.session);
      if (token && raw && token.trim() && raw.trim()) {
        const stored = { ...(JSON.parse(raw) as ProctorProfile), token };
        if (isLocallyValidProctorSession(stored) && canRestoreProctorSession(revision)) {
          return stored;
        }
      }
      const bundled = await OfflineStore.getBundledProctorSession();
      if (
        bundled &&
        isLocallyValidProctorSession(bundled) &&
        canRestoreProctorSession(revision)
      ) {
        await persistSession(bundled, bundled.token);
        await OfflineStore.setOfflineMode(true);
        if (!canRestoreProctorSession(revision)) {
          const authKeys = authStorageKeys();
          await Promise.allSettled([
            appStorage.deleteItem(authKeys.session),
            appStorage.deleteItem(authKeys.token),
          ]);
          return null;
        }
        return bundled;
      }
      return null;
    } catch (error) {
      console.error('[PROCTOR AUTH] Cached session storage read failed:', {
        errorName: error instanceof Error ? error.name : 'StorageError',
      });
      throw error;
    }
  },

  async getSession(): Promise<ProctorProfile | null> {
    try {
      const authKeys = authStorageKeys();
      const token = await appStorage.getItem(authKeys.token);
      const raw = await appStorage.getItem(authKeys.session);
      if (!token || !raw || !token.trim() || !raw.trim()) {
        const bundled = await OfflineStore.getBundledProctorSession();
        if (bundled && isLocallyValidProctorSession(bundled)) {
          await persistSession(bundled, bundled.token);
          await OfflineStore.setOfflineMode(true);
          return bundled;
        }
        return null;
      }

      const cached = { ...(JSON.parse(raw) as ProctorProfile), token };
      if (!isLocallyValidProctorSession(cached)) return null;

      // Local offline session — never call /proctor/me.
      if (cached.offlineSession || token.startsWith('offline-local-')) {
        return { ...cached, offlineSession: true };
      }

      const network = await Network.getNetworkStateAsync().catch(() => null);
      if (network?.isConnected !== true || network.isInternetReachable !== true) {
        return cached;
      }

      try {
        const me = await apiRequest<{ success: boolean; data?: { profile: ProctorProfile } }>(
          '/proctor/me',
          { token, baseUrl: getAuthApiBaseUrl() },
        );
        if (me.data?.profile) {
          const profile = { ...me.data.profile, token, offlineSession: false };
          await appStorage.setItem(authKeys.session, JSON.stringify(profile));
          return profile;
        }
      } catch (error) {
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
          // apiRequest already performs the single-flight 401 session expiry
          // transition and navigation. Avoid clearing the same credentials again.
          if (error.status === 401) return null;
          traceEvent('auth.session.clear', { reason: 'online-server-rejection', status: error.status });
          await Promise.allSettled([
            appStorage.deleteItem(authKeys.session),
            appStorage.deleteItem(authKeys.token),
            OfflineStore.clearBundledProctorSession(),
          ]);
          return null;
        }
      }

      return cached;
    } catch {
      return null;
    }
  },

  /** Verify a restored credential without delaying first-screen navigation. */
  async verifyRestoredSessionInBackground(profile: ProctorProfile): Promise<
    | { status: 'verified'; profile: ProctorProfile }
    | { status: 'rejected' }
    | { status: 'skipped' | 'unavailable' }
  > {
    const token = profile.token;
    if (!token || token.startsWith('offline-local-')) return { status: 'skipped' };

    const authKeys = authStorageKeys();
    const [storedToken, network] = await Promise.all([
      appStorage.getItem(authKeys.token),
      Network.getNetworkStateAsync().catch(() => null),
    ]);
    if (storedToken !== token) return { status: 'skipped' };
    if (network?.isConnected !== true || network.isInternetReachable !== true) {
      return { status: 'unavailable' };
    }

    try {
      const me = await apiRequest<{ success: boolean; data?: { profile: ProctorProfile } }>(
        '/proctor/me',
        { token, baseUrl: getAuthApiBaseUrl() },
      );
      if (!me.data?.profile) return { status: 'unavailable' };

      const currentToken = await appStorage.getItem(authKeys.token);
      if (currentToken !== token) return { status: 'skipped' };
      const verified = { ...me.data.profile, token, offlineSession: false };
      await appStorage.setItem(authKeys.session, JSON.stringify(verified));
      return { status: 'verified', profile: verified };
    } catch (error) {
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        // A 401 has already been handled centrally by apiRequest.
        if (error.status === 401) return { status: 'rejected' };
        const currentToken = await appStorage.getItem(authKeys.token);
        if (currentToken === token) {
          traceEvent('auth.session.clear', { reason: 'online-server-rejection', status: error.status });
          await Promise.allSettled([
            appStorage.deleteItem(authKeys.session),
            appStorage.deleteItem(authKeys.token),
            OfflineStore.clearBundledProctorSession(),
          ]);
          return { status: 'rejected' };
        }
        return { status: 'skipped' };
      }
      return { status: 'unavailable' };
    }
  },

  async hasToken(): Promise<boolean> {
    const token = await appStorage.getItem(authStorageKeys().token);
    return Boolean(token);
  },

  logout(onSessionCleared?: () => void): Promise<void> {
    return runSingleFlightProctorLogout(
      (notifySessionCleared) => releaseProctorLogoutFlagAfter(async () => {
        traceEvent('auth.session.clear', { reason: 'explicit-logout' });
        console.info('[PROCTOR LOGOUT] repository start');
        const profile = useProctorStore.getState().profile;
        beginProctorLogout();
        const authKeys = authStorageKeys();
        const token = profile?.token ?? null;
        const cleanupStep = <T,>(label: string, operation: () => Promise<T> | T) =>
          () => withProctorLogoutTimeout(label, () => Promise.resolve(operation()));

        // 1. Await local credential removal before changing the auth route tree.
        // Each storage operation is bounded so a hung adapter cannot block logout.
        const authClearSteps = [
          ['delete saved session', () => appStorage.deleteItemStrict(authKeys.session)],
          ['delete saved token', () => appStorage.deleteItemStrict(authKeys.token)],
          ['delete bundled session', () => appStorage.deleteItemStrict(STORAGE_KEYS.bundledProctorSession)],
        ] as const;
        await Promise.all(authClearSteps.map(async ([label, operation]) => {
          console.info(`[PROCTOR LOGOUT] clearing credential: ${label}`);
          try {
            await withProctorLogoutTimeout(label, operation);
            console.info(`[PROCTOR LOGOUT] credential cleared: ${label}`);
          } catch (error) {
            console.warn(`[PROCTOR LOGOUT] Local auth clear failed: ${label}`, {
              errorName: error instanceof Error ? error.name : 'UnknownError',
            });
          }
        }));

        console.info('[PROCTOR LOGOUT] resetting in-memory auth state');
        useProctorStore.getState().reset();
        useStudentStore.getState().reset();
        useExamStore.getState().reset();
        console.info('[PROCTOR LOGOUT] in-memory auth state reset');
        notifySessionCleared();
        console.info('[PROCTOR LOGOUT] local session cleared');

        // 2. Fire server logout best-effort in the background with a short timeout (ignore failure/401).
        if (token && !token.startsWith('offline-local-') && !isLocalApiMode()) {
          void apiRequest('/proctor/logout', {
            method: 'POST',
            token,
            baseUrl: getAuthApiBaseUrl(),
            timeoutMs: 1000,
          }).then(() => {
            console.info('[PROCTOR LOGOUT] server invalidation finished');
          }).catch((error) => {
            console.warn('[PROCTOR LOGOUT] server invalidation failed:', {
              errorName: error instanceof Error ? error.name : 'UnknownError',
            });
          });
        }

        // 3. Best-effort local room/service teardown (remote room close runs in background, never blocks logout).
        void (async () => {
          try {
            await closeRoomsForLogout(profile);
          } catch (error) {
            console.warn('[PROCTOR LOGOUT] room cleanup failed:', {
              errorName: error instanceof Error ? error.name : 'UnknownError',
            });
          }
          try {
            await runProctorLogoutPhases({
              stopServices: [
                { label: 'stop proctor host IP sync', run: cleanupStep('stop proctor host IP sync', stopProctorHostIpSync) },
                { label: 'stop peer server', run: cleanupStep('stop peer server', () => PeerExamServer.stop()) },
                { label: 'reset peer server', run: cleanupStep('reset peer server', () => PeerExamServer.reset()) },
                { label: 'clear peer client state', run: cleanupStep('clear peer client state', () => PeerExamClient.clear()) },
                {
                  label: 'release app pin',
                  run: cleanupStep('release app pin', async () => {
                    if (await isPinned()) await stopExamLock('proctor_ended');
                  }),
                },
                { label: 'disable exam security', run: cleanupStep('disable exam security', () => ExamSecurityService.disableExamMode()) },
                { label: 'release exam keep-awake', run: cleanupStep('release exam keep-awake', () => ExamKeepAwakeService.release()) },
              ],
              clearRoomState: [
                { label: 'clear peer session', run: cleanupStep('clear peer session', () => OfflineStore.clearPeerSession()) },
                {
                  label: 'clear opened room records',
                  run: cleanupStep('clear opened room records', async () => {
                    const rooms = await OfflineStore.getOpenedRooms();
                    for (const key of Object.keys(rooms)) {
                      const [scheduleId, roomId] = key.split(':').map(Number);
                      if (scheduleId > 0 && roomId > 0) {
                        await OfflineStore.clearOpenedRoom(scheduleId, roomId);
                      }
                    }
                  }),
                },
                { label: 'clear lobby store', run: cleanupStep('clear lobby store', () => useLobbyStore.getState().reset()) },
                { label: 'clear exam lifecycle', run: cleanupStep('clear exam lifecycle', () => ExamLifecycle.clear()) },
              ],
              clearSession: [],
            }, (phase, label, error) => {
              console.warn(`[PROCTOR LOGOUT] Cleanup step failed (${phase}): ${label}`, {
                errorName: error instanceof Error ? error.name : 'UnknownError',
              });
            });
          } catch (error) {
            console.error('[PROCTOR LOGOUT] local teardown failed:', {
              errorName: error instanceof Error ? error.name : 'UnknownError',
            });
          }
        })();

        console.info('[PROCTOR LOGOUT] best-effort teardown started');
      }),
      onSessionCleared,
    );
  },
};
