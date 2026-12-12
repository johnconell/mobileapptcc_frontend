import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clampViolationLimit,
  DEFAULT_MAX_VIOLATIONS,
  formatViolationCounter,
  MAX_MAX_VIOLATIONS,
  MIN_MAX_VIOLATIONS,
  OFFICIAL_MAX_VIOLATIONS,
  persistViolationLimit,
  resolveRoomViolationLimit,
  resolveViolationLimit,
  shouldAutoSubmitForViolation,
} from './violationLimit';

test('default violation limit is 3 with safe clamp range 1..20', () => {
  assert.equal(DEFAULT_MAX_VIOLATIONS, 3);
  assert.equal(OFFICIAL_MAX_VIOLATIONS, 3);
  assert.equal(MIN_MAX_VIOLATIONS, 1);
  assert.equal(MAX_MAX_VIOLATIONS, 20);
});

test('first and second unpinning do not submit; the third auto-submits when limit is 3', () => {
  assert.equal(shouldAutoSubmitForViolation(1, 3), false);
  assert.equal(shouldAutoSubmitForViolation(2, 3), false);
  assert.equal(shouldAutoSubmitForViolation(3, 3), true);
});

test('admin-configured limits in 1..20 are respected and out-of-range values are clamped', () => {
  assert.equal(clampViolationLimit(1), 1);
  assert.equal(clampViolationLimit(5), 5);
  assert.equal(clampViolationLimit(20), 20);
  assert.equal(clampViolationLimit(0), 1);
  assert.equal(clampViolationLimit(-4), 1);
  assert.equal(clampViolationLimit(99), 20);
  assert.equal(shouldAutoSubmitForViolation(3, 5), false);
  assert.equal(shouldAutoSubmitForViolation(5, 5), true);
  assert.equal(shouldAutoSubmitForViolation(1, 1), true);
});

test('missing or invalid pack value defaults to three', () => {
  assert.equal(clampViolationLimit(undefined), 3);
  assert.equal(clampViolationLimit(null), 3);
  assert.equal(clampViolationLimit(''), 3);
  assert.equal(clampViolationLimit(Number.NaN), 3);
  assert.equal(shouldAutoSubmitForViolation(3, undefined), true);
});

test('persisted admin limit is resolved across restarts', async () => {
  await persistViolationLimit(5);
  assert.equal(await resolveViolationLimit(), 5);
  await persistViolationLimit(3);
  assert.equal(await resolveViolationLimit(), 3);
});

test('warning counter shows the configured limit', () => {
  assert.equal(formatViolationCounter(2, 5), 'Violation 2 of 5');
  assert.equal(formatViolationCounter(2, undefined), 'Violation 2 of 3');
});

test('room limit resolution preserves session limit or uses pack limit', () => {
  assert.equal(resolveRoomViolationLimit(5), 5);
  assert.equal(resolveRoomViolationLimit(2, 5), 5);
  assert.equal(resolveRoomViolationLimit(undefined, undefined), 3);
});
