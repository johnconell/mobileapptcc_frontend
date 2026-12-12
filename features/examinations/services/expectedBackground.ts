export const EXPECTED_BACKGROUND_MAX_MS = 120_000;
export const EXPECTED_BACKGROUND_CLEAR_DELAY_MS = 500;

export type ExpectedBackgroundState = {
  active: boolean;
  timestamp: number;
  reason: string | null;
};

let state: ExpectedBackgroundState = {
  active: false,
  timestamp: 0,
  reason: null,
};

let clearTimer: ReturnType<typeof setTimeout> | null = null;

function cancelPendingClear(): void {
  if (clearTimer) {
    clearTimeout(clearTimer);
    clearTimer = null;
  }
}

/**
 * Mark that the app is about to enter background/inactive for an expected
 * system dialog or settings screen (e.g. battery optimization, permission
 * prompt, Wi-Fi settings) so neither disconnect nor violation is triggered.
 */
export function markExpectedBackground(reason: string, now = Date.now()): void {
  cancelPendingClear();
  state = {
    active: true,
    timestamp: now,
    reason,
  };
}

export function isExpectedBackground(now = Date.now()): boolean {
  if (!state.active) return false;
  if (now - state.timestamp > EXPECTED_BACKGROUND_MAX_MS) {
    state = { active: false, timestamp: 0, reason: null };
    return false;
  }
  return true;
}

export function clearExpectedBackground(): void {
  cancelPendingClear();
  state = {
    active: false,
    timestamp: 0,
    reason: null,
  };
}

/**
 * Schedule clearing expectedBackground shortly after returning to 'active' so
 * all AppState 'active' listeners in the same return cycle observe it as true.
 */
export function scheduleClearExpectedBackground(delayMs = EXPECTED_BACKGROUND_CLEAR_DELAY_MS): void {
  if (!state.active) return;
  cancelPendingClear();
  clearTimer = setTimeout(() => {
    clearTimer = null;
    clearExpectedBackground();
  }, delayMs);
}

export function getExpectedBackgroundState(): ExpectedBackgroundState {
  return { ...state };
}
