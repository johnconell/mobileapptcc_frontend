import type {
  OfflinePack,
  OfflineQueuedResult,
} from '@/features/synchronization/services/offlineStore';

type Schedule = OfflinePack['schedules'][number];
type Room = NonNullable<Schedule['rooms']>[number];

export type OpenedRoom = {
  code: string;
  openedAt: string;
  status: 'lobby_open' | 'in_progress' | 'ended';
};

export type ResultsSlot = {
  id: string;
  scheduleId: number;
  roomId: number;
  dateKey: string | null;
  startTime: string;
  endTime: string;
  roomName: string;
  accessCode: string;
  scheduleTitle: string;
  status: 'in_progress' | 'ended';
  students: OfflineQueuedResult[];
};

export type ResultsDay = {
  dateKey: string | null;
  slots: ResultsSlot[];
};

function localDateKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function scheduledDateKey(value?: string): string | null {
  if (!value) return null;
  const dateOnly = value.match(/^(\d{4}-\d{2}-\d{2})(?:$|T|\s)/);
  if (dateOnly) return dateOnly[1];
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : localDateKey(parsed);
}

function timeParts(value: string): { minutes: number; hour: number; minute: number; period: string } | null {
  const match = value.trim().match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?$/i);
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2]);
  const period = match[3]?.toUpperCase() ?? '';
  if (hour > 23 || minute > 59 || (period && (hour < 1 || hour > 12))) return null;
  if (period === 'AM' && hour === 12) hour = 0;
  if (period === 'PM' && hour !== 12) hour += 12;
  return { minutes: hour * 60 + minute, hour, minute, period: hour >= 12 ? 'PM' : 'AM' };
}

function timesForSchedule(schedule?: Schedule): { startTime: string; endTime: string } {
  const startTime = schedule?.start_time?.trim() ?? '';
  const endTime = schedule?.end_time?.trim() ?? '';
  if (startTime && endTime) return { startTime, endTime };
  const range = schedule?.time_slot?.match(/^\s*(.+?)\s*[-–]\s*(.+?)\s*$/);
  return {
    startTime: startTime || range?.[1] || '',
    endTime: endTime || range?.[2] || '',
  };
}

function slotTimeMinutes(slot: ResultsSlot): number {
  return timeParts(slot.startTime)?.minutes ?? -1;
}

export function localTodayKey(now = new Date()): string {
  return localDateKey(now);
}

export function formatTimeRange(start: string, end: string): string {
  const first = timeParts(start);
  const second = timeParts(end);
  if (!first || !second) return start && end ? `${start} – ${end}` : 'Time unavailable';

  const formatClock = (part: { hour: number; minute: number }) =>
    `${part.hour % 12 || 12}:${String(part.minute).padStart(2, '0')}`;
  const firstLabel = `${formatClock(first)}${first.period === second.period ? '' : ` ${first.period}`}`;
  return `${firstLabel} – ${formatClock(second)} ${second.period}`;
}

export function formatDayLabel(dateKey: string, includeYear = false): string {
  const [year, month, day] = dateKey.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  return date.toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...(includeYear ? { year: 'numeric' as const } : {}),
  });
}

export function studentPercentage(result: Pick<OfflineQueuedResult, 'score' | 'items_correct' | 'items_total'>): number {
  const total = Number(result.items_total);
  const correct = Number(result.items_correct);
  if (Number.isFinite(total) && total > 0 && Number.isFinite(correct)) {
    return Math.round((Math.min(total, Math.max(0, correct)) / total) * 100);
  }
  const score = Number(result.score);
  return Number.isFinite(score) ? Math.round(Math.min(100, Math.max(0, score))) : 0;
}

export function passingRate(passed: number, examinees: number): number {
  if (!Number.isFinite(examinees) || examinees <= 0) return 0;
  const safePassed = Number.isFinite(passed) ? Math.min(examinees, Math.max(0, passed)) : 0;
  return Math.round((safePassed / examinees) * 100);
}

export function passingRateTone(rate: number): 'good' | 'gold' | 'bad' {
  return rate >= 70 ? 'good' : rate >= 40 ? 'gold' : 'bad';
}

export function buildResultsByDay(
  pack: OfflinePack | null,
  results: OfflineQueuedResult[],
  openedRooms: Record<string, OpenedRoom>,
): ResultsDay[] {
  const schedules = pack?.schedules ?? [];
  const slots = new Map<string, ResultsSlot>();

  const getSlot = (scheduleId: number, roomId: number): ResultsSlot => {
    const id = `${scheduleId}:${roomId}`;
    const existing = slots.get(id);
    if (existing) return existing;

    const schedule = schedules.find((item) => Number(item.id) === scheduleId);
    const room: Room | undefined = schedule?.rooms?.find((item) => Number(item.id) === roomId)
      ?? schedule?.rooms?.[0];
    const opened = openedRooms[id];
    const times = timesForSchedule(schedule);
    const slot: ResultsSlot = {
      id,
      scheduleId,
      roomId,
      dateKey: scheduledDateKey(schedule?.exam_date),
      startTime: times.startTime,
      endTime: times.endTime,
      roomName: room?.room_name || 'Examination Room',
      accessCode: opened?.code || '—',
      scheduleTitle: schedule?.title || 'Entrance Examination',
      status: opened?.status === 'in_progress' ? 'in_progress' : 'ended',
      students: [],
    };
    slots.set(id, slot);
    return slot;
  };

  for (const result of results) {
    const scheduleId = Number(result.examination_schedule_id);
    if (!Number.isInteger(scheduleId) || scheduleId <= 0) continue;
    const schedule = schedules.find((item) => Number(item.id) === scheduleId);
    const roomId = Number(result.examination_room_id ?? schedule?.rooms?.[0]?.id ?? 0);
    getSlot(scheduleId, Number.isInteger(roomId) && roomId >= 0 ? roomId : 0).students.push(result);
  }

  for (const [key, opened] of Object.entries(openedRooms)) {
    if (opened.status === 'lobby_open') continue;
    const match = key.match(/^(\d+):(\d+)$/);
    if (!match) continue;
    getSlot(Number(match[1]), Number(match[2]));
  }

  const dayMap = new Map<string, ResultsDay>();
  for (const slot of slots.values()) {
    const dayId = slot.dateKey ?? 'unknown-date';
    const day = dayMap.get(dayId) ?? { dateKey: slot.dateKey, slots: [] };
    day.slots.push(slot);
    dayMap.set(dayId, day);
  }

  return [...dayMap.values()]
    .map((day) => ({
      ...day,
      slots: day.slots
        .map((slot) => ({
          ...slot,
          students: [...slot.students].sort((a, b) =>
            (a.applicant_name || a.applicant_code).localeCompare(b.applicant_name || b.applicant_code),
          ),
        }))
        .sort((a, b) => {
          const timeDifference = slotTimeMinutes(b) - slotTimeMinutes(a);
          if (timeDifference !== 0) return timeDifference;
          const roomDifference = a.roomName.localeCompare(b.roomName);
          return roomDifference || a.scheduleId - b.scheduleId || a.roomId - b.roomId;
        }),
    }))
    .sort((a, b) => {
      if (!a.dateKey) return b.dateKey ? 1 : 0;
      if (!b.dateKey) return -1;
      return b.dateKey.localeCompare(a.dateKey);
    });
}
