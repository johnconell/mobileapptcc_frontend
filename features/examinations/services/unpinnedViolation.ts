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

/** Suppression comes only from an app-owned unpin reason or a brief app re-pin grace. */
export function shouldSuppressUnpin(
  hasExpectedAppUnpinReason: boolean,
  now: number,
  appRepinGraceUntil: number,
): boolean {
  return hasExpectedAppUnpinReason || now < appRepinGraceUntil;
}

/**
 * When the phone's OS auto-unpins Screen Pinning upon power-button lock/unlock,
 * keep the exam blocked behind the "App Pinning Required" shield until re-pinned
 * without recording a false UNPINNED violation.
 */
export function shouldDeferUnpinViolationForScreenOff(input: {
  returningFromScreenOff: boolean;
  awaitingScreenOffRepin: boolean;
  isPinned: boolean;
}): boolean {
  if (input.isPinned) return false;
  return input.returningFromScreenOff || input.awaitingScreenOffRepin;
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

export const VIOLATION_DEDUPE_WINDOW_MS = 5000;
export const BACKGROUND_EXIT_GRACE_MS = 1750;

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
 * Shared 5-second dedupe across UNPINNED and EXIT_EXAMINATION so one real exit
 * never produces two violations.
 */
export function canRecordSharedViolation(
  now: number,
  lastViolationRecordedAt: number,
  dedupeMs = VIOLATION_DEDUPE_WINDOW_MS,
): boolean {
  if (lastViolationRecordedAt <= 0) return true;
  return now - lastViolationRecordedAt >= dedupeMs;
}

/**
 * Blocked back presses / gesture-nav edge swipes while the app is still active
 * and pinned must block navigation without recording a violation.
 */
export function shouldIgnoreBlockedBackPress(
  appState: string,
  pinned: boolean,
): boolean {
  return appState === 'active' && pinned;
}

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
  if (!canRecordSharedViolation(input.now, input.lastExitRecordedAt, input.dedupeMs)) {
    return false;
  }
  return true;
}

export function getProctorReconnectTheme(isDark: boolean) {
  return isDark
    ? {
        bg: '#14161f',
        card: '#1d2030',
        ink: '#f1f2f7',
        mute: '#a4a9bd',
        line: '#2c3045',
        indigo: '#818cf8',
        amber: '#fbbf24',
        amberBg: '#3a2c0b',
        green: '#4ade80',
        greenBg: '#12301d',
        primaryBtnBg: '#818cf8',
        primaryBtnText: '#14161f',
        secondaryBtnBg: 'transparent',
        secondaryBtnBorder: '#818cf8',
        secondaryBtnText: '#818cf8',
      }
    : {
        bg: '#f4f1ea',
        card: '#fffdf8',
        ink: '#1f2433',
        mute: '#5d6477',
        line: '#e3ded2',
        indigo: '#4338ca',
        amber: '#b45309',
        amberBg: '#fef3c7',
        green: '#15803d',
        greenBg: '#dcfce7',
        primaryBtnBg: '#4338ca',
        primaryBtnText: '#ffffff',
        secondaryBtnBg: 'transparent',
        secondaryBtnBorder: '#4338ca',
        secondaryBtnText: '#4338ca',
      };
}
