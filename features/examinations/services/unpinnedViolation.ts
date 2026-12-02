import { shouldAutoSubmitForViolation } from '@/shared/utils/violationLimit';

export type PinMonitorState = {
  armed: boolean;
  wasPinned: boolean;
};

export type PinObservation = {
  active: boolean;
  isEndingExam: boolean;
  isPinned: boolean;
  warningOpen?: boolean;
};

export function initialPinMonitorState(pinConfirmed = false): PinMonitorState {
  return { armed: pinConfirmed, wasPinned: pinConfirmed };
}

/**
 * Arms only after a confirmed pin and reports one event for each pinned to
 * unpinned edge. A warning or an ending exam pauses transition processing.
 */
export function observePinState(
  state: PinMonitorState,
  observation: PinObservation,
): { state: PinMonitorState; unpinned: boolean } {
  if (!observation.active || observation.isEndingExam) {
    return { state: initialPinMonitorState(), unpinned: false };
  }

  if (observation.warningOpen) {
    return { state, unpinned: false };
  }

  if (!state.armed) {
    return observation.isPinned
      ? { state: initialPinMonitorState(true), unpinned: false }
      : { state, unpinned: false };
  }

  if (observation.isPinned) {
    return { state: initialPinMonitorState(true), unpinned: false };
  }

  if (state.wasPinned) {
    return { state: { armed: true, wasPinned: false }, unpinned: true };
  }

  return { state, unpinned: false };
}

export function dispatchViolationLimitAction(
  count: number,
  limit: unknown,
  actions: { showWarning: () => void; forceSubmit: () => void },
): 'warning' | 'force_submit' {
  if (shouldAutoSubmitForViolation(count, limit)) {
    actions.forceSubmit();
    return 'force_submit';
  }

  actions.showWarning();
  return 'warning';
}

export type ExitAttemptGuardInput = {
  enabled: boolean;
  isEndingExam: boolean;
  armed: boolean;
  active: boolean;
  exitInFlight: boolean;
  maxViolationsHandled: boolean;
  warningActive: boolean;
  now: number;
  suppressUntil: number;
  lastExitRecordedAt: number;
  dedupeMs: number;
};

/**
 * Allows at most one EXIT_EXAMINATION recording per exit gesture and skips
 * counting when the warning overlay is active or max violations is handled.
 */
export function canRecordExitAttempt(input: ExitAttemptGuardInput): boolean {
  if (
    !input.enabled ||
    input.isEndingExam ||
    !input.armed ||
    !input.active ||
    input.exitInFlight ||
    input.maxViolationsHandled ||
    input.warningActive
  ) {
    return false;
  }

  if (input.now < input.suppressUntil) return false;
  if (input.now - input.lastExitRecordedAt < input.dedupeMs) return false;
  return true;
}
