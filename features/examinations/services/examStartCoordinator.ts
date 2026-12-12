import type { AuthorityStatus } from '@/features/examinations/services/examAuthority';

export type StartPulse = {
  roomStatus: string;
  authorityStatus?: string;
  startSeq?: number;
  startedAt?: string;
  startAt?: string;
  serverTime?: string;
};

export function parseStartPulse(raw: unknown): StartPulse | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as Record<string, unknown>;
  const authority = data.authorityStatus != null ? String(data.authorityStatus) : undefined;
  let roomStatus = String(data.roomStatus ?? data.status ?? '').trim();
  if (!roomStatus && authority === 'ACTIVE') roomStatus = 'in_progress';
  if (!roomStatus && authority === 'ENDED') roomStatus = 'ended';
  if (!roomStatus) return null;
  return {
    roomStatus,
    authorityStatus: authority,
    startSeq: data.startSeq != null ? Number(data.startSeq) : undefined,
    ...(data.startedAt != null ? { startedAt: String(data.startedAt) } : {}),
    ...(data.startAt != null ? { startAt: String(data.startAt) } : {}),
    ...(data.serverTime != null ? { serverTime: String(data.serverTime) } : {}),
  };
}

export function hasProctorEndedExam(
  pulse: {
    roomStatus?: string | null;
    status?: string | null;
    authorityStatus?: string | null;
  } | null,
  lifecycleEnded = false,
): boolean {
  if (lifecycleEnded) return true;
  const roomStatus = String(pulse?.roomStatus ?? pulse?.status ?? '').trim().toLowerCase();
  return (
    roomStatus === 'ended' ||
    roomStatus === 'idle' ||
    String(pulse?.authorityStatus ?? '').trim().toUpperCase() === 'ENDED'
  );
}

export function resolveStartSignal(
  pulse: StartPulse | null,
): { startAt: string; serverTime?: string } | null {
  if (!pulse) return null;
  const roomStatus = pulse.roomStatus.toLowerCase();
  if (
    roomStatus === 'ended' ||
    (roomStatus !== 'in_progress' && pulse.authorityStatus?.toUpperCase() !== 'ACTIVE')
  ) {
    return null;
  }
  const startAt = [pulse.startAt, pulse.startedAt].find(
    (value): value is string => Boolean(value && Number.isFinite(Date.parse(value))),
  );
  if (!startAt) return null;
  const serverTime =
    pulse.serverTime && Number.isFinite(Date.parse(pulse.serverTime))
      ? pulse.serverTime
      : undefined;
  return { startAt, ...(serverTime ? { serverTime } : {}) };
}

export function shouldNavigateToExam(input: {
  authority: AuthorityStatus;
  moduleReady: boolean;
  hashVerified: boolean;
  percent: number;
  alreadyEntered: boolean;
  connected?: boolean;
  startAt?: string | null;
  clockOffsetMs?: number;
  clockOffsetReady?: boolean;
  now?: number;
}): boolean {
  if (input.alreadyEntered) return false;
  if (input.authority === 'ENDED') return false;
  if (input.authority !== 'ACTIVE') return false;
  if (input.connected === false) return false;
  if (input.startAt && !input.clockOffsetReady) return false;
  if (input.startAt && Date.parse(input.startAt) > (input.now ?? Date.now()) + (input.clockOffsetMs ?? 0)) return false;
  return input.moduleReady && input.hashVerified && input.percent >= 100;
}

export function resolveRouteUuid(event: { uuid?: string; routeUuid?: string }): string {
  if (event.routeUuid) return event.routeUuid;
  const uuid = String(event.uuid ?? '');
  const sep = uuid.indexOf(':');
  return sep === -1 ? uuid : uuid.slice(0, sep);
}

export function simulateStartPropagation(input: {
  serverStatus: 'lobby_open' | 'in_progress' | 'ended';
  moduleReady: boolean;
  students: number;
}): { navigated: number; authority: AuthorityStatus } {
  const authority =
    input.serverStatus === 'in_progress'
      ? 'ACTIVE'
      : input.serverStatus === 'ended'
        ? 'ENDED'
        : 'WAITING';
  let navigated = 0;
  for (let i = 0; i < input.students; i += 1) {
    if (
      shouldNavigateToExam({
        authority,
        moduleReady: input.moduleReady,
        hashVerified: input.moduleReady,
        percent: input.moduleReady ? 100 : 0,
        alreadyEntered: false,
      })
    ) {
      navigated += 1;
    }
  }
  return { navigated, authority };
}

export const START_COUNTDOWN_SECONDS = 10;
export const EXAM_START_COUNTDOWN_SECONDS = START_COUNTDOWN_SECONDS;
export const STUDENT_MONITOR_INTERVAL_MS = 2000;
export const MAX_SUPPORTED_STUDENTS = 60;

export function resolveStartCountdownDisplay(input: {
  startAt: string | null;
  clockOffsetMs: number;
  clockOffsetReady: boolean;
  now: number;
  pathname: string;
  isPracticeMode: boolean;
  handoffPending: boolean;
  hasHandoffError: boolean;
}): {
  inPractice: boolean;
  alreadyOnExam: boolean;
  remainingMs: number | null;
  countingDown: boolean;
  shouldHandoff: boolean;
  showCountdownOverlay: boolean;
  visible: boolean;
  count: number;
} {
  const normalizedPath = (input.pathname || '').trim();
  const isPracticeRoute =
    normalizedPath === '/practice' || normalizedPath.startsWith('/practice/');
  const isExplicitNonPracticeRoute = normalizedPath.length > 0 && !isPracticeRoute;
  const inPractice = isPracticeRoute || (Boolean(input.isPracticeMode) && !isExplicitNonPracticeRoute);
  const alreadyOnExam = !inPractice && normalizedPath.includes('/exam');
  const remainingMs =
    input.startAt && input.clockOffsetReady
      ? Date.parse(input.startAt) - (input.now + input.clockOffsetMs)
      : null;
  const countingDown = Boolean(input.startAt && remainingMs !== null && remainingMs > 0);
  const shouldHandoff = Boolean(
    input.startAt &&
      input.clockOffsetReady &&
      remainingMs !== null &&
      remainingMs <= 0 &&
      !alreadyOnExam,
  );
  const showCountdownOverlay = Boolean(countingDown && !alreadyOnExam);
  const visible = Boolean(
    (showCountdownOverlay || input.handoffPending || input.hasHandoffError) &&
      !alreadyOnExam,
  );
  const count =
    remainingMs === null
      ? START_COUNTDOWN_SECONDS
      : Math.min(START_COUNTDOWN_SECONDS, Math.max(1, Math.ceil(remainingMs / 1000)));

  return {
    inPractice,
    alreadyOnExam,
    remainingMs,
    countingDown,
    shouldHandoff,
    showCountdownOverlay,
    visible,
    count,
  };
}
