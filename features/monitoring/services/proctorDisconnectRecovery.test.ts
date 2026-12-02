import assert from 'node:assert/strict';
import test from 'node:test';
import { observeProctorDisconnectProbe } from './proctorDisconnectRecovery';

const matchingNetworkFailure = {
  wifiConnected: true,
  peerActive: true,
  currentSsid: '"Exam LAN"',
  expectedSsid: 'Exam LAN',
  peerReachable: false,
};

test('confirms proctor loss only after repeated failures on the known exam Wi-Fi', () => {
  const first = observeProctorDisconnectProbe(0, matchingNetworkFailure);
  assert.deepEqual(first, { failures: 1, confirmed: false });

  const second = observeProctorDisconnectProbe(first.failures, matchingNetworkFailure);
  assert.deepEqual(second, { failures: 2, confirmed: true });
});

test('does not authorize recovery for student Wi-Fi loss, another SSID, or unknown SSID', () => {
  for (const probe of [
    { ...matchingNetworkFailure, wifiConnected: false },
    { ...matchingNetworkFailure, currentSsid: 'Guest Wi-Fi' },
    { ...matchingNetworkFailure, currentSsid: '<unknown ssid>' },
  ]) {
    assert.deepEqual(observeProctorDisconnectProbe(1, probe), {
      failures: 0,
      confirmed: false,
    });
  }
});

test('a successful peer check clears the consecutive failure count', () => {
  assert.deepEqual(
    observeProctorDisconnectProbe(1, { ...matchingNetworkFailure, peerReachable: true }),
    { failures: 0, confirmed: false },
  );
});
