import { clampViolationLimit } from '@/shared/utils/violationLimit';

export type ReconnectViolationNoticeState = {
  shownForCurrentReconnect: boolean;
};

export function initialReconnectNoticeState(): ReconnectViolationNoticeState {
  return { shownForCurrentReconnect: false };
}

/** Reset the shown flag when the student loses connection so the next reconnect notifies again. */
export function markReconnectNoticeDisconnected(): ReconnectViolationNoticeState {
  return { shownForCurrentReconnect: false };
}

/**
 * Periodic heartbeats sync counts silently and must never show or consume the
 * reconnect notice.
 */
export function applyHeartbeatViolationPulse(
  state: ReconnectViolationNoticeState,
): { state: ReconnectViolationNoticeState; shouldShow: false } {
  return { state, shouldShow: false };
}

export function applyReconnectViolationPulse(
  state: ReconnectViolationNoticeState,
  input: {
    violationCount: number;
    maxViolations: unknown;
    isEndingExam?: boolean;
  },
): { state: ReconnectViolationNoticeState; shouldShow: boolean; message: string | null } {
  if (input.isEndingExam || input.violationCount <= 0 || state.shownForCurrentReconnect) {
    return { state, shouldShow: false, message: null };
  }

  const limit = clampViolationLimit(input.maxViolations);
  return {
    state: { shownForCurrentReconnect: true },
    shouldShow: true,
    message: `You have ${input.violationCount} of ${limit} violations.`,
  };
}
