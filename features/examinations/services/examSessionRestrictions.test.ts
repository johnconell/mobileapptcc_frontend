import assert from 'node:assert/strict';
import test from 'node:test';
import {
  releaseExamSessionRestrictions,
  releaseForExamEnd,
  releaseKioskForNetworkRecovery,
  restoreKioskAfterNetworkRecovery,
} from './examSessionRestrictions';

test('exam restrictions are released once for an explicit lobby exit', async () => {
  let calls = 0;
  await releaseExamSessionRestrictions('lobby_exit', async () => {
    calls += 1;
  }, async () => false);
  assert.equal(calls, 1);
});

test('exam restrictions are released only after submission confirmation', async () => {
  const events: string[] = ['submission_saved'];
  await releaseExamSessionRestrictions('submission_confirmed', async () => {
    events.push('restrictions_released');
  }, async () => false);
  events.push('success_screen');
  assert.deepEqual(events, [
    'submission_saved',
    'restrictions_released',
    'success_screen',
  ]);
});

test('a delayed Android unpin is retried and verified', async () => {
  let releases = 0;
  let reads = 0;
  await releaseExamSessionRestrictions(
    'session_ended',
    async () => {
      releases += 1;
    },
    async () => {
      reads += 1;
      return reads === 1;
    },
  );
  assert.equal(releases, 2);
});

test('submit, timeout, proctor end, force-submit, kick, and reconnect end use the verified unpin path', async () => {
  const releasedReasons: string[] = [];
  for (const path of [
    'submit',
    'timeout',
    'proctor_end',
    'force_submit',
    'kick',
    'reconnect_ended',
  ] as const) {
    await releaseForExamEnd(path, async (reason) => {
      releasedReasons.push(reason);
    });
  }

  assert.deepEqual(releasedReasons, [
    'submission_confirmed',
    'submission_confirmed',
    'submission_confirmed',
    'submission_confirmed',
    'exam_exit',
    'exam_exit',
  ]);
});

test('network recovery releases and verifies Android Lock Task without ending the exam', async () => {
  let locked = true;
  let releases = 0;
  const released = await releaseKioskForNetworkRecovery(
    'android',
    async () => {
      releases += 1;
      locked = false;
    },
    async () => locked,
  );
  assert.equal(released, true);
  assert.equal(releases, 1);
});

test('unsupported iOS recovery does not claim that Guided Access was released', async () => {
  const released = await releaseKioskForNetworkRecovery(
    'ios',
    async () => undefined,
    async () => false,
    () => 'enabled',
    async () => false,
  );
  assert.equal(released, false);
});

test('network recovery restores and verifies Android Lock Task', async () => {
  let locked = false;
  let starts = 0;
  const restored = await restoreKioskAfterNetworkRecovery(
    'android',
    async () => {
      starts += 1;
      locked = true;
    },
    async () => locked,
  );
  assert.equal(restored, true);
  assert.equal(starts, 1);
});

test('unsupported iOS recovery does not claim Guided Access was restored', async () => {
  const restored = await restoreKioskAfterNetworkRecovery(
    'ios',
    async () => undefined,
    async () => false,
    () => 'disabled',
    async () => false,
  );
  assert.equal(restored, false);
});
