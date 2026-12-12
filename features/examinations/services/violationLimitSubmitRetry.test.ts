import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createViolationLimitSubmitRetry,
  VIOLATION_SUBMIT_RETRY_DELAY_MS,
} from './violationLimitSubmitRetry';

test('a failed violation-limit finalization clears its in-flight lock and retries until saved', async () => {
  const scheduled: Array<{ callback: () => void; delay: number }> = [];
  let attempts = 0;
  const retry = createViolationLimitSubmitRetry({
    schedule: (callback, delay) => {
      scheduled.push({ callback, delay });
      return scheduled.length as unknown as ReturnType<typeof setTimeout>;
    },
    cancel: () => undefined,
  });

  retry.start(async () => {
    attempts += 1;
    if (attempts === 1) throw new Error('local storage temporarily unavailable');
  });
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(retry.isActive(), true);
  assert.equal(retry.isInFlight(), false);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].delay, VIOLATION_SUBMIT_RETRY_DELAY_MS);

  scheduled[0].callback();
  await new Promise<void>((resolve) => setImmediate(resolve));

  assert.equal(attempts, 2);
  assert.equal(retry.isActive(), false);
  assert.equal(retry.isInFlight(), false);
});

test('a repeated trigger while a violation-limit submission is in flight cannot duplicate it', async () => {
  let attempts = 0;
  let resolveAttempt: (() => void) | undefined;
  const retry = createViolationLimitSubmitRetry();
  const operation = () => {
    attempts += 1;
    return new Promise<void>((resolve) => {
      resolveAttempt = resolve;
    });
  };

  retry.start(operation);
  retry.start(operation);
  assert.equal(attempts, 1);
  resolveAttempt?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(retry.isActive(), false);
});
