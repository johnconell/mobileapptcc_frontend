import assert from 'node:assert/strict';
import test from 'node:test';
import { consumeViolationOverlayBack, createViolationWarningContent } from './violationWarning';
import { dispatchViolationLimitAction } from './unpinnedViolation';

test('first warning uses live count and leaves two violations', () => {
  const content = createViolationWarningContent(1, 3);
  assert.ok(content);
  assert.equal(content.counterLabel, 'VIOLATION 1 OF 3');
  assert.equal(content.remainingLabel, '2 violations left before auto-submit');
  assert.equal(content.consequence, "At 3 of 3 your exam is submitted automatically, even if you haven't finished.");
});

test('max minus one shows the last warning copy', () => {
  const content = createViolationWarningContent(2, 3);
  assert.ok(content);
  assert.equal(content.counterLabel, 'VIOLATION 2 OF 3');
  assert.equal(content.remainingLabel, '1 violation left before auto-submit');
  assert.equal(content.isLastWarning, true);
  assert.equal(content.consequence, 'One more violation and your exam is submitted automatically.');
});

test('maximum violation has no warning content and triggers auto-submit', () => {
  let warningCount = 0;
  let submitCount = 0;
  assert.equal(createViolationWarningContent(3, 3), null);
  const action = dispatchViolationLimitAction(3, 3, {
    showWarning: () => warningCount += 1,
    forceSubmit: () => submitCount += 1,
  });
  assert.equal(action, 'force_submit');
  assert.equal(warningCount, 0);
  assert.equal(submitCount, 1);
});

test('hardware Back is consumed while the warning is visible', () => {
  assert.equal(consumeViolationOverlayBack(true), true);
  assert.equal(consumeViolationOverlayBack(false), false);
});
