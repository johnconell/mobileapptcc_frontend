import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { SecurityRepository } from '@/features/examinations/repositories/SecurityRepository';
import { PeerExamClient } from '@/features/examinations/services/peerExamClient';
import { appStorage } from '@/shared/services/storage';
import { STORAGE_KEYS } from '@/shared/constants';

const incidentStorageKey = 'tcc.security.incidents.enc';
const legacyIncidentStorageKey = 'tcc.exam.guidedAccessIncidents';
const violationCountCacheKey = 'tcc.security.violation-counts.v2';

test.beforeEach(async () => {
  await appStorage.deleteItem(incidentStorageKey);
  await appStorage.deleteItem(legacyIncidentStorageKey);
  await appStorage.deleteItem(violationCountCacheKey);
  await appStorage.setItem(STORAGE_KEYS.participationToken, 'participation-token');
});

test('queued incidents retry after disconnection with the same idempotency key', async (context) => {
  let connected = false;
  const deliveries: Array<Record<string, unknown>> = [];
  context.mock.method(PeerExamClient, 'isActive', async () => true);
  context.mock.method(
    PeerExamClient,
    'request',
    async <T>(_path: string, options?: { body?: unknown }): Promise<T> => {
      deliveries.push(options?.body as Record<string, unknown>);
      if (!connected) throw new Error('proctor temporarily unreachable');
      return { acknowledged: true, violation_count: 1 } as T;
    },
  );

  await SecurityRepository.recordViolation({
    sessionId: 'local-session-1',
    studentId: 'student-1',
    studentName: 'Incident Student',
    type: 'EXIT_EXAMINATION',
    message: 'The examinee left the examination app.',
  });
  await SecurityRepository.flushPending();

  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0]?.local_event_id != null, true);
  const originalTimestamp = deliveries[0]?.occurred_at;

  connected = true;
  await SecurityRepository.flushPending();

  assert.equal(deliveries.length, 2);
  assert.equal(deliveries[0]?.local_event_id, deliveries[1]?.local_event_id);
  assert.equal(deliveries[0]?.occurred_at, originalTimestamp);
  assert.equal(deliveries[1]?.occurred_at, originalTimestamp);
  assert.equal(deliveries[0]?.participation_token, 'participation-token');
  assert.equal('session_id' in (deliveries[1] ?? {}), false);

  const incidents = await SecurityRepository.getViolations('local-session-1');
  assert.equal(incidents.length, 0, 'exit logs do not appear in the official violation counter');
});

test('an unpin incident is saved locally before delivery and retained until acknowledged', async (context) => {
  let connected = false;
  const deliveredIds: unknown[] = [];
  context.mock.method(PeerExamClient, 'isActive', async () => true);
  context.mock.method(
    PeerExamClient,
    'request',
    async <T>(_path: string, options?: { body?: unknown }): Promise<T> => {
      const localIncidents = await SecurityRepository.getViolations('crashed-exam-session');
      assert.equal(localIncidents.some((incident) => incident.type === 'UNPINNED'), true);
      deliveredIds.push((options?.body as Record<string, unknown>)?.local_event_id);
      if (!connected) throw new Error('proctor temporarily unreachable');
      return { acknowledged: true, violation_count: 1 } as T;
    },
  );

  const recorded = await SecurityRepository.recordViolation({
    sessionId: 'crashed-exam-session',
    studentId: 'crashed-exam-student',
    studentName: 'Crash Recovery Student',
    type: 'UNPINNED',
    message: 'The examinee unpinned the app during the examination.',
  });
  assert.equal(recorded.violationCount, 1);
  await SecurityRepository.flushPending();
  assert.equal(deliveredIds.length, 1);
  assert.equal(await SecurityRepository.getViolationCount('crashed-exam-session', 'crashed-exam-student'), 1);

  connected = true;
  await SecurityRepository.flushPending();

  assert.equal(deliveredIds.length, 2);
  assert.equal(deliveredIds[0], deliveredIds[1]);
});

test('only unpin incidents contribute to the official session and student counter', async () => {
  await appStorage.deleteItem(STORAGE_KEYS.participationToken);

  const types = ['EXIT_EXAMINATION', 'UNPINNED'] as const;
  const counts: number[] = [];
  for (const type of types) {
    const result = await SecurityRepository.recordViolation({
      sessionId: 'local-session-shared-count',
      studentId: 'student-shared-count',
      studentName: 'Shared Counter Student',
      type,
      message: `Detected ${type}.`,
    });
    counts.push(result.violationCount);
  }

  assert.deepEqual(counts, [0, 1]);
  const incidents = await SecurityRepository.getViolations('local-session-shared-count');
  assert.deepEqual(incidents.map((incident) => incident.type), ['UNPINNED']);
});

test('server count sync persists a session and student count across repository reads', async () => {
  const count = await SecurityRepository.syncViolationCount(
    'restored-session',
    'restored-student',
    4,
    5,
  );

  assert.equal(count, 4);
  assert.equal(await SecurityRepository.getViolationCount('restored-session', 'restored-student'), 4);
  assert.equal(await SecurityRepository.getMaxViolations(), 5);
  await SecurityRepository.syncViolationCount('restored-session', 'restored-student', 0, 3);
});

test('a lower proctor count cannot reduce the locally persisted violation count', async () => {
  await appStorage.deleteItem(STORAGE_KEYS.participationToken);
  const input = {
    sessionId: 'offline-merge-session',
    studentId: 'offline-merge-student',
    studentName: 'Offline Student',
    type: 'UNPINNED' as const,
    message: 'The examinee unpinned the app during the examination.',
  };
  await SecurityRepository.recordViolation(input);
  await SecurityRepository.recordViolation(input);
  await SecurityRepository.recordViolation(input);
  const fourth = await SecurityRepository.recordViolation(input);
  assert.equal(fourth.violationCount, 4);

  const merged = await SecurityRepository.syncViolationCount(
    input.sessionId,
    input.studentId,
    1,
  );

  assert.equal(merged, 4);
  assert.equal(await SecurityRepository.getViolationCount(input.sessionId, input.studentId), 4);
});

test('an immediate server acknowledgement does not double-count its own incident', async (context) => {
  let serverCount = 0;
  context.mock.method(PeerExamClient, 'isActive', async () => true);
  context.mock.method(
    PeerExamClient,
    'request',
    async <T>(): Promise<T> => ({
      acknowledged: true,
      violation_count: ++serverCount,
    }) as T,
  );

  const inputs = {
    sessionId: 'online-session',
    studentId: 'online-student',
    studentName: 'Online Student',
    type: 'UNPINNED' as const,
    message: 'The examinee unpinned the app during the examination.',
  };
  const first = await SecurityRepository.recordViolation(inputs);
  const second = await SecurityRepository.recordViolation(inputs);
  await SecurityRepository.flushPending();

  assert.deepEqual([first.violationCount, second.violationCount], [1, 2]);
  assert.equal(serverCount, 2);
});

test('a replayed unpin event id is persisted and counted only once', async () => {
  await appStorage.deleteItem(STORAGE_KEYS.participationToken);
  const input = {
    sessionId: 'dedup-session',
    studentId: 'dedup-student',
    studentName: 'Deduplicated Student',
    type: 'UNPINNED' as const,
    message: 'The examinee unpinned the app during the examination.',
    eventId: '7fb8d978-31b6-4cae-9e36-b4f1721dad49',
  };

  const first = await SecurityRepository.recordViolation(input);
  const replay = await SecurityRepository.recordViolation(input);

  assert.equal(first.violationCount, 1);
  assert.equal(replay.violationCount, 1);
  assert.equal(replay.duplicate, true);
  assert.equal((await SecurityRepository.getViolations(input.sessionId)).length, 1);
});
