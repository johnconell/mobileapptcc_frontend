import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import { appStorage } from '@/shared/services/storage';
import { authStorageKeys } from '@/features/local-testing/localMode';
import { __peerTestHarness } from '@/features/examinations/services/peerExamServer';
import { OfflineExamRepository, resolvePackQuestionBankId } from '@/features/synchronization/services/offlineExamRepository';
import { OfflineStore, type OfflineQueuedResult, type OfflinePack } from '@/features/synchronization/services/offlineStore';
import { makeLocalFixtures, makeOfflinePackFromLocalState } from '@/features/local-testing/fixtures';

const RESULT_STORAGE_KEY = 'tcc.offline.results.enc';

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function delayResultStorage(milliseconds: number, failFirstWrite = false): () => void {
  const getItem = appStorage.getItem;
  const setItem = appStorage.setItem;
  let shouldFailWrite = failFirstWrite;

  appStorage.getItem = async (key) => {
    if (key === RESULT_STORAGE_KEY) await delay(milliseconds);
    return getItem(key);
  };
  appStorage.setItem = async (key, value) => {
    if (key === RESULT_STORAGE_KEY) {
      await delay(milliseconds);
      if (shouldFailWrite) {
        shouldFailWrite = false;
        throw new Error('Simulated result storage write failure.');
      }
    }
    return setItem(key, value);
  };

  return () => {
    appStorage.getItem = getItem;
    appStorage.setItem = setItem;
  };
}

function makeQueuedResult(
  localId: string,
  applicantCode: string,
): OfflineQueuedResult {
  return {
    local_id: localId,
    applicant_code: applicantCode,
    applicant_name: applicantCode,
    examination_schedule_id: 101,
    attendance_status: 'present',
    result_status: 'completed',
    score: 85,
    items_correct: 34,
    items_total: 40,
    answers: [{ exam_question_id: 5001, selected_answer: 'A', is_correct: true }],
    submitted_at: '2026-11-02T09:00:00.000Z',
    synced: false,
  };
}

function setupSubmitHarness(studentCount: number) {
  const peerTestHarness = __peerTestHarness;
  if (!peerTestHarness) throw new Error('Peer server test harness is unavailable.');
  peerTestHarness.ensureRoutes();

  const pack = makeOfflinePackFromLocalState(
    makeLocalFixtures(new Date('2026-11-02T08:00:00.000Z')),
    901,
  );
  const registrations = pack.registrations.slice(0, studentCount);
  const students: Record<number, Record<string, unknown>> = {};
  const tokenMap: Record<string, number> = {};

  registrations.forEach((registration) => {
    const applicant = pack.applicants.find(
      (candidate) => Number(candidate.id) === Number(registration.applicant_id),
    );
    if (!applicant) throw new Error(`Missing applicant for registration ${registration.id}.`);
    const token = `submit-test-token-${registration.id}`;
    students[registration.id] = {
      registrationId: registration.id,
      applicantId: applicant.id,
      applicantCode: applicant.applicant_code,
      fullName: applicant.applicant_code,
      email: '',
      programCode: '',
      programName: '',
      avatarInitials: 'ST',
      token,
      status: 'taking_exam',
      approvalStatus: 'approved',
      joinedAt: new Date(0).toISOString(),
      startedAt: new Date(0).toISOString(),
      lastActivityAt: new Date(0).toISOString(),
      violationCount: 0,
      terminationReason: null,
      answers: {},
      choiceMaps: {},
      order: [],
      submittedAt: null,
      score: null,
      reconnectCode: null,
      reconnectCodeExpiresAt: null,
      isReady: true,
      packageHash: null,
      downloadPercent: 100,
      hashVerified: true,
      moduleReady: true,
      startPhase: 'entered',
      assignedExamSet: registration.exam_set,
    };
    tokenMap[token] = registration.id;
  });

  const getPack = mock.method(OfflineStore, 'getPack', async () => pack);
  const savePeerSession = mock.method(OfflineStore, 'savePeerSession', async () => {});
  peerTestHarness.setSession({
    scheduleId: Number(pack.schedules[0].id),
    roomId: Number(registrations[0].assigned_room_id),
    examCode: 'TESTCODE',
    status: 'in_progress',
    openedAt: new Date(0).toISOString(),
    startedAt: new Date(0).toISOString(),
    endedAt: null,
    durationMinutes: 60,
    violationLimit: 3,
    students,
    tokenMap,
    violations: [],
    violationSeq: 0,
  } as any);

  return {
    submit: (index: number, idempotencyKey: string) => {
      const registration = registrations[index];
      if (!registration) throw new Error(`No registration for student index ${index}.`);
      const token = `submit-test-token-${registration.id}`;
      return peerTestHarness.dispatch('POST', '/submit', {
        participation_token: token,
        idempotency_key: idempotencyKey,
        answers: {},
      });
    },
    restore: () => {
      peerTestHarness.setSession(null);
      savePeerSession.mock.restore();
      getPack.mock.restore();
    },
  };
}

/**
 * Offline pack + cloud sync integration tests.
 */
describe('sync logic integration', () => {
  it('parses examination code from METCC QR JSON (sync/join contract)', () => {
    const raw = JSON.stringify({ examinationCode: 'k7m2p9qx', sessionId: 1 });
    const parsed = JSON.parse(raw) as { examinationCode?: string };
    assert.equal(String(parsed.examinationCode).trim().toUpperCase(), 'K7M2P9QX');
  });

  it('exam-day pack download persists schedule + questions locally', async () => {
    // Authenticate as Proctor 1 (ID 901) so OfflineStore authorizes access to the pack
    await appStorage.setItem(authStorageKeys().session, JSON.stringify({ id: 901, email: 'proctor1.local@tcc.test' }));

    const fixtures = makeLocalFixtures(new Date('2026-11-02T08:00:00.000Z'));
    const pack = makeOfflinePackFromLocalState(fixtures, 901);

    // Save pack locally into encrypted storage
    await OfflineStore.savePack(pack);

    // Verify stored pack matches
    const retrieved = await OfflineStore.getPack();
    assert.ok(retrieved != null);
    assert.equal(retrieved.pack_version, 1);
    assert.equal(retrieved.schedules.length, 1);
    assert.equal(retrieved.schedules[0].id, 101);
    assert.equal(retrieved.applicants.length, 15);
    assert.equal(retrieved.registrations.length, 15);
    assert.equal(retrieved.question_banks.length, 1);
    assert.equal(retrieved.question_banks[0].subjects[0].questions.length, 40);
    assert.equal(retrieved.examination_settings?.duration_minutes, 60);

    const summary = await OfflineStore.getPackSummary();
    assert.equal(summary.schedules, 1);
    assert.equal(summary.students, 15);
    assert.equal(summary.questions, 40);
  });

  it('pending results queue stores offline result and reports unsynced', async () => {
    await OfflineStore.clearResults();

    const queuedResult: OfflineQueuedResult = {
      local_id: 'local-res-001',
      applicant_code: 'APP-2026-0001',
      applicant_name: 'Applicant01 Santos',
      examination_schedule_id: 101,
      attendance_status: 'present',
      result_status: 'completed',
      score: 85,
      items_correct: 34,
      items_total: 40,
      answers: [
        { exam_question_id: 5001, selected_answer: 'A', is_correct: true },
        { exam_question_id: 5002, selected_answer: 'C', is_correct: true },
      ],
      submitted_at: '2026-11-02T09:00:00.000Z',
      synced: false,
    };

    await OfflineStore.queueResult(queuedResult);

    const pending = await OfflineStore.pendingResults();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].local_id, 'local-res-001');
    assert.equal(pending[0].applicant_code, 'APP-2026-0001');
    assert.equal(pending[0].synced, false);
    assert.equal(pending[0].score, 85);
    await OfflineStore.clearResults();
  });

  it('keeps six simultaneous result writes and acknowledges only after each write', async () => {
    await OfflineStore.clearResults();
    const server = setupSubmitHarness(6);
    const restoreStorage = delayResultStorage(5);
    try {
      const submissions = Array.from({ length: 6 }, (_, index) =>
        `simultaneous-${index + 1}`,
      );
      const acknowledgements = await Promise.all(
        submissions.map((idempotencyKey, index) => server.submit(index, idempotencyKey)),
      );
      const saved = await OfflineStore.getResults();

      assert.equal(acknowledgements.filter((ack) => ack.body.data?.submitted === true).length, 6);
      assert.equal(saved.length, 6);
      assert.deepEqual(
        saved.map((row) => row.local_id).sort(),
        submissions.sort(),
      );
    } finally {
      restoreStorage();
      server.restore();
      await OfflineStore.clearResults();
    }
  });

  it('stores one row when the same examinee retries concurrently', async () => {
    await OfflineStore.clearResults();
    const server = setupSubmitHarness(1);
    const restoreStorage = delayResultStorage(5);
    try {
      const acknowledgements = await Promise.all(
        [0, 1].map(() => server.submit(0, 'simultaneous-retry')),
      );

      assert.equal(acknowledgements.filter((ack) => ack.body.data?.submitted === true).length, 2);
      assert.equal((await OfflineStore.getResults()).length, 1);
    } finally {
      restoreStorage();
      server.restore();
      await OfflineStore.clearResults();
    }
  });

  it('does not acknowledge a failed result write and releases the queue for the next submission', async () => {
    await OfflineStore.clearResults();
    const server = setupSubmitHarness(2);
    const restoreStorage = delayResultStorage(5, true);
    try {
      const failedAck = await server.submit(0, 'failed-write').then(
        (response) => response.body.data?.submitted === true,
        () => false,
      );
      const nextAck = await server.submit(1, 'after-failed-write').then(
        (response) => response.body.data?.submitted === true,
        () => false,
      );

      assert.equal(failedAck, false);
      assert.equal(nextAck, true);
      assert.deepEqual((await OfflineStore.getResults()).map((row) => row.local_id), ['after-failed-write']);
    } finally {
      restoreStorage();
      server.restore();
      await OfflineStore.clearResults();
    }
  });

  it('preserves sync updates while a new result is queued', async () => {
    await OfflineStore.clearResults();
    const synced = makeQueuedResult('sync-existing', 'APP-SYNCED');
    const failed = makeQueuedResult('failed-existing', 'APP-FAILED-SYNC');
    await OfflineStore.queueResult(synced);
    await OfflineStore.queueResult(failed);

    const restoreStorage = delayResultStorage(5);
    try {
      await Promise.all([
        OfflineStore.markSynced([synced.local_id]),
        OfflineStore.updateResultSyncStatus([failed.local_id], 'failed', 'Retry required.'),
        OfflineStore.queueResult(makeQueuedResult('new-during-sync', 'APP-NEW')),
      ]);

      const results = await OfflineStore.getResults();
      const byId = new Map(results.map((row) => [row.local_id, row]));
      assert.equal(results.length, 3);
      assert.equal(byId.get(synced.local_id)?.synced, true);
      assert.equal(byId.get(synced.local_id)?.sync_status, 'synced');
      assert.equal(byId.get(failed.local_id)?.sync_status, 'failed');
      assert.equal(byId.get(failed.local_id)?.sync_error, 'Retry required.');
      assert.equal(byId.get('new-during-sync')?.synced, false);
    } finally {
      restoreStorage();
      await OfflineStore.clearResults();
    }
  });

  it('preserves malformed legacy queue records during status saves for recovery', async () => {
    await OfflineStore.clearResults();
    const legacyRow: OfflineQueuedResult = {
      local_id: 'legacy-invalid-schedule',
      applicant_code: 'APP-LEGACY',
      attendance_status: 'present',
      result_status: 'completed',
      score: 75,
      items_correct: 30,
      items_total: 40,
      answers: [],
      submitted_at: '2026-11-02T09:00:00.000Z',
      synced: false,
      examination_schedule_id: Number.NaN,
    };

    await OfflineStore.saveResults([legacyRow]);
    await OfflineStore.updateResultSyncStatus(
      [legacyRow.local_id],
      'failed',
      'Invalid schedule ID; preserved for recovery.',
    );

    const saved = await OfflineStore.getResults();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].local_id, legacyRow.local_id);
    assert.equal(saved[0].sync_status, 'failed');
    assert.equal(saved[0].examination_schedule_id, null);
    await OfflineStore.clearResults();
  });

  it('resolves a date-key schedule against the student registration before queueing', async () => {
    await OfflineStore.clearResults();
    await appStorage.setItem(
      authStorageKeys().session,
      JSON.stringify({ id: 901, email: 'proctor1.local@tcc.test' }),
    );
    const fixtures = makeLocalFixtures(new Date('2026-11-02T08:00:00.000Z'));
    const pack = makeOfflinePackFromLocalState(fixtures, 901);
    await OfflineStore.savePack(pack);

    const applicant = pack.applicants[0];
    const registration = pack.registrations.find(
      (row) => Number(row.applicant_id) === Number(applicant.id),
    );
    assert.ok(registration);

    const result = await OfflineExamRepository.submitLocal({
      scheduleId: 'offline-date-2026-11-02-tcc-entrance-examination',
      applicantCode: applicant.applicant_code,
      answers: {},
    });

    assert.equal(result.examination_schedule_id, registration.examination_schedule_id);
    assert.equal(result.exam_set, registration.exam_set ?? undefined);
    await OfflineStore.clearResults();
  });

  it('conflicting results do not replace the first queued attempt', async () => {
    await OfflineStore.clearResults();
    const queuedResult: OfflineQueuedResult = {
      local_id: 'local-res-protected',
      applicant_code: 'APP-PROTECTED',
      applicant_name: 'Student Santos',
      examination_schedule_id: 909,
      attendance_status: 'present',
      result_status: 'completed',
      score: 85,
      items_correct: 34,
      items_total: 40,
      answers: [
        { exam_question_id: 5001, selected_answer: 'A', is_correct: true },
      ],
      submitted_at: '2026-11-02T09:00:00.000Z',
      synced: false,
    };
    await OfflineStore.queueResult(queuedResult);

    await assert.rejects(
      OfflineStore.queueResult({
        ...queuedResult,
        local_id: 'local-res-conflict',
        score: 0,
        answers: [
          { exam_question_id: 5001, selected_answer: 'B', is_correct: false },
        ],
      }),
      /saved result was preserved/,
    );

    const rows = await OfflineStore.getResults();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].local_id, 'local-res-protected');
    assert.equal(rows[0].score, 85);
    assert.equal(rows[0].answers[0].selected_answer, 'A');
    await OfflineStore.clearResults();
  });

  it('proctor push sync marks rows synced on cloud 200', async () => {
    await OfflineStore.clearResults();
    await OfflineStore.queueResult({
      local_id: 'local-res-001',
      applicant_code: 'APP-2026-0001',
      applicant_name: 'Applicant01 Santos',
      examination_schedule_id: 101,
      attendance_status: 'present',
      result_status: 'completed',
      score: 85,
      items_correct: 34,
      items_total: 40,
      answers: [
        { exam_question_id: 5001, selected_answer: 'A', is_correct: true },
      ],
      submitted_at: '2026-11-02T09:00:00.000Z',
      synced: false,
    });
    // Current queue has local-res-001
    const pendingBefore = await OfflineStore.pendingResults();
    assert.equal(pendingBefore.length, 1);
    assert.equal(pendingBefore[0].local_id, 'local-res-001');

    // Simulate successful cloud push
    await OfflineStore.markSynced(['local-res-001']);

    // Verify pending results is now empty
    const pendingAfter = await OfflineStore.pendingResults();
    assert.equal(pendingAfter.length, 0);

    // Verify result is still stored but marked synced: true
    const allResults = await OfflineStore.getResults();
    const syncedItem = allResults.find((r) => r.local_id === 'local-res-001');
    assert.ok(syncedItem != null);
    assert.equal(syncedItem.synced, true);
    await OfflineStore.clearResults();
  });

  it('resolvePackQuestionBankId resolves active_question_bank_id or active bank from pack', () => {
    assert.equal(resolvePackQuestionBankId(null), null);
    assert.equal(resolvePackQuestionBankId(undefined), null);

    // Explicit active_question_bank_id
    const packExplicit: Partial<OfflinePack> = {
      active_question_bank_id: 42,
      question_banks: [{ id: 10, title: 'Bank 10', is_active: true, subjects: [] }],
    };
    assert.equal(resolvePackQuestionBankId(packExplicit as OfflinePack), 42);

    // Fallback to active question_banks
    const packFallbackActive: Partial<OfflinePack> = {
      active_question_bank_id: null,
      question_banks: [
        { id: 5, title: 'Inactive', is_active: false, subjects: [] },
        { id: 15, title: 'Active Bank', is_active: true, subjects: [] },
      ],
    };
    assert.equal(resolvePackQuestionBankId(packFallbackActive as OfflinePack), 15);

    // Fallback to first question bank if none explicitly active
    const packFirstFallback: Partial<OfflinePack> = {
      question_banks: [
        { id: 7, title: 'Bank 7', is_active: false, subjects: [] },
      ],
    };
    assert.equal(resolvePackQuestionBankId(packFirstFallback as OfflinePack), 7);
  });
});
