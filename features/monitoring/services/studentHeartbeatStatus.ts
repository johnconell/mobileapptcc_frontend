import type { LobbyStudentStatus } from '@/shared/types';

export const STUDENT_HEARTBEAT_TIMEOUT_MS = 20_000;

export function resolveHeartbeatMonitoringStatus(
  status: LobbyStudentStatus,
  lastActivityAt: string | null | undefined,
  now = Date.now(),
): LobbyStudentStatus {
  if (
    status === 'disconnected' ||
    status === 'declined' ||
    status === 'finished' ||
    status === 'terminated' ||
    status === 'not_arrived'
  ) {
    return status;
  }

  const lastHeartbeat = lastActivityAt ? Date.parse(lastActivityAt) : Number.NaN;
  if (!Number.isFinite(lastHeartbeat) || now - lastHeartbeat > STUDENT_HEARTBEAT_TIMEOUT_MS) {
    return 'disconnected';
  }
  return status;
}
