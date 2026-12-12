import test from 'node:test';
import assert from 'node:assert/strict';
import {
  attemptPracticeLobbyExit,
  claimExamNavigation,
  claimPracticeLobbyNavigation,
  completePracticeLobbyNavigation,
  isWaitingForPracticeLobbyFocus,
  releaseExamNavigation,
  resetStudentStartTransition,
  runPracticeCountdownEndSafetyNet,
  verifyPracticeLobbyExitOrFallback,
} from './studentStartTransition';
import {
  createPostSubmitRootState,
  shouldReturnToStudentLobbyAfterSubmit,
} from './studentNavigation';

test('practice countdown and lobby poll cannot navigate for the same start tick', () => {
  resetStudentStartTransition();
  const sessionId = 'session-1';
  const navigations: string[] = [];

  if (claimPracticeLobbyNavigation(sessionId)) navigations.push('lobby');
  if (claimExamNavigation(sessionId, false)) navigations.push('exam');

  assert.deepEqual(navigations, ['lobby']);
  assert.equal(isWaitingForPracticeLobbyFocus(sessionId), true);

  completePracticeLobbyNavigation(sessionId);
  if (claimExamNavigation(sessionId, false)) navigations.push('exam');
  if (claimExamNavigation(sessionId, false)) navigations.push('exam');

  assert.deepEqual(navigations, ['lobby', 'exam']);
});

test('a submitted student cannot claim live exam navigation', () => {
  resetStudentStartTransition();
  assert.equal(claimExamNavigation('session-1', true), false);
});

test('confirmed peer submission resets to a lobby-only root stack', () => {
  const state = createPostSubmitRootState({
    status: 'confirmed',
    destination: 'proctor_peer',
    finalReason: 'manual',
  });
  assert.ok(state);
  const studentRoute = state.routes?.[0];
  const nestedRoutes = studentRoute?.state?.routes ?? [];

  assert.equal(state.index, 0);
  assert.equal(studentRoute?.name, '(student)');
  assert.deepEqual(nestedRoutes.map((route) => route.name), ['lobby']);
});

test('unconfirmed submissions do not navigate and non-peer confirmations leave the exam stack', () => {
  assert.equal(createPostSubmitRootState({
    status: 'retrying',
    destination: 'proctor_peer',
    finalReason: 'manual',
  }), null);

  const state = createPostSubmitRootState({
    status: 'confirmed',
    destination: 'cloud',
    finalReason: 'manual',
  });
  assert.ok(state);
  assert.deepEqual(state.routes?.map((route) => route.name), ['index']);
});

test('only an acknowledged peer submission returns to the lobby', () => {
  assert.equal(shouldReturnToStudentLobbyAfterSubmit({
    status: 'confirmed',
    destination: 'proctor_peer',
    finalReason: 'manual',
  }), true);
  assert.equal(shouldReturnToStudentLobbyAfterSubmit({
    status: 'queued',
    destination: 'proctor_peer',
    finalReason: 'manual',
  }), false);
  assert.equal(shouldReturnToStudentLobbyAfterSubmit({
    status: 'confirmed',
    destination: 'cloud',
    finalReason: 'manual',
  }), false);
  assert.equal(shouldReturnToStudentLobbyAfterSubmit({
    status: 'confirmed',
    destination: 'proctor_peer',
    finalReason: 'policy_violation',
  }), false);
});

test('failed exam entry can be retried without allowing a duplicate navigation', () => {
  resetStudentStartTransition();
  assert.equal(claimExamNavigation('session-1', false), true);
  assert.equal(claimExamNavigation('session-1', false), false);
  releaseExamNavigation('session-1');
  assert.equal(claimExamNavigation('session-1', false), true);
});

test('entering exam at proctor startAt preserves full 60:00 (3600s) and blocks if pack is incomplete', async () => {
  const { shouldNavigateToExam } = await import('./examStartCoordinator');
  const { useExamStore } = await import('../stores/examStore');

  const startAtMs = Date.now() + 5_000;
  const startAt = new Date(startAtMs).toISOString();
  const endsAt = new Date(startAtMs + 60 * 60_000).toISOString();

  // Before startAt: blocked
  assert.equal(
    shouldNavigateToExam({
      authority: 'ACTIVE',
      moduleReady: true,
      hashVerified: true,
      percent: 100,
      alreadyEntered: false,
      connected: true,
      startAt,
      clockOffsetMs: 0,
      clockOffsetReady: true,
      now: startAtMs - 1_000,
    }),
    false,
  );

  // At startAt with incomplete pack: blocked
  assert.equal(
    shouldNavigateToExam({
      authority: 'ACTIVE',
      moduleReady: false,
      hashVerified: false,
      percent: 50,
      alreadyEntered: false,
      connected: true,
      startAt,
      clockOffsetMs: 0,
      clockOffsetReady: true,
      now: startAtMs,
    }),
    false,
  );

  // At startAt with all gates ready: allowed, and timer starts at 3600s (60:00)
  assert.equal(
    shouldNavigateToExam({
      authority: 'ACTIVE',
      moduleReady: true,
      hashVerified: true,
      percent: 100,
      alreadyEntered: false,
      connected: true,
      startAt,
      clockOffsetMs: 0,
      clockOffsetReady: true,
      now: startAtMs,
    }),
    true,
  );

  useExamStore.getState().startExam({
    durationMinutes: 60,
    startedAt: startAt,
    deadline: endsAt,
    serverTime: startAt,
  });
  assert.equal(useExamStore.getState().remainingSeconds, 3600);
  useExamStore.getState().reset();
});

test('stale practice claim from an earlier startAt does not block a new startAt signal', () => {
  resetStudentStartTransition();
  const sessionId = 'session-1';
  const startAt1 = '2026-12-09T01:00:00.000Z';
  const startAt2 = '2026-12-09T01:05:00.000Z';

  assert.equal(claimPracticeLobbyNavigation(sessionId, startAt1), true);
  // Duplicate claim for the same startAt is still blocked.
  assert.equal(claimPracticeLobbyNavigation(sessionId, startAt1), false);
  // A new startAt signal is allowed even if completePracticeLobbyNavigation never cleared lobbyNavigationStarted.
  assert.equal(claimPracticeLobbyNavigation(sessionId, startAt2), true);
});

test('practice countdown does not bounce back to lobby while countdown is active', () => {
  resetStudentStartTransition();
  const sessionId = 'session-1';
  const startAt = '2026-12-09T01:00:00.000Z';
  let resetPracticeCalls = 0;
  let lobbyCalls = 0;

  const res = attemptPracticeLobbyExit({
    sessionId,
    startAt,
    clockOffsetReady: true,
    practiceRoute: true,
    resetPractice: () => { resetPracticeCalls += 1; },
    resetRootToLobby: () => {
      lobbyCalls += 1;
      return true;
    },
    replaceWithLobby: () => { lobbyCalls += 1; },
  });

  assert.equal(res.attempted, false);
  assert.equal(resetPracticeCalls, 0);
  assert.equal(lobbyCalls, 0);
});

test('countdown-end safety net routes straight to exam (never lobby) when still on /practice/*', () => {
  resetStudentStartTransition();
  const sessionId = 'session-1';
  const startAt = '2026-12-09T01:00:00.000Z';
  let resetPracticeCalls = 0;
  let replaceExamCalls = 0;
  let lobbyCalls = 0;

  // Already left /practice/* -> safety net does nothing
  assert.equal(
    runPracticeCountdownEndSafetyNet({
      sessionId,
      startAt,
      isStillOnPractice: false,
      resetPractice: () => { resetPracticeCalls += 1; },
      replaceWithExam: () => { replaceExamCalls += 1; },
      replaceWithLobby: () => { lobbyCalls += 1; },
    }),
    false,
  );
  assert.equal(resetPracticeCalls, 0);
  assert.equal(replaceExamCalls, 0);

  // Still on /practice/* at countdown end -> resets practice and goes straight to exam
  assert.equal(
    runPracticeCountdownEndSafetyNet({
      sessionId,
      startAt,
      isStillOnPractice: true,
      resetPractice: () => { resetPracticeCalls += 1; },
      replaceWithExam: () => { replaceExamCalls += 1; },
      replaceWithLobby: () => { lobbyCalls += 1; },
    }),
    true,
  );
  assert.equal(resetPracticeCalls, 1);
  assert.equal(replaceExamCalls, 1);
  assert.equal(lobbyCalls, 0);
});

test('normal (non-practice) start path does not trigger practice exit and enters exam normally', () => {
  resetStudentStartTransition();
  const sessionId = 'session-1';
  let resetPracticeCalls = 0;
  let rootResetCalls = 0;
  let replaceCalls = 0;

  const res = attemptPracticeLobbyExit({
    sessionId,
    startAt: '2026-12-09T01:00:00.000Z',
    clockOffsetReady: true,
    practiceRoute: false,
    resetPractice: () => { resetPracticeCalls += 1; },
    resetRootToLobby: () => {
      rootResetCalls += 1;
      return true;
    },
    replaceWithLobby: () => { replaceCalls += 1; },
  });

  assert.equal(res.attempted, false);
  assert.equal(resetPracticeCalls, 0);
  assert.equal(rootResetCalls, 0);
  assert.equal(replaceCalls, 0);
  assert.equal(isWaitingForPracticeLobbyFocus(sessionId), false);
  assert.equal(claimExamNavigation(sessionId, false), true);
});

test('EXAM_START_COUNTDOWN_SECONDS is 10 and peerExamServer uses it', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { EXAM_START_COUNTDOWN_SECONDS } = await import('./examStartCoordinator');
  assert.equal(EXAM_START_COUNTDOWN_SECONDS, 10);

  const root = path.resolve(__dirname, '../../..');
  const serverSource = fs.readFileSync(
    path.join(root, 'features/examinations/services/peerExamServer.ts'),
    'utf8',
  );
  assert.match(serverSource, /EXAM_START_COUNTDOWN_SECONDS \* 1000/);
});

test('countdown store keeps startSequenceActive and handoffPending until exam mounts (no lobby flash)', async () => {
  const { useExamStartCountdownStore } = await import('../stores/examStartCountdownStore');
  useExamStartCountdownStore.getState().clear();

  const startAt = new Date(Date.now() + 10_000).toISOString();
  const serverTime = new Date().toISOString();
  useExamStartCountdownStore.getState().setStartAt(startAt, serverTime);

  assert.equal(useExamStartCountdownStore.getState().startSequenceActive, true);
  assert.equal(useExamStartCountdownStore.getState().handoffPending, false);

  // At countdown 0, handoffPending keeps overlay mounted until exam calls completeExamHandoff()
  useExamStartCountdownStore.getState().markHandoffPending();
  assert.equal(useExamStartCountdownStore.getState().startSequenceActive, true);
  assert.equal(useExamStartCountdownStore.getState().handoffPending, true);

  // Duplicate start event for same startAt keeps sequence active without resetting
  useExamStartCountdownStore.getState().setStartAt(startAt, serverTime);
  assert.equal(useExamStartCountdownStore.getState().handoffPending, true);

  // Exam mount completes handoff
  useExamStartCountdownStore.getState().completeExamHandoff();
  assert.equal(useExamStartCountdownStore.getState().startSequenceActive, false);
  assert.equal(useExamStartCountdownStore.getState().handoffPending, false);
  assert.equal(useExamStartCountdownStore.getState().startAt, null);
});

test('duplicate start event claims exam navigation only once and pinning decline/retry keeps shield active', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  resetStudentStartTransition();

  assert.equal(claimExamNavigation('session-dup', false), true);
  assert.equal(claimExamNavigation('session-dup', false), false);

  const root = path.resolve(__dirname, '../../..');
  const lockSource = fs.readFileSync(
    path.join(root, 'features/examinations/hooks/useExamLock.ts'),
    'utf8',
  );
  const examSource = fs.readFileSync(
    path.join(root, 'app/(student)/exam.tsx'),
    'utf8',
  );

  // Immediate pinning shield (no 5000ms initial wait) + expectedBackground guard + error on decline
  assert.doesNotMatch(lockSource, /while\s*\(Date\.now\(\)\s*-\s*start\s*<\s*5000\)/);
  assert.match(lockSource, /markExpectedBackground\('app_pin_prompt'\)/);
  assert.match(lockSource, /App pinning was declined or failed/);
  assert.match(examSource, /isAndroidUnpinned/);
  assert.match(examSource, /Pin Screen &amp; Continue|Pin Screen & Continue/);
});

test('waiting lobby and practice students see the 10-second countdown and hand off at startAt', async () => {
  const {
    resolveStartCountdownDisplay,
    START_COUNTDOWN_SECONDS,
  } = await import('./examStartCoordinator');
  const { usePracticeStore } = await import('../../practice/practiceStore');

  assert.equal(START_COUNTDOWN_SECONDS, 10);

  const now = 1_700_000_000_000;
  const startAt = new Date(now + START_COUNTDOWN_SECONDS * 1000).toISOString();

  // (a) Waiting student in lobby sees the 10s countdown overlay
  const lobbyCountdown = resolveStartCountdownDisplay({
    startAt,
    clockOffsetMs: 0,
    clockOffsetReady: true,
    now,
    pathname: '/(student)/lobby',
    isPracticeMode: false,
    handoffPending: false,
    hasHandoffError: false,
  });
  assert.equal(lobbyCountdown.inPractice, false);
  assert.equal(lobbyCountdown.showCountdownOverlay, true);
  assert.equal(lobbyCountdown.visible, true);
  assert.equal(lobbyCountdown.count, 10);
  assert.equal(lobbyCountdown.shouldHandoff, false);

  // (b) Practice students see the same countdown, regardless of the practice flag or route fallback.
  usePracticeStore.getState().setPracticeMode(true);
  assert.equal(usePracticeStore.getState().isPracticeMode, true);

  const practiceBeforeStart = resolveStartCountdownDisplay({
    startAt,
    clockOffsetMs: 0,
    clockOffsetReady: true,
    now,
    pathname: '/practice/exam',
    isPracticeMode: usePracticeStore.getState().isPracticeMode,
    handoffPending: false,
    hasHandoffError: false,
  });
  assert.equal(practiceBeforeStart.inPractice, true);
  assert.equal(practiceBeforeStart.alreadyOnExam, false);
  assert.equal(practiceBeforeStart.showCountdownOverlay, true);
  assert.equal(practiceBeforeStart.visible, true);
  assert.equal(practiceBeforeStart.count, 10);
  assert.equal(practiceBeforeStart.shouldHandoff, false);

  // Pathname fallback also shows the overlay if isPracticeMode was false.
  const practiceByPathname = resolveStartCountdownDisplay({
    startAt,
    clockOffsetMs: 0,
    clockOffsetReady: true,
    now,
    pathname: '/practice/exam',
    isPracticeMode: false,
    handoffPending: false,
    hasHandoffError: false,
  });
  assert.equal(practiceByPathname.inPractice, true);
  assert.equal(practiceByPathname.visible, true);
  assert.equal(practiceByPathname.shouldHandoff, false);

  // At startAt, practice student hands off directly to /(student)/exam (not blocked by alreadyOnExam)
  const practiceAtStart = resolveStartCountdownDisplay({
    startAt,
    clockOffsetMs: 0,
    clockOffsetReady: true,
    now: now + START_COUNTDOWN_SECONDS * 1000,
    pathname: '/practice/exam',
    isPracticeMode: true,
    handoffPending: false,
    hasHandoffError: false,
  });
  assert.equal(practiceAtStart.showCountdownOverlay, false);
  assert.equal(practiceAtStart.visible, false);
  assert.equal(practiceAtStart.shouldHandoff, true);

  const practiceDuringHandoff = resolveStartCountdownDisplay({
    startAt,
    clockOffsetMs: 0,
    clockOffsetReady: true,
    now: now + START_COUNTDOWN_SECONDS * 1000,
    pathname: '/practice/exam',
    isPracticeMode: true,
    handoffPending: true,
    hasHandoffError: false,
  });
  assert.equal(practiceDuringHandoff.visible, true);

  // resetPractice() clears isPracticeMode back to false
  usePracticeStore.getState().resetPractice();
  assert.equal(usePracticeStore.getState().isPracticeMode, false);
});

test('returning to lobby after startAt skips countdown and hands off once directly to exam', async () => {
  const { resolveStartCountdownDisplay } = await import('./examStartCoordinator');

  const now = 1_700_000_050_000;
  const pastStartAt = new Date(now - 15_000).toISOString();

  const lateLobby = resolveStartCountdownDisplay({
    startAt: pastStartAt,
    clockOffsetMs: 0,
    clockOffsetReady: true,
    now,
    pathname: '/(student)/lobby',
    isPracticeMode: false,
    handoffPending: false,
    hasHandoffError: false,
  });
  assert.equal(lateLobby.countingDown, false);
  assert.equal(lateLobby.showCountdownOverlay, false);
  assert.equal(lateLobby.shouldHandoff, true);

  // Already on the real exam -> never shows countdown or re-triggers handoff
  const onRealExam = resolveStartCountdownDisplay({
    startAt: pastStartAt,
    clockOffsetMs: 0,
    clockOffsetReady: true,
    now,
    pathname: '/(student)/exam',
    isPracticeMode: false,
    handoffPending: false,
    hasHandoffError: false,
  });
  assert.equal(onRealExam.alreadyOnExam, true);
  assert.equal(onRealExam.visible, false);
  assert.equal(onRealExam.shouldHandoff, false);

  // Handoff runs once per startAt
  let handoffCount = 0;
  let handoffTriggeredFor: string | null = null;
  for (let tick = 0; tick < 5; tick += 1) {
    if (lateLobby.shouldHandoff && handoffTriggeredFor !== pastStartAt) {
      handoffTriggeredFor = pastStartAt;
      handoffCount += 1;
    }
  }
  assert.equal(handoffCount, 1);
});

test('student who opened practice and returned to lobby sees the full 10s countdown and enters exam at startAt', async () => {
  const {
    EXAM_START_COUNTDOWN_SECONDS,
    resolveStartCountdownDisplay,
    START_COUNTDOWN_SECONDS,
  } = await import('./examStartCoordinator');
  const { usePracticeStore } = await import('../../practice/practiceStore');
  const { useExamStartCountdownStore } = await import('../stores/examStartCountdownStore');

  resetStudentStartTransition();
  useExamStartCountdownStore.getState().clear();
  assert.equal(EXAM_START_COUNTDOWN_SECONDS, 10);
  assert.equal(START_COUNTDOWN_SECONDS, 10);

  // 1. Student opens Try Examination (practice mode)
  usePracticeStore.getState().setPracticeMode(true);
  assert.equal(usePracticeStore.getState().isPracticeMode, true);

  // 2. Student returns to the real student lobby (/lobby), then proctor starts.
  //    Even if isPracticeMode were momentarily stale (layout not yet unmounted),
  //    the lobby route MUST still display the full 10-second countdown overlay.
  const t0 = 1_700_001_000_000;
  const startAt = new Date(t0 + EXAM_START_COUNTDOWN_SECONDS * 1000).toISOString();
  useExamStartCountdownStore.getState().setStartAt(startAt, new Date(t0).toISOString());

  const staleFlagInLobby = resolveStartCountdownDisplay({
    startAt,
    clockOffsetMs: 0,
    clockOffsetReady: true,
    now: t0,
    pathname: '/lobby',
    isPracticeMode: true,
    handoffPending: false,
    hasHandoffError: false,
  });
  assert.equal(staleFlagInLobby.inPractice, false);
  assert.equal(staleFlagInLobby.showCountdownOverlay, true);
  assert.equal(staleFlagInLobby.visible, true);
  assert.equal(staleFlagInLobby.count, 10);
  assert.equal(staleFlagInLobby.shouldHandoff, false);

  // 3. Focus/blur clears isPracticeMode to false; overlay stays visible for the full 10s (10 -> 1)
  usePracticeStore.getState().setPracticeMode(false);
  assert.equal(usePracticeStore.getState().isPracticeMode, false);

  for (let elapsedSec = 0; elapsedSec < EXAM_START_COUNTDOWN_SECONDS; elapsedSec += 1) {
    const tickDisplay = resolveStartCountdownDisplay({
      startAt,
      clockOffsetMs: 0,
      clockOffsetReady: true,
      now: t0 + elapsedSec * 1000,
      pathname: '/lobby',
      isPracticeMode: usePracticeStore.getState().isPracticeMode,
      handoffPending: false,
      hasHandoffError: false,
    });
    assert.equal(tickDisplay.inPractice, false);
    assert.equal(tickDisplay.showCountdownOverlay, true);
    assert.equal(tickDisplay.visible, true);
    assert.equal(tickDisplay.count, EXAM_START_COUNTDOWN_SECONDS - elapsedSec);
    assert.equal(tickDisplay.shouldHandoff, false);
  }

  // 4. At startAt (t = 10s), student hands off to exam without lobby bounce
  const atStart = resolveStartCountdownDisplay({
    startAt,
    clockOffsetMs: 0,
    clockOffsetReady: true,
    now: t0 + EXAM_START_COUNTDOWN_SECONDS * 1000,
    pathname: '/lobby',
    isPracticeMode: false,
    handoffPending: false,
    hasHandoffError: false,
  });
  assert.equal(atStart.shouldHandoff, true);
  assert.equal(claimExamNavigation('session-practice-return', false), true);

  useExamStartCountdownStore.getState().markHandoffPending();
  const duringHandoff = resolveStartCountdownDisplay({
    startAt,
    clockOffsetMs: 0,
    clockOffsetReady: true,
    now: t0 + EXAM_START_COUNTDOWN_SECONDS * 1000 + 200,
    pathname: '/lobby',
    isPracticeMode: false,
    handoffPending: useExamStartCountdownStore.getState().handoffPending,
    hasHandoffError: false,
  });
  assert.equal(duringHandoff.visible, true);

  // 5. Once /(student)/exam mounts and completes handoff, overlay hides cleanly
  useExamStartCountdownStore.getState().completeExamHandoff();
  const onExam = resolveStartCountdownDisplay({
    startAt: useExamStartCountdownStore.getState().startAt,
    clockOffsetMs: 0,
    clockOffsetReady: false,
    now: t0 + EXAM_START_COUNTDOWN_SECONDS * 1000 + 400,
    pathname: '/exam',
    isPracticeMode: false,
    handoffPending: useExamStartCountdownStore.getState().handoffPending,
    hasHandoffError: false,
  });
  assert.equal(onExam.alreadyOnExam, true);
  assert.equal(onExam.visible, false);
  assert.equal(onExam.shouldHandoff, false);
});

test('regression: countdown overlay remains visible for all 10s while student remains on /practice/', async () => {
  const {
    EXAM_START_COUNTDOWN_SECONDS,
    resolveStartCountdownDisplay,
  } = await import('./examStartCoordinator');

  const t0 = 1_700_002_000_000;
  const startAt = new Date(t0 + EXAM_START_COUNTDOWN_SECONDS * 1000).toISOString();

  for (let elapsedSec = 0; elapsedSec < EXAM_START_COUNTDOWN_SECONDS; elapsedSec += 1) {
    const tick = resolveStartCountdownDisplay({
      startAt,
      clockOffsetMs: 0,
      clockOffsetReady: true,
      now: t0 + elapsedSec * 1000,
      pathname: '/practice/exam',
      isPracticeMode: true,
      handoffPending: false,
      hasHandoffError: false,
    });
    assert.equal(tick.inPractice, true);
    assert.equal(tick.showCountdownOverlay, true);
    assert.equal(tick.visible, true);
    assert.equal(tick.count, EXAM_START_COUNTDOWN_SECONDS - elapsedSec);
    assert.equal(tick.shouldHandoff, false);
  }

  // At startAt, practice student still hands off straight to the real exam
  const atStart = resolveStartCountdownDisplay({
    startAt,
    clockOffsetMs: 0,
    clockOffsetReady: true,
    now: t0 + EXAM_START_COUNTDOWN_SECONDS * 1000,
    pathname: '/practice/exam',
    isPracticeMode: true,
    handoffPending: false,
    hasHandoffError: false,
  });
  assert.equal(atStart.inPractice, true);
  assert.equal(atStart.visible, false);
  assert.equal(atStart.shouldHandoff, true);
});

test('start signal resolution accepts valid startAt or startedAt timestamps only', async () => {
  const { resolveStartSignal } = await import('./examStartCoordinator');
  assert.deepEqual(
    resolveStartSignal({
      roomStatus: 'in_progress',
      startAt: 'invalid',
      startedAt: '2026-12-09T01:00:00.000Z',
      serverTime: 'invalid',
    }),
    { startAt: '2026-12-09T01:00:00.000Z' },
  );
  assert.equal(
    resolveStartSignal({
      roomStatus: 'ended',
      authorityStatus: 'ACTIVE',
      startAt: '2026-12-09T01:00:00.000Z',
    }),
    null,
  );
  assert.equal(
    resolveStartSignal({ roomStatus: 'in_progress', startAt: 'invalid' }),
    null,
  );
});

test('countdown store keeps the first start timestamp and clock sample across duplicate or delayed signals', async () => {
  const { useExamStartCountdownStore } = await import('../stores/examStartCountdownStore');
  useExamStartCountdownStore.getState().clear();
  const startAt = '2026-12-09T01:00:10.000Z';
  const initialServerTime = '2026-12-09T01:00:00.000Z';
  useExamStartCountdownStore.getState().setStartAt(startAt);
  assert.equal(useExamStartCountdownStore.getState().clockOffsetReady, false);
  useExamStartCountdownStore.getState().setStartAt(startAt, initialServerTime);
  assert.equal(useExamStartCountdownStore.getState().clockOffsetReady, true);
  const initialState = useExamStartCountdownStore.getState();

  useExamStartCountdownStore.getState().setStartAt(
    '2026-12-09T01:00:15.000Z',
    '2026-12-09T01:00:05.000Z',
  );
  assert.equal(useExamStartCountdownStore.getState().startAt, startAt);
  assert.equal(useExamStartCountdownStore.getState().clockOffsetMs, initialState.clockOffsetMs);

  useExamStartCountdownStore.getState().markHandoffPending();
  useExamStartCountdownStore.getState().setStartAt(startAt, '2026-12-09T01:00:09.000Z');
  assert.equal(useExamStartCountdownStore.getState().handoffPending, true);
  assert.equal(useExamStartCountdownStore.getState().clockOffsetMs, initialState.clockOffsetMs);
  useExamStartCountdownStore.getState().clear();
});
