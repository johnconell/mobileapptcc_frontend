import assert from 'node:assert/strict';
import test from 'node:test';
import { getPassingPercentage } from '@/features/examinations/utils/grading';
import type { OfflinePack, OfflineQueuedResult } from '@/features/synchronization/services/offlineStore';
import {
  buildResultsByDay,
  passingRate,
  studentPercentage,
} from './resultsByDay';

const pack = {
  pack_version: 1,
  schedules: [
    {
      id: 8,
      title: 'Afternoon',
      exam_date: '2026-12-05',
      start_time: '13:00:00',
      end_time: '14:00:00',
      rooms: [
        { id: 81, room_name: 'Room 105', capacity: 30 },
        { id: 82, room_name: 'Room 106', capacity: 30 },
      ],
    },
    {
      id: 9,
      title: 'Morning',
      exam_date: '2026-12-07',
      start_time: '09:00:00',
      end_time: '10:00:00',
      rooms: [{ id: 91, room_name: 'Room 101', capacity: 30 }],
    },
    {
      id: 10,
      title: 'Early',
      exam_date: '2026-12-05',
      start_time: '08:00:00',
      end_time: '09:00:00',
      rooms: [{ id: 101, room_name: 'Room 105', capacity: 30 }],
    },
  ],
  applicants: [],
  registrations: [],
  question_banks: [],
} as OfflinePack;

function result(
  scheduleId: number,
  roomId: number,
  code: string,
  correct: number,
  total: number,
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
