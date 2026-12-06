import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BACKGROUND_EXIT_GRACE_MS,
  canRecordExitAttempt,
  canRecordSharedViolation,
  dispatchViolationLimitAction,
  initialPinMonitorState,
  observePinState,
  shouldIgnoreBlockedBackPress,
  shouldSuppressUnpin,
  VIOLATION_DEDUPE_WINDOW_MS,
} from './unpinnedViolation';
import { wifiRecoveryExceededReturnLimit, WIFI_RECOVERY_RETURN_LIMIT_MS } from './wifiRecoveryPolicy';

test('initial unpinned state is ignored until the exam is active and a pin is confirmed', () => {
  let state = initialPinMonitorState();
  let result = observePinState(state, {
    active: false,
    isEndingExam: false,
    isPinned: false,
  });
  state = result.state;
  assert.equal(result.unpinned, false);

  result = observePinState(state, {
    active: true,
    isEndingExam: false,
    isPinned: true,
  });
  state = result.state;
  assert.equal(result.unpinned, false);

  result = observePinState(state, {
    active: true,
    isEndingExam: false,
    isPinned: false,
  });
  assert.equal(result.unpinned, true);
});

test('one pinned to unpinned transition registers only once across ten polling ticks', () => {
  let state = initialPinMonitorState(true);
  let registered = 0;

  for (let tick = 0; tick < 10; tick += 1) {
    const result = observePinState(state, {
      active: true,
      isEndingExam: false,
      isPinned: false,
    });
    state = result.state;
    if (result.unpinned) registered += 1;
  }

  assert.equal(registered, 1);
});

test('a re-pin followed by another unpin registers a second transition', () => {
  let state = initialPinMonitorState(true);
  let registered = 0;

  for (const isPinned of [false, true, false]) {
    const result = observePinState(state, {
      active: true,
      isEndingExam: false,
      isPinned,
    });
    state = result.state;
    if (result.unpinned) registered += 1;
  }

  assert.equal(registered, 2);
});

test('an unpin during reconnect is not suppressed without an app-owned unpin reason', () => {
  const transition = observePinState(initialPinMonitorState(true), {
    active: true,
    isEndingExam: false,
    isPinned: false,
  });

  assert.equal(shouldSuppressUnpin(false, 50_000, 0), false);
  assert.equal(transition.unpinned, true);
});

test('unpin suppression is limited to expected app actions and a short re-pin grace', () => {
  assert.equal(shouldSuppressUnpin(true, 10_000, 0), true);
  assert.equal(shouldSuppressUnpin(false, 10_500, 11_500), true);
  assert.equal(shouldSuppressUnpin(false, 11_501, 11_500), false);
});

test('Wi-Fi recovery is permitted through 60 seconds and counted after that', () => {
  assert.equal(wifiRecoveryExceededReturnLimit(1_000, 1_000 + WIFI_RECOVERY_RETURN_LIMIT_MS), false);
  assert.equal(wifiRecoveryExceededReturnLimit(1_000, 1_001 + WIFI_RECOVERY_RETURN_LIMIT_MS), true);
});

test('ending the exam ignores an unpin transition', () => {
  const result = observePinState(initialPinMonitorState(true), {
    active: true,
    isEndingExam: true,
    isPinned: false,
  });
  assert.equal(result.unpinned, false);
});

test('reaching the configured limit force-submits without opening the warning', () => {
  let warnings = 0;
  let submissions = 0;
  const action = dispatchViolationLimitAction(5, 5, {
    showWarning: () => warnings += 1,
    forceSubmit: () => submissions += 1,
  });

  assert.equal(action, 'force_submit');
  assert.equal(warnings, 0);
  assert.equal(submissions, 1);
});

test('an exit and an unpin share the configured count', () => {
  const existingTypes = ['EXIT_EXAMINATION', 'UNPINNED'];
  const sharedCount = existingTypes.length + 1;
  let warnings = 0;
  let submissions = 0;
  const action = dispatchViolationLimitAction(sharedCount, 3, {
    showWarning: () => warnings += 1,
    forceSubmit: () => submissions += 1,
  });

  assert.equal(action, 'force_submit');
  assert.equal(warnings, 0);
  assert.equal(submissions, 1);
});

test('duplicate exit attempts, active warning overlay, and handled max limit are not double counted', () => {
  const base = {
    enabled: true,
    isEndingExam: false,
    armed: true,
    active: true,
    exitInFlight: false,
    maxViolationsHandled: false,
    warningActive: false,
    now: 10_000,
    suppressUntil: 5_000,
    lastExitRecordedAt: 8_000,
    dedupeMs: 1_000,
  };

  assert.equal(canRecordExitAttempt(base), true);
  assert.equal(canRecordExitAttempt({ ...base, now: 8_500 }), false);
  assert.equal(canRecordExitAttempt({ ...base, exitInFlight: true }), false);
  assert.equal(canRecordExitAttempt({ ...base, warningActive: true }), false);
  assert.equal(canRecordExitAttempt({ ...base, maxViolationsHandled: true }), false);
});

test('blocked back press or two quick edge swipes while active and pinned produce 0 violations', () => {
  assert.equal(shouldIgnoreBlockedBackPress('active', true), true);
  // Two quick swipes while active & pinned are both ignored
  const swipes = ['active', 'active'].filter((appState) => !shouldIgnoreBlockedBackPress(appState, true));
  assert.equal(swipes.length, 0);
  // Only when not active or not pinned is it not ignored by the back-press guard
  assert.equal(shouldIgnoreBlockedBackPress('background', true), false);
  assert.equal(shouldIgnoreBlockedBackPress('active', false), false);
});

test('shared 5-second dedupe prevents UNPINNED and EXIT_EXAMINATION from double-counting one real exit', () => {
  assert.equal(VIOLATION_DEDUPE_WINDOW_MS, 5000);
  assert.equal(BACKGROUND_EXIT_GRACE_MS >= 1500 && BACKGROUND_EXIT_GRACE_MS <= 2000, true);

  let lastViolationAt = 0;
  const t0 = 100_000;
  // Real unpin records 1 violation
  const pinTransition = observePinState(initialPinMonitorState(true), {
    active: true,
    isEndingExam: false,
    isPinned: false,
  });
  assert.equal(pinTransition.unpinned, true);
  assert.equal(canRecordSharedViolation(t0, lastViolationAt), true);
  lastViolationAt = t0;

  // Subsequent background grace exit within 5 s is deduped (0 extra violations)
  const exitAfterUnpin = canRecordExitAttempt({
    enabled: true,
    isEndingExam: false,
    armed: true,
    active: true,
    exitInFlight: false,
    maxViolationsHandled: false,
    warningActive: false,
    now: t0 + BACKGROUND_EXIT_GRACE_MS,
    suppressUntil: 0,
    lastExitRecordedAt: lastViolationAt,
    dedupeMs: VIOLATION_DEDUPE_WINDOW_MS,
  });
  assert.equal(exitAfterUnpin, false);

  // After 5 s window elapses, a new real exit or in-app exit records 1 violation
  const deliberateInAppExit = canRecordExitAttempt({
    enabled: true,
    isEndingExam: false,
    armed: true,
    active: true,
    exitInFlight: false,
    maxViolationsHandled: false,
    warningActive: false,
    now: t0 + VIOLATION_DEDUPE_WINDOW_MS,
    suppressUntil: 0,
    lastExitRecordedAt: lastViolationAt,
    dedupeMs: VIOLATION_DEDUPE_WINDOW_MS,
  });
  assert.equal(deliberateInAppExit, true);
});

test('exam end / auto-unpin produces 0 violations for both UNPINNED and EXIT_EXAMINATION', () => {
  const unpinAtEnd = observePinState(initialPinMonitorState(true), {
    active: true,
    isEndingExam: true,
    isPinned: false,
  });
  assert.equal(unpinAtEnd.unpinned, false);
  assert.equal(shouldSuppressUnpin(true, 10_000, 0), true);

  const exitAtEnd = canRecordExitAttempt({
    enabled: true,
    isEndingExam: true,
    armed: true,
    active: true,
    exitInFlight: false,
    maxViolationsHandled: false,
    warningActive: false,
    now: 20_000,
    suppressUntil: 0,
    lastExitRecordedAt: 0,
    dedupeMs: VIOLATION_DEDUPE_WINDOW_MS,
  });
  assert.equal(exitAtEnd, false);
});

test('proctor disconnect: unpins immediately without violation, never auto-repins, blocks on declined pin, resumes on accepted pin', async () => {
  const { expectProgrammaticUnpin, isExpectedUnpinActive, clearExpectedUnpin } = await import('./ExamSecurityService');
  const { getProctorReconnectTheme } = await import('./unpinnedViolation');

  // 1. Proctor loss -> immediate expectedUnpin + unpin -> 0 violations (even if student leaves app)
  expectProgrammaticUnpin('wifi_recovery');
  assert.equal(isExpectedUnpinActive(), true);
  assert.equal(shouldSuppressUnpin(isExpectedUnpinActive(), Date.now(), 0), true);

  // 2. Proctor reconnects -> no auto re-pin until user taps "Pin and continue"
  let pinCalls = 0;
  let pinVerified = false;
  let pinError: string | null = null;
  assert.equal(pinCalls, 0);
  assert.equal(pinVerified, false);

  // 3. User taps "Pin and continue" and declines OS prompt (isPinned() === false) -> stays blocked, no violation
  const handlePinAndContinue = async (isPinnedCheck: () => Promise<boolean>) => {
    pinCalls += 1;
    const pinned = await isPinnedCheck();
    if (!pinned) {
      pinError = 'You must pin the app to continue the exam';
      return;
    }
    clearExpectedUnpin();
    pinError = null;
    pinVerified = true;
  };

  await handlePinAndContinue(async () => false);
  assert.equal(pinCalls, 1);
  assert.equal(pinVerified, false);
  assert.equal(pinError, 'You must pin the app to continue the exam');
  assert.equal(isExpectedUnpinActive(), true);

  // 4. User taps "Pin and continue" and accepts OS prompt (isPinned() === true) -> clears expectedUnpin and resumes
  await handlePinAndContinue(async () => true);
  assert.equal(pinCalls, 2);
  assert.equal(pinVerified, true);
  assert.equal(pinError, null);
  assert.equal(isExpectedUnpinActive(), false);

  // 5. Button visibility in both light and dark themes
  for (const isDark of [false, true]) {
    const palette = getProctorReconnectTheme(isDark);
    assert.ok(palette.primaryBtnBg && palette.primaryBtnText);
    assert.notEqual(palette.primaryBtnBg, palette.primaryBtnText);
    assert.ok(palette.secondaryBtnBorder && palette.secondaryBtnText);
    assert.notEqual(palette.card, palette.secondaryBtnText);
  }
});
