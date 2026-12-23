import { STORAGE_KEYS } from '@/shared/constants';
import { resolveViolationLimit, persistViolationLimit, shouldAutoSubmitForViolation } from '@/shared/utils/violationLimit';
import { apiRequest, ApiError } from '@/shared/services/api';
import {
  extractExaminationCode,
  OfflineExamRepository,
} from '@/features/synchronization/services/offlineExamRepository';
import {
  OfflineStore,
  computePackHash,
  computePackHashAsync,
  type OfflinePack,
} from '@/features/synchronization/services/offlineStore';
import { PeerExamClient } from '@/features/examinations/services/peerExamClient';
import { classifyPeerReconnectError } from '@/features/examinations/services/peerReconnectErrors';
import { normalizePasskey } from '@/features/examinations/services/passkeyFormat';
import {
  countOfflineAssignedStudents,
  validateOfflineProctorRoom,
} from '@/features/examinations/services/offlineRoomAssignment';
import { parsePeerQr, PeerExamServer, resolveNumericScheduleId } from '@/features/examinations/services/peerExamServer';
import { appStorage } from '@/shared/services/storage';
import { DeviceService } from '@/shared/services/DeviceService';
import { traceEvent } from '@/shared/utils/debugDiagnostics';
import {
  formatScheduleOpeningTime,
  getProctorScheduleAvailability,
  isPersistedOpenedRoomActive,
} from '@/features/schedules/utils/proctorScheduleWindow';
import type {
  ExamCodeValidation,
  LobbySnapshot,
  LobbyStudent,
  StudentRecord,
} from '@/shared/types';

type LobbyResponse = {
  success: boolean;
  message?: string;
  data?: LobbySnapshot & {
    exam_session_id?: number;
  };
};

export type StudentHeartbeat = {
  ok: boolean;
  message?: string;
  status?: string;
  roomStatus?: string;
  authorityStatus?: string;
  startSeq?: number;
  startAt?: string;
  remainingSeconds?: number;
  emergencySuspended?: boolean;
  emergencySuspendedAt?: string | null;
  emergencyReason?: string | null;
  removed?: boolean;
  transferred?: boolean;
  sessionNotFound?: boolean;
  myStatus?: string;
  terminationReason?: string | null;
  violationCount?: number;
  violationLimit?: number;
  submissionConfirmed?: boolean;
  submittedAt?: string | null;
  serverTime?: string;
  startedAt?: string;
  endsAt?: string;
  durationMinutes?: number;
  approvalStatus?: 'pending' | 'approved' | 'declined';
  isDeclined?: boolean;
};

export type PeerRejoinResult = {
  ok: boolean;
  pulse?: StudentHeartbeat;
  message?: string;
  terminal?: 'removed' | 'ended' | 'transferred' | 'declined';
};

export type CloudExamSession = {
  success: boolean;
  session_id: number;
  session_code: string;
  qr_token: string;
  proctor_local_ip: string;
  proctor_local_port: number;
  status: string;
  expires_at: string;
  qr_payload: string;
};

export type CloudResolveResult = {
  success: boolean;
  message?: string;
  session_id: number;
  session_code: string;
  proctor_local_ip: string;
  proctor_local_port: number;
  passkey: string;
  status: string;
  schedule_id?: number | null;
  room_id?: number | null;
  qr_token?: string;
  exam_title?: string | null;
};

async function getStoredCode(): Promise<string | null> {
  return appStorage.getItem(STORAGE_KEYS.examinationCode);
}

async function setStoredCode(code: string | null | undefined) {
  if (code) await appStorage.setItem(STORAGE_KEYS.examinationCode, code);
  else await appStorage.deleteItem(STORAGE_KEYS.examinationCode);
}

export async function persistExaminationCode(code: string | null | undefined): Promise<string | null> {
  const normalized = String(code ?? '').trim();
  if (!normalized) return null;

  const canonical = extractExaminationCode(normalized) || normalized.toUpperCase();
  await setStoredCode(canonical);
  return canonical;
}

function lobbyQueryKey(sessionId: string, roomId?: string) {
  return roomId ? `${sessionId}:room:${roomId}` : sessionId;
}

/** True when a peer-hosted lobby belongs to the requested schedule/room. */
function peerMatchesRequest(
  hosted: LobbySnapshot,
  sessionId?: string,
  roomId?: string,
): boolean {
  if (roomId != null && String(roomId).trim() !== '') {
    if (String(hosted.roomId ?? '') !== String(roomId)) return false;
  }
  if (sessionId != null && String(sessionId).trim() !== '') {
    const sid = String(sessionId).replace(/^offline-/, '');
    const hostedScheduleId = String(hosted.session?.scheduleId ?? '').replace(/^offline-/, '');
    const hostedScheduleGroupId = String(hosted.schedule?.id ?? '').replace(/^offline-/, '');

    // session.id is usually "offline-{numericScheduleId}-r{roomId}"
    const hostedNumericId = String(hosted.session?.id ?? '').replace(/^offline-/, '').split('-')[0];

    if (sid !== hostedScheduleId && sid !== hostedScheduleGroupId && sid !== hostedNumericId) {
      return false;
    }
  }
  return true;
}

export function selectPreparedOfflineLobby(
  pack: OfflinePack | null,
  sessionId: string,
  roomId?: string,
  options: { locallyClaimed?: boolean; hasOtherActiveRoom?: boolean; claimConfirmed?: boolean } = {},
) {
  if (!pack) return null;

  const sid = Number(String(sessionId).replace(/^offline-/, ''));
  const schedule = pack.schedules.find((row) => Number(row.id) === sid);
  if (!schedule) {
    throw new Error('This examination schedule is not available in the authorized offline pack.');
  }

  if (!roomId) {
    throw new Error('Select a room first. Each room has its own examination code and QR.');
  }

  const room = schedule.rooms?.find((row) => Number(row.id) === Number(roomId));
  if (!room) {
    throw new Error('This examination room is not available in the authorized offline pack.');
  }

  const authorization = validateOfflineProctorRoom({
    authorization: pack.authorization,
    schedule,
    authority: { scheduleId: sid, roomId: Number(roomId) },
    locallyClaimed: options.locallyClaimed,
    hasOtherActiveRoom: options.hasOtherActiveRoom,
    claimConfirmed: options.claimConfirmed,
    assignedStudentCount: countOfflineAssignedStudents(pack.registrations, sid, roomId),
    hasExistingActiveSession: options.locallyClaimed,
  });
  if (!authorization.ok) throw new Error(authorization.message);

  return { schedule, sid: String(sid), pack };
}

export async function getPreparedOfflineLobby(
  sessionId: string,
  roomId?: string,
  options: { claimConfirmed?: boolean } = {},
) {
  if (!(await OfflineStore.hasPack())) return null;

  const integrity = await OfflineStore.verifyPackIntegrity();
  if (!integrity.valid || !integrity.pack) {
    throw new Error(
      integrity.error || 'The examination package on this device could not be verified.',
    );
  }
  const pack = integrity.pack;

  const sid = Number(String(sessionId).replace(/^offline-/, ''));
  const roomKey = OfflineStore.roomKey(sid, Number(roomId));
  const openedRooms = await OfflineStore.getOpenedRooms();
  const roomEntry = openedRooms[roomKey];
  const actorId = Number(pack.authorization?.actor_id ?? 0);
  const nowMs = Date.now();
  const roomEntryIsActive = isPersistedOpenedRoomActive(
    pack.schedules,
    roomKey,
    roomEntry?.status,
    nowMs,
  );
  const ownedByOther = Boolean(
    roomEntry &&
    roomEntryIsActive &&
    roomEntry.ownerId != null &&
    Number(roomEntry.ownerId) !== actorId,
  );
  if (ownedByOther) {
    throw new Error(
      'This room is assigned to another proctor. Please select your assigned room or an available unassigned room.',
    );
  }
  const locallyClaimed = roomEntryIsActive;
  const hasOtherActiveRoom = Object.entries(openedRooms).some(
    ([key, value]) =>
      key !== roomKey &&
      isPersistedOpenedRoomActive(pack.schedules, key, value.status, nowMs) &&
      (value.ownerId == null || Number(value.ownerId) === actorId),
  );
  return selectPreparedOfflineLobby(pack, sessionId, roomId, {
    locallyClaimed,
    hasOtherActiveRoom,
    claimConfirmed: options.claimConfirmed,
  });
}

type OpenLobbyOptions = { claimUnassignedOnline?: boolean; claimConfirmed?: boolean };

/**
 * LobbyRepository — Laravel exam session lobby + QR code workflow.
 * `sessionId` = examination_schedules.id; `roomId` = examination_rooms.id.
 */
export const LobbyRepository = {
  async persistExaminationCode(code: string | null | undefined): Promise<string | null> {
    return persistExaminationCode(code);
  },

  async openLobby(
    sessionId: string,
    questionBankId?: number,
    roomId?: string,
    options: OpenLobbyOptions = {},
  ): Promise<LobbySnapshot> {
    const startedAt = Date.now();
    traceEvent('lobby.open.start', { sessionId, roomId: roomId ?? null });
    traceEvent('lobby.pack-read.start');
    const preparedOfflineLobby = options.claimUnassignedOnline
      ? null
      : await getPreparedOfflineLobby(sessionId, roomId, { claimConfirmed: options.claimConfirmed });
    traceEvent('lobby.pack-read.end', { prepared: Boolean(preparedOfflineLobby), elapsedMs: Date.now() - startedAt });

    const { assertProctorWifiForRoomOpen } = await import(
      '@/features/monitoring/services/proctorWifiLock'
    );
    traceEvent('lobby.wifi-identity.start');
    const wifiIdentity = await assertProctorWifiForRoomOpen();
    traceEvent('lobby.wifi-identity.end', { hasLocalIp: Boolean(wifiIdentity.localIp), elapsedMs: Date.now() - startedAt });

    const startPeerHost = async (): Promise<LobbySnapshot> => {
      traceEvent('lobby.peer-host.start', { roomSelected: Boolean(roomId) });
      if (!roomId) {
        throw new Error('Select a room first. Each room has its own examination code and QR.');
      }
      const sid = String(sessionId).replace(/^offline-/, '');

      if (!PeerExamServer.isSupported()) {
        throw new Error(
          'This build cannot host an examination offline. Install the development build APK (Expo Go cannot run the proctor LAN server).',
        );
      }

      const pack = preparedOfflineLobby?.pack ?? (await OfflineStore.getPack());
      const actorId = Number(pack?.authorization?.actor_id ?? 0) || null;
      const proctorName = pack?.proctors?.find((p) => Number(p.id) === actorId)?.name ?? null;

      // Idempotent: keep the current code/QR only while this room's lobby is
      // already live. After close/end (or any non-lobby state), mint a fresh code.
      const info = PeerExamServer.info();
      traceEvent('lobby.peer-session-read.start', { alreadyRunning: info.running });
      const hostedNow = await PeerExamServer.snapshot();
      traceEvent('lobby.peer-session-read.end', { found: Boolean(hostedNow), elapsedMs: Date.now() - startedAt });
      if (
        info.running &&
        hostedNow &&
        String(hostedNow.roomId ?? '') === String(roomId) &&
        hostedNow.status === 'lobby_open' &&
        hostedNow.examinationCode
      ) {
        await OfflineStore.setOpenedRoom(sid, roomId, hostedNow.examinationCode, 'lobby_open', actorId, proctorName);
        await appStorage.setItem(STORAGE_KEYS.offlineScheduleId, sid);
        await appStorage.setItem(STORAGE_KEYS.offlineExamCode, hostedNow.examinationCode);
        await setStoredCode(hostedNow.examinationCode);
        // Refresh host IP in case Wi‑Fi changed while the lobby stayed open.
        await PeerExamServer.refreshHostIp();
        traceEvent('lobby.peer-host.resumed', { elapsedMs: Date.now() - startedAt });
        return (await PeerExamServer.snapshot()) ?? hostedNow;
      }

      const opened = await OfflineStore.getOpenedRooms();
      const numericSid = await OfflineStore.resolveOpenedScheduleId(sid);
      const existingOpened =
        opened[`${numericSid}:${Number(roomId)}`] ?? opened[`${sid}:${roomId}`];
      if (
        existingOpened?.status === 'ended' ||
        (hostedNow &&
          peerMatchesRequest(hostedNow, sessionId, roomId) &&
          hostedNow.status === 'ended')
      ) {
        throw new Error(
          'This examination room has already ended and is locked. It cannot be reopened.',
        );
      }

      const usedCodes = new Set(Object.values(opened).map((r) => r.code));
      const examCode = OfflineExamRepository.generateExamCode(usedCodes);
      traceEvent('lobby.qr-data.generated', { codePresent: Boolean(examCode) });

      await OfflineStore.setOpenedRoom(sid, roomId, examCode, 'lobby_open', actorId, proctorName);
      await appStorage.setItem(STORAGE_KEYS.offlineScheduleId, sid);
      await appStorage.setItem(STORAGE_KEYS.offlineExamCode, examCode);
      await setStoredCode(examCode);

      traceEvent('lobby.lan-server.start', { scheduleId: sid, roomId });
      await PeerExamServer.start({ scheduleId: sid, roomId, examCode });
      const hosted = await PeerExamServer.snapshot();
      if (!hosted) throw new Error('Unable to start the local examination server on this phone.');
      traceEvent('lobby.lan-server.end', { running: PeerExamServer.info().running, hasHostIp: Boolean(PeerExamServer.info().host), elapsedMs: Date.now() - startedAt });
      return hosted;
    };

    if (preparedOfflineLobby) {
      const { schedule } = preparedOfflineLobby;
      const availability = getProctorScheduleAvailability(
        {
          date: schedule.exam_date || '',
          startTime: schedule.start_time,
          endTime: schedule.end_time,
          timeLabel: schedule.time_slot,
        },
        Date.now(),
      );
      if (availability !== 'available') {
        const opensAt = formatScheduleOpeningTime({
          date: schedule.exam_date || '',
          startTime: schedule.start_time,
          timeLabel: schedule.time_slot,
        });
        throw new Error(
          availability === 'too_early'
            ? opensAt
              ? `The room opens at ${opensAt}.`
              : 'The room is not available yet. Wait until the schedule opens.'
            : availability === 'ended'
              ? 'This examination schedule has ended.'
              : availability === 'not_available'
                ? "Only today's examination schedule can be opened."
                : 'This examination schedule has an invalid time window.',
        );
      }
      await OfflineStore.setOfflineMode(true);
      return startPeerHost();
    }

    if (!roomId) {
      throw new Error('Select a room first. Each room has its own examination code and QR.');
    }

    const sid = String(sessionId).replace(/^offline-/, '');
    const openedLocal = await OfflineStore.getOpenedRooms();
    const numericSid = await OfflineStore.resolveOpenedScheduleId(sid);
    const localRoom =
      openedLocal[`${numericSid}:${Number(roomId)}`] ?? openedLocal[`${sid}:${roomId}`];
    if (localRoom?.status === 'ended') {
      throw new Error(
        'This examination room has already ended and is locked. It cannot be reopened.',
      );
    }

    try {
      const body: Record<string, unknown> = {
        examination_schedule_id: Number(sessionId),
        wifi_ssid: wifiIdentity.ssid,
        wifi_bssid: wifiIdentity.bssid,
        local_server_ip: wifiIdentity.localIp,
      };
      if (questionBankId) body.question_bank_id = questionBankId;
      if (roomId) body.examination_room_id = Number(roomId);

      traceEvent('lobby.cloud-create.start');
      const json = await apiRequest<LobbyResponse>('/proctor/sessions', {
        method: 'POST',
        body,
      });
      traceEvent('lobby.cloud-create.end', { hasData: Boolean(json.data), elapsedMs: Date.now() - startedAt });
      if (!json.data) throw new Error(json.message || 'Unable to open lobby.');
      await setStoredCode(json.data.examinationCode);
      // Host peer LAN so QR embeds the current IP for examinee entry.
      if (await OfflineStore.hasPack() && json.data.examinationCode) {
        try {
          const pack = await OfflineStore.getPack();
          const actorId = Number(pack?.authorization?.actor_id ?? 0) || undefined;
          await OfflineStore.setOpenedRoom(
            String(sessionId).replace(/^offline-/, ''),
            String(roomId),
            json.data.examinationCode,
            'lobby_open',
            actorId,
          );
          await PeerExamServer.start({
            scheduleId: sessionId,
            roomId,
            examCode: json.data.examinationCode,
          });
        } catch {
          // Cloud lobby is enough if peer cannot start on this build.
        }
      }
      return json.data;
    } catch (error) {
      traceEvent('lobby.open.error', { message: error instanceof Error ? error.message : String(error), elapsedMs: Date.now() - startedAt });
      // A pack may finish downloading while the cloud request is in flight.
      // Re-enter through the same account, integrity, schedule, and room checks.
      if (!options.claimUnassignedOnline && await OfflineStore.hasPack()) {
        return this.openLobby(sessionId, questionBankId, roomId, options);
      }
      throw error instanceof Error
        ? error
        : new Error('Unable to open lobby. Download the offline pack while online first.');
    }
  },

  /** Open lobby once if none exists; otherwise return the active lobby. */
  async ensureLobby(
    sessionId: string,
    questionBankId?: number,
    roomId?: string,
    options: OpenLobbyOptions = {},
  ): Promise<LobbySnapshot> {
    const startedAt = Date.now();
    traceEvent('lobby.ensure.start', { sessionId, roomId: roomId ?? null });
    const { assertProctorWifiForRoomOpen } = await import(
      '@/features/monitoring/services/proctorWifiLock'
    );
    await assertProctorWifiForRoomOpen();

    const hasPack = await OfflineStore.hasPack();
    traceEvent('lobby.ensure.pack-check', { hasPack, elapsedMs: Date.now() - startedAt });

    // A valid account-bound pack is sufficient to host the prepared LAN room.
    // Internet reachability can be null on isolated examination Wi-Fi and must
    // not turn opening a local peer lobby into a cloud dependency.
    if (hasPack && !options.claimUnassignedOnline) {
      traceEvent('lobby.ensure.decision', { source: 'offline-pack' });
      await OfflineStore.setOfflineMode(true);
      return this.openLobby(sessionId, questionBankId, roomId, options);
    }

    try {
      traceEvent('lobby.ensure.remote-existing-check.start');
      const existing = await this.fetchProctorLobby(sessionId, roomId);
      traceEvent('lobby.ensure.remote-existing-check.end', { found: Boolean(existing), elapsedMs: Date.now() - startedAt });
      if (existing && existing.status === 'ended') {
        throw new Error(
          'This examination room has already ended and is locked. It cannot be reopened.',
        );
      }
      if (existing && existing.status !== 'ended') {
        // Keep existing session; NetInfo sync will push the current IP if Wi‑Fi changed.
        if (PeerExamServer.info().running) {
          await PeerExamServer.refreshHostIp();
          const examSessionId = existing.session?.examSessionId;
          const ip = PeerExamServer.info().host;
          if (examSessionId && ip) {
            void this.updateSessionNetwork(examSessionId, {
              localServerIp: ip,
              wifiSsid: existing.wifiSsid ?? existing.session?.wifiSsid ?? null,
              regenerateIfEmpty: false,
            }).catch(() => undefined);
          }
        }
        return existing;
      }
      return this.openLobby(sessionId, questionBankId, roomId, options);
    } catch (error) {
      if (
        error instanceof Error &&
        /Connect to the examination Wi‑Fi|no Wi‑Fi address/i.test(error.message)
      ) {
        throw error;
      }
      if (hasPack && !options.claimUnassignedOnline) {
        await OfflineStore.setOfflineMode(true);
        return this.openLobby(sessionId, questionBankId, roomId, options);
      }
      throw error;
    }
  },

  /** Kept for compatibility; opens/reuses real lobby (no demo seeding). */
  async seedDemoStudents(sessionId: string): Promise<LobbySnapshot> {
    return this.ensureLobby(sessionId);
  },

  async fetchProctorLobby(
    sessionId: string,
    roomId?: string,
    examSessionId?: string,
  ): Promise<LobbySnapshot | null> {
    // 1. LOCAL-FIRST: Always check the peer server cache first, especially for offline/ended.
    // Restoration ensures memory is populated from the last encrypted session file.
    const restored = await PeerExamServer.restore();
    if (restored) {
      const hosted = await PeerExamServer.snapshot();
      if (hosted && peerMatchesRequest(hosted, sessionId, roomId)) {
        if (__DEV__) console.debug('[LobbyRepository] Found matching local session', { status: hosted.status });
        return hosted;
      }
    }

    // 2. OFFLINE GUARD: If we're strictly offline, we don't fallback to API.
    if (await OfflineStore.isOfflineMode()) {
      return null;
    }

    // 3. CLOUD FALLBACK: If not found locally or matching failed, try the server.
    try {
      const qs = roomId
        ? `?examination_room_id=${encodeURIComponent(roomId)}`
        : '';
      const bySchedule = await apiRequest<LobbyResponse>(
        `/proctor/schedules/${sessionId}/lobby${qs}`,
      );

      if (bySchedule?.data) {
        await setStoredCode(bySchedule.data.examinationCode);
        return bySchedule.data;
      }
    } catch {
      if (await OfflineStore.hasPack()) {
        await OfflineStore.setOfflineMode(true);
        return null;
      }
    }

    // Ended sessions: load by exam session id (view results / sync).
    if (examSessionId) {
      const byId = await apiRequest<LobbyResponse>(
        `/proctor/sessions/${examSessionId}`,
      ).catch(() => null);
      if (byId?.data) {
        await setStoredCode(byId.data.examinationCode);
        return byId.data;
      }
    }

    return null;
  },

  async getLobby(sessionId?: string, roomId?: string): Promise<LobbySnapshot | null> {
    if (__DEV__) console.debug('[LobbyRepository.getLobby] called', { sessionId, roomId });

    // Proctor phone hosting: it owns the lobby state, so read it directly.
    const hosted = await PeerExamServer.snapshot();
    if (hosted && peerMatchesRequest(hosted, sessionId, roomId)) {
      if (__DEV__) console.debug('[LobbyRepository.getLobby] returning hosted peer snapshot', { status: hosted.status });
      return hosted;
    }

    // Student joined to a proctor phone: poll that phone.
    if (await PeerExamClient.isActive()) {
      if (__DEV__) console.debug('[LobbyRepository.getLobby] PeerExamClient active — will poll proctor phone');
      let participation = await appStorage.getItem(STORAGE_KEYS.participationToken);

      // Defensive fallback: some joins may have saved progress but not the participation token.
      if (!participation) {
        try {
          const raw = await appStorage.getItem(STORAGE_KEYS.studentProgress);
          if (raw) {
            const parsed = JSON.parse(raw) as any;
            if (parsed?.participationToken) participation = parsed.participationToken;
          }
        } catch {
          // ignore parse errors
        }
      }

      if (participation) {
        if (__DEV__) console.debug('[LobbyRepository.getLobby] using participation token (snippet)', { participation: String(participation).slice(0, 8) });
        try {
          const pulse = await PeerExamClient.request<{
            roomStatus?: string;
            authorityStatus?: string;
            myStatus?: string;
            violationCount?: number;
            violationLimit?: number;
          }>('/status', {
            method: 'POST',
            body: { participation_token: participation },
            timeoutMs: 3000,
          });
          const { ExamLifecycle } = await import('@/features/examinations/services/examLifecycle');
          const roomStatus = pulse?.roomStatus || 'lobby_open';
          await ExamLifecycle.applyFromServer(roomStatus);
          const { useLobbyStore } = await import('@/features/lobby/stores/lobbyStore');
          const cached = useLobbyStore.getState().snapshot;
          const violationLimit = pulse?.violationLimit ?? cached?.violationLimit;
          if (pulse?.violationLimit != null) {
            await persistViolationLimit(pulse.violationLimit);
          }
          const status =
            ExamLifecycle.peek().status === 'ACTIVE'
              ? 'in_progress'
              : ExamLifecycle.peek().status === 'ENDED'
                ? 'ended'
                : roomStatus === 'in_progress'
                  ? 'in_progress'
                  : roomStatus === 'ended'
                    ? 'ended'
                    : cached?.status ?? 'lobby_open';
          if (cached) {
            return { ...cached, status, my_status: pulse?.myStatus as any, violationLimit };
          }
          return {
            status,
            students: [],
            registeredCount: 0,
            connectedCount: 0,
            waitingCount: 0,
            takingCount: 0,
            finishedCount: 0,
            warningCount: 0,
            terminatedCount: 0,
            violationsDetected: 0,
            violationLimit,
            notYetConnectedCount: 0,
          } as unknown as LobbySnapshot;
        } catch (err) {
          if (__DEV__) console.warn('[LOBBY DEBUG] Peer poll failed:', err);
          throw err;
        }
      }

      // FALLBACK: If no participation token yet, get basic lobby info via /resolve
      const code = await getStoredCode();
      if (code) {
          try {
              const resolved = await PeerExamClient.request<any>('/resolve', {
                  method: 'POST',
                  body: { code }
              });
              return {
                  schedule: resolved.schedule,
                  session: resolved.session,
                  status: resolved.status || 'lobby_open',
                  examinationCode: resolved.examinationCode,
                  students: [],
                  registeredCount: resolved.session?.registeredStudents ?? 0,
                  connectedCount: 0,
              } as unknown as LobbySnapshot;
          } catch {
              return null;
          }
      }
      if (__DEV__) console.debug('[LobbyRepository.getLobby] PeerExamClient active but no participation token found');
    }

    if (await OfflineStore.isOfflineMode()) {
      // Without a live peer host there is no waiting list yet — openLobby starts hosting.
      const scheduleId =
        (await appStorage.getItem(STORAGE_KEYS.offlineScheduleId)) ||
        String(sessionId || '').replace(/^offline-/, '');
      const opened = await OfflineStore.getOpenedRooms();
      const openedEntry = roomId
        ? opened[OfflineStore.roomKey(scheduleId, roomId)]
        : Object.values(opened).find((r) => r.status !== 'ended');
      const examCode =
        openedEntry?.code ||
        (await appStorage.getItem(STORAGE_KEYS.offlineExamCode)) ||
        (await getStoredCode());
      if (!examCode) return null;

      const resolved = await OfflineExamRepository.resolveOfflineCode(examCode);
      if (!resolved) return null;
      const canonical = resolved.examinationCode || examCode;
      await appStorage.setItem(STORAGE_KEYS.offlineScheduleId, resolved.schedule.id);
      await appStorage.setItem(STORAGE_KEYS.offlineExamCode, canonical);
      await setStoredCode(canonical);
      const registered = Number(resolved.session.registeredStudents ?? 0);
      return {
        schedule: resolved.schedule,
        session: resolved.session,
        status: openedEntry?.status || 'lobby_open',
        examinationCode: canonical,
        qrValue: canonical,
        roomName: resolved.session.roomName,
        roomId: resolved.session.roomId ? Number(resolved.session.roomId) : undefined,
        registeredCount: registered,
        connectedCount: 0,
        notYetConnectedCount: registered,
        waitingCount: 0,
        takingCount: 0,
        finishedCount: 0,
        warningCount: 0,
        terminatedCount: 0,
        violationsDetected: 0,
        students: [],
        can_control: true,
      } as LobbySnapshot;
    }

    const proctorToken = await appStorage.getItem(STORAGE_KEYS.proctorToken);

    // Proctor path first when authenticated as proctor (do not auto-create).
    if (proctorToken && sessionId) {
      return this.fetchProctorLobby(sessionId, roomId);
    }

    // Student path: poll with participation token.
    try {
      const participation = await appStorage.getItem(STORAGE_KEYS.participationToken);
      if (participation) {
        const json = await apiRequest<{ success: boolean; data?: LobbySnapshot }>(
          `/exam/lobby?participation_token=${encodeURIComponent(participation)}`,
          { auth: false },
        );
        return json.data ?? null;
      }
    } catch {
      // fall through
    }

    if (!sessionId) {
      const code = await getStoredCode();
      if (code) return this.getLobbyByCode(code);
      return null;
    }

    const lobby = await this.fetchProctorLobby(sessionId, roomId);
    return lobby ?? null;
  },

  async getLobbyByCode(rawCode: string): Promise<LobbySnapshot | null> {
    const code = rawCode.trim().toUpperCase();
    const json = await apiRequest<{ success: boolean; data?: LobbySnapshot }>(
      `/exam/lobby?code=${encodeURIComponent(code)}`,
      { auth: false },
    );
    if (!json.data) return null;
    await setStoredCode(code);
    return json.data;
  },

  async regenerateQr(sessionId: string, roomId?: string): Promise<LobbySnapshot> {
    const peer = await PeerExamServer.snapshot();
    if (peer) {
      const nextSnapshot = await PeerExamServer.regenerateCode();
      await setStoredCode(nextSnapshot.examinationCode);
      const examSessionId = nextSnapshot?.session?.examSessionId;
      if (examSessionId && typeof examSessionId === 'number') {
        apiRequest(`/proctor/sessions/${examSessionId}/regenerate-code`, { method: 'POST' }).catch(() => {});
      }
      return nextSnapshot;
    }

    const current = await this.ensureLobby(sessionId, undefined, roomId);
    const examSessionId = current?.session?.examSessionId;
    if (!examSessionId) {
      return this.openLobby(sessionId, undefined, roomId);
    }

    const json = await apiRequest<LobbyResponse>(
      `/proctor/sessions/${examSessionId}/regenerate-code`,
      { method: 'POST' },
    );
    if (!json.data) throw new Error(json.message || 'Unable to regenerate code.');
    await setStoredCode(json.data.examinationCode);
    return json.data;
  },

  /**
   * Push the proctor phone's current LAN IP to the cloud session record so
   * examinees can refresh the host after a Wi‑Fi / DHCP change.
   */
  async updateSessionNetwork(
    examSessionId: number,
    input: {
      localServerIp: string;
      wifiSsid?: string | null;
      wifiBssid?: string | null;
      regenerateIfEmpty?: boolean;
    },
  ): Promise<{
    snapshot: LobbySnapshot | null;
    codeRegenerated: boolean;
    joinedCount: number;
  }> {
    const json = await apiRequest<{
      success: boolean;
      message?: string;
      data?: LobbySnapshot;
      code_regenerated?: boolean;
      joined_count?: number;
    }>(`/proctor/sessions/${examSessionId}/network`, {
      method: 'POST',
      body: {
        local_server_ip: input.localServerIp,
        wifi_ssid: input.wifiSsid ?? null,
        wifi_bssid: input.wifiBssid ?? null,
        regenerate_if_empty: input.regenerateIfEmpty !== false,
      },
    });

    if (json.data?.examinationCode) {
      await setStoredCode(json.data.examinationCode);
    }

    return {
      snapshot: json.data ?? null,
      codeRegenerated: Boolean(json.code_regenerated),
      joinedCount: Number(json.joined_count ?? 0),
    };
  },

  async verifyExaminationCode(rawCode: string): Promise<ExamCodeValidation> {
    // Peer QR: the proctor phone is the exam server. Its LAN address travels in
    // the QR, so no Laravel and no pack on this phone are needed.
    const isPeerPayload = rawCode.trim().startsWith('{') && (rawCode.includes('"metcc_peer"') || rawCode.includes('"exam_session"'));
    const peer = parsePeerQr(rawCode);
    if (peer) {
      await PeerExamClient.setTarget(peer);
      if (!(await PeerExamClient.ensureReachable(peer))) {
        throw new Error(
          'Cannot reach the proctor. Make sure you are on the same WiFi as the proctor and try again.',
        );
      }
      try {
        const resolved = await PeerExamClient.requestWithRetry<{
          schedule: ExamCodeValidation['schedule'];
          session: ExamCodeValidation['session'];
          examinationCode: string;
        }>('/resolve', { method: 'POST', body: { code: peer.code }, timeoutMs: 3500 });

        await setStoredCode(resolved.examinationCode || peer.code);
        await OfflineStore.setOfflineMode(true);
        return {
          valid: true,
          message: 'Connected to the proctor phone.',
          schedule: resolved.schedule,
          session: resolved.session,
          examinationCode: resolved.examinationCode || peer.code,
        };
      } catch (firstErr) {
        // Direct LAN failed: try cloud refresh only if online
        const refreshed = await PeerExamClient.refreshHostFromCloud(peer.code);
        if (refreshed) {
          try {
            const resolved = await PeerExamClient.requestWithRetry<{
              schedule: ExamCodeValidation['schedule'];
              session: ExamCodeValidation['session'];
              examinationCode: string;
            }>('/resolve', { method: 'POST', body: { code: peer.code }, timeoutMs: 3500 });
            await setStoredCode(resolved.examinationCode || peer.code);
            await OfflineStore.setOfflineMode(true);
            return {
              valid: true,
              message: 'Connected to the proctor phone.',
              schedule: resolved.schedule,
              session: resolved.session,
              examinationCode: resolved.examinationCode || peer.code,
            };
          } catch {
            // fall through
          }
        }
        throw firstErr instanceof Error
          ? new Error(
              firstErr.message.includes('Lost connection') || firstErr.message.includes('reach')
                ? firstErr.message
                : 'Cannot reach the exam session. Please make sure you are on the same Wi‑Fi as the Proctor and try again.',
            )
          : new Error(
              'Cannot reach the exam session. Please make sure you are on the same Wi‑Fi as the Proctor and try again.',
            );
      }
    }

    if (isPeerPayload) {
      throw new Error('Invalid or unreadable Proctor examination QR. Please scan again.');
    }

    const code = extractExaminationCode(rawCode);

    // Cloud first: latest local_server_ip for this exam code (avoids stale QR hosts).
    await PeerExamClient.refreshHostFromCloud(code);

    // If there is an active peer target, resolve via PeerExamClient
    if (await PeerExamClient.isActive()) {
      try {
        const target = await PeerExamClient.getTarget();
        if (!target || !(await PeerExamClient.ensureReachable(target))) {
          throw new Error(
            'Cannot reach the proctor. Make sure you are on the same WiFi as the proctor and try again.',
          );
        }
        const resolved = await PeerExamClient.requestWithRetry<{
          schedule: ExamCodeValidation['schedule'];
          session: ExamCodeValidation['session'];
          examinationCode: string;
        }>('/resolve', { method: 'POST', body: { code } });

        await setStoredCode(resolved.examinationCode || code);
        return {
          valid: true,
          message: 'Connected to the proctor phone.',
          schedule: resolved.schedule,
          session: resolved.session,
          examinationCode: resolved.examinationCode || code,
        };
      } catch (err) {
        console.warn('[LobbyRepository] Peer resolve failed:', err);
      }
    }

    // A stale peer target must not hijack a plain code entered later.
    await PeerExamClient.clear();

    // Typed code (no QR host): discover the proctor phone on LAN :9777 and resolve.
    try {
      const { discoverPeerExamHostByCode } = await import(
        '@/features/monitoring/services/peerLanDiscovery'
      );
      const discovered = await discoverPeerExamHostByCode(code);
      if (discovered) {
        await PeerExamClient.setTarget(discovered);
        if (!(await PeerExamClient.ensureReachable(discovered))) {
          throw new Error(
            'Cannot reach the proctor. Make sure you are on the same WiFi as the proctor and try again.',
          );
        }
        const resolved = await PeerExamClient.requestWithRetry<{
          schedule: ExamCodeValidation['schedule'];
          session: ExamCodeValidation['session'];
          examinationCode: string;
        }>('/resolve', { method: 'POST', body: { code: discovered.code || code } });

        await setStoredCode(resolved.examinationCode || discovered.code || code);
        await OfflineStore.setOfflineMode(false);
        return {
          valid: true,
          message: 'Connected to the proctor phone.',
          schedule: resolved.schedule,
          session: resolved.session,
          examinationCode: resolved.examinationCode || discovered.code || code,
        };
      }
    } catch (err) {
      console.warn('[LobbyRepository] Peer LAN discovery failed:', err);
    }

    // Check if the code matches an opened offline room or offline pack schedule on this device
    const offline = await OfflineExamRepository.resolveOfflineCode(code);
    if (offline && offline.valid) {
      const canonical = offline.examinationCode || code;
      await setStoredCode(canonical);
      if (offline.schedule?.id) {
        await appStorage.setItem(STORAGE_KEYS.offlineScheduleId, String(offline.schedule.id));
      }
      await appStorage.setItem(STORAGE_KEYS.offlineExamCode, canonical);
      await OfflineStore.setOfflineMode(true);
      return {
        valid: true,
        message: offline.message || 'Offline examination room verified.',
        schedule: offline.schedule as ExamCodeValidation['schedule'],
        session: offline.session as ExamCodeValidation['session'],
        examinationCode: canonical,
      };
    }

    try {
      const json = await apiRequest<{
        success: boolean;
        valid?: boolean;
        message?: string;
        examinationCode?: string;
        data?: {
          schedule?: ExamCodeValidation['schedule'];
          session?: ExamCodeValidation['session'];
        };
        schedule?: ExamCodeValidation['schedule'];
        session?: ExamCodeValidation['session'];
      }>('/exam/resolve', {
        method: 'POST',
        auth: false,
        body: { code },
      });

      const schedule = json.data?.schedule ?? json.schedule;
      const session = json.data?.session ?? json.session;
      const valid = Boolean(json.valid ?? json.success) && Boolean(schedule && session);
      if (valid && schedule && session) {
        await setStoredCode(json.examinationCode || code);
        await OfflineStore.setOfflineMode(false);
      }
      return {
        valid,
        message: json.message,
        schedule: schedule ?? undefined,
        session: session ?? undefined,
        examinationCode: json.examinationCode || code,
      };
    } catch (err) {
      throw err instanceof Error
        ? err
        : new Error(
            'Unable to find an open examination for that code. Connect to the same Wi‑Fi as the proctor and try again, or scan the QR code.',
          );
    }
  },

  async validatePasskey(
    passkey: string,
    options?: { reconnectPin?: string; deviceId?: string },
  ): Promise<{
    classification: 'valid' | 'wrong_schedule' | 'already_completed' | 'already_in_lobby';
    message?: string;
    student?: StudentRecord;
    schedule?: { id?: number; title?: string; exam_date?: string; time_slot?: string; session_type?: 'regular' | 'rescheduled'; reschedule_state?: 'proposed' | 'confirmed' | 'review_required' | null; schedule_revision?: number };
  }> {
    const code = (await getStoredCode()) || '';
    if (!code) throw new Error('Missing examination code. Scan QR again.');

    if (await PeerExamClient.isActive()) {
      const health = await PeerExamClient.probeHealth();
      if (health === 'unreachable') {
        throw new Error(
          'The proctor examination host is not reachable on this local network. Check that the room is still open and that device-to-device connections are allowed.',
        );
      }
      if (health === 'ended') {
        throw new Error('This examination has ended. Ask the proctor to reopen the room.');
      }
      if (health === 'idle') {
        throw new Error('No examination is open on the proctor phone.');
      }

      const isPin = /^\d{6}$/.test(passkey.trim()) || Boolean(options?.reconnectPin);
      const deviceId = options?.deviceId || (await DeviceService.getDeviceId().catch(() => ''));

      const response = await PeerExamClient.request<{
        classification?: 'valid' | 'wrong_schedule' | 'already_completed' | 'already_in_lobby';
        message?: string;
        student?: StudentRecord;
        schedule?: { id?: number; title?: string; exam_date?: string; time_slot?: string; session_type?: 'regular' | 'rescheduled'; reschedule_state?: 'proposed' | 'confirmed' | 'review_required' | null; schedule_revision?: number };
      }>('/passkey', {
        method: 'POST',
        body: {
          code,
          passkey: isPin ? undefined : normalizePasskey(passkey),
          reconnectPin: isPin ? (options?.reconnectPin || passkey.trim()) : undefined,
          device_id: deviceId,
        },
      });
      if (response.classification === 'wrong_schedule') {
        return {
          classification: 'wrong_schedule',
          message: response.message || 'This examination key belongs to a different schedule.',
          schedule: response.schedule,
        };
      }
      if (response.classification === 'already_completed') {
        return {
          classification: 'already_completed',
          message:
            response.message ||
            'Examination Already Completed\nYou have already taken this examination. Multiple attempts are not permitted.',
          student: response.student,
          schedule: response.schedule,
        };
      }
      if (response.classification === 'already_in_lobby') {
        return {
          classification: 'already_in_lobby',
          message:
            response.message ||
            'Someone is already inside the lobby with this examination key. Please verify your examination key or contact the proctor.',
          student: response.student,
          schedule: response.schedule,
        };
      }
      if (__DEV__) {
        console.debug('[LobbyRepository.validatePasskey] peer response', { classification: response.classification, hasStudent: Boolean(response.student), schedule: response.schedule });
      }
      if (!response.student) {
        throw new Error(response.message || 'Key not found.');
      }
      return {
        classification: 'valid',
        student: response.student,
        schedule: response.schedule,
        message: response.message,
      };
    }

    if (await OfflineStore.isOfflineMode()) {
      const offline = await OfflineExamRepository.validatePasskey(code, passkey);
      if (!offline) throw new Error('Invalid examination key for this offline session.');
      if (offline.classification === 'wrong_schedule') {
        return {
          classification: 'wrong_schedule',
          message: offline.message || 'This examination key belongs to a different examination schedule.',
        };
      }
      if (offline.classification === 'already_completed') {
        return {
          classification: 'already_completed',
          message:
            offline.message ||
            'Examination Already Completed\nYou have already taken this examination. Multiple attempts are not permitted.',
          student: offline.student,
          schedule: offline.schedule,
        };
      }
      if (!offline.student) {
        throw new Error(offline.message || 'Invalid examination key for this offline session.');
      }
      return {
        classification: 'valid',
        student: offline.student,
        schedule: offline.schedule,
        message: offline.message,
      };
    }

    try {
      const json = await apiRequest<{
        success: boolean;
        message?: string;
        data?: {
          student: StudentRecord & { hasGmail?: boolean; gmail?: string | null; exam_set?: string | null; examSet?: string | null };
          schedule?: { id?: number; title?: string; exam_date?: string; time_slot?: string; session_type?: 'regular' | 'rescheduled'; reschedule_state?: 'proposed' | 'confirmed' | 'review_required' | null; schedule_revision?: number };
        };
      }>('/exam/passkey/validate', {
        method: 'POST',
        auth: false,
        body: { code, passkey: normalizePasskey(passkey) },
      });

      if (!json.data?.student) {
        // Server may indicate the passkey belongs to a different schedule
        const sched = json.data?.schedule ?? (json as any).schedule;
        if (sched) {
          return {
            classification: 'wrong_schedule',
            message: json.message || 'This examination key belongs to a different schedule.',
            schedule: sched,
          };
        }
        if (json.message?.toLowerCase().includes('already')) {
          return {
            classification: 'already_completed',
            message: json.message || 'Examination Already Completed\nYou have already taken this examination.',
          };
        }
        throw new Error(json.message || 'Invalid examination key.');
      }

      const s = json.data.student;
    const name = s.fullName || 'Student';
    const parts = name.trim().split(/\s+/);
      return {
        classification: 'valid',
        student: {
          id: String(s.id),
          studentId: s.studentId,
          firstName: parts[0] || name,
          middleName: '',
          lastName: parts.slice(1).join(' ') || '',
          fullName: name,
          email: s.email || s.gmail || '',
          programId: s.programCode || '',
          programCode: s.programCode || '',
          programName: s.programName || s.programCode || '',
          sex: 'Male',
          avatarInitials: s.avatarInitials || 'ST',
          registration_id: s.registration_id,
          selectionStatus: 'ready',
          selectable: true,
          examSet: s.exam_set || s.examSet,
        },
        schedule: json.data.schedule,
      };
    } catch (e) {
      if (e instanceof ApiError && e.payload) {
        const payload = e.payload as any;
        const sched = payload?.data?.schedule ?? payload?.schedule;
        if (sched) {
          return {
            classification: 'wrong_schedule',
            message: payload?.message || 'This examination key belongs to a different schedule.',
            schedule: sched,
          };
        }
      }
      throw e instanceof Error ? e : new Error(String(e));
    }
  },

  async joinWithPasskey(
    student: StudentRecord,
    sessionId: string,
    passkey: string,
  ): Promise<LobbySnapshot> {
    const code = (await getStoredCode()) || '';
    if (!code) throw new Error('Missing examination code. Scan QR again.');
    const deviceId = await DeviceService.getDeviceId();

    if (await PeerExamClient.isActive()) {
      const isPin = /^\d{6}$/.test(passkey.trim());
      const preloadedHash = (await appStorage.getItem('tcc.student.preload.sha256')) || '';
      const existingToken = (await appStorage.getItem(STORAGE_KEYS.participationToken)) || '';
      const joined = await PeerExamClient.request<{
        registration_id: number;
        participation_token: string;
        lobby: LobbySnapshot;
      }>('/join', {
        method: 'POST',
        body: {
          code,
          passkey: isPin ? undefined : normalizePasskey(passkey),
          reconnectPin: isPin ? passkey.trim() : undefined,
          gmail: student.email || undefined,
          student_pack_hash: preloadedHash,
          package_hash: preloadedHash,
          is_ready: Boolean(preloadedHash),
          download_percent: preloadedHash ? 100 : 0,
          hash_verified: Boolean(preloadedHash),
          module_ready: Boolean(preloadedHash),
          participation_token: existingToken || undefined,
          device_id: deviceId,
        },
      });

      if (isPin) {
        await appStorage.deleteItem('tcc.student.exam.passkey');
        await appStorage.setItem('tcc.student.transferred_restored_notice_pending', 'true');
        const { useStudentStore } = await import('@/features/applicants/stores/studentStore');
        useStudentStore.getState().setExamPasskey(null);
      } else {
        await appStorage.deleteItem('tcc.student.transferred_restored_notice_pending');
      }

      await appStorage.setItem(
        STORAGE_KEYS.participationToken,
        joined.participation_token,
      );
      await appStorage.setItem(
        STORAGE_KEYS.studentProgress,
        JSON.stringify({
          registrationId: joined.registration_id,
          applicantId: student.id,
          applicantCode: student.studentId,
          sessionId,
          participationToken: joined.participation_token,
          peer: true,
          student: {
            id: student.id,
            studentId: student.studentId,
            fullName: student.fullName,
            email: student.email,
            programCode: student.programCode,
            programName: student.programName,
            avatarInitials: student.avatarInitials,
            registration_id: joined.registration_id,
          },
        }),
      );
      if (__DEV__) {
        console.debug('[LobbyRepository.joinWithPasskey] peer joined', { registration_id: joined.registration_id, participation_snippet: String(joined.participation_token).slice(0, 8) });
      }
      return joined.lobby;
    }

    if (await OfflineStore.isOfflineMode()) {
      return this.joinStudent(student, sessionId);
    }

    const json = await apiRequest<{
      success: boolean;
      message?: string;
      data?: {
        registration_id: number;
        participation_token: string;
        lobby: LobbySnapshot;
      };
    }>('/exam/join-passkey', {
      method: 'POST',
      auth: false,
      body: {
        code,
        passkey: normalizePasskey(passkey),
        gmail: student.email || undefined,
        device_id: deviceId,
      },
    });

    if (!json.data) throw new Error(json.message || 'Unable to join examination.');

    await appStorage.setItem(
      STORAGE_KEYS.participationToken,
      json.data.participation_token,
    );
    await appStorage.setItem(
      STORAGE_KEYS.studentProgress,
      JSON.stringify({
        registrationId: json.data.registration_id,
        applicantId: student.id,
        sessionId,
        participationToken: json.data.participation_token,
      }),
    );
    if (__DEV__) {
      console.debug('[LobbyRepository.joinWithPasskey] server joined', { registration_id: json.data.registration_id, participation_snippet: String(json.data.participation_token).slice(0, 8) });
    }

    return json.data.lobby;
  },

  async joinStudent(student: StudentRecord, sessionId: string): Promise<LobbySnapshot> {
    const code = (await getStoredCode()) || '';
    if (!code) throw new Error('Missing examination code. Scan QR again.');

    if (await OfflineStore.isOfflineMode()) {
      const token = `offline-${student.id}-${Date.now()}`;
      const scheduleId =
        (await appStorage.getItem(STORAGE_KEYS.offlineScheduleId)) ||
        String(sessionId).replace(/^offline-/, '');
      await appStorage.setItem(STORAGE_KEYS.participationToken, token);
      await appStorage.setItem(
        STORAGE_KEYS.studentProgress,
        JSON.stringify({
          registrationId: student.registration_id,
          applicantId: student.id,
          applicantCode: student.studentId,
          sessionId,
          scheduleId,
          participationToken: token,
          offline: true,
        }),
      );
      const lobby = await this.getLobby(sessionId);
      if (!lobby) throw new Error('Offline lobby unavailable. Download the exam pack first.');
      const now = new Date().toISOString();
      const students: LobbyStudent[] = lobby.students.map((s) =>
        s.studentId === student.studentId || s.id === String(student.registration_id)
          ? {
              ...s,
              status: 'waiting' as const,
              approvalStatus: 'pending' as const,
              attendanceStatus: 'pending' as const,
              lastActivityAt: now,
            }
          : s,
      );
      return {
        ...lobby,
        connectedCount: 1,
        waitingCount: Math.max(0, students.filter((s) => s.status === 'waiting').length),
        takingCount: students.filter((s) => s.status === 'taking_exam').length,
        students,
      };
    }

    throw new Error('Examination passkey verification is required before joining online.');
  },

  async startExamination(sessionId: string, roomId?: string): Promise<LobbySnapshot> {
    const current = await this.ensureLobby(sessionId, undefined, roomId);

    // Peer mode: flipping local state releases the questions to every joined phone.
    if (await PeerExamServer.snapshot()) {
      console.log('[PROCTOR] Examination Started');
      return PeerExamServer.startExam();
    }

    if (await OfflineStore.isOfflineMode()) {
      if (!PeerExamServer.isSupported()) {
        throw new Error(
          'This build cannot host student phones. Install a development build (EAS) — Expo Go and the web preview cannot run peer mode.',
        );
      }
      const sid = String(sessionId).replace(/^offline-/, '');
      const examCode = current.examinationCode;
      if (!examCode) {
        throw new Error('Open the room lobby first to generate an examination code.');
      }
      await PeerExamServer.start({ scheduleId: sid, roomId: roomId ?? null, examCode });
      return PeerExamServer.startExam();
    }

    const examSessionId = current?.session?.examSessionId;
    if (!examSessionId) throw new Error('Examination session not found.');

    const json = await apiRequest<LobbyResponse>(
      `/proctor/sessions/${examSessionId}/start`,
      { method: 'POST' },
    );
    if (!json.data) throw new Error(json.message || 'Unable to start examination.');
    return json.data;
  },

  async closeLobby(sessionId: string, roomId?: string): Promise<void> {
    const sid = String(sessionId).replace(/^offline-/, '');

    // 1. Peer server closure (local hosting)
    const peer = await PeerExamServer.snapshot();
    if (peer && peerMatchesRequest(peer, sessionId, roomId)) {
      if (peer.status === 'in_progress') {
        await PeerExamServer.endExam();
      }
      await PeerExamServer.closeLobby();
      await OfflineStore.setOfflineMode(true);
      await setStoredCode(null);
      return;
    }

    // 2. Central server closure (online)
    let examSessionId: number | null = null;
    let lobbyStatus: string | null = null;

    if (!(await OfflineStore.isOfflineMode())) {
      try {
        const qs = roomId ? `?examination_room_id=${encodeURIComponent(roomId)}` : '';
        const bySchedule = await apiRequest<LobbyResponse>(`/proctor/schedules/${sessionId}/lobby${qs}`);
        const lobby = bySchedule?.data;
        lobbyStatus = lobby?.status ?? null;
        examSessionId = lobby?.session?.examSessionId ?? null;
      } catch (err) {
        if (err instanceof Error && err.message.includes('End Examination')) {
          throw err;
        }
        // If the server is unreachable or lobby not found on server, continue to clear local flags.
      }
    }

    try {
      if (examSessionId && lobbyStatus === 'in_progress') {
        await apiRequest(`/proctor/sessions/${examSessionId}/end`, { method: 'POST' });
        await apiRequest(`/proctor/sessions/${examSessionId}/close`, { method: 'POST' });
      } else if (examSessionId && lobbyStatus === 'lobby_open') {
        await apiRequest(`/proctor/sessions/${examSessionId}/close`, { method: 'POST' });
      } else if (!(await OfflineStore.isOfflineMode())) {
        const qs = roomId ? `?examination_room_id=${encodeURIComponent(roomId)}` : '';
        await apiRequest(`/proctor/schedules/${sessionId}/close${qs}`, { method: 'POST' });
      }
    } catch {
      // Best-effort for server closure; local clearing below is more critical for UI state.
    }

    if (roomId) {
      await OfflineStore.clearOpenedRoom(sid, roomId);
    }

    await setStoredCode(null);

    if (roomId) {
      await OfflineStore.clearOpenedRoom(sid, roomId);
    }

    await setStoredCode(null);
  },

  async endExamination(sessionId: string, roomId?: string): Promise<LobbySnapshot> {
    const peer = await PeerExamServer.snapshot();
    if (peer) {
      if (!peerMatchesRequest(peer, sessionId, roomId)) {
        throw new Error('A different local examination session is active.');
      }
      if (peer.status === 'lobby_open') {
        throw new Error('Examination has not started. Close the lobby instead.');
      }
      return peer.status === 'ended' ? peer : PeerExamServer.endExam();
    }

    let examSessionId: number | null = null;
    if (!(await OfflineStore.isOfflineMode())) {
      try {
        const qs = roomId
          ? `?examination_room_id=${encodeURIComponent(roomId)}`
          : '';
        const bySchedule = await apiRequest<LobbyResponse>(
          `/proctor/schedules/${sessionId}/lobby${qs}`,
        );
        const lobby = bySchedule?.data;
        if (lobby?.status === 'lobby_open') {
          throw new Error('Examination has not started. Close the lobby instead.');
        }
        examSessionId = lobby?.session?.examSessionId ?? null;
      } catch (err) {
        if (err instanceof Error && err.message.includes('Close the lobby')) {
          throw err;
        }
        examSessionId = null;
      }
    }

    if (examSessionId) {
      try {
        const json = await apiRequest<LobbyResponse>(
          `/proctor/sessions/${examSessionId}/end`,
          { method: 'POST' },
        );
        if (json.data) {
          if (roomId) {
            const code = json.data.examinationCode || 'ENDED';
            const pack = await OfflineStore.getPack();
            const sid = resolveNumericScheduleId(
              String(sessionId).replace(/^offline-/, ''),
              pack,
            );
            if (sid > 0) {
              const actorId = Number(pack?.authorization?.actor_id ?? 0) || undefined;
              await OfflineStore.setOpenedRoom(sid, roomId, code, 'ended', actorId);
            }
          }
          return json.data;
        }
      } catch {
        // Best-effort cloud end; the room can still be inspected locally.
      }
    }

    throw new Error('Examination session not found.');
  },

  async finishStudent(
    studentId: string,
    reason: string = 'submitted',
  ): Promise<void> {
    void studentId;
    void reason;
    // Submission endpoint already marks finished; keep as no-op compatibility.
  },

  async resumeStudent(studentId: string): Promise<LobbySnapshot | null> {
    void studentId;
    return null;
  },

  async terminateStudent(studentId: string, reason = 'Terminated by proctor'): Promise<LobbySnapshot | null> {
    return this.removeStudent(studentId, reason);
  },

  async removeStudent(studentId: string, reason = 'Removed by proctor'): Promise<LobbySnapshot | null> {
    const peer = await PeerExamServer.snapshot();
    if (peer) {
      return PeerExamServer.removeStudent(studentId, reason);
    }
    // studentId in lobby cards is registration id string.
    await apiRequest(`/proctor/registrations/${studentId}/remove`, {
      method: 'POST',
      body: { reason },
    });
    return null;
  },

  /**
   * Create a 6-digit device-transfer grant PIN for a student attempt on peer-hosted room.
   */
  async createTransferGrant(registrationId: string | number): Promise<{ pin: string; expiresAt: string } | null> {
    const peer = await PeerExamServer.snapshot();
    if (peer) {
      return PeerExamServer.createTransferGrant(registrationId);
    }
    return null;
  },

  async clearTransferPinLockout(): Promise<LobbySnapshot | null> {
    const peer = await PeerExamServer.snapshot();
    if (peer) {
      return PeerExamServer.clearTransferPinLockout();
    }
    return null;
  },

  async setStudentApproval(
    studentId: string,
    approvalStatus: 'approved' | 'declined',
  ): Promise<LobbySnapshot | null> {
    const peer = await PeerExamServer.snapshot();
    if (peer) {
      return PeerExamServer.setStudentApproval(studentId, approvalStatus);
    }
    const response = await apiRequest<{ data?: LobbySnapshot }>(`/proctor/registrations/${studentId}/approval`, {
      method: 'POST',
      body: { approval_status: approvalStatus },
    });
    return response.data ?? null;
  },

  async syncPendingCount(examSessionId?: string | number): Promise<{
    pending: number;
    configured: boolean;
  }> {
    if (PeerExamServer.info().running) {
      const pending = await OfflineStore.pendingResults();
      return { pending: pending.length, configured: true };
    }
    // For purely offline sessions, we check the local result outbox.
    if (!examSessionId || String(examSessionId).startsWith('offline-')) {
        const pending = await OfflineStore.pendingResults();
        return {
            pending: pending.length,
            configured: true // Local sync is always "configured"
        };
    }

    const q = examSessionId != null ? `?exam_session_id=${examSessionId}` : '';
    const json = await apiRequest<{
      success: boolean;
      data?: { pending: number; configured: boolean };
    }>(`/proctor/sync/pending${q}`);
    return {
      pending: json.data?.pending ?? 0,
      configured: Boolean(json.data?.configured),
    };
  },

  async syncToAdmin(examSessionId?: string | number): Promise<{
    synced: number;
    failed: number;
    message: string;
  }> {
    // Logic for purely offline results (Root Cause: Orphaned Offline Data)
    if (!examSessionId || String(examSessionId).startsWith('offline-')) {
        const { OfflineExamRepository } = await import('@/features/synchronization/services/offlineExamRepository');
        const res = await OfflineExamRepository.syncQueuedToCloud();
        return { synced: res.synced, failed: 0, message: res.message };
    }

    const json = await apiRequest<{
      success: boolean;
      message?: string;
      data?: { synced: number; failed: number; message?: string };
    }>('/proctor/sync/push', {
      method: 'POST',
      body: examSessionId != null ? { exam_session_id: Number(examSessionId) } : {},
    });
    if (!json || json.success === false) {
      console.error('[SYNC] Sync to cloud rejected:', json);
      throw new Error(json?.message || json?.data?.message || 'Sync failed on the Admin server.');
    }
    console.log('[SYNC] Sync to cloud successful.', json.data);
    return {
      synced: json.data?.synced ?? 0,
      failed: json.data?.failed ?? 0,
      message: json.message || json.data?.message || 'Sync complete.',
    };
  },

  /** Option B: while LAN server has internet, pull schedules/banks/students from central admin. */
  async pullFromAdmin(examDate?: string): Promise<{ message: string; counts: Record<string, number> }> {
    const json = await apiRequest<{
      success: boolean;
      message?: string;
      data?: { message?: string; counts?: Record<string, number> };
    }>('/proctor/sync/pull', {
      method: 'POST',
      body: examDate ? { exam_date: examDate } : {},
    });
    return {
      message: json.message || json.data?.message || 'Pull complete.',
      counts: json.data?.counts ?? {},
    };
  },

  /**
   * Violation tracking is disabled: mandatory screen pinning physically enforces security.
   * Kept as a no-op for backward compatibility.
   */
  async recordStudentViolation(
    _studentId: string,
    _type: string,
    _message?: string,
    _localCount = 0,
  ): Promise<{ violationCount: number; terminated: boolean }> {
    return { violationCount: 0, terminated: false };
  },

  async touchActivity(studentId: string): Promise<void> {
    void studentId;
  },

  async acknowledgeStart(phase: 'received' | 'entered'): Promise<void> {
    const token = await appStorage.getItem(STORAGE_KEYS.participationToken);
    if (!token || !(await PeerExamClient.isActive())) return;
    try {
      await PeerExamClient.request('/ack-start', {
        method: 'POST',
        body: { participation_token: token, phase },
        timeoutMs: 4000,
      });
    } catch (err) {
      console.warn('[STUDENT] Start ACK failed:', phase, err);
    }
  },

  async leavePeerLobby(): Promise<void> {
    try {
      if (!(await PeerExamClient.isActive())) return;
      const token = await appStorage.getItem(STORAGE_KEYS.participationToken);
      if (!token) return;
      await PeerExamClient.request('/leave', {
        method: 'POST',
        body: { participation_token: token },
        timeoutMs: 3000,
      });
    } catch (error) {
      // The server marks missed heartbeats disconnected if the explicit leave
      // signal cannot get through.
      console.warn('[STUDENT] Leave lobby signal failed:', error);
    }
  },

  async sendHeartbeat(): Promise<StudentHeartbeat> {
    // Peer LAN is the exam network. Never skip it because cloud is offline.
    if (await PeerExamClient.isActive()) {
      const token = await appStorage.getItem(STORAGE_KEYS.participationToken);
      if (!token) return { ok: false, message: 'Missing participation token.' };
      try {
        const { ExamPreloader } = await import('@/features/examinations/services/examPreloader');
        const readiness = ExamPreloader.getProgress();
        const hash = (await ExamPreloader.getPreloadedHash()) || '';
        const [deviceId, target] = await Promise.all([
          DeviceService.getDeviceId().catch(() => ''),
          PeerExamClient.getTarget(),
        ]);
        if (__DEV__) {
          console.info('[RECONNECT TRACE] student heartbeat request', {
            savedPeerHost: target?.host ?? null,
            savedPeerPort: target?.port ?? null,
            tokenPresent: Boolean(token),
            deviceIdPresent: Boolean(deviceId),
          });
        }
        const pulse = await PeerExamClient.request<{
          status?: string;
          authorityStatus?: string;
          violationCount?: number;
          violationLimit?: number;
          startSeq?: number;
          remainingSeconds?: number;
          emergencySuspended?: boolean;
          emergencySuspendedAt?: string | null;
          emergencyReason?: string | null;
          removed?: boolean;
          myStatus?: string;
          terminationReason?: string | null;
          submissionConfirmed?: boolean;
          submittedAt?: string | null;
          serverTime?: string;
          startedAt?: string;
          startAt?: string;
          endsAt?: string;
          durationMinutes?: number;
          approvalStatus?: 'pending' | 'approved' | 'declined';
        }>('/heartbeat', {
          method: 'POST',
          body: {
            participation_token: token,
            device_id: deviceId || undefined,
            download_percent: readiness.percent,
            hash_verified: readiness.hashVerified,
            module_ready: readiness.moduleReady,
            package_hash: hash,
          },
          timeoutMs: 3000,
        });
        if (pulse?.violationLimit != null) {
          await persistViolationLimit(pulse.violationLimit);
        }
        const isDeclined = pulse?.approvalStatus === 'declined' || pulse?.myStatus === 'declined';
        return {
          ok: !isDeclined,
          status: pulse?.status,
          roomStatus: pulse?.status,
          authorityStatus: pulse?.authorityStatus,
          startSeq: pulse?.startSeq,
          remainingSeconds: pulse?.remainingSeconds,
          emergencySuspended: pulse?.emergencySuspended,
          emergencySuspendedAt: pulse?.emergencySuspendedAt,
          emergencyReason: pulse?.emergencyReason,
          removed: pulse?.removed || isDeclined,
          transferred: (pulse as any)?.transferred || pulse?.myStatus === 'transferred',
          myStatus: isDeclined ? 'declined' : pulse?.myStatus,
          terminationReason: pulse?.terminationReason ?? null,
          submissionConfirmed: pulse?.submissionConfirmed,
          submittedAt: pulse?.submittedAt,
          serverTime: pulse?.serverTime,
          startedAt: pulse?.startedAt,
          startAt: pulse?.startAt,
          endsAt: pulse?.endsAt,
          durationMinutes: pulse?.durationMinutes,
          approvalStatus: pulse?.approvalStatus,
          violationCount: pulse?.violationCount,
          violationLimit: pulse?.violationLimit,
          isDeclined,
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : 'Lost the proctor phone.';
        const isTransferred =
          (e as any)?.code === 'DEVICE_TRANSFERRED' ||
          (e as any)?.error_code === 'DEVICE_TRANSFERRED' ||
          msg.includes('moved to another device');
        const isDeclined =
          (e as any)?.code === 'ADMISSION_DECLINED' ||
          (e as any)?.error_code === 'ADMISSION_DECLINED' ||
          msg.toLowerCase().includes('declined');
        const isRemoved =
          isTransferred ||
          isDeclined ||
          msg.toLowerCase().includes('removed') ||
          msg.toLowerCase().includes('terminated');
        const sessionNotFound =
          !isTransferred &&
          !isDeclined && (
            msg.toLowerCase().includes('no longer joined') ||
            msg.toLowerCase().includes('session not found') ||
            msg.toLowerCase().includes('no examination is open') ||
            msg.toLowerCase().includes('invalid participation token')
          );
        return {
          ok: false,
          removed: isRemoved,
          transferred: isTransferred,
          isDeclined,
          myStatus: isTransferred ? 'transferred' : isDeclined ? 'declined' : isRemoved ? 'terminated' : undefined,
          sessionNotFound,
          message: classifyPeerReconnectError(msg),
        };
      }
    }

    if (await OfflineStore.isOfflineMode()) {
      return { ok: true };
    }

    const token = await appStorage.getItem(STORAGE_KEYS.participationToken);
    if (!token) return { ok: false, message: 'Missing participation token.' };

    try {
      const pulse = await apiRequest<{
        success?: boolean;
        data?: {
          lobby_status?: string | null;
          approval_status?: 'pending' | 'approved' | 'declined';
          status?: string;
          last_heartbeat_at?: string | null;
          started_at?: string | null;
          server_time?: string;
          violation_count?: number;
          violation_limit?: number;
        };
      }>('/exam/heartbeat', {
        method: 'POST',
        auth: false,
        body: { participation_token: token },
      });
      const status = pulse.data?.status;
      if (pulse.data?.violation_limit != null) {
        await persistViolationLimit(pulse.data.violation_limit);
      }
      return {
        ok: true,
        status,
        roomStatus: status,
        approvalStatus: pulse.data?.approval_status,
        myStatus: pulse.data?.lobby_status ?? undefined,
        startAt: pulse.data?.started_at ?? undefined,
        startedAt: pulse.data?.started_at ?? undefined,
        serverTime: pulse.data?.server_time,
        violationCount: pulse.data?.violation_count,
        violationLimit: pulse.data?.violation_limit,
      };
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Heartbeat failed.';
      const isRemoved =
        msg.toLowerCase().includes('terminated') ||
        msg.toLowerCase().includes('removed');
      const lower = msg.toLowerCase();
      const sessionNotFound =
        lower.includes('invalid participation token') ||
        lower.includes('session not found') ||
        lower.includes('no longer joined') ||
        lower.includes('no examination is open');
      return {
        ok: false,
        removed: isRemoved,
        myStatus: isRemoved ? 'terminated' : undefined,
        sessionNotFound,
        message: classifyPeerReconnectError(msg),
      };
    }
  },

  /**
   * Rejoin a peer-hosted attempt after a LAN route or socket drop. The saved
   * passkey is used only as the existing attempt credential; the student is
   * never asked to type it again, and the server returns the same token for
   * the same device.
   */
  async rejoinPeerStudent(): Promise<PeerRejoinResult> {
    if (!(await PeerExamClient.isActive())) {
      return { ok: false, message: 'Peer examination is not active.' };
    }

    const token = await appStorage.getItem(STORAGE_KEYS.participationToken);
    const code = await getStoredCode();
    const rawPasskey = (await appStorage.getItem('tcc.student.exam.passkey')) || '';
    const isPin = /^\d{6}$/.test(rawPasskey.trim());
    if (isPin) {
      await appStorage.deleteItem('tcc.student.exam.passkey');
      const { useStudentStore } = await import('@/features/applicants/stores/studentStore');
      useStudentStore.getState().setExamPasskey(null);
    }
    const passkey = isPin ? '' : rawPasskey;
    if (!token || !code) {
      return { ok: false, message: 'Saved examination participation is incomplete.' };
    }

    const deviceId = await DeviceService.getDeviceId().catch(() => '');
    let savedProgress: Record<string, any> = {};
    try {
      const raw = await appStorage.getItem(STORAGE_KEYS.studentProgress);
      if (raw) savedProgress = JSON.parse(raw) as Record<string, any>;
    } catch {
      savedProgress = {};
    }

    try {
      const { ExamPreloader } = await import('@/features/examinations/services/examPreloader');
      const readiness = ExamPreloader.getProgress();
      const hash = (await ExamPreloader.getPreloadedHash()) || '';
      const joined = await PeerExamClient.requestWithRetry<{
        registration_id?: number;
        participation_token?: string;
        lobby?: LobbySnapshot;
      }>('/join', {
        method: 'POST',
        body: {
          code,
          passkey: passkey ? normalizePasskey(passkey) : undefined,
          gmail: savedProgress.student?.email || undefined,
          student_pack_hash: hash,
          package_hash: hash,
          is_ready: Boolean(readiness.moduleReady && readiness.hashVerified && readiness.percent >= 100),
          download_percent: readiness.percent,
          hash_verified: readiness.hashVerified,
          module_ready: readiness.moduleReady,
          participation_token: token,
          device_id: deviceId,
        },
        timeoutMs: 3000,
      });

      if (joined.participation_token) {
        await appStorage.setItem(STORAGE_KEYS.participationToken, joined.participation_token);
        await appStorage.setItem(
          STORAGE_KEYS.studentProgress,
          JSON.stringify({
            ...savedProgress,
            registrationId: joined.registration_id ?? savedProgress.registrationId,
            participationToken: joined.participation_token,
            peer: true,
          }),
        );
      }

      const pulse = await this.sendHeartbeat();
      if (pulse.transferred || pulse.myStatus === 'transferred') {
        return { ok: false, pulse, terminal: 'transferred', message: 'This examination was moved to another device.' };
      }
      if (pulse.isDeclined || pulse.approvalStatus === 'declined' || pulse.myStatus === 'declined') {
        return { ok: false, pulse, terminal: 'declined', message: 'Admission declined by proctor.' };
      }
      const isPolicyViolationTermination =
        pulse.myStatus === 'terminated' &&
        (pulse.terminationReason === 'policy_violation' ||
          (Number.isInteger(pulse.violationCount) &&
            shouldAutoSubmitForViolation(pulse.violationCount as number, pulse.violationLimit)));
      if ((pulse.removed || pulse.myStatus === 'terminated') && !isPolicyViolationTermination) {
        return { ok: false, pulse, terminal: 'removed', message: 'Removed by proctor' };
      }
      if (pulse.sessionNotFound) {
        return { ok: false, pulse, terminal: 'ended', message: 'Session ended' };
      }
      return pulse.ok
        ? { ok: true, pulse }
        : { ok: false, pulse, message: pulse.message || 'Cannot reach the proctor' };
    } catch (error) {
      const isTransferred =
        (error as any)?.code === 'DEVICE_TRANSFERRED' ||
        (error as any)?.error_code === 'DEVICE_TRANSFERRED' ||
        (error instanceof Error && error.message.includes('moved to another device'));
      const isDeclined =
        (error as any)?.code === 'ADMISSION_DECLINED' ||
        (error as any)?.error_code === 'ADMISSION_DECLINED' ||
        (error instanceof Error && error.message.toLowerCase().includes('declined'));
      const message = isTransferred
        ? 'This examination was moved to another device.'
        : isDeclined
          ? 'Admission declined by proctor.'
          : classifyPeerReconnectError(
              error instanceof Error ? error.message : 'Reconnect failed.',
            );
      return {
        ok: false,
        terminal: isTransferred
          ? 'transferred'
          : isDeclined
            ? 'declined'
            : message === 'Removed by proctor'
              ? 'removed'
              : message === 'Session ended'
                ? 'ended'
                : undefined,
        message,
      };
    }
  },

  async reportWifiDisconnect(
    reason: 'wifi_lost' | 'wrong_network' | 'proctor_network_change' = 'wifi_lost',
    sessionId: string | null = null,
  ): Promise<void> {
    const token = await appStorage.getItem(STORAGE_KEYS.participationToken);
    if (!token) return;
    const { recordStudentDisconnect, syncStudentDisconnects } = await import(
      '@/features/monitoring/services/studentDisconnectAudit'
    );
    await recordStudentDisconnect(reason, token, sessionId);
    await syncStudentDisconnects();
  },

  async reconnectWithCode(code: string): Promise<{ ok: boolean; message?: string }> {
    const token = await appStorage.getItem(STORAGE_KEYS.participationToken);
    if (!token) return { ok: false, message: 'Missing participation token.' };

    // A proctor phone is the authoritative offline exam server. It must win
    // over the generic offline-pack branch so a LAN reconnect PIN works with
    // no internet connection.
    if (await PeerExamClient.isActive()) {
        try {
            await PeerExamClient.request('/reconnect', {
                method: 'POST',
                body: { participation_token: token, reconnect_code: code },
            });
            return { ok: true };
        } catch (e) {
            return {
              ok: false,
              message: classifyPeerReconnectError(e instanceof Error ? e.message : 'Reconnect failed.'),
            };
        }
    }

    if (await OfflineStore.isOfflineMode()) {
      return { ok: false, message: 'Reconnect requires the campus exam server.' };
    }

    try {
      await apiRequest('/exam/reconnect', {
        method: 'POST',
        auth: false,
        body: {
          participation_token: token,
          reconnect_code: code,
        },
      });
      return { ok: true };
    } catch (e) {
      return {
        ok: false,
        message: classifyPeerReconnectError(e instanceof Error ? e.message : 'Reconnect failed.'),
      };
    }
  },

  async allowStudentReconnect(
    registrationId: string,
  ): Promise<{ reconnectCode: string; expiresAt: string; studentName?: string }> {
    const hosted = await PeerExamServer.snapshot();
    if (hosted) {
        const res = await PeerExamServer.allowReconnect(registrationId);
        if (res) return res;
    }

    const json = await apiRequest<{
      success: boolean;
      message?: string;
      data?: {
        reconnect_code: string;
        expires_at: string;
        student_name?: string;
      };
    }>(`/proctor/registrations/${registrationId}/allow-reconnect`, {
      method: 'POST',
    });
    if (!json.data?.reconnect_code) {
      throw new Error(json.message || 'Unable to issue reconnect code.');
    }
    return {
      reconnectCode: json.data.reconnect_code,
      expiresAt: json.data.expires_at,
      studentName: json.data.student_name,
    };
  },

  /**
   * Record the student's acceptance of the Terms & Agreement screen server-side.
   * Fire-and-forget — the local agreedAt in studentStore is the source of truth.
   * Network failure is silently swallowed.
   */
  async recordAgreement(): Promise<void> {
    try {
      const { appStorage } = await import('@/shared/services/storage');
      const token = await appStorage.getItem(STORAGE_KEYS.participationToken);
      if (!token) return;

      const isPeer = await PeerExamClient.isActive();
      if (isPeer) {
        // On LAN session: the local proctor server does not handle /agree — skip.
        return;
      }

      await apiRequest('/exam/agree', {
        method: 'POST',
        body: { participation_token: token },
      });
    } catch {
      // Non-critical — local record is sufficient.
    }
  },

  /**
   * Open a per-proctor unique session on the cloud backend.
   */
  async openCloudSession(params: {
    proctorId: number | string;
    localIp: string;
    localPort?: number;
    scheduleId?: number | string;
    roomId?: number | string;
  }): Promise<CloudExamSession> {
    const { getCloudApiBaseUrl, getApiBaseUrl } = await import('@/shared/services/api');
    const base = getCloudApiBaseUrl() || getApiBaseUrl();
    const json = await apiRequest<CloudExamSession>('/sessions/open', {
      method: 'POST',
      baseUrl: base,
      body: {
        proctor_id: Number(params.proctorId),
        local_ip: params.localIp,
        local_port: params.localPort || 9777,
        schedule_id: params.scheduleId ? Number(params.scheduleId) : undefined,
        room_id: params.roomId ? Number(params.roomId) : undefined,
      },
    });

    if (!json.success) {
      throw new Error('Failed to open cloud session.');
    }

    // Store cloud session details locally
    await appStorage.setItem(STORAGE_KEYS.activeCloudSessionId, String(json.session_id));
    await appStorage.setItem(STORAGE_KEYS.activeCloudSessionCode, json.session_code);
    await appStorage.setItem(STORAGE_KEYS.activeCloudQrToken, json.qr_token);

    return json as CloudExamSession;
  },

  /**
   * Start a cloud exam session when proctor launches the exam.
   */
  async startCloudSession(sessionId?: number | string): Promise<boolean> {
    try {
      const id = sessionId || (await appStorage.getItem(STORAGE_KEYS.activeCloudSessionId));
      if (!id) return false;
      const { getCloudApiBaseUrl, getApiBaseUrl } = await import('@/shared/services/api');
      const base = getCloudApiBaseUrl() || getApiBaseUrl();
      await apiRequest(`/sessions/${id}/start`, {
        method: 'POST',
        baseUrl: base,
      });
      return true;
    } catch {
      return false;
    }
  },

  /**
   * Close a cloud exam session when room is closed or exam ends.
   */
  async closeCloudSession(sessionId?: number | string): Promise<boolean> {
    try {
      const id = sessionId || (await appStorage.getItem(STORAGE_KEYS.activeCloudSessionId));
      if (!id) return false;
      const { getCloudApiBaseUrl, getApiBaseUrl } = await import('@/shared/services/api');
      const base = getCloudApiBaseUrl() || getApiBaseUrl();
      await apiRequest(`/sessions/${id}/close`, {
        method: 'POST',
        baseUrl: base,
      });
      await appStorage.deleteItem(STORAGE_KEYS.activeCloudSessionId);
      await appStorage.deleteItem(STORAGE_KEYS.activeCloudSessionCode);
      await appStorage.deleteItem(STORAGE_KEYS.activeCloudQrToken);
      return true;
    } catch {
      return false;
    }
  },

  /**
   * Resolve a session code or QR token via the cloud backend before connecting over LAN.
   * Throws ApiError with 404 for expired/invalid codes and 409 for duplicate device joins.
   */
  async resolveSession(params: {
    code?: string;
    token?: string;
    studentId?: string;
    deviceId?: string;
  }): Promise<CloudResolveResult> {
    const { getCloudApiBaseUrl, getApiBaseUrl } = await import('@/shared/services/api');
    const base = getCloudApiBaseUrl() || getApiBaseUrl();
    const qs = new URLSearchParams();
    if (params.code) qs.append('code', params.code.trim().toUpperCase());
    if (params.token) qs.append('token', params.token.trim());
    if (params.studentId) qs.append('student_id', params.studentId.trim());
    if (params.deviceId) qs.append('device_id', params.deviceId.trim());

    let json: CloudResolveResult;
    try {
      json = await apiRequest<CloudResolveResult>(`/sessions/resolve?${qs.toString()}`, {
        auth: false,
        baseUrl: base,
      });
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        const payload = error.payload as { message?: string } | undefined;
        throw new ApiError(
          payload?.message || 'This student account has already joined this examination session on another device.',
          409,
          error.payload,
        );
      }
      throw error;
    }

    if (!json?.success) {
      throw new ApiError(
        json?.message || 'This code is no longer valid, ask your proctor for a new one.',
        0,
        json,
      );
    }

    return json as CloudResolveResult;
  },

  lobbyKey: lobbyQueryKey,
};
