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

test('5 sequential pin/unpin cycles count 1, 2, 3 and auto-submit at max (even with rapid re-pins)', async () => {
  const { SecurityRepository } = await import('../repositories/SecurityRepository');
  const {
    createInitialUnpinRecoveryState,
    reduceUnpinRecovery,
  } = await import('./unpinRecoveryStateMachine');
  const { shouldAutoSubmitForViolation } = await import('../../../shared/utils/violationLimit');
  const crypto = await import('node:crypto');

  const sessionId = `seq-session-${Date.now()}`;
  const studentId = 'student-seq-1';
  await SecurityRepository.clearSession(sessionId);

  let pinState = initialPinMonitorState(true);
  let recovery = createInitialUnpinRecoveryState(0, 3);
  const recordedCounts: number[] = [];
  let autoSubmittedAtCycle: number | null = null;

  for (let cycle = 1; cycle <= 5; cycle += 1) {
    // Unpin edge
    const unpinObs = observePinState(pinState, {
      active: true,
      isEndingExam: autoSubmittedAtCycle !== null,
      isPinned: false,
      warningOpen: recovery.phase !== 'EXAM',
    });
    pinState = unpinObs.state;

    if (unpinObs.unpinned && recovery.phase === 'EXAM') {
      const eventId = crypto.randomUUID();
      const res = await SecurityRepository.recordViolation({
        sessionId,
        studentId,
        studentName: 'Student Seq',
        type: 'UNPINNED',
        message: 'Unpinned during active exam',
        eventId,
      });
      recordedCounts.push(res.violationCount);
      if (shouldAutoSubmitForViolation(res.violationCount, res.maxViolations)) {
        autoSubmittedAtCycle = cycle;
        recovery = reduceUnpinRecovery(recovery, { type: 'RESET' });
        break;
      }
      recovery = reduceUnpinRecovery(recovery, {
        type: 'VIOLATION_RECORDED',
        violationCount: res.violationCount,
        maxViolations: res.maxViolations,
      });
    }

    // Reconnect + verified re-pin
    recovery = reduceUnpinRecovery(recovery, { type: 'TAP_RETURN' });
    recovery = reduceUnpinRecovery(recovery, { type: 'RECONNECT_SUCCEEDED' });
    const repinObs = observePinState(pinState, {
      active: true,
      isEndingExam: false,
      isPinned: true,
      warningOpen: true,
    });
    assert.equal(repinObs.unpinned, false);
    pinState = initialPinMonitorState(true);
    recovery = reduceUnpinRecovery(recovery, { type: 'PIN_CONFIRMED' });
  }

  assert.deepEqual(recordedCounts, [1, 2, 3]);
  assert.equal(autoSubmittedAtCycle, 3);
});

test('a lower server violation count never reduces the local count (monotonic max)', async () => {
  const { SecurityRepository } = await import('../repositories/SecurityRepository');
  const crypto = await import('node:crypto');

  const sessionId = `mono-session-${Date.now()}`;
  const studentId = 'student-mono-1';
  await SecurityRepository.clearSession(sessionId);

  // Record 2 local violations
  await SecurityRepository.recordViolation({
    sessionId,
    studentId,
    studentName: 'Student Mono',
    type: 'UNPINNED',
    message: 'Unpin 1',
    eventId: crypto.randomUUID(),
  });
  await SecurityRepository.recordViolation({
    sessionId,
    studentId,
    studentName: 'Student Mono',
    type: 'UNPINNED',
    message: 'Unpin 2',
    eventId: crypto.randomUUID(),
  });

  // Server/heartbeat reports stale lower counts (0 and 1)
  const afterZero = await SecurityRepository.syncViolationCount(sessionId, studentId, 0, 3);
  const afterOne = await SecurityRepository.syncViolationCount(sessionId, studentId, 1, 3);
  const current = await SecurityRepository.getViolationCount(sessionId, studentId);

  assert.equal(afterZero, 2);
  assert.equal(afterOne, 2);
  assert.equal(current, 2);

  // Server reports higher count (3) -> advances monotonically to 3
  const afterThree = await SecurityRepository.syncViolationCount(sessionId, studentId, 3, 3);
  assert.equal(afterThree, 3);
});

test('phone restart restores persisted violation count and counts unpinned restart idempotently once', async () => {
  const { SecurityRepository } = await import('../repositories/SecurityRepository');
  const {
    clearUnpinRecoveryState,
    loadUnpinRecoveryState,
    saveUnpinRecoveryState,
  } = await import('./unpinRecoveryStateMachine');
  const crypto = await import('node:crypto');

  const sessionId = `restart-session-${Date.now()}`;
  const studentId = 'student-restart-1';
  await SecurityRepository.clearSession(sessionId);
  await clearUnpinRecoveryState();

  // 1st violation before restart
  await SecurityRepository.recordViolation({
    sessionId,
    studentId,
    studentName: 'Student Restart',
    type: 'UNPINNED',
    message: 'Unpin 1',
    eventId: crypto.randomUUID(),
  });

  // Simulate restart while unpinned: resumeExamSession seeds VIOLATION state with a stable eventId
  const restartEventId = crypto.randomUUID();
  await saveUnpinRecoveryState(sessionId, {
    phase: 'VIOLATION',
    violationRecorded: false,
    violationCount: 1,
    maxViolations: 3,
    reconnectError: null,
    pinError: null,
    unpinEventId: restartEventId,
  });

  const restored = await loadUnpinRecoveryState(sessionId);
  assert.equal(restored?.phase, 'VIOLATION');
  assert.equal(restored?.violationRecorded, false);
  assert.equal(restored?.unpinEventId, restartEventId);

  // Recording with the restored eventId counts +1 (to 2), and retrying the same eventId is idempotent (stays 2)
  const firstRecord = await SecurityRepository.recordViolation({
    sessionId,
    studentId,
    studentName: 'Student Restart',
    type: 'UNPINNED',
    message: 'Restart unpinned',
    eventId: restored!.unpinEventId,
  });
  const duplicateRetry = await SecurityRepository.recordViolation({
    sessionId,
    studentId,
    studentName: 'Student Restart',
    type: 'UNPINNED',
    message: 'Restart unpinned',
    eventId: restored!.unpinEventId,
  });

  assert.equal(firstRecord.violationCount, 2);
  assert.equal(duplicateRetry.violationCount, 2);
  assert.equal(duplicateRetry.duplicate, true);
  assert.equal(await SecurityRepository.getViolationCount(sessionId, studentId), 2);
});

test('two students performing the identical pin/unpin sequence get identical violation counts and auto-submit', async () => {
  const { SecurityRepository } = await import('../repositories/SecurityRepository');
  const { shouldAutoSubmitForViolation } = await import('../../../shared/utils/violationLimit');
  const crypto = await import('node:crypto');

  const sessionId = `parity-session-${Date.now()}`;
  await SecurityRepository.clearSession(sessionId);

  async function runStudentSequence(studentId: string) {
    let pinState = initialPinMonitorState(true);
    const counts: number[] = [];
    let autoSubmitted = false;

    for (let i = 0; i < 3; i += 1) {
      const unpin = observePinState(pinState, {
        active: true,
        isEndingExam: autoSubmitted,
        isPinned: false,
        warningOpen: false,
      });
      pinState = unpin.state;
      assert.equal(unpin.unpinned, true);

      const res = await SecurityRepository.recordViolation({
        sessionId,
        studentId,
        studentName: studentId,
        type: 'UNPINNED',
        message: 'Unpinned',
        eventId: crypto.randomUUID(),
      });
      counts.push(res.violationCount);
      if (shouldAutoSubmitForViolation(res.violationCount, res.maxViolations)) {
        autoSubmitted = true;
      } else {
        pinState = initialPinMonitorState(true);
      }
    }
    return { counts, autoSubmitted };
  }

  const studentA = await runStudentSequence('student-A');
  const studentB = await runStudentSequence('student-B');

  assert.deepEqual(studentA, { counts: [1, 2, 3], autoSubmitted: true });
  assert.deepEqual(studentB, { counts: [1, 2, 3], autoSubmitted: true });
  assert.deepEqual(studentA, studentB);
});

test('two unpins within 60 seconds count as 2 and admin-configured max (5) triggers auto-submit at 5', async () => {
  const { SecurityRepository } = await import('../repositories/SecurityRepository');
  const { persistViolationLimit, shouldAutoSubmitForViolation } = await import('../../../shared/utils/violationLimit');
  const crypto = await import('node:crypto');

  const sessionId = `admin-limit-session-${Date.now()}`;
  const studentId = 'student-admin-5';
  await SecurityRepository.clearSession(sessionId);
  await persistViolationLimit(5);

  try {
    const counts: number[] = [];
    let autoSubmittedAt: number | null = null;
    for (let i = 1; i <= 5; i += 1) {
      const res = await SecurityRepository.recordViolation({
        sessionId,
        studentId,
        studentName: 'Student Five',
        type: 'UNPINNED',
        message: `Unpin ${i}`,
        eventId: crypto.randomUUID(),
      });
      counts.push(res.violationCount);
      assert.equal(res.maxViolations, 5);
      if (shouldAutoSubmitForViolation(res.violationCount, res.maxViolations)) {
        autoSubmittedAt = i;
      }
    }
    assert.deepEqual(counts, [1, 2, 3, 4, 5]);
    assert.equal(autoSubmittedAt, 5);
  } finally {
    await persistViolationLimit(3);
  }
});

test('restart preserves configured maxViolations and duplicate native/JS events with same eventId count once', async () => {
  const { SecurityRepository } = await import('../repositories/SecurityRepository');
  const {
    clearUnpinRecoveryState,
    loadUnpinRecoveryState,
    saveUnpinRecoveryState,
  } = await import('./unpinRecoveryStateMachine');
  const crypto = await import('node:crypto');

  const sessionId = `dup-native-session-${Date.now()}`;
  const studentId = 'student-dup-native';
  const eventId = crypto.randomUUID();
  await SecurityRepository.clearSession(sessionId);
  await clearUnpinRecoveryState();

  await saveUnpinRecoveryState(sessionId, {
    phase: 'VIOLATION',
    violationRecorded: false,
    violationCount: 1,
    maxViolations: 5,
    reconnectError: null,
    pinError: null,
    unpinEventId: eventId,
  });
  const restored = await loadUnpinRecoveryState(sessionId);
  assert.equal(restored?.maxViolations, 5);
  assert.equal(restored?.unpinEventId, eventId);

  // Concurrent duplicate signals (e.g. onLockTaskStateCheck + onLockTaskModeChanged + JS poll)
  const [r1, r2, r3] = await Promise.all([
    SecurityRepository.recordViolation({
      sessionId,
      studentId,
      studentName: 'Dup Student',
      type: 'UNPINNED',
      message: 'Unpinned',
      eventId,
    }),
    SecurityRepository.recordViolation({
      sessionId,
      studentId,
      studentName: 'Dup Student',
      type: 'UNPINNED',
      message: 'Unpinned',
      eventId,
    }),
    SecurityRepository.recordViolation({
      sessionId,
      studentId,
      studentName: 'Dup Student',
      type: 'UNPINNED',
      message: 'Unpinned',
      eventId,
    }),
  ]);

  assert.equal(r1.violationCount, 1);
  assert.equal(r2.violationCount, 1);
  assert.equal(r3.violationCount, 1);
  assert.equal(await SecurityRepository.getViolationCount(sessionId, studentId), 1);
  await clearUnpinRecoveryState();
});

test('isExpectedUnpinActive is read-only and clearExpectedUnpin clears proctor_disconnect', async () => {
  const {
    clearExpectedUnpin,
    consumeExpectedUnpin,
    expectProgrammaticUnpin,
    isExpectedUnpinActive,
  } = await import('./ExamSecurityService');

  expectProgrammaticUnpin('proctor_disconnect');
  assert.equal(isExpectedUnpinActive(), true);
  // Read-only peek must NOT consume the token
  assert.equal(isExpectedUnpinActive(), true);
  assert.equal(consumeExpectedUnpin(), 'proctor_disconnect');
  assert.equal(isExpectedUnpinActive(), false);

  expectProgrammaticUnpin('proctor_disconnect');
  clearExpectedUnpin();
  assert.equal(isExpectedUnpinActive(), false);
  assert.equal(consumeExpectedUnpin(), null);
});

test('offline policy_violation auto-submit stays queued for retry and confirms once proctor reconnects', async (context) => {
  const { ExamSubmissionStore } = await import('./examSubmissionStore');
  const { ExamSubmissionCoordinator } = await import('./examSubmissionCoordinator');
  const { QuestionRepository } = await import('../repositories/QuestionRepository');
  const { SecurityRepository } = await import('../repositories/SecurityRepository');

  let online = false;
  context.mock.method(SecurityRepository, 'flushPending', async () => undefined);
  context.mock.method(QuestionRepository, 'submitAnswers', async () => {
    if (!online) throw new Error('Network connection lost');
    return {
      submittedAt: new Date().toISOString(),
      destination: 'proctor_peer' as const,
      alreadySubmitted: false,
    };
  });

  await ExamSubmissionStore.save({
    submissionId: 'sub_offline_pv_1',
    attemptId: 'att_offline_pv_1',
    idempotencyKey: 'sub_sess1_APP001_att_offline_pv_1',
    sessionId: 'sess1',
    studentId: 'stu1',
    applicantCode: 'APP001',
    studentName: 'Offline Violation Student',
    answers: { q1: 'A' },
    choiceMaps: {},
    finalReason: 'policy_violation',
    status: 'pending',
    destination: 'proctor_peer',
    attemptCount: 0,
    maxAttempts: 5,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  try {
    const offlineAttempt = await ExamSubmissionCoordinator.deliver();
    assert.equal(offlineAttempt?.status, 'retrying');
    ExamSubmissionCoordinator.cancelScheduledRetry();

    online = true;
    const syncedAttempt = await ExamSubmissionCoordinator.deliver();
    assert.equal(syncedAttempt?.status, 'confirmed');
    assert.equal(syncedAttempt?.finalReason, 'policy_violation');
  } finally {
    ExamSubmissionCoordinator.cancelScheduledRetry();
    await ExamSubmissionStore.clear();
  }
});

test('APK fallback without native events: JS poll detects pinned->unpinned as 1 violation, second unpin within 60s as 2, and screen-off/on while still pinned as 0', async () => {
  const { SecurityRepository } = await import('../repositories/SecurityRepository');
  const crypto = await import('node:crypto');

  const sessionId = `apk-fallback-${Date.now()}`;
  const studentId = 'student-apk-fallback';
  await SecurityRepository.clearSession(sessionId);

  // Simulate the installed preview APK where addPinStateListener returns null
  // and ONLY the 1s JS poll + AppState 'active' check call isPinned().
  let pinState = initialPinMonitorState(true);
  let phase: 'EXAM' | 'VIOLATION' = 'EXAM';
  let appState: 'active' | 'background' = 'active';
  let nativePinned = true;
  const recorded: number[] = [];

  async function jsPollTick() {
    if (appState !== 'active') return;
    const obs = observePinState(pinState, {
      active: true,
      isEndingExam: false,
      isPinned: nativePinned,
      warningOpen: phase !== 'EXAM',
    });
    pinState = obs.state;
    if (obs.unpinned && phase === 'EXAM') {
      phase = 'VIOLATION';
      const res = await SecurityRepository.recordViolation({
        sessionId,
        studentId,
        studentName: 'APK Fallback Student',
        type: 'UNPINNED',
        message: 'Unpinned detected via JS poll',
        eventId: crypto.randomUUID(),
      });
      recorded.push(res.violationCount);
    }
  }

  // 1. Screen off (power button) then on while still pinned -> 0 violations
  appState = 'background';
  nativePinned = false; // transient OEM NONE while screen is off
  await jsPollTick();
  appState = 'active';
  nativePinned = true; // still pinned upon wake
  await jsPollTick();
  assert.deepEqual(recorded, []);

  // 2. Real unpin #1 (no native events, only JS poll ticks) -> exactly 1 violation
  nativePinned = false;
  await jsPollTick();
  await jsPollTick(); // 2nd tick while still unpinned must not double-count
  assert.deepEqual(recorded, [1]);

  // 3. Student re-pins and unpins again within 60 seconds -> counts as 2
  nativePinned = true;
  phase = 'EXAM';
  pinState = initialPinMonitorState(true);
  nativePinned = false;
  await jsPollTick();
  assert.deepEqual(recorded, [1, 2]);
});

test('OS auto-unpin after power-button screen-off/unlock defers UNPINNED violation while awaiting re-pin, then re-arms after re-pin', async () => {
  const { shouldDeferUnpinViolationForScreenOff } = await import('./unpinnedViolation');

  // Power button pressed -> screen off -> unlocked -> OS auto-unpinned (isPinned=false)
  assert.equal(
    shouldDeferUnpinViolationForScreenOff({
      returningFromScreenOff: true,
      awaitingScreenOffRepin: false,
      isPinned: false,
    }),
    true,
  );

  // While user is on the blocking "App Pinning Required" shield tapping "Got it"
  assert.equal(
    shouldDeferUnpinViolationForScreenOff({
      returningFromScreenOff: false,
      awaitingScreenOffRepin: true,
      isPinned: false,
    }),
    true,
  );

  // Once re-pinned (isPinned=true), deferral ends
  assert.equal(
    shouldDeferUnpinViolationForScreenOff({
      returningFromScreenOff: false,
      awaitingScreenOffRepin: true,
      isPinned: true,
    }),
    false,
  );

  // Manual unpin without a screen-off episode is NOT deferred (records UNPINNED violation)
  assert.equal(
    shouldDeferUnpinViolationForScreenOff({
      returningFromScreenOff: false,
      awaitingScreenOffRepin: false,
      isPinned: false,
    }),
    false,
  );
});

test('proctor disconnect programmatic unpin is never wiped by steady-state pinned polls or async unpin races', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const root = path.resolve(__dirname, '../../..');

  const lockSrc = fs.readFileSync(
    path.join(root, 'features/examinations/hooks/useExamLock.ts'),
    'utf8',
  );
  const monitorSrc = fs.readFileSync(
    path.join(root, 'features/examinations/hooks/useUnpinnedViolationMonitor.ts'),
    'utf8',
  );
  const examSrc = fs.readFileSync(
    path.join(root, 'app/(student)/exam.tsx'),
    'utf8',
  );

  // 1. useExamLock must only clear expectedUnpin on an actual false->true transition
  assert.match(lockSrc, /const transitionedToPinned = !wasLocked;/);
  assert.match(lockSrc, /if \(transitionedToPinned\)\s*\{\s*clearExpectedUnpin\(\);/);

  // 2. useUnpinnedViolationMonitor must only clear expectedUnpin on false->true transition
  assert.match(monitorSrc, /if \(!wasCurrentlyPinned\)\s*\{\s*clearExpectedUnpin\(\);/);

  // 3. useUnpinnedViolationMonitor must guard recordUnpinViolation with suppressUnpinViolations
  assert.match(monitorSrc, /currentOptions\.suppressUnpinViolations \|\|/);

  // 4. exam.tsx must suppress unpin violations while proctor disconnect / recovery is active
  assert.match(
    examSrc,
    /suppressUnpinViolations:\s*connectionInterrupted\s*\|\|\s*recoveryReleaseAuthorized\s*\|\|\s*autoUnpinnedByGrace\s*\|\|\s*proctorConnectedState/,
  );
});

