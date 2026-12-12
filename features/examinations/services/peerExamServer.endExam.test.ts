import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { OfflineExamRepository } from '@/features/synchronization/services/offlineExamRepository';
import { OfflineStore } from '@/features/synchronization/services/offlineStore';
import { ExamSecurityService } from './ExamSecurityService';
import { __peerTestHarness, PeerExamServer } from './peerExamServer';

test('ending an exam queues a result for every student still answering', async () => {
  assert.ok(__peerTestHarness, 'peer server test harness is enabled in test mode');
  const queued: Array<Record<string, any>> = [];
  const pack = {
    schedules: [{ id: 10, title: 'Entrance Examination', rooms_managed: true, rooms: [{ id: 101, room_name: 'Room 101' }] }],
    registrations: [
      { id: 1, examination_schedule_id: 10, applicant_id: 1, assigned_room_id: 101, exam_set: 'Set 1' },
      { id: 2, examination_schedule_id: 10, applicant_id: 2, assigned_room_id: 101, exam_set: 'Set 1' },
    ],
    applicants: [
      { id: 1, applicant_code: 'A-001', name: 'Student One' },
      { id: 2, applicant_code: 'A-002', name: 'Student Two' },
    ],
    question_banks: [{
      id: 3,
      is_active: true,
      subjects: [{
        is_active: true,
        questions: [{ id: 90, stem: 'Question', options: ['A', 'B'], correct_answer: 'A' }],
      }],
    }],
  } as any;
  const student = (registrationId: number, applicantCode: string, answer: string) => ({
    registrationId,
    applicantId: registrationId,
    applicantCode,
    fullName: `Student ${registrationId}`,
    email: '',
    programCode: '',
    programName: '',
    avatarInitials: 'ST',
    status: 'taking_exam',
    joinedAt: new Date(0).toISOString(),
    startedAt: new Date(0).toISOString(),
    lastActivityAt: new Date(0).toISOString(),
    violationCount: 0,
    terminationReason: null,
    answers: { '90': answer },
    order: ['90'],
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
    assignedExamSet: 'Set 1',
  });

  __peerTestHarness.setSession({
    scheduleId: 10,
    roomId: 101,
    examCode: 'TESTCODE',
    status: 'in_progress',
    openedAt: new Date(0).toISOString(),
    startedAt: new Date(0).toISOString(),
    endedAt: null,
    durationMinutes: 60,
    violationLimit: 3,
    peerIdentityPublicKey: 'test-peer-public-key',
    students: { 1: student(1, 'A-001', 'A'), 2: student(2, 'A-002', 'B') } as any,
    tokenMap: {},
    violations: [],
    violationSeq: 0,
  } as any);

  const getPack = mock.method(OfflineStore, 'getPack', async () => pack);
  const savePeerSession = mock.method(OfflineStore, 'savePeerSession', async () => {});
  const setOpenedRoom = mock.method(OfflineStore, 'setOpenedRoom', async () => {});
  const queueResult = mock.method(OfflineStore, 'queueResult', async (row: any) => { queued.push(row); });
  const resolveRoom = mock.method(OfflineExamRepository, 'resolveScheduleRoom', async () => ({
    schedule: { id: 10, title: 'Entrance Examination' },
    session: { id: 'offline-10-r101', scheduleId: 10, roomId: 101, roomName: 'Room 101', registeredStudents: 2 },
  } as any));
  const stopKeepAlive = mock.method(ExamSecurityService, 'stopExamHostKeepAlive', async () => {});

  try {
    await PeerExamServer.endExam();
    assert.deepEqual(queued.map((row) => row.applicant_code).sort(), ['A-001', 'A-002']);
    assert.ok(queued.every((row) => row.submitted_at && row.sync_status === 'pending'));
    assert.ok(Object.values(__peerTestHarness.getSession()!.students).every((item: any) => item.submissionConfirmed));
    assert.ok(Object.values(__peerTestHarness.getSession()!.students).every(
      (item: any) => item.terminationReason === 'proctor_terminated',
    ));
  } finally {
    __peerTestHarness.setSession(null);
    stopKeepAlive.mock.restore();
    resolveRoom.mock.restore();
    queueResult.mock.restore();
    setOpenedRoom.mock.restore();
    savePeerSession.mock.restore();
    getPack.mock.restore();
  }
});
