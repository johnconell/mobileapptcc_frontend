import assert from 'node:assert/strict';
import { describe, it, beforeEach } from 'node:test';
import {
  PeerExamServer,
  __peerTestHarness,
} from '@/features/examinations/services/peerExamServer';
import { appStorage } from '@/shared/services/storage';
import { authStorageKeys } from '@/features/local-testing/localMode';
import { OfflineStore } from '@/features/synchronization/services/offlineStore';
import { makeLocalFixtures, makeOfflinePackFromLocalState } from '@/features/local-testing/fixtures';
import { createPeerIdentity } from '@/features/examinations/services/peerTransportCrypto';
import { resolveHeartbeatMonitoringStatus } from '@/features/monitoring/services/studentHeartbeatStatus';

const harness = __peerTestHarness!;

describe('PeerExamServer /heartbeat presence & status recovery (Problem 1)', () => {
  beforeEach(async () => {
    harness.resetRateLimits();
    harness.ensureRoutes();
    await OfflineStore.clearResults();

    await appStorage.setItem(
      authStorageKeys().session,
      JSON.stringify({ id: 901, email: 'proctor1.local@tcc.test' }),
    );
    const fixtures = makeLocalFixtures(new Date(), { useCurrentTimeWindow: true });
    const pack = makeOfflinePackFromLocalState(fixtures, 901);
    await OfflineStore.savePack(pack);
  });

  function makeSession(status: 'lobby_open' | 'in_progress', students: Record<number, any>) {
    const identity = createPeerIdentity('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef');
    const tokenMap: Record<string, number> = {};
    for (const [regId, s] of Object.entries(students)) {
      if (s.token) tokenMap[s.token] = Number(regId);
    }
    return {
      scheduleId: 101,
      roomId: 201,
      examCode: 'ROOM1234',
      status,
      openedAt: new Date().toISOString(),
      startedAt: status === 'in_progress' ? new Date().toISOString() : null,
      endedAt: null,
      durationMinutes: 60,
      violationLimit: 5,
      startSeq: status === 'in_progress' ? 1 : 0,
      peerIdentityPrivateKey: identity.privateKey,
      peerIdentityPublicKey: identity.publicKey,
      violations: [],
      violationSeq: 0,
      tokenMap,
      students,
      transferredTokens: {},
      removedStudents: {},
    };
  }

  function makeStudent(overrides: Record<string, any> = {}) {
    return {
      registrationId: 1001,
      applicantId: 1,
      applicantCode: 'APP-2026-0001',
      fullName: 'Applicant01 Santos',
      email: 'applicant01@example.test',
      programCode: 'BSIT',
      programName: 'Bachelor of Science in Information Technology',
      avatarInitials: 'AS',
      deviceId: 'phone-1',
      token: 'token-1001',
      status: 'waiting',
      approvalStatus: 'approved',
      joinedAt: new Date(Date.now() - 60_000).toISOString(),
      lastActivityAt: new Date(Date.now() - 25_000).toISOString(),
      violationCount: 0,
      terminationReason: null,
      answers: {},
      order: [],
      flags: {},
      currentIndex: 0,
      navMode: 'scroll',
      deadline: null,
      submittedAt: null,
      downloadPercent: 100,
      hashVerified: true,
      moduleReady: true,
      isReady: true,
      transferGrant: null,
      ...overrides,
    };
  }

  it('steady-state /heartbeat invalidates snapshot cache so lastActivityAt stays fresh', async () => {
    const staleAt = new Date(Date.now() - 25_000).toISOString();
    harness.setSession(makeSession('lobby_open', {
      1001: makeStudent({ lastActivityAt: staleAt }),
    }));

    // Warm the snapshot cache with the stale timestamp
    const beforeSnap = await PeerExamServer.snapshot();
    assert.ok(beforeSnap);
    const beforeStudent = beforeSnap.students.find((s) => s.id === '1001');
    assert.equal(beforeStudent?.status, 'disconnected');

    // Steady-state heartbeat (no readiness change)
    const res = await harness.dispatch('POST', '/heartbeat', {
      participation_token: 'token-1001',
      device_id: 'phone-1',
      download_percent: 100,
      hash_verified: true,
      module_ready: true,
    });
    assert.equal(res.status, 200);

    const afterSnap = await PeerExamServer.snapshot();
    assert.ok(afterSnap);
    const afterStudent = afterSnap.students.find((s) => s.id === '1001');
    assert.ok(afterStudent);
    assert.notEqual(afterStudent.lastActivityAt, staleAt);
    assert.equal(
      resolveHeartbeatMonitoringStatus(afterStudent.status, afterStudent.lastActivityAt, Date.now()),
      'waiting',
    );
  });

  it('restores disconnected student to waiting in lobby_open and taking_exam in in_progress', async () => {
    harness.setSession(makeSession('lobby_open', {
      1001: makeStudent({ status: 'disconnected' }),
    }));

    const lobbyRes = await harness.dispatch('POST', '/heartbeat', {
      participation_token: 'token-1001',
      device_id: 'phone-1',
      download_percent: 100,
      hash_verified: true,
      module_ready: true,
    });
    assert.equal(lobbyRes.status, 200);
    assert.equal(lobbyRes.body.data.myStatus, 'waiting');
    const persistedLobby = await OfflineStore.getPeerSession<any>();
    assert.equal(persistedLobby?.students?.[1001]?.status, 'waiting');

    harness.setSession(makeSession('in_progress', {
      1001: makeStudent({ status: 'disconnected', startPhase: 'entered' }),
    }));

    const examRes = await harness.dispatch('POST', '/heartbeat', {
      participation_token: 'token-1001',
      device_id: 'phone-1',
      download_percent: 100,
      hash_verified: true,
      module_ready: true,
    });
    assert.equal(examRes.status, 200);
    assert.equal(examRes.body.data.myStatus, 'taking_exam');
    const persistedExam = await OfflineStore.getPeerSession<any>();
    assert.equal(persistedExam?.students?.[1001]?.status, 'taking_exam');
  });

  it('clears pending throttled heartbeat notify timer when server stops', async () => {
    harness.setSession(makeSession('lobby_open', {
      1001: makeStudent({ status: 'waiting' }),
    }));

    let notifyCount = 0;
    const unsub = PeerExamServer.subscribe(() => {
      notifyCount += 1;
    });
    try {
      // First steady-state heartbeat may trigger immediate notify; second schedules trailing timer.
      await harness.dispatch('POST', '/heartbeat', {
        participation_token: 'token-1001',
        device_id: 'phone-1',
        download_percent: 100,
        hash_verified: true,
        module_ready: true,
      });
      await harness.dispatch('POST', '/heartbeat', {
        participation_token: 'token-1001',
        device_id: 'phone-1',
        download_percent: 100,
        hash_verified: true,
        module_ready: true,
      });
      const countAtStop = notifyCount;
      await PeerExamServer.stop();
      // stop() itself calls notify() once synchronously; no extra notify should fire after shutdown.
      const countRightAfterStop = notifyCount;
      assert.ok(countRightAfterStop >= countAtStop);
      await new Promise((r) => setTimeout(r, 1300));
      assert.equal(notifyCount, countRightAfterStop);
    } finally {
      unsub();
    }
  });

  it('never restores terminated, declined, removed, transferred, or finished students and rejects wrong device', async () => {
    const sess = makeSession('in_progress', {
      1001: makeStudent({ status: 'terminated', token: 'tok-term' }),
      1002: makeStudent({ registrationId: 1002, applicantCode: 'APP-2', status: 'declined', approvalStatus: 'declined', token: 'tok-decl' }),
      1003: makeStudent({ registrationId: 1003, applicantCode: 'APP-3', status: 'finished', submittedAt: new Date().toISOString(), submissionConfirmed: true, token: 'tok-fin' }),
      1004: makeStudent({ registrationId: 1004, applicantCode: 'APP-4', status: 'waiting', token: 'tok-dev', deviceId: 'phone-1' }),
    });
    sess.removedStudents = { 'tok-rem': { reason: 'Removed by proctor', removedAt: new Date().toISOString() } };
    sess.transferredTokens = { 'tok-xfer': true };
    harness.setSession(sess);

    const termRes = await harness.dispatch('POST', '/heartbeat', { participation_token: 'tok-term', device_id: 'phone-1' });
    assert.equal(termRes.status, 403);

    const declRes = await harness.dispatch('POST', '/heartbeat', { participation_token: 'tok-decl', device_id: 'phone-1' });
    assert.equal(declRes.status, 403);

    const remRes = await harness.dispatch('POST', '/heartbeat', { participation_token: 'tok-rem', device_id: 'phone-1' });
    assert.equal(remRes.status, 403);

    const xferRes = await harness.dispatch('POST', '/heartbeat', { participation_token: 'tok-xfer', device_id: 'phone-1' });
    assert.equal(xferRes.status, 403);

    const finRes = await harness.dispatch('POST', '/heartbeat', { participation_token: 'tok-fin', device_id: 'phone-1' });
    assert.equal(finRes.status, 200);
    assert.equal(finRes.body.data.myStatus, 'finished');

    const wrongDevRes = await harness.dispatch('POST', '/heartbeat', { participation_token: 'tok-dev', device_id: 'other-phone' });
    assert.equal(wrongDevRes.status, 403);
  });

  it('restores disconnected student on /lobby, /questions, /answers, /ack-start and promotes waiting/disconnected to taking_exam (Problem 2)', async () => {
    const staleAt = new Date(Date.now() - 25_000).toISOString();
    // 1. /lobby in lobby_open restores disconnected -> waiting
    harness.setSession(makeSession('lobby_open', {
      1001: makeStudent({ status: 'disconnected', lastActivityAt: staleAt }),
    }));
    const lobbyRes = await harness.dispatch('GET', '/lobby', undefined, { participation_token: 'token-1001' });
    assert.equal(lobbyRes.status, 200);
    assert.equal(lobbyRes.body.data.my_status, 'waiting');
    assert.notEqual(harness.getSession()?.students[1001].lastActivityAt, staleAt);

    // 2. GET /questions and POST /questions in in_progress restore disconnected -> taking_exam when already entered
    harness.setSession(makeSession('in_progress', {
      1001: makeStudent({ status: 'disconnected', startPhase: 'entered', lastActivityAt: staleAt }),
    }));
    const qGetRes = await harness.dispatch('GET', '/questions', undefined, { participation_token: 'token-1001' });
    assert.equal(qGetRes.status, 200);
    assert.equal(harness.getSession()?.students[1001].status, 'taking_exam');

    harness.setSession(makeSession('in_progress', {
      1001: makeStudent({ status: 'disconnected', startPhase: 'entered', lastActivityAt: staleAt }),
    }));
    const qPostRes = await harness.dispatch('POST', '/questions', { participation_token: 'token-1001' });
    assert.equal(qPostRes.status, 200);
    assert.equal(harness.getSession()?.students[1001].status, 'taking_exam');

    // 3. /answers promotes waiting -> taking_exam and disconnected -> taking_exam
    harness.setSession(makeSession('in_progress', {
      1001: makeStudent({ status: 'waiting', lastActivityAt: staleAt }),
    }));
    const ansWaitRes = await harness.dispatch('POST', '/answers', {
      participation_token: 'token-1001',
      answers: { q1: 'A' },
      checkpoint_version: 1,
    });
    assert.equal(ansWaitRes.status, 200);
    assert.equal(harness.getSession()?.students[1001].status, 'taking_exam');

    harness.setSession(makeSession('in_progress', {
      1001: makeStudent({ status: 'disconnected', lastActivityAt: staleAt }),
    }));
    const ansDiscRes = await harness.dispatch('POST', '/answers', {
      participation_token: 'token-1001',
      answers: { q1: 'B' },
      checkpoint_version: 1,
    });
    assert.equal(ansDiscRes.status, 200);
    assert.equal(harness.getSession()?.students[1001].status, 'taking_exam');

    // 4. /ack-start (entered) promotes waiting and disconnected -> taking_exam
    harness.setSession(makeSession('in_progress', {
      1001: makeStudent({ status: 'disconnected', lastActivityAt: staleAt }),
    }));
    const ackRes = await harness.dispatch('POST', '/ack-start', {
      participation_token: 'token-1001',
      phase: 'entered',
    });
    assert.equal(ackRes.status, 200);
    assert.equal(harness.getSession()?.students[1001].status, 'taking_exam');
  });

  it('terminated, declined, removed, transferred, and submitted students cannot be revived by /lobby, /questions, /answers, /ack-start, or /submit (Problem 2)', async () => {
    const sess = makeSession('in_progress', {
      1001: makeStudent({ status: 'terminated', token: 'tok-term' }),
      1002: makeStudent({ registrationId: 1002, applicantCode: 'APP-2', status: 'declined', approvalStatus: 'declined', token: 'tok-decl' }),
      1003: makeStudent({ registrationId: 1003, applicantCode: 'APP-3', status: 'finished', submittedAt: new Date().toISOString(), submissionConfirmed: true, token: 'tok-fin' }),
    });
    sess.removedStudents = { 'tok-rem': { reason: 'Removed by proctor', removedAt: new Date().toISOString() } };
    sess.transferredTokens = { 'tok-xfer': true };
    harness.setSession(sess);

    const rejectedTokens = ['tok-term', 'tok-decl', 'tok-rem', 'tok-xfer'];
    for (const tok of rejectedTokens) {
      assert.equal((await harness.dispatch('GET', '/lobby', undefined, { participation_token: tok })).status, 403);
      assert.equal((await harness.dispatch('GET', '/questions', undefined, { participation_token: tok })).status, 403);
      assert.equal((await harness.dispatch('POST', '/questions', { participation_token: tok })).status, 403);
      assert.equal((await harness.dispatch('POST', '/answers', { participation_token: tok, answers: { q1: 'A' }, checkpoint_version: 1 })).status, 403);
      assert.equal((await harness.dispatch('POST', '/ack-start', { participation_token: tok, phase: 'entered' })).status, 403);
    }

    // Submitted/finished student cannot be revived or modify answers
    assert.equal((await harness.dispatch('GET', '/questions', undefined, { participation_token: 'tok-fin' })).status, 403);
    assert.equal((await harness.dispatch('POST', '/questions', { participation_token: 'tok-fin' })).status, 403);
    assert.equal((await harness.dispatch('POST', '/answers', { participation_token: 'tok-fin', answers: { q1: 'A' }, checkpoint_version: 1 })).status, 403);
    const finLobby = await harness.dispatch('GET', '/lobby', undefined, { participation_token: 'tok-fin' });
    assert.equal(finLobby.status, 200);
    assert.equal(finLobby.body.data.my_status, 'finished');
    const finAck = await harness.dispatch('POST', '/ack-start', { participation_token: 'tok-fin', phase: 'entered' });
    assert.equal(finAck.status, 200);
    assert.equal(harness.getSession()?.students[1003].status, 'finished');

    // /submit keeps terminated status as terminated and rejects declined/removed/transferred
    for (const tok of ['tok-decl', 'tok-rem', 'tok-xfer']) {
      const subRes = await harness.dispatch('POST', '/submit', {
        participation_token: tok,
        idempotency_key: 'sub-key-123456',
        answers: { q1: 'A' },
      });
      assert.equal(subRes.status, 403);
    }
    const termSubmit = await harness.dispatch('POST', '/submit', {
      participation_token: 'tok-term',
      idempotency_key: 'sub-term-123456',
      final_reason: 'proctor_terminated',
      answers: { q1: 'A' },
    });
    assert.equal(termSubmit.status, 200);
    assert.equal(harness.getSession()?.students[1001].status, 'terminated');
  });

  it('does not refresh lastActivityAt for terminated, declined, or finished students', async () => {
    const oldTs = '2026-01-01T00:00:00.000Z';
    const sess = makeSession('in_progress', {
      1001: makeStudent({ status: 'terminated', token: 'tok-term', lastActivityAt: oldTs }),
      1002: makeStudent({ registrationId: 1002, applicantCode: 'APP-2', status: 'declined', approvalStatus: 'declined', token: 'tok-decl', lastActivityAt: oldTs }),
      1003: makeStudent({ registrationId: 1003, applicantCode: 'APP-3', status: 'finished', submittedAt: oldTs, submissionConfirmed: true, token: 'tok-fin', lastActivityAt: oldTs }),
    });
    harness.setSession(sess);

    await harness.dispatch('POST', '/heartbeat', { participation_token: 'tok-term', device_id: 'phone-1' });
    await harness.dispatch('POST', '/heartbeat', { participation_token: 'tok-decl', device_id: 'phone-1' });
    await harness.dispatch('POST', '/heartbeat', { participation_token: 'tok-fin', device_id: 'phone-1' });
    await harness.dispatch('GET', '/lobby', undefined, { participation_token: 'tok-fin' });
    await harness.dispatch('POST', '/ack-start', { participation_token: 'tok-fin', phase: 'entered' });

    assert.equal(harness.getSession()?.students[1001].lastActivityAt, oldTs);
    assert.equal(harness.getSession()?.students[1002].lastActivityAt, oldTs);
    assert.equal(harness.getSession()?.students[1003].lastActivityAt, oldTs);
  });
});
