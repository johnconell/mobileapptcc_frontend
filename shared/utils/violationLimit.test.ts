import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clampViolationLimit,
  formatViolationCounter,
  resolveRoomViolationLimit,
  shouldAutoSubmitForViolation,
} from './violationLimit';

test('limit 3 triggers auto-submit on the third violation', () => {
  assert.equal(shouldAutoSubmitForViolation(2, 3), false);
  assert.equal(shouldAutoSubmitForViolation(3, 3), true);
});

test('limit 5 does not submit on the third violation and submits on the fifth', () => {
  assert.equal(shouldAutoSubmitForViolation(3, 5), false);
  assert.equal(shouldAutoSubmitForViolation(5, 5), true);
});

test('missing pack value defaults to three', () => {
  assert.equal(clampViolationLimit(undefined), 3);
  assert.equal(shouldAutoSubmitForViolation(3, undefined), true);
});

test('warning counter uses the configured limit', () => {
  assert.equal(formatViolationCounter(2, 5), 'Violation 2 of 5');
});

test('an open room keeps its captured limit when a later pack changes', () => {
  assert.equal(resolveRoomViolationLimit(5), 5);
  assert.equal(resolveRoomViolationLimit(2, 5), 5);
});
