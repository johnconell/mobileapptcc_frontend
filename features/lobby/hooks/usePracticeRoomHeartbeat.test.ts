import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { runPracticeHeartbeatTick } from './usePracticeRoomHeartbeat';
import { resolveHeartbeatMonitoringStatus } from '@/features/monitoring/services/studentHeartbeatStatus';
import { OfflineExamRepository } from '@/features/synchronization/services/offlineExamRepository';
import { __peerTestHarness } from '@/features/examinations/services/peerExamServer';

test('practice heartbeat keeps student status Waiting past 20s and forwards startAt once', async (t) => {
  assert.ok(__peerTestHarness, 'peer server test harness is enabled');
  mock.method(OfflineExamRepository, 'validateRegistrationRoom', async () => ({ ok: true }));
  t.after(() => {
    mock.restoreAll();
    __peerTestHarness?.setSession(null);
  });

  const t0 = Date.now() - 25_000;
  const session = {
    scheduleId: 10,
    roomId: 101,
    examCode: 'TEST-101',
    status: 'lobby_open',
    startedAt: null,
    startAt: null,
    endsAt: null,
    durationMinutes: 60,
    startSeq: 0,
    violationLimit: 3,
    students: {
      1: {
        registrationId: 1,
        applicantId: 1,
        applicantCode: 'A-001',
        fullName: 'Student One',
        email: '',
        programCode: '',
        programName: '',
        avatarInitials: 'ST',
        status: 'waiting',
        startPhase: 'waiting',
        approvalStatus: 'approved',
        joinedAt: new Date(t0).toISOString(),
        startedAt: null,
        lastActivityAt: new Date(t0).toISOString(),
        violationCount: 0,
        terminationReason: null,
        answers: {},
        order: ['90'],
        submittedAt: null,
        score: null,
        reconnectCode: null,
        reconnectCodeExpiresAt: null,
        token: 'tok-practice',
        deviceId: 'dev-1',
        isReady: true,
        downloadPercent: 100,
        hashVerified: true,
        moduleReady: true,
      },
    },
    tokenMap: { 'tok-practice': 1 },
    violations: [],
    violationSeq: 0,
  } as any;

  __peerTestHarness.ensureRoutes();
  __peerTestHarness.setSession(session);

  // Without a practice heartbeat, 25s elapsed would mark them disconnected.
  assert.equal(
    resolveHeartbeatMonitoringStatus(session.students[1].status, session.students[1].lastActivityAt),
    'disconnected',
  );

  let receivedStartAt: string | null = null;
  let receivedServerTime: string | undefined;
  const sendMockHeartbeat = async () => {
    const res = await __peerTestHarness!.dispatch('POST', '/heartbeat', {
      participation_token: 'tok-practice',
      device_id: 'dev-1',
    });
    return { ok: true, ...res.body.data };
  };

  const shouldContinue = await runPracticeHeartbeatTick('1', {
    sendHeartbeat: sendMockHeartbeat,
    setStartAt: (startAt, serverTime) => {
      receivedStartAt = startAt;
      receivedServerTime = serverTime;
    },
  });

  assert.equal(shouldContinue, true);
  assert.equal(receivedStartAt, null);
  assert.equal(
    resolveHeartbeatMonitoringStatus(session.students[1].status, session.students[1].lastActivityAt),
    'waiting',
  );

  // When proctor starts exam, practice heartbeat forwards startAt to countdown store.
  session.status = 'in_progress';
  session.startAt = new Date(Date.now() + 5_000).toISOString();
  const afterStart = await runPracticeHeartbeatTick('1', {
    sendHeartbeat: sendMockHeartbeat,
    setStartAt: (startAt, serverTime) => {
      receivedStartAt = startAt;
      receivedServerTime = serverTime;
    },
  });

  assert.equal(afterStart, true);
  assert.equal(receivedStartAt, session.startAt);
  assert.ok(receivedServerTime);
});

test('practice heartbeat stops on submission, removal, or room end', async () => {
  const stopReasons: string[] = [];

  const submitted = await runPracticeHeartbeatTick('1', {
    sendHeartbeat: async () => ({ ok: true, submissionConfirmed: true, myStatus: 'finished' }),
    setStartAt: () => undefined,
    onStop: (r) => stopReasons.push(r),
  });
  assert.equal(submitted, false);

  const removed = await runPracticeHeartbeatTick('1', {
    sendHeartbeat: async () => ({ ok: false, removed: true, myStatus: 'terminated' }),
    setStartAt: () => undefined,
    onStop: (r) => stopReasons.push(r),
  });
  assert.equal(removed, false);

  const ended = await runPracticeHeartbeatTick('1', {
    sendHeartbeat: async () => ({ ok: true, roomStatus: 'ended', status: 'ended' }),
    setStartAt: () => undefined,
    onStop: (r) => stopReasons.push(r),
  });
  assert.equal(ended, false);

  assert.deepEqual(stopReasons, ['submitted', 'removed', 'ended']);
});
