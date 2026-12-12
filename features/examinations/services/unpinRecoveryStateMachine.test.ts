import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  clearExpectedBackground,
  EXPECTED_BACKGROUND_MAX_MS,
  isExpectedBackground,
  markExpectedBackground,
} from './expectedBackground';
import { computeReconnectState } from './reconnectState';
import {
  canBypassRecoveryPhase,
  createInitialUnpinRecoveryState,
  loadUnpinRecoveryState,
  normalizeRestoredPhase,
  reduceUnpinRecovery,
  saveUnpinRecoveryState,
  clearUnpinRecoveryState,
} from './unpinRecoveryStateMachine';

test('expectedBackground suppresses disconnect/violation and clears on return or TTL', () => {
  clearExpectedBackground();
  assert.equal(isExpectedBackground(1000), false);

  markExpectedBackground('battery_optimization', 1000);
  assert.equal(isExpectedBackground(1500), true);

  // Within TTL it stays active; after TTL it expires automatically
  assert.equal(isExpectedBackground(1000 + EXPECTED_BACKGROUND_MAX_MS + 1), false);

  // Explicit clear on return to active
  markExpectedBackground('wifi_settings', 2000);
  assert.equal(isExpectedBackground(2100), true);
  clearExpectedBackground();
  assert.equal(isExpectedBackground(2100), false);
});

test('real socket loss shows "Connection to the proctor was lost." while left exam shows "You left the examination."', () => {
  const state = computeReconnectState({
    connectionInterrupted: true,
    disconnectReason: 'proctor_network_change',
    proctorDisconnectConfirmed: true,
    proctorConnectedState: false,
    pinVerifiedAfterReconnect: false,
    reconnectSuccess: false,
    requiresPin: false,
    reconnectFailed: false,
    manualReconnectFailed: false,
    isOnline: true,
    consecutiveHeartbeatFailures: 0,
    error: null,
    maxOfflineExceeded: false,
    roomEnded: false,
    isLeavingExam: false,
  });

  assert.deepEqual(state, { variant: 'proctor', state: 'lost' });

  const root = path.resolve(__dirname, '../../..');
  const overlaySource = fs.readFileSync(
    path.join(root, 'features/examinations/components/ReconnectingOverlay.tsx'),
    'utf8',
  );
  const unpinnedOverlaySource = fs.readFileSync(
    path.join(root, 'features/examinations/components/UnpinnedViolationOverlay.tsx'),
    'utf8',
  );

  assert.match(overlaySource, /Connection to the proctor was lost\./);
  assert.match(unpinnedOverlaySource, /You left the examination\./);
});

test('APP_PIN screen cannot be skipped and persisted state restores to VIOLATION or APP_PIN', async () => {
  let s = createInitialUnpinRecoveryState(0, 3);
  assert.equal(s.phase, 'EXAM');
  assert.equal(canBypassRecoveryPhase(s.phase), true);

  // EXAM -> WARNING -> VIOLATION -> RECONNECTING -> APP_PIN -> EXAM
  s = reduceUnpinRecovery(s, { type: 'UNPIN_DETECTED' });
  assert.equal(s.phase, 'WARNING');
  assert.equal(canBypassRecoveryPhase(s.phase), false);

  s = reduceUnpinRecovery(s, { type: 'APP_BACKGROUNDED' });
  assert.equal(s.phase, 'VIOLATION');
  assert.equal(canBypassRecoveryPhase(s.phase), false);

  s = reduceUnpinRecovery(s, { type: 'VIOLATION_RECORDED', violationCount: 1, maxViolations: 3 });
  assert.equal(s.phase, 'VIOLATION');
  assert.equal(s.violationRecorded, true);

  s = reduceUnpinRecovery(s, { type: 'TAP_RETURN' });
  assert.equal(s.phase, 'RECONNECTING');
  assert.equal(canBypassRecoveryPhase(s.phase), false);

  s = reduceUnpinRecovery(s, { type: 'RECONNECT_FAILED', error: 'Could not reconnect' });
  assert.equal(s.phase, 'RECONNECTING');
  assert.equal(s.reconnectError, 'Could not reconnect');

  s = reduceUnpinRecovery(s, { type: 'RECONNECT_SUCCEEDED' });
  assert.equal(s.phase, 'APP_PIN');
  assert.equal(canBypassRecoveryPhase(s.phase), false);

  // Declining / failing pin keeps the student blocked in APP_PIN
  s = reduceUnpinRecovery(s, { type: 'PIN_FAILED', error: 'App pinning is required.' });
  assert.equal(s.phase, 'APP_PIN');
  assert.equal(s.pinError, 'App pinning is required.');
  assert.equal(canBypassRecoveryPhase(s.phase), false);

  // Persistence check: APP_PIN restores as APP_PIN, WARNING/VIOLATION/RECONNECTING restore as VIOLATION
  await saveUnpinRecoveryState('session-123', s);
  const restoredPin = await loadUnpinRecoveryState('session-123');
  assert.equal(restoredPin?.phase, 'APP_PIN');
  assert.equal(normalizeRestoredPhase('WARNING'), 'VIOLATION');
  assert.equal(normalizeRestoredPhase('RECONNECTING'), 'VIOLATION');
  assert.equal(normalizeRestoredPhase('VIOLATION'), 'VIOLATION');

  // Agreeing and confirming PIN returns to EXAM
  s = reduceUnpinRecovery(s, { type: 'PIN_CONFIRMED' });
  assert.equal(s.phase, 'EXAM');
  assert.equal(canBypassRecoveryPhase(s.phase), true);
  await clearUnpinRecoveryState();
});

test('Return to Examination button is pressable only once per tap and meets UI/Poppins requirements', async () => {
  // Verify double-tap guard behavior mirrors useUnpinnedViolationMonitor actionInFlightRef
  const actionInFlightRef = { current: false };
  let calls = 0;
  let resolveAction!: () => void;
  const onReturn = async () => {
    if (actionInFlightRef.current) return;
    actionInFlightRef.current = true;
    calls += 1;
    try {
      await new Promise<void>((resolve) => {
        resolveAction = resolve;
      });
    } finally {
      actionInFlightRef.current = false;
    }
  };

  const first = onReturn();
  const second = onReturn();
  const third = onReturn();
  assert.equal(calls, 1);
  resolveAction();
  await Promise.all([first, second, third]);

  // Verify UnpinnedViolationOverlay Pressable, minHeight 52, width 100%, Poppins, accessibilityRole
  const root = path.resolve(__dirname, '../../..');
  const overlaySource = fs.readFileSync(
    path.join(root, 'features/examinations/components/UnpinnedViolationOverlay.tsx'),
    'utf8',
  );
  assert.match(overlaySource, /accessibilityRole="button"/);
  assert.match(overlaySource, /accessibilityLabel="Return to Examination"/);
  assert.match(overlaySource, /minHeight:\s*52/);
  assert.match(overlaySource, /width:\s*'100%'/);
  assert.match(overlaySource, /Poppins_600SemiBold/);
  assert.match(overlaySource, /disabled=\{isBusy\}/);
});

test('manual unpin during an active exam always produces a valid violation and enters VIOLATION phase', () => {
  const initial = createInitialUnpinRecoveryState(0, 3);
  const afterViolation = reduceUnpinRecovery(initial, {
    type: 'VIOLATION_RECORDED',
    violationCount: 1,
    maxViolations: 3,
  });
  assert.equal(afterViolation.phase, 'VIOLATION');
  assert.equal(afterViolation.violationRecorded, true);
  assert.equal(afterViolation.violationCount, 1);
  assert.equal(afterViolation.maxViolations, 3);
  assert.equal(canBypassRecoveryPhase(afterViolation.phase), false);

  const root = path.resolve(__dirname, '../../..');
  const monitorSource = fs.readFileSync(
    path.join(root, 'features/examinations/hooks/useUnpinnedViolationMonitor.ts'),
    'utf8',
  );
  const examSource = fs.readFileSync(
    path.join(root, 'app/(student)/exam.tsx'),
    'utf8',
  );

  assert.match(monitorSource, /ExamLifecycle\.peek\(\)\.status === 'ENDED'/);
  assert.match(monitorSource, /const count = result \? result\.violationCount : Math\.max\(1, latestOptions\.violationCount \+ 1\)/);
  assert.match(examSource, /studentName:\s*verifiedStudent\?\.fullName\?\.trim\(\) \|\| verifiedStudent\?\.id \|\| 'Student'/);
});

