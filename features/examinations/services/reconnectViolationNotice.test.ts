import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyHeartbeatViolationPulse,
  applyReconnectViolationPulse,
  initialReconnectNoticeState,
  markReconnectNoticeDisconnected,
} from './reconnectViolationNotice';

test('10s heartbeat does not show or consume the reconnect violation notice', () => {
  let state = initialReconnectNoticeState();

  // Periodic heartbeats run while violation count is > 0
  const hb1 = applyHeartbeatViolationPulse(state);
  state = hb1.state;
  assert.equal(hb1.shouldShow, false);
  assert.equal(state.shownForCurrentReconnect, false);

  // Student goes offline and then reconnects
  state = markReconnectNoticeDisconnected();
  const reconnect1 = applyReconnectViolationPulse(state, {
    violationCount: 1,
    maxViolations: 3,
  });
  state = reconnect1.state;
  assert.equal(reconnect1.shouldShow, true);
  assert.equal(reconnect1.message, 'You have 1 of 3 violations.');

  // Duplicate reconnect callback for the same reconnect must not show twice
  const reconnect1Duplicate = applyReconnectViolationPulse(state, {
    violationCount: 1,
    maxViolations: 3,
  });
  assert.equal(reconnect1Duplicate.shouldShow, false);

  // Disconnecting again resets the shown flag for the next reconnect
  state = markReconnectNoticeDisconnected();
  const reconnect2 = applyReconnectViolationPulse(state, {
    violationCount: 2,
    maxViolations: 5,
  });
  assert.equal(reconnect2.shouldShow, true);
  assert.equal(reconnect2.message, 'You have 2 of 5 violations.');
});

test('reconnect notice stays hidden when violation count is 0 or exam is ending', () => {
  const zeroResult = applyReconnectViolationPulse(initialReconnectNoticeState(), {
    violationCount: 0,
    maxViolations: 3,
  });
  assert.equal(zeroResult.shouldShow, false);

  const endingResult = applyReconnectViolationPulse(initialReconnectNoticeState(), {
    violationCount: 3,
    maxViolations: 3,
    isEndingExam: true,
  });
  assert.equal(endingResult.shouldShow, false);
});
