import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decidePeerRecoveryAction,
  comparePeerWifiSsid,
  isSamePeerNetworkSnapshot,
  peerReconnectRetryDelay,
  probeSavedTargetThenCurrentSubnet,
  shouldRecoverForNetworkChange,
  updatePeerTargetFromDiscovery,
  type PeerNetworkSnapshot,
} from './peerAutoReconnectPolicy';

const wifiA: PeerNetworkSnapshot = {
  type: 'wifi',
  isConnected: true,
  ssid: 'Exam A',
  ipAddress: '192.168.10.24',
};

test('starts recovery for Wi-Fi-to-Wi-Fi SSID or IP changes', () => {
  assert.equal(
    shouldRecoverForNetworkChange(wifiA, {
      ...wifiA,
      ssid: 'Exam B',
      ipAddress: '192.168.20.24',
    }),
    true,
  );
  assert.equal(
    shouldRecoverForNetworkChange(
      { ...wifiA, ssid: null, ipAddress: null },
      { ...wifiA, ssid: null, ipAddress: null },
    ),
    true,
  );
  assert.equal(shouldRecoverForNetworkChange(null, wifiA), false);
});

test('runs foreground recovery immediately and queues it behind an in-flight request', () => {
  assert.equal(
    decidePeerRecoveryAction({
      enabled: true,
      inFlight: true,
    }),
    'queue',
  );
  assert.equal(
    decidePeerRecoveryAction({
      enabled: true,
      inFlight: false,
    }),
    'run',
  );
  assert.equal(
    isSamePeerNetworkSnapshot(wifiA, { ...wifiA }),
    true,
  );
});

test('uses short bounded recovery retry intervals', () => {
  assert.deepEqual(
    [0, 1, 2, 3, 10].map(peerReconnectRetryDelay),
    [2000, 3000, 5000, 5000, 5000],
  );
});

test('reads the student IP after the saved-host probe before scanning its subnet', async () => {
  let currentIp = '192.168.10.24';
  const calls: string[] = [];

  const result = await probeSavedTargetThenCurrentSubnet(
    async () => {
      calls.push('saved-host');
      currentIp = '192.168.20.24';
      return null;
    },
    async () => {
      calls.push('read-current-ip');
      return currentIp;
    },
    async (ip) => {
      calls.push(`scan:${ip}`);
      return ip.startsWith('192.168.20.') ? 'proctor-found' : null;
    },
  );

  assert.equal(result, 'proctor-found');
  assert.deepEqual(calls, ['saved-host', 'read-current-ip', 'scan:192.168.20.24']);
});

test('does not scan when the saved proctor target responds', async () => {
  let scanned = false;
  const result = await probeSavedTargetThenCurrentSubnet(
    async () => 'saved-target',
    async () => '192.168.20.24',
    async () => {
      scanned = true;
      return null;
    },
  );

  assert.equal(result, 'saved-target');
  assert.equal(scanned, false);
});

test('discovery updates the address and SSID only for the same pinned room', () => {
  const current = {
    code: 'ABCD1234',
    peerPublicKey: 'a'.repeat(64),
    scheduleId: 7,
    roomId: 3,
  };
  const discovered = {
    host: '192.168.20.10',
    port: 9777,
    code: 'abcd1234',
    peerPublicKey: 'A'.repeat(64),
    scheduleId: 7,
    roomId: 3,
    wifiSsid: '"Exam B"',
  };

  assert.deepEqual(updatePeerTargetFromDiscovery(current, discovered), {
    ...discovered,
    code: 'ABCD1234',
    peerPublicKey: 'a'.repeat(64),
    wifiSsid: 'Exam B',
  });
  assert.equal(
    updatePeerTargetFromDiscovery(current, { ...discovered, roomId: 4 }),
    null,
  );
  assert.equal(
    updatePeerTargetFromDiscovery(current, { ...discovered, peerPublicKey: 'b'.repeat(64) }),
    null,
  );
});

test('a stale QR SSID is not classified as a student network violation before rediscovery', () => {
  assert.equal(comparePeerWifiSsid('Exam B', 'Exam A', false), 'unverified_mismatch');
  assert.equal(comparePeerWifiSsid('Exam B', 'Exam B', true), 'match');
  assert.equal(comparePeerWifiSsid('Guest Wi-Fi', 'Exam B', true), 'mismatch');
});
