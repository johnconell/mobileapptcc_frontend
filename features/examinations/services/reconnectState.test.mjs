import assert from 'node:assert/strict';
import test from 'node:test';
import { computeReconnectState } from './reconnectState.ts';

test('a proctor disconnect shows the lost state without changing exam or pin state', () => {
  const result = computeReconnectState({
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

  assert.deepEqual(result, { variant: 'proctor', state: 'lost' });
});

test('reconnected proctor prompt stays visible after the transient success flag expires', () => {
  const result = computeReconnectState({
    connectionInterrupted: false,
    disconnectReason: null,
    proctorDisconnectConfirmed: false,
    proctorConnectedState: true,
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

  assert.deepEqual(result, { variant: 'proctor', state: 'restored' });
});
