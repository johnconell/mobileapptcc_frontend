import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Mirrors the synchronous useRef + React disabled state pattern used in
 * app/(student)/completed.tsx (goHome) and app/(student)/submitting.tsx
 * (handleExit, handleManualRetry, closeMaxViolationNotice).
 */
function createGuardedButtonHarness<T>(action: () => Promise<T> | T) {
  const inFlightRef = { current: false };
  let disabled = false;
  let calls = 0;

  const onPress = async () => {
    if (inFlightRef.current || disabled) return { skipped: true as const };
    inFlightRef.current = true;
    disabled = true;
    calls += 1;
    try {
      const result = await action();
      return { skipped: false as const, result };
    } finally {
      inFlightRef.current = false;
      disabled = false;
    }
  };

  return {
    onPress,
    isDisabled: () => disabled,
    isInFlight: () => inFlightRef.current,
    getCallCount: () => calls,
  };
}

test('Step 6 button guard: double-tap in same tick fires handler once and disables while in flight', async () => {
  let resolveAction!: () => void;
  const pendingPromise = new Promise<void>((resolve) => {
    resolveAction = resolve;
  });

  const harness = createGuardedButtonHarness(() => pendingPromise);

  assert.equal(harness.isDisabled(), false);

  // Simulate two rapid taps before React re-renders
  const firstTap = harness.onPress();
  assert.equal(harness.isInFlight(), true);
  assert.equal(harness.isDisabled(), true);

  const secondTap = harness.onPress();
  const thirdTap = harness.onPress();

  assert.equal(harness.getCallCount(), 1);
  assert.deepEqual(await secondTap, { skipped: true });
  assert.deepEqual(await thirdTap, { skipped: true });

  resolveAction();
  assert.deepEqual(await firstTap, { skipped: false, result: undefined });
  assert.equal(harness.isInFlight(), false);
  assert.equal(harness.isDisabled(), false);
});

test('Step 6 button guard: releases ref and disabled state in finally after an error so retry succeeds', async () => {
  let attempt = 0;
  const harness = createGuardedButtonHarness(async () => {
    attempt += 1;
    if (attempt === 1) {
      throw new Error('simulated failure');
    }
    return 'ok';
  });

  await assert.rejects(() => harness.onPress(), /simulated failure/);
  assert.equal(harness.isInFlight(), false);
  assert.equal(harness.isDisabled(), false);

  const retryResult = await harness.onPress();
  assert.deepEqual(retryResult, { skipped: false, result: 'ok' });
  assert.equal(harness.getCallCount(), 2);
});

test('Step 6 live screens: layout, tap targets, safe-area, Poppins font, and ref guards', () => {
  const root = path.resolve(__dirname, '../..');
  const submittingSource = fs.readFileSync(
    path.join(root, 'app/(student)/submitting.tsx'),
    'utf8',
  );
  const completedSource = fs.readFileSync(
    path.join(root, 'app/(student)/completed.tsx'),
    'utf8',
  );

  // 1. primaryButton is full-width (alignSelf: 'stretch', minHeight: 46) without flex: 1
  const primaryMatch = submittingSource.match(/primaryButton:\s*\{[^}]*\}/);
  assert.ok(primaryMatch, 'primaryButton style block should exist');
  assert.match(primaryMatch[0], /alignSelf:\s*'stretch'/);
  assert.match(primaryMatch[0], /(?:minH|h)eight:\s*46/);
  assert.doesNotMatch(primaryMatch[0], /flex:\s*1/);

  // 2. Synchronous useRef guards + finally blocks exist for all Step 6 actions
  assert.match(completedSource, /goHomeInFlightRef/);
  assert.match(completedSource, /disabled=\{isReturningHome\}/);
  assert.match(completedSource, /loading=\{isReturningHome\}/);
  assert.match(submittingSource, /exitInFlightRef/);
  assert.match(submittingSource, /manualRetryInFlightRef/);
  assert.match(submittingSource, /closeNoticeInFlightRef/);

  // 3. Proof modal close button is at least 44x44
  const closeBtnMatch = submittingSource.match(/modalCloseButton:\s*\{[^}]*\}/);
  assert.ok(closeBtnMatch, 'modalCloseButton style block should exist');
  assert.match(closeBtnMatch[0], /minWidth:\s*44/);
  assert.match(closeBtnMatch[0], /minHeight:\s*44/);

  // 4. Safe area insets used in submitting.tsx Proof modal
  assert.match(submittingSource, /useSafeAreaInsets/);
  assert.match(submittingSource, /insets\.bottom/);

  // 5. No fontWeight: '600' remaining in submitting.tsx; Poppins_600SemiBold used
  assert.doesNotMatch(submittingSource, /fontWeight:\s*'600'/);
  assert.match(submittingSource, /Poppins_600SemiBold/);
});
