import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canRecordExitAttempt,
  dispatchViolationLimitAction,
  initialPinMonitorState,
  observePinState,
} from './unpinnedViolation';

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
