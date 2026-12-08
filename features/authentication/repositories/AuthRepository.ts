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
import { appStorage } from '@/shared/services/storage';
import { useProctorStore } from '@/features/proctors/stores/proctorStore';
import { useStudentStore } from '@/features/applicants/stores/studentStore';
import { useExamStore } from '@/features/examinations/stores/examStore';
import { useLobbyStore } from '@/features/lobby/stores/lobbyStore';
import type { AuthResult, ProctorProfile } from '@/shared/types';
import { authStorageKeys, isLocalApiMode } from '@/features/local-testing/localMode';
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
        if (!profile) {
          notifySessionCleared();
          return;
        }

        const peerInfo = PeerExamServer.info();
        const lobbyStatus = useLobbyStore.getState().snapshot?.status;
        if (
          (peerInfo.code && peerInfo.status !== 'ended') ||
          (lobbyStatus && lobbyStatus !== 'ended')
        ) {
          throw new Error('Close or end the active examination room before logging out.');
        }

        beginProctorLogout();
        const authKeys = authStorageKeys();
        const token = profile.token ?? null;
        let cleanupWarning = false;
        const cleanupStep = async <T,>(label: string, operation: () => Promise<T>) => {
          try {
            return { succeeded: true as const, value: await withProctorLogoutTimeout(label, operation) };
          } catch (error) {
            cleanupWarning = true;
            console.warn(`[PROCTOR LOGOUT] Cleanup step failed: ${label}`, {
              errorName: error instanceof Error ? error.name : 'UnknownError',
            });
            return { succeeded: false as const, error };
          }
        };

        try {
          useProctorStore.getState().reset();
          useStudentStore.getState().reset();
          useExamStore.getState().reset();
          useLobbyStore.getState().reset();
          console.info('[PROCTOR LOGOUT] in-memory session cleared');
          notifySessionCleared();

          const credentialWrites = await Promise.all([
            cleanupStep('blank saved session', () => appStorage.setItem(authKeys.session, '')),
            cleanupStep('blank saved token', () => appStorage.setItem(authKeys.token, '')),
            cleanupStep('blank bundled session', () => appStorage.setItem(STORAGE_KEYS.bundledProctorSession, '')),
          ]);
          const credentialDeletes = await Promise.all([
            cleanupStep('delete saved session', () => appStorage.deleteItemStrict(authKeys.session)),
            cleanupStep('delete saved token', () => appStorage.deleteItemStrict(authKeys.token)),
            cleanupStep('delete bundled session', () => appStorage.deleteItemStrict(STORAGE_KEYS.bundledProctorSession)),
          ]);
          const credentialReads = await Promise.all([
            cleanupStep('verify saved session clear', () => appStorage.getItemStrict(authKeys.session)),
            cleanupStep('verify saved token clear', () => appStorage.getItemStrict(authKeys.token)),
            cleanupStep('verify bundled session clear', () => appStorage.getItemStrict(STORAGE_KEYS.bundledProctorSession)),
          ]);
          if (credentialReads.some((result) => !result.succeeded || Boolean(result.value?.trim()))) {
            cleanupWarning = true;
            console.warn('[PROCTOR LOGOUT] Could not verify all saved credentials were cleared.');
          }
          if (credentialWrites.some((result) => !result.succeeded) || credentialDeletes.some((result) => !result.succeeded)) {
            cleanupWarning = true;
          }

          await cleanupStep('stop peer server', () => PeerExamServer.stop());
          const pinState = await cleanupStep('check app pin state', () => isPinned());
          if (pinState.succeeded && pinState.value) {
            await cleanupStep('release app pin', () => stopExamLock('proctor_ended'));
          }
          await cleanupStep('disable exam security', () => ExamSecurityService.disableExamMode());
          await Promise.all([
            cleanupStep('delete proctor login logs', () => appStorage.deleteItem('tcc.proctor.login_logs')),
            cleanupStep('delete student preload marker', () => appStorage.deleteItem('tcc.student.preload.ready')),
            cleanupStep('clear peer client state', () => PeerExamClient.clear()),
          ]);

          console.info('[PROCTOR LOGOUT] local cleanup finished');
          if (cleanupWarning) throw new Error('You are signed out, but some background cleanup could not finish.');
        } catch (error) {
          traceEvent('auth.session.clear', { reason: 'logout-cleanup-failure' });
          console.error('[PROCTOR LOGOUT] local cleanup failed:', error instanceof Error ? { message: error.message, stack: error.stack } : error);
          throw error;
        } finally {
          completeProctorLogout();
          if (token && !token.startsWith('offline-local-') && !isLocalApiMode()) {
            void apiRequest('/proctor/logout', {
              method: 'POST',
              token,
              baseUrl: getAuthApiBaseUrl(),
              timeoutMs: 1000,
            }).then(() => {
              console.info('[PROCTOR LOGOUT] server invalidation finished');
            }).catch((error) => {
              console.warn('[PROCTOR LOGOUT] server invalidation did not complete:', {
                errorName: error instanceof Error ? error.name : 'UnknownError',
              });
            });
          }
        }
      }),
      onSessionCleared,
    );
  },
};
