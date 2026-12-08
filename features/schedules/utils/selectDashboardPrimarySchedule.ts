import type { ExamSchedule } from '@/shared/types';

type PackedScheduleRow = {
  id: number;
  title?: string;
  exam_date?: string;
};

/** Pair the dashboard's first canonical schedule with its matching pack row. */
export function selectDashboardPrimarySchedule<T extends PackedScheduleRow>(
  canonicalSchedules: ExamSchedule[],
  packedSchedules: T[],
): { schedule: ExamSchedule | null; packedSchedule: T | null } {
  const schedule = canonicalSchedules[0] ?? null;
  if (!schedule) {
    return { schedule: null, packedSchedule: packedSchedules[0] ?? null };
  }

  const packedSchedule = packedSchedules.find((row) =>
    String(row.exam_date ?? '').slice(0, 10) === schedule.examinationDateIso &&
    (row.title || 'Entrance Examination') === schedule.name,
  ) ?? null;
  return { schedule, packedSchedule };
}
