import type {
  OfflinePack,
  OfflineQueuedResult,
} from '@/features/synchronization/services/offlineStore';
import type {
  CloudScheduleSummary,
  ProctorCloudResultsSnapshot,
} from '@/features/results/services/proctorCloudResults';

type ScheduleLike = {
  id: number;
  title: string;
  exam_date?: string;
  start_time?: string;
  end_time?: string;
  time_slot?: string;
  rooms?: Array<{
    id: number;
    room_name: string;
    capacity?: number;
    proctor_id?: number | null;
  }>;
};

type RoomLike = NonNullable<ScheduleLike['rooms']>[number];

export type OpenedRoom = {
  code: string;
  openedAt: string;
  status: 'lobby_open' | 'in_progress' | 'ended';
  ownerId?: number | null;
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

function timesForSchedule(schedule?: ScheduleLike): { startTime: string; endTime: string } {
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

function positiveInt(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function normalizeCode(value?: string | null): string {
  return (value ?? '').trim().toUpperCase();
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

export function packHasAnswerKeys(pack: OfflinePack | null): boolean {
  if (!pack?.question_banks?.length) return false;
  return pack.question_banks.some((bank) =>
    (bank.subjects ?? []).some((subject) =>
      (subject.questions ?? []).some((q) => {
        const ans = (q as { correct_answer?: unknown }).correct_answer;
        return typeof ans === 'string' && ans.trim().length > 0;
      }),
    ),
  );
}

export function answeredItemsCount(result: Pick<OfflineQueuedResult, 'answers'>): number {
  if (!Array.isArray(result.answers)) return 0;
  return result.answers.filter(
    (a) => a.selected_answer != null && String(a.selected_answer).trim() !== '',
  ).length;
}

export function studentHasNumericScore(
  result: Pick<OfflineQueuedResult, 'has_authoritative_score' | 'score_source'>,
  hasAnswerKeys: boolean,
): boolean {
  return hasAnswerKeys || Boolean(result.has_authoritative_score) || result.score_source === 'cloud';
}

export function studentPercentage(
  result: Pick<
    OfflineQueuedResult,
    'score' | 'items_correct' | 'items_total' | 'has_authoritative_score' | 'score_source'
  >,
): number {
  if (result.has_authoritative_score || result.score_source === 'cloud') {
    const score = Number(result.score);
    return Number.isFinite(score) ? Math.round(Math.min(100, Math.max(0, score))) : 0;
  }
  const total = Number(result.items_total);
  const correct = Number(result.items_correct);
  if (Number.isFinite(total) && total > 0 && Number.isFinite(correct)) {
    return Math.round((Math.min(total, Math.max(0, correct)) / total) * 100);
  }
  const score = Number(result.score);
  return Number.isFinite(score) ? Math.round(Math.min(100, Math.max(0, score))) : 0;
}

export function studentPassStatus(
  result: Pick<
    OfflineQueuedResult,
    'score' | 'items_correct' | 'items_total' | 'result_status' | 'has_authoritative_score' | 'score_source'
  >,
  passMark: number,
  hasAnswerKeys: boolean,
): 'passed' | 'failed' | null {
  if (studentHasNumericScore(result, hasAnswerKeys)) {
    return studentPercentage(result) >= passMark ? 'passed' : 'failed';
  }
  const normalized = (result.result_status ?? '').trim().toLowerCase();
  if (normalized === 'passed') return 'passed';
  if (normalized === 'failed') return 'failed';
  return null;
}

export function passingRate(passed: number, examinees: number): number {
  if (!Number.isFinite(examinees) || examinees <= 0) return 0;
  const safePassed = Number.isFinite(passed) ? Math.min(examinees, Math.max(0, passed)) : 0;
  return Math.round((safePassed / examinees) * 100);
}

export function passingRateTone(rate: number): 'good' | 'gold' | 'bad' {
  return rate >= 70 ? 'good' : rate >= 40 ? 'gold' : 'bad';
}

function packDefaultQuestionCount(pack: OfflinePack | null): number {
  if (!pack?.question_banks?.length) return 0;
  const activeBank = pack.question_banks.find((b) => b.id === pack.active_question_bank_id)
    ?? pack.question_banks.find((b) => b.is_active)
    ?? pack.question_banks[0];
  if (!activeBank) return 0;
  let count = 0;
  for (const subject of activeBank.subjects ?? []) {
    count += (subject.questions ?? []).length;
  }
  return count;
}

function mergeScheduleLists(
  pack: OfflinePack | null,
  cloudSchedules?: CloudScheduleSummary[] | null,
): ScheduleLike[] {
  const byId = new Map<number, ScheduleLike>();
  for (const schedule of pack?.schedules ?? []) {
    const id = positiveInt(schedule.id);
    if (!id) continue;
    byId.set(id, {
      id,
      title: schedule.title,
      exam_date: schedule.exam_date,
      start_time: schedule.start_time,
      end_time: schedule.end_time,
      time_slot: schedule.time_slot,
      rooms: schedule.rooms?.map((r) => ({
        id: r.id,
        room_name: r.room_name,
        capacity: r.capacity,
        proctor_id: r.proctor_id ?? null,
      })),
    });
  }
  for (const schedule of cloudSchedules ?? []) {
    const id = positiveInt(schedule.id);
    if (!id) continue;
    const existing = byId.get(id);
    if (!existing) {
      byId.set(id, {
        ...schedule,
        rooms: schedule.rooms ? [...schedule.rooms] : undefined,
      });
      continue;
    }
    const mergedRooms = existing.rooms ? [...existing.rooms] : [];
    for (const room of schedule.rooms ?? []) {
      if (!mergedRooms.some((r) => Number(r.id) === Number(room.id))) {
        mergedRooms.push(room);
      }
    }
    byId.set(id, {
      id,
      title: existing.title || schedule.title,
      exam_date: existing.exam_date || schedule.exam_date,
      start_time: existing.start_time || schedule.start_time,
      end_time: existing.end_time || schedule.end_time,
      time_slot: existing.time_slot || schedule.time_slot,
      rooms: mergedRooms,
    });
  }
  return [...byId.values()];
}

/**
 * Extract synced examination results from `pack.registrations` for rooms where
 * results were synced offline without a cloud ExamSession, including rooms open
 * to all proctors.
 */
export function extractPackSyncedResults(
  pack: OfflinePack | null,
  proctorId: number | null,
  otherProctorRoomKeys: ReadonlySet<string> = new Set(),
  ownedRoomKeys: ReadonlySet<string> = new Set(),
  openForAllRoomKeys: ReadonlySet<string> = new Set(),
): OfflineQueuedResult[] {
  if (!pack?.registrations?.length) return [];
  const packActorId = positiveInt(pack.authorization?.actor_id);

  const applicantById = new Map<number, OfflinePack['applicants'][number]>();
  for (const applicant of pack.applicants ?? []) {
    applicantById.set(Number(applicant.id), applicant);
  }

  const roomOwnerByKey = new Map<string, number | null>();
  for (const schedule of pack.schedules ?? []) {
    for (const room of schedule.rooms ?? []) {
      roomOwnerByKey.set(
        `${schedule.id}:${room.id}`,
        positiveInt(room.proctor_id),
      );
    }
  }

  const totalQuestions = packDefaultQuestionCount(pack);
  const out: OfflineQueuedResult[] = [];

  for (const reg of pack.registrations) {
    const status = (reg.result_status ?? '').trim().toLowerCase();
    if (status !== 'passed' && status !== 'failed') continue;

    const scheduleId = positiveInt(reg.examination_schedule_id);
    if (!scheduleId) continue;

    const roomId = positiveInt(reg.assigned_room_id) ?? 0;
    const roomKey = `${scheduleId}:${roomId}`;
    if (otherProctorRoomKeys.has(roomKey) && !ownedRoomKeys.has(roomKey)) continue;

    const assignedRoomProctor = roomOwnerByKey.get(roomKey) ?? null;
    if (proctorId != null) {
      if (
        assignedRoomProctor != null
        && assignedRoomProctor !== proctorId
        && !openForAllRoomKeys.has(roomKey)
      ) {
        continue;
      }
      // Open/unassigned rooms (proctor_id === null) are visible to every proctor;
      // ownedRoomKeys also contains local evidence for other unassigned rooms.
      if (assignedRoomProctor == null && !ownedRoomKeys.has(roomKey)) {
        continue;
      }
    }

    const applicant = applicantById.get(Number(reg.applicant_id));
    if (!applicant) continue;
    const applicantCode = applicant.applicant_code?.trim();
    if (!applicantCode) continue;

    out.push({
      local_id: `pack:${scheduleId}:${roomId}:${reg.id}`,
      registration_id: positiveInt(reg.id),
      proctor_id: packActorId ?? proctorId,
      applicant_code: applicantCode,
      applicant_name: applicant.name || undefined,
      course_applied: applicant.course_applied || undefined,
      examination_schedule_id: scheduleId,
      examination_room_id: roomId || null,
      question_bank_id: positiveInt(pack.active_question_bank_id),
      attendance_status: reg.attendance_status || 'present',
      result_status: status,
      exam_set: reg.exam_set ?? null,
      violation_count: 0,
      score: 0,
      items_correct: 0,
      items_total: totalQuestions,
      answers: [],
      submitted_at: '',
      synced: true,
      sync_status: 'synced',
      synced_at: pack.exported_at ?? pack.downloaded_at ?? null,
      score_source: 'cloud_pack',
      has_authoritative_score: false,
    });
  }

  return out;
}

function mergeTwoResults(
  existing: OfflineQueuedResult,
  incoming: OfflineQueuedResult,
): OfflineQueuedResult {
  const existingIsCloud = existing.score_source === 'cloud' || existing.score_source === 'cloud_pack';
  const incomingIsCloud = incoming.score_source === 'cloud' || incoming.score_source === 'cloud_pack';

  const cloud = incomingIsCloud && !existingIsCloud
    ? incoming
    : existingIsCloud && !incomingIsCloud
      ? existing
      : incoming.has_authoritative_score && !existing.has_authoritative_score
        ? incoming
        : existing;
  const local = cloud === incoming ? existing : incoming;

  const hasCloudNumericScore = Boolean(cloud.has_authoritative_score) || cloud.score_source === 'cloud';
  const hasLocalNumericScore = Boolean(local.has_authoritative_score) || local.score_source === 'cloud';
  const useCloudScore = hasCloudNumericScore || !hasLocalNumericScore;

  const cloudStatus = (cloud.result_status ?? '').trim().toLowerCase();
  const hasAuthoritativeStatus = cloudStatus === 'passed' || cloudStatus === 'failed';

  const bestAnswers = (local.answers?.length ?? 0) >= (cloud.answers?.length ?? 0)
    ? local.answers
    : cloud.answers;
  const bestItemsTotal = (local.items_total ?? 0) > 0
    ? local.items_total
    : (cloud.items_total ?? 0);

  return {
    ...local,
    local_id: !local.local_id.startsWith('cloud:') && !local.local_id.startsWith('pack:')
      ? local.local_id
      : cloud.local_id,
    registration_id: cloud.registration_id ?? local.registration_id ?? null,
    proctor_id: cloud.proctor_id ?? local.proctor_id ?? null,
    applicant_code: local.applicant_code || cloud.applicant_code,
    applicant_name: cloud.applicant_name || local.applicant_name,
    course_applied: cloud.course_applied || local.course_applied,
    examination_schedule_id: cloud.examination_schedule_id || local.examination_schedule_id,
    examination_room_id: positiveInt(cloud.examination_room_id) ?? positiveInt(local.examination_room_id) ?? null,
    question_bank_id: cloud.question_bank_id ?? local.question_bank_id ?? null,
    attendance_status: cloud.attendance_status || local.attendance_status,
    result_status: hasCloudNumericScore || hasAuthoritativeStatus
      ? cloud.result_status
      : local.result_status,
    exam_set: cloud.exam_set || local.exam_set || null,
    violation_count: Math.max(Number(local.violation_count ?? 0) || 0, Number(cloud.violation_count ?? 0) || 0),
    score: useCloudScore ? cloud.score : local.score,
    items_correct: hasCloudNumericScore ? local.items_correct : (local.items_correct || cloud.items_correct),
    items_total: bestItemsTotal,
    answers: bestAnswers ?? [],
    submitted_at: cloud.submitted_at || local.submitted_at,
    synced: Boolean(existing.synced || incoming.synced),
    sync_status: (existing.synced || incoming.synced) ? 'synced' : (local.sync_status ?? cloud.sync_status),
    synced_at: cloud.synced_at || local.synced_at || null,
    score_source: hasCloudNumericScore
      ? 'cloud'
      : hasLocalNumericScore
        ? 'cloud'
        : cloud.score_source ?? local.score_source,
    has_authoritative_score: hasCloudNumericScore || hasLocalNumericScore,
  };
}

/**
 * Merge local OfflineStore results/openedRooms with cloud-fetched results and
 * pack-synced registrations, scoped strictly to `proctorId` and deduplicated
 * by stable student/attempt identity (`registration_id` / `applicant_code` + `schedule_id` + `room_id`).
 */
export function mergeProctorResults(params: {
  proctorId?: number | null;
  pack: OfflinePack | null;
  localResults: OfflineQueuedResult[];
  localOpenedRooms: Record<string, OpenedRoom>;
  cloudSnapshot: ProctorCloudResultsSnapshot | null;
}): {
  results: OfflineQueuedResult[];
  openedRooms: Record<string, OpenedRoom>;
  schedules: CloudScheduleSummary[];
} {
  const proctorId = positiveInt(params.proctorId);
  const scopedCloud =
    params.cloudSnapshot &&
    (proctorId === null || Number(params.cloudSnapshot.proctorId) === proctorId)
      ? params.cloudSnapshot
      : null;

  // Pack registrations are shared only after per-room ownership checks below;
  // this allows every proctor to see results for rooms open to all.
  const scopedPack = params.pack;

  const otherProctorRoomKeys = new Set<string>(scopedCloud?.otherProctorRoomKeys ?? []);

  // Build room ownership & registration lookup from scoped pack + cloud schedules
  const mergedSchedules = mergeScheduleLists(scopedPack, scopedCloud?.schedules);
  const roomOwnerByKey = new Map<string, number | null>();
  const openForAllRoomKeys = new Set<string>();
  for (const schedule of [
    ...(scopedPack?.schedules ?? []),
    ...(scopedCloud?.schedules ?? []),
  ]) {
    for (const room of schedule.rooms ?? []) {
      if (positiveInt(room.proctor_id) === null) {
        openForAllRoomKeys.add(`${schedule.id}:${room.id}`);
      }
    }
  }
  for (const schedule of mergedSchedules) {
    for (const room of schedule.rooms ?? []) {
      const key = `${schedule.id}:${room.id}`;
      const owner = positiveInt(room.proctor_id);
      roomOwnerByKey.set(key, owner);
      if (owner === null) openForAllRoomKeys.add(key);
      if (proctorId !== null && owner !== null && owner !== proctorId) {
        otherProctorRoomKeys.add(key);
      }
    }
  }

  // Lookup assigned_room_id & registration_id by (scheduleId, applicantCode) from pack
  const applicantCodeById = new Map<number, string>();
  for (const applicant of scopedPack?.applicants ?? []) {
    applicantCodeById.set(Number(applicant.id), normalizeCode(applicant.applicant_code));
  }
  const packRegLookup = new Map<string, { registrationId: number; roomId: number | null }>();
  for (const reg of scopedPack?.registrations ?? []) {
    const code = applicantCodeById.get(Number(reg.applicant_id));
    if (!code) continue;
    packRegLookup.set(`${reg.examination_schedule_id}:${code}`, {
      registrationId: Number(reg.id),
      roomId: positiveInt(reg.assigned_room_id),
    });
  }

  const resolveRoomId = (row: OfflineQueuedResult): number => {
    const explicit = positiveInt(row.examination_room_id);
    if (explicit !== null) return explicit;
    const fromPack = packRegLookup.get(
      `${row.examination_schedule_id}:${normalizeCode(row.applicant_code)}`,
    );
    if (fromPack?.roomId) return fromPack.roomId;
    const schedule = mergedSchedules.find((s) => Number(s.id) === Number(row.examination_schedule_id));
    return positiveInt(schedule?.rooms?.[0]?.id) ?? 0;
  };

  // 1. Scope local opened rooms strictly to current proctor
  const mergedOpenedRooms: Record<string, OpenedRoom> = {};
  for (const [key, room] of Object.entries(params.localOpenedRooms ?? {})) {
    const owner = positiveInt(room.ownerId);
    const assignedOwner = roomOwnerByKey.get(key) ?? null;
    const roomIsOpenForAll = openForAllRoomKeys.has(key);
    if (otherProctorRoomKeys.has(key) && !roomIsOpenForAll) continue;
    if (proctorId !== null) {
      if (owner !== null && owner !== proctorId && !roomIsOpenForAll) continue;
      if (assignedOwner !== null && assignedOwner !== proctorId && !roomIsOpenForAll) continue;
      // Legacy unowned local opened-room entries (ownerId === null) only belong
      // to this proctor if the room is explicitly assigned to them, unless the
      // room is open for all proctors.
      if (owner === null && assignedOwner !== proctorId && !roomIsOpenForAll) continue;
    }
    mergedOpenedRooms[key] = room;
  }

  // Overlay cloud opened rooms (preserve local code if cloud code is placeholder '—')
  for (const [key, cloudRoom] of Object.entries(scopedCloud?.openedRooms ?? {})) {
    const existing = mergedOpenedRooms[key];
    if (!existing) {
      mergedOpenedRooms[key] = cloudRoom;
      continue;
    }
    mergedOpenedRooms[key] = {
      code: cloudRoom.code && cloudRoom.code !== '—' ? cloudRoom.code : existing.code,
      openedAt: existing.openedAt || cloudRoom.openedAt,
      status: cloudRoom.status === 'ended' || existing.status === 'ended'
        ? 'ended'
        : cloudRoom.status,
      ownerId: cloudRoom.ownerId ?? existing.ownerId ?? proctorId,
    };
  }

  // 2. Scope local results strictly to current proctor
  const scopedLocalResults = (params.localResults ?? []).filter((row) => {
    const rowProctor = positiveInt(row.proctor_id);
    const scheduleId = positiveInt(row.examination_schedule_id);
    if (!scheduleId) return false;
    const roomId = resolveRoomId(row);
    const roomKey = `${scheduleId}:${roomId}`;
    const roomIsOpenForAll = openForAllRoomKeys.has(roomKey);
    if (
      proctorId !== null
      && rowProctor !== null
      && rowProctor !== proctorId
      && !roomIsOpenForAll
    ) {
      return false;
    }
    if (otherProctorRoomKeys.has(roomKey) && !roomIsOpenForAll) return false;
    const roomOwner = roomOwnerByKey.get(roomKey) ?? null;
    if (proctorId !== null && roomOwner !== null && roomOwner !== proctorId && !roomIsOpenForAll) {
      return false;
    }
    if (proctorId !== null && rowProctor === null && !roomIsOpenForAll) {
      // Legacy local rows without proctor_id only belong to this proctor if the
      // room is explicitly owned/assigned to them.
      const openedOwner = positiveInt(mergedOpenedRooms[roomKey]?.ownerId);
      if (roomOwner !== proctorId && openedOwner !== proctorId) {
        return false;
      }
    }
    return true;
  });

  // Track rooms confirmed proctored by the current proctor so open/unassigned
  // rooms in the exam pack can share results across proctors.
  const ownedRoomKeys = new Set<string>([
    ...Object.keys(mergedOpenedRooms),
    ...openForAllRoomKeys,
  ]);
  for (const row of scopedLocalResults) {
    const scheduleId = positiveInt(row.examination_schedule_id);
    if (!scheduleId) continue;
    ownedRoomKeys.add(`${scheduleId}:${resolveRoomId(row)}`);
  }
  for (const row of scopedCloud?.results ?? []) {
    const scheduleId = positiveInt(row.examination_schedule_id);
    if (!scheduleId) continue;
    ownedRoomKeys.add(`${scheduleId}:${resolveRoomId(row)}`);
  }

  // 3. Extract pack-synced results as fallback for pure offline-synced rooms
  const packSyncedResults = extractPackSyncedResults(
    scopedPack,
    proctorId,
    new Set([...otherProctorRoomKeys].filter((key) => !openForAllRoomKeys.has(key))),
    ownedRoomKeys,
    openForAllRoomKeys,
  );

  // 4. Deduplicate and merge: local -> packSynced -> cloudSession (cloudSession has highest authority)
  const mergedList: OfflineQueuedResult[] = [];
  const indexByCodeKey = new Map<string, number>();
  const indexByRegKey = new Map<string, number>();

  const upsert = (raw: OfflineQueuedResult) => {
    const scheduleId = positiveInt(raw.examination_schedule_id);
    if (!scheduleId) return;
    const roomId = resolveRoomId(raw);
    const code = normalizeCode(raw.applicant_code);
    const packMeta = code ? packRegLookup.get(`${scheduleId}:${code}`) : undefined;
    const regId = positiveInt(raw.registration_id) ?? packMeta?.registrationId ?? null;

    const normalized: OfflineQueuedResult = {
      ...raw,
      examination_room_id: roomId || raw.examination_room_id || null,
      registration_id: regId,
    };

    const codeKey = code ? `${scheduleId}:${roomId}:${code}` : null;
    const regKey = regId !== null ? `${scheduleId}:${roomId}:reg:${regId}` : null;

    let matchIndex: number | undefined;
    if (regKey !== null && indexByRegKey.has(regKey)) {
      matchIndex = indexByRegKey.get(regKey);
    } else if (codeKey !== null && indexByCodeKey.has(codeKey)) {
      matchIndex = indexByCodeKey.get(codeKey);
    }

    if (matchIndex !== undefined) {
      const merged = mergeTwoResults(mergedList[matchIndex], normalized);
      mergedList[matchIndex] = merged;
      if (codeKey !== null) indexByCodeKey.set(codeKey, matchIndex);
      if (regKey !== null) indexByRegKey.set(regKey, matchIndex);
      return;
    }

    const nextIndex = mergedList.length;
    mergedList.push(normalized);
    if (codeKey !== null) indexByCodeKey.set(codeKey, nextIndex);
    if (regKey !== null) indexByRegKey.set(regKey, nextIndex);
  };

  for (const row of scopedLocalResults) upsert(row);
  for (const row of packSyncedResults) upsert(row);
  for (const row of scopedCloud?.results ?? []) upsert(row);

  return {
    results: mergedList,
    openedRooms: mergedOpenedRooms,
    schedules: mergedSchedules,
  };
}

export function buildResultsByDay(
  pack: OfflinePack | null,
  results: OfflineQueuedResult[],
  openedRooms: Record<string, OpenedRoom>,
  extraSchedules?: CloudScheduleSummary[] | null,
): ResultsDay[] {
  const schedules = mergeScheduleLists(pack, extraSchedules);
  const slots = new Map<string, ResultsSlot>();

  const getSlot = (scheduleId: number, roomId: number): ResultsSlot => {
    const id = `${scheduleId}:${roomId}`;
    const existing = slots.get(id);
    if (existing) return existing;

    const schedule = schedules.find((item) => Number(item.id) === scheduleId);
    const room: RoomLike | undefined = schedule?.rooms?.find((item) => Number(item.id) === roomId)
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
