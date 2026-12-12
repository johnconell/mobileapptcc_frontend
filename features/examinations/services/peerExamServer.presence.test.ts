import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { OfflineExamRepository } from '@/features/synchronization/services/offlineExamRepository';
import { __peerTestHarness } from './peerExamServer';

test('disconnected student heartbeat during in_progress restores to waiting unless startPhase is entered', async (t) => {
  assert.ok(__peerTestHarness, 'peer server test harness is enabled in test mode');

  mock.method(OfflineExamRepository, 'validateRegistrationRoom', async () => ({ ok: true }));
  t.after(() => {
    mock.restoreAll();
    __peerTestHarness?.setSession(null);
  });

  const makeStudent = (registrationId: number, token: string, startPhase: 'waiting' | 'entered') => ({
    registrationId,
    applicantId: registrationId,
    applicantCode: `A-00${registrationId}`,
    fullName: `Student ${registrationId}`,
    email: '',
    programCode: '',
    programName: '',
    avatarInitials: 'ST',
    status: 'disconnected' as const,
    startPhase,
    approvalStatus: 'approved' as const,
    joinedAt: new Date(0).toISOString(),
    startedAt: startPhase === 'entered' ? new Date(0).toISOString() : null,
    lastActivityAt: new Date(0).toISOString(),
    violationCount: 0,
    terminationReason: null,
    answers: {},
    order: ['90'],
    submittedAt: null,
    score: null,
    reconnectCode: null,
    reconnectCodeExpiresAt: null,
    token,
    deviceId: `dev-${registrationId}`,
    isReady: true,
    downloadPercent: 100,
    hashVerified: true,
    moduleReady: true,
  });

  const session = {
    scheduleId: 10,
    roomId: 101,
    examCode: 'TEST-101',
    status: 'in_progress',
    startedAt: new Date(Date.now() - 10_000).toISOString(),
    startAt: new Date(Date.now() - 10_000).toISOString(),
    endsAt: new Date(Date.now() + 3_590_000).toISOString(),
    durationMinutes: 60,
    startSeq: 1,
    violationLimit: 3,
    students: {
      1: makeStudent(1, 'tok-waiting', 'waiting'),
      2: makeStudent(2, 'tok-entered', 'entered'),
    },
    tokenMap: {
      'tok-waiting': 1,
      'tok-entered': 2,
    },
    violations: [],
    violationSeq: 0,
  } as any;

  __peerTestHarness.ensureRoutes();
  __peerTestHarness.setSession(session);

  const waitingRes = await __peerTestHarness.dispatch('POST', '/heartbeat', {
    participation_token: 'tok-waiting',
    device_id: 'dev-1',
  });
  assert.equal(waitingRes.status, 200);
  assert.equal(waitingRes.body.data.myStatus, 'waiting');
  assert.equal(session.students[1].status, 'waiting');

  const enteredRes = await __peerTestHarness.dispatch('POST', '/heartbeat', {
    participation_token: 'tok-entered',
    device_id: 'dev-2',
  });
  assert.equal(enteredRes.status, 200);
  assert.equal(enteredRes.body.data.myStatus, 'taking_exam');
  assert.equal(session.students[2].status, 'taking_exam');
});
