import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveHeartbeatMonitoringStatus, STUDENT_HEARTBEAT_TIMEOUT_MS } from './studentHeartbeatStatus';

test('proctor monitoring status follows the latest heartbeat age', () => {
  const now = 1_800_000_000_000;
  const recentHeartbeat = new Date(now - STUDENT_HEARTBEAT_TIMEOUT_MS + 1).toISOString();
  const staleHeartbeat = new Date(now - STUDENT_HEARTBEAT_TIMEOUT_MS - 1).toISOString();

  assert.equal(resolveHeartbeatMonitoringStatus('taking_exam', recentHeartbeat, now), 'taking_exam');
  assert.equal(resolveHeartbeatMonitoringStatus('waiting', recentHeartbeat, now), 'waiting');
  assert.equal(resolveHeartbeatMonitoringStatus('taking_exam', staleHeartbeat, now), 'disconnected');
  assert.equal(resolveHeartbeatMonitoringStatus('taking_exam', null, now), 'disconnected');
  assert.equal(resolveHeartbeatMonitoringStatus('finished', staleHeartbeat, now), 'finished');
  assert.equal(resolveHeartbeatMonitoringStatus('not_arrived', null, now), 'not_arrived');
});
