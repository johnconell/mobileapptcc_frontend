import { isLocallyValidProctorSession } from '@/features/authentication/services/proctorSessionBootstrap';
import { OfflineStore } from '@/features/synchronization/services/offlineStore';
import type { ProctorProfile } from '@/shared/types';

export type ProctorRestoreResult =
  | { route: '/' | '/(proctor)/(tabs)/examination'; recoveryMessage?: string }
  | { route: string; recoveryMessage?: string };

export type ProctorDestinationIntent = 'restore' | 'leave';
export const PROCTOR_DESTINATION_TIMEOUT_MS = 4_000;

type RestorableLobbySnapshot = Parameters<typeof restoredScheduleRouteId>[0] & {
  status?: string | null;
  roomId?: string | number | null;
  examinationCode?: string | null;
  schedule?: { id?: string | number | null } | null;
  session?: {
    scheduleId?: string | number | null;
    id?: string | number | null;
    examSessionId?: string | number | null;
  } | null;
};

export type PersistedPeerRoomSession = {
  scheduleId: number;
  roomId: number | null;
  examCode: string;
  status: 'lobby_open' | 'in_progress' | 'ended';
};

type PersistedOpenedRoom = {
  code: string;
  status: 'lobby_open' | 'in_progress' | 'ended';
};

/** Route the lobby by schedule identity, never by its composite local session id. */
export function restoredScheduleRouteId(snapshot: {
  schedule?: { id?: string | number | null } | null;
  session?: { scheduleId?: string | number | null; id?: string | number | null } | null;
}): string {
  const scheduleId = snapshot.schedule?.id ?? snapshot.session?.scheduleId;
  if (scheduleId != null && String(scheduleId).trim()) return String(scheduleId).replace(/^offline-/, '');
  const localSessionId = String(snapshot.session?.id ?? '').replace(/^offline-/, '');
  return localSessionId.match(/^\d+/)?.[0] ?? '';
}

export function getPersistedOpenLobbySnapshot(
  peerSession: PersistedPeerRoomSession | null,
  openedRooms: Record<string, PersistedOpenedRoom>,
): RestorableLobbySnapshot | null {
  if (
    !peerSession ||
    (peerSession.status !== 'lobby_open' && peerSession.status !== 'in_progress') ||
    !Number.isInteger(peerSession.scheduleId) ||
    peerSession.scheduleId <= 0 ||
    !Number.isInteger(peerSession.roomId) ||
    Number(peerSession.roomId) <= 0
  ) {
    return null;
  }

  const room = openedRooms[`${peerSession.scheduleId}:${peerSession.roomId}`];
  if (!room || (room.status !== 'lobby_open' && room.status !== 'in_progress')) {
    return null;
  }

  return {
    status: peerSession.status,
    roomId: peerSession.roomId,
    examinationCode: peerSession.examCode,
    schedule: { id: peerSession.scheduleId },
    session: { scheduleId: peerSession.scheduleId, id: String(peerSession.scheduleId) },
  };
}

export function getProctorDestinationForState(
  profile: ProctorProfile | null | undefined,
  snapshot: RestorableLobbySnapshot | null,
  intent: ProctorDestinationIntent = 'restore',
): ProctorRestoreResult {
  if (!isLocallyValidProctorSession(profile)) return { route: '/' };
  const lobbyIsOpen = snapshot?.status === 'lobby_open' || snapshot?.status === 'in_progress';
  if (intent === 'leave' || !lobbyIsOpen || !snapshot) {
    return { route: '/(proctor)/(tabs)/examination' };
  }

  const sessionId = restoredScheduleRouteId(snapshot);
  if (!sessionId) {
    return {
      route: '/(proctor)/(tabs)/examination',
      recoveryMessage:
        'Your previous examination room was found, but its saved session details are incomplete. Open the Examination tab to recover the room.',
    };
  }

  const params = new URLSearchParams({
    sessionId,
    scheduleId: String(snapshot.schedule?.id || snapshot.session?.scheduleId || ''),
  });
  if (snapshot.roomId != null) params.set('roomId', String(snapshot.roomId));
  if (snapshot.session?.examSessionId != null) {
    params.set('examSessionId', String(snapshot.session.examSessionId));
  }

  return {
    route: `/(proctor)/lobby?${params.toString()}`,
  };
}

export function withProctorDestinationTimeout(
  profile: ProctorProfile | null | undefined,
  resolution: Promise<ProctorRestoreResult>,
  timeoutMs = PROCTOR_DESTINATION_TIMEOUT_MS,
): Promise<ProctorRestoreResult> {
  if (!isLocallyValidProctorSession(profile)) {
    return Promise.resolve({ route: '/' });
  }

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const safeDestination: ProctorRestoreResult = {
    route: '/(proctor)/(tabs)/examination',
    recoveryMessage:
      'Room recovery is taking longer than expected. You can retry from the open room on Examination Schedules.',
  };
  const timeout = new Promise<ProctorRestoreResult>((resolve) => {
    timeoutHandle = setTimeout(() => {
      console.warn('[PROCTOR ROUTING] Room-state lookup timed out; opening Examination Schedules.');
      resolve(safeDestination);
    }, timeoutMs);
  });

  return Promise.race([resolution, timeout]).finally(() => {
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
  });
}

/**
 * Resolve the route from the persisted room session and open-room flag only.
 * The lobby screen restores the LAN listener after navigation.
 */
export async function resolveProctorDestination(
  profile: ProctorProfile | null | undefined,
  intent: ProctorDestinationIntent = 'restore',
): Promise<ProctorRestoreResult> {
  const immediateDestination = getProctorDestinationForState(profile, null, intent);
  if (!isLocallyValidProctorSession(profile) || intent === 'leave') {
    return immediateDestination;
  }

  const persistedDestination = Promise.all([
    OfflineStore.getPeerSession<PersistedPeerRoomSession>(),
    OfflineStore.getOpenedRooms(),
  ])
    .then(([peerSession, openedRooms]) =>
      getProctorDestinationForState(
        profile,
        getPersistedOpenLobbySnapshot(peerSession, openedRooms),
      ),
    )
    .catch((error) => {
      console.error('[PROCTOR ROUTING] Persisted room-state read failed:', {
        errorName: error instanceof Error ? error.name : 'StorageError',
      });
      return {
        route: '/(proctor)/(tabs)/examination',
        recoveryMessage:
          'The saved room could not be checked. Your room data was not cleared; retry recovery from Examination Schedules.',
      };
    });

  return withProctorDestinationTimeout(profile, persistedDestination);
}
