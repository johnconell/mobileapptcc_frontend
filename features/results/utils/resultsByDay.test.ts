import assert from 'node:assert/strict';
import test from 'node:test';
import { getPassingPercentage } from '@/features/examinations/utils/grading';
import type { OfflinePack, OfflineQueuedResult } from '@/features/synchronization/services/offlineStore';
import {
  clearCachedCloudResults,
  fetchProctorCloudResults,
  getCachedCloudResults,
  syncProctorCloudResults,
  type ProctorCloudResultsSnapshot,
} from '@/features/results/services/proctorCloudResults';
import {
  buildResultsByDay,
  mergeProctorResults,
  passingRate,
  studentHasNumericScore,
  studentPassStatus,
  studentPercentage,
} from './resultsByDay';

const pack = {
  pack_version: 1,
  authorization: {
    actor_id: 10,
    scope: 'schedule_preview',
    schedule_ids: [8, 9, 10],
  },
  schedules: [
    {
      id: 8,
      title: 'Afternoon',
      exam_date: '2026-12-05',
      start_time: '13:00:00',
      end_time: '14:00:00',
      rooms: [
        { id: 81, room_name: 'Room 105', capacity: 30, proctor_id: 10 },
        { id: 82, room_name: 'Room 106', capacity: 30, proctor_id: 10 },
      ],
    },
    {
      id: 9,
      title: 'Morning',
      exam_date: '2026-12-07',
      start_time: '09:00:00',
      end_time: '10:00:00',
      rooms: [{ id: 91, room_name: 'Room 101', capacity: 30, proctor_id: 10 }],
    },
    {
      id: 10,
      title: 'Early',
      exam_date: '2026-12-05',
      start_time: '08:00:00',
      end_time: '09:00:00',
      rooms: [{ id: 101, room_name: 'Room 105', capacity: 30, proctor_id: 10 }],
    },
  ],
  applicants: [
    { id: 501, applicant_code: 'APP-1', name: 'Ana Santos', course_applied: 'BSIT' },
    { id: 502, applicant_code: 'APP-2', name: 'Ben Cruz', course_applied: 'BSCS' },
  ],
  registrations: [
    {
      id: 7001,
      examination_schedule_id: 8,
      applicant_id: 501,
      assigned_room_id: 81,
      exam_set: 'A',
      attendance_status: 'present',
      result_status: 'pending',
    },
    {
      id: 7002,
      examination_schedule_id: 8,
      applicant_id: 502,
      assigned_room_id: 81,
      exam_set: 'B',
      attendance_status: 'present',
      result_status: 'pending',
    },
  ],
  question_banks: [],
} as OfflinePack;

function result(
  scheduleId: number,
  roomId: number,
  code: string,
  correct: number,
  total: number,
  overrides: Partial<OfflineQueuedResult> = {},
): OfflineQueuedResult {
  return {
    local_id: `${scheduleId}-${roomId}-${code}`,
    applicant_code: code,
    examination_schedule_id: scheduleId,
    examination_room_id: roomId,
    attendance_status: 'present',
    result_status: 'failed',
    score: total > 0 ? (correct / total) * 100 : 0,
    items_correct: correct,
    items_total: total,
    answers: [],
    submitted_at: '2026-12-10T12:00:00Z',
    synced: true,
    ...overrides,
  };
}

test('groups by scheduled local date and sorts days and time slots newest first', () => {
  const days = buildResultsByDay(
    pack,
    [
      result(8, 81, 'APP-LATE', 1, 1),
      result(9, 91, 'APP-TODAY', 1, 1),
      result(8, 82, 'APP-EARLY', 0, 1),
      result(10, 101, 'APP-MORNING', 1, 1),
    ],
    {},
  );

  assert.deepEqual(days.map((day) => day.dateKey), ['2026-12-07', '2026-12-05']);
  assert.deepEqual(days[1].slots.map((slot) => slot.roomId), [81, 82, 101]);
  assert.equal(days[1].slots[0].students[0].applicant_code, 'APP-LATE');
});

test('keeps different rooms in the same time slot as separate rows', () => {
  const days = buildResultsByDay(
    pack,
    [result(8, 81, 'APP-1', 1, 1), result(8, 82, 'APP-2', 0, 1)],
    {},
  );

  assert.equal(days[0].slots.length, 2);
  assert.deepEqual(days[0].slots.map((slot) => slot.roomName), ['Room 105', 'Room 106']);
});

test('passing-rate and score math handles empty, negative, and rounded values', () => {
  assert.equal(passingRate(0, 0), 0);
  assert.equal(passingRate(1, 3), 33);
  assert.equal(studentPercentage(result(8, 81, 'APP-1', 0, 20)), 0);
  assert.equal(studentPercentage({ ...result(8, 81, 'APP-2', 0, 0), score: -5 }), 0);
  assert.equal(studentPercentage(result(8, 81, 'APP-3', 15, 20)), 75);
});

test('pass mark comes from the offline pack setting with the grading default as fallback', () => {
  assert.equal(getPassingPercentage({ grading_settings: [{ passing_percentage: 75 }] }), 75);
  assert.equal(getPassingPercentage({ grading_settings: [{ passing_percentage: 0 }] }), 50);
  assert.equal(getPassingPercentage(null), 50);
});

test('merges cloud and local results, deduplicates same student, prefers authoritative cloud score, and preserves local pending results', () => {
  const localSyncedUngraded = result(8, 81, 'APP-1', 0, 50, {
    local_id: 'local-1',
    proctor_id: 10,
    score: 0,
    result_status: 'submitted',
    synced: true,
    answers: [
      { exam_question_id: 1, selected_answer: 'A', is_correct: false },
      { exam_question_id: 2, selected_answer: 'B', is_correct: false },
    ],
  });
  const localPending = result(8, 81, 'APP-2', 0, 50, {
    local_id: 'local-2',
    proctor_id: 10,
    score: 0,
    result_status: 'submitted',
    synced: false,
    sync_status: 'pending',
    answers: [{ exam_question_id: 1, selected_answer: 'C', is_correct: false }],
  });

  const cloudSnapshot: ProctorCloudResultsSnapshot = {
    proctorId: 10,
    fetchedAt: '2026-12-10T12:05:00Z',
    schedules: [],
    openedRooms: {
      '8:81': { code: 'EXM-81', openedAt: '2026-12-05T13:00:00Z', status: 'ended', ownerId: 10 },
    },
    otherProctorRoomKeys: [],
    results: [
      result(8, 81, 'app-1', 0, 50, {
        local_id: 'cloud:8:81:7001',
        registration_id: 7001,
        proctor_id: 10,
        applicant_name: 'Ana Santos',
        course_applied: 'BSIT',
        score: 84,
        result_status: 'passed',
        synced: true,
        score_source: 'cloud',
        has_authoritative_score: true,
      }),
    ],
  };

  const merged = mergeProctorResults({
    proctorId: 10,
    pack,
    localResults: [localSyncedUngraded, localPending],
    localOpenedRooms: {},
    cloudSnapshot,
  });

  assert.equal(merged.results.length, 2);

  const student1 = merged.results.find((r) => r.applicant_code.toUpperCase() === 'APP-1');
  const student2 = merged.results.find((r) => r.applicant_code.toUpperCase() === 'APP-2');
  assert.ok(student1);
  assert.ok(student2);

  // Deduplicated student 1 keeps local answers + gets authoritative cloud score & synced flag
  assert.equal(student1.synced, true);
  assert.equal(student1.registration_id, 7001);
  assert.equal(student1.answers.length, 2);
  assert.equal(studentHasNumericScore(student1, false), true);
  assert.equal(studentPercentage(student1), 84);
  assert.equal(studentPassStatus(student1, 50, false), 'passed');

  // Local pending student 2 is preserved alongside cloud-synced student 1
  assert.equal(student2.synced, false);
  assert.equal(student2.sync_status, 'pending');
  assert.equal(student2.answers.length, 1);
  assert.equal(studentHasNumericScore(student2, false), false);
  assert.equal(studentPassStatus(student2, 50, false), null);
});

test('Phone B renders cloud-fetched rooms and results even with empty local storage and no downloaded pack', () => {
  const cloudSnapshot: ProctorCloudResultsSnapshot = {
    proctorId: 10,
    fetchedAt: '2026-12-10T12:05:00Z',
    schedules: [
      {
        id: 42,
        title: 'Entrance Batch 1',
        exam_date: '2026-12-08',
        start_time: '08:00:00',
        end_time: '09:00:00',
        rooms: [{ id: 420, room_name: 'Room 204', proctor_id: 10 }],
      },
    ],
    openedRooms: {
      '42:420': { code: 'ROOM42', openedAt: '2026-12-08T08:00:00Z', status: 'ended', ownerId: 10 },
    },
    otherProctorRoomKeys: [],
    results: [
      result(42, 420, 'APP-900', 0, 100, {
        local_id: 'cloud:42:420:9001',
        registration_id: 9001,
        proctor_id: 10,
        applicant_name: 'Clara Reyes',
        course_applied: 'BSN',
        score: 92,
        result_status: 'passed',
        synced: true,
        score_source: 'cloud',
        has_authoritative_score: true,
      }),
    ],
  };

  const merged = mergeProctorResults({
    proctorId: 10,
    pack: null,
    localResults: [],
    localOpenedRooms: {},
    cloudSnapshot,
  });
  const days = buildResultsByDay(null, merged.results, merged.openedRooms, merged.schedules);

  assert.equal(days.length, 1);
  assert.equal(days[0].dateKey, '2026-12-08');
  assert.equal(days[0].slots.length, 1);
  assert.equal(days[0].slots[0].roomName, 'Room 204');
  assert.equal(days[0].slots[0].accessCode, 'ROOM42');
  assert.equal(days[0].slots[0].students.length, 1);
  assert.equal(studentPercentage(days[0].slots[0].students[0]), 92);
});

test('extracts pack-synced registrations when no cloud ExamSession exists (pure offline sync fallback)', () => {
  const packWithSynced: OfflinePack = {
    ...pack,
    registrations: [
      {
        id: 7001,
        examination_schedule_id: 8,
        applicant_id: 501,
        assigned_room_id: 81,
        exam_set: 'A',
        attendance_status: 'present',
        result_status: 'passed',
      },
    ],
  };

  const merged = mergeProctorResults({
    proctorId: 10,
    pack: packWithSynced,
    localResults: [],
    localOpenedRooms: {},
    cloudSnapshot: null,
  });

  assert.equal(merged.results.length, 1);
  assert.equal(merged.results[0].applicant_code, 'APP-1');
  assert.equal(merged.results[0].synced, true);
  assert.equal(studentHasNumericScore(merged.results[0], false), false);
  assert.equal(studentPassStatus(merged.results[0], 50, false), 'passed');
});

test('scopes cloud snapshot, local results, and opened rooms strictly to the logged-in proctor account', () => {
  const proctor10Cloud: ProctorCloudResultsSnapshot = {
    proctorId: 10,
    fetchedAt: '2026-12-10T12:05:00Z',
    schedules: [],
    openedRooms: {
      '8:81': { code: 'P10CODE', openedAt: '2026-12-05T13:00:00Z', status: 'ended', ownerId: 10 },
    },
    otherProctorRoomKeys: [],
    results: [
      result(8, 81, 'APP-1', 0, 50, {
        local_id: 'cloud:8:81:7001',
        proctor_id: 10,
        score: 88,
        score_source: 'cloud',
        has_authoritative_score: true,
      }),
    ],
  };

  const proctor10Local = result(8, 81, 'APP-1', 0, 50, {
    local_id: 'local-p10',
    proctor_id: 10,
    synced: false,
  });
  const proctor20Local = result(9, 91, 'APP-20', 0, 50, {
    local_id: 'local-p20',
    proctor_id: 20,
    synced: false,
  });

  const mergedForProctor20 = mergeProctorResults({
    proctorId: 20,
    pack: null,
    localResults: [proctor10Local, proctor20Local],
    localOpenedRooms: {
      '8:81': { code: 'P10CODE', openedAt: '2026-12-05T13:00:00Z', status: 'ended', ownerId: 10 },
      '9:91': { code: 'P20CODE', openedAt: '2026-12-07T09:00:00Z', status: 'ended', ownerId: 20 },
    },
    cloudSnapshot: proctor10Cloud,
  });

  assert.deepEqual(
    mergedForProctor20.results.map((r) => r.applicant_code),
    ['APP-20'],
  );
  assert.deepEqual(Object.keys(mergedForProctor20.openedRooms), ['9:91']);
});

test('fetchProctorCloudResults fetches owned sessions, skips other proctors and absent students, and falls back to per-proctor cache when offline', async () => {
  await clearCachedCloudResults(10);
  await clearCachedCloudResults(20);

  const mockFetcher = async <T,>(path: string): Promise<T> => {
    if (path.startsWith('/proctor/schedules?')) {
      return {
        success: true,
        data: [
          {
            id: 8,
            title: 'Afternoon Batch',
            exam_date: '2026-12-05',
            start_time: '13:00:00',
            end_time: '14:00:00',
            completed_rooms_count: 1,
            rooms: [
              { id: 81, room_name: 'Room 105', proctor_id: 10 },
              { id: 82, room_name: 'Room 106', proctor_id: 20 },
            ],
          },
        ],
        meta: { current_page: 1, last_page: 1 },
      } as T;
    }
    if (path === '/proctor/schedules/8/rooms') {
      return {
        success: true,
        data: [
          {
            id: 81,
            room_name: 'Room 105',
            assigned_proctor_id: 10,
            owner_id: null,
            proctor_id: 10,
            exam_session_id: 301,
            examination_code: null,
            status: 'ended',
            can_control: false,
          },
          {
            id: 82,
            room_name: 'Room 106',
            assigned_proctor_id: 20,
            owner_id: null,
            proctor_id: 20,
            exam_session_id: 302,
            examination_code: null,
            status: 'ended',
            can_control: false,
          },
        ],
      } as T;
    }
    if (path === '/proctor/sessions/301') {
      return {
        success: true,
        data: {
          status: 'ended',
          examinationCode: 'CODE-301',
          roomId: 81,
          roomName: 'Room 105',
          schedule: { name: 'Afternoon Batch', examinationDateIso: '2026-12-05' },
          session: { id: '8', examSessionId: 301, roomId: '81', totalQuestions: 50, questionBankId: 3 },
          students: [
            {
              id: '7001',
              applicantCode: 'APP-1',
              fullName: 'Ana Santos',
              programName: 'BSIT',
              examSet: 'A',
              status: 'finished',
              violationCount: 1,
              submittedAt: '2026-12-05T13:55:00Z',
              score: 86,
              attendanceStatus: 'present',
            },
            {
              id: '7002',
              applicantCode: 'APP-ABSENT',
              fullName: 'Absent Student',
              status: 'not_arrived',
              violationCount: 0,
              submittedAt: null,
              score: null,
              attendanceStatus: 'absent',
            },
          ],
        },
      } as T;
    }
    throw new Error(`Unexpected path: ${path}`);
  };

  const fetched = await fetchProctorCloudResults({
    proctorId: 10,
    passMark: 50,
    fetcher: mockFetcher,
  });

  assert.equal(fetched.proctorId, 10);
  assert.deepEqual(fetched.otherProctorRoomKeys, ['8:82']);
  assert.equal(fetched.openedRooms['8:81']?.code, 'CODE-301');
  assert.equal(fetched.results.length, 1);
  assert.equal(fetched.results[0].applicant_code, 'APP-1');
  assert.equal(fetched.results[0].score, 86);
  assert.equal(fetched.results[0].has_authoritative_score, true);
  assert.equal(fetched.results[0].violation_count, 1);

  // Sync caches for proctor 10
  const onlineSync = await syncProctorCloudResults({
    proctorId: 10,
    passMark: 50,
    fetcher: mockFetcher,
  });
  assert.equal(onlineSync.fromCache, false);
  assert.equal(onlineSync.snapshot?.results.length, 1);

  // Offline fallback returns cached snapshot for proctor 10 without throwing
  const offlineSync = await syncProctorCloudResults({
    proctorId: 10,
    passMark: 50,
    fetcher: async () => {
      throw new Error('Network unreachable');
    },
  });
  assert.equal(offlineSync.fromCache, true);
  assert.equal(offlineSync.snapshot?.results.length, 1);
  assert.equal(offlineSync.snapshot?.results[0].applicant_code, 'APP-1');

  // Different proctor (20) never reads proctor 10's cached cloud results
  const otherProctorCache = await getCachedCloudResults(20);
  assert.equal(otherProctorCache, null);

  await clearCachedCloudResults(10);
});

test('open/unassigned room pack-synced results do not leak to another proctor, while the proctor who ran the room still sees them', () => {
  const openRoomPackForProctor2: OfflinePack = {
    ...pack,
    authorization: {
      actor_id: 20,
      scope: 'schedule_preview',
      schedule_ids: [8],
    },
    schedules: [
      {
        id: 8,
        title: 'Afternoon',
        exam_date: '2026-12-05',
        start_time: '13:00:00',
        end_time: '14:00:00',
        rooms: [{ id: 101, room_name: 'Room 101', capacity: 30, proctor_id: null }],
      },
    ],
    registrations: [
      {
        id: 7001,
        examination_schedule_id: 8,
        applicant_id: 501,
        assigned_room_id: 101,
        exam_set: 'A',
        attendance_status: 'present',
        result_status: 'passed',
      },
    ],
  };

  // Proctor 2 downloads the pack containing open Room 101 (proctored by Proctor 1).
  // Proctor 2 has no cloud session, local opened room, or local result for Room 101.
  const mergedForProctor2 = mergeProctorResults({
    proctorId: 20,
    pack: openRoomPackForProctor2,
    localResults: [],
    localOpenedRooms: {},
    cloudSnapshot: null,
  });
  assert.equal(mergedForProctor2.results.length, 0);
  assert.deepEqual(Object.keys(mergedForProctor2.openedRooms), []);

  // Same open Room 101 on Proctor 1's device (Proctor 1 opened/proctored it locally)
  const openRoomPackForProctor1: OfflinePack = {
    ...openRoomPackForProctor2,
    authorization: {
      actor_id: 10,
      scope: 'schedule_preview',
      schedule_ids: [8],
    },
  };
  const mergedForProctor1 = mergeProctorResults({
    proctorId: 10,
    pack: openRoomPackForProctor1,
    localResults: [
      result(8, 101, 'APP-1', 0, 50, {
        local_id: 'local-p1-101',
        proctor_id: 10,
        result_status: 'submitted',
        synced: true,
      }),
    ],
    localOpenedRooms: {
      '8:101': { code: 'RM101', openedAt: '2026-12-05T13:00:00Z', status: 'ended', ownerId: 10 },
    },
    cloudSnapshot: null,
  });
  assert.equal(mergedForProctor1.results.length, 1);
  assert.equal(mergedForProctor1.results[0].applicant_code, 'APP-1');
  assert.equal(studentPassStatus(mergedForProctor1.results[0], 50, false), 'passed');
});

test('unowned legacy local results and opened rooms on a shared device do not leak to another proctor for open rooms', () => {
  const openRoomPackForProctor2: OfflinePack = {
    ...pack,
    authorization: {
      actor_id: 20,
      scope: 'schedule_preview',
      schedule_ids: [8],
    },
    schedules: [
      {
        id: 8,
        title: 'Afternoon',
        exam_date: '2026-12-05',
        start_time: '13:00:00',
        end_time: '14:00:00',
        rooms: [{ id: 101, room_name: 'Room 101', capacity: 30, proctor_id: null }],
      },
    ],
    registrations: [],
  };

  const mergedForProctor2 = mergeProctorResults({
    proctorId: 20,
    pack: openRoomPackForProctor2,
    localResults: [
      result(8, 101, 'APP-1', 40, 50, {
        local_id: 'legacy-unowned',
        proctor_id: null,
        synced: true,
      }),
    ],
    localOpenedRooms: {
      '8:101': { code: 'RM101', openedAt: '2026-12-05T13:00:00Z', status: 'ended', ownerId: null },
    },
    cloudSnapshot: null,
  });

  assert.equal(mergedForProctor2.results.length, 0);
  assert.deepEqual(Object.keys(mergedForProctor2.openedRooms), []);
});

test('fetchProctorCloudResults skips sessions when payload.is_owner is explicitly false', async () => {
  const fetched = await fetchProctorCloudResults({
    proctorId: 20,
    passMark: 50,
    fetcher: async <T,>(path: string): Promise<T> => {
      if (path.startsWith('/proctor/schedules?')) {
        return {
          success: true,
          data: [
            {
              id: 8,
              title: 'Afternoon Batch',
              exam_date: '2026-12-05',
              start_time: '13:00:00',
              end_time: '14:00:00',
              completed_rooms_count: 1,
              rooms: [{ id: 101, room_name: 'Room 101', proctor_id: null }],
            },
          ],
          meta: { current_page: 1, last_page: 1 },
        } as T;
      }
      if (path === '/proctor/schedules/8/rooms') {
        return {
          success: true,
          data: [
            {
              id: 101,
              room_name: 'Room 101',
              assigned_proctor_id: null,
              owner_id: null,
              proctor_id: null,
              exam_session_id: 901,
              status: 'ended',
              can_control: false,
            },
          ],
        } as T;
      }
      if (path === '/proctor/sessions/901') {
        return {
          success: true,
          data: {
            is_owner: false,
            status: 'ended',
            roomId: 101,
            roomName: 'Room 101',
            students: [
              {
                id: '7001',
                applicantCode: 'APP-1',
                fullName: 'Ana Santos',
                status: 'finished',
                submittedAt: '2026-12-05T13:55:00Z',
                score: 90,
              },
            ],
          },
        } as T;
      }
      throw new Error(`Unexpected path: ${path}`);
    },
  });

  assert.equal(fetched.results.length, 0);
  assert.deepEqual(Object.keys(fetched.openedRooms), []);
  assert.ok(fetched.otherProctorRoomKeys.includes('8:101'));
});

