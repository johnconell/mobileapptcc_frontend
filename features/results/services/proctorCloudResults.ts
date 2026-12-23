import * as FileSystem from 'expo-file-system/legacy';
import { ApiError, apiRequest, getApiBaseUrl, getCloudApiBaseUrl } from '@/shared/services/api';
import {
  deleteEncryptedFile,
  readEncryptedFile,
  StorageFileNotFoundError,
  writeEncryptedFile,
} from '@/shared/services/encryptedStorage';
import type { OfflinePack, OfflineQueuedResult } from '@/features/synchronization/services/offlineStore';
import type { OpenedRoom } from '@/features/results/utils/resultsByDay';

export type CloudScheduleSummary = {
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

export type ProctorCloudResultsSnapshot = {
  proctorId: number;
  fetchedAt: string;
  schedules: CloudScheduleSummary[];
  openedRooms: Record<string, OpenedRoom>;
  results: OfflineQueuedResult[];
  /** Room keys (`scheduleId:roomId`) confirmed owned/assigned to another proctor on the server. */
  otherProctorRoomKeys: string[];
};

export type CloudResultsFetcher = <T>(path: string) => Promise<T>;

type ProctorScheduleApiRoom = {
  id: number | string;
  room_name?: string | null;
  capacity?: number | null;
  proctor_id?: number | string | null;
};

type ProctorScheduleApiItem = {
  id: number | string;
  title?: string | null;
  exam_date?: string | null;
  start_time?: string | null;
  end_time?: string | null;
  time_slot?: string | null;
  completed_rooms_count?: number | null;
  rooms?: ProctorScheduleApiRoom[] | null;
};

type ProctorSchedulesResponse = {
  success?: boolean;
  data?: ProctorScheduleApiItem[];
  meta?: {
    current_page?: number;
    last_page?: number;
  };
};

type ProctorRoomApiItem = {
  id: number | string;
  room_name?: string | null;
  capacity?: number | null;
  assigned_proctor_id?: number | string | null;
  owner_id?: number | string | null;
  proctor_id?: number | string | null;
  exam_session_id?: number | string | null;
  examination_code?: string | null;
  status?: string | null;
  can_control?: boolean;
};

type ProctorRoomsResponse = {
  success?: boolean;
  data?: ProctorRoomApiItem[];
};

type ProctorSessionStudentApiItem = {
  id?: string | number | null;
  studentId?: string | null;
  applicantCode?: string | null;
  applicant_id?: number | string | null;
  examSet?: string | null;
  exam_set?: string | null;
  assignedRoomId?: number | string | null;
  fullName?: string | null;
  programCode?: string | null;
  programName?: string | null;
  status?: string | null;
  violationCount?: number | null;
  submittedAt?: string | null;
  score?: number | string | null;
  attendanceStatus?: string | null;
};

type ProctorSessionShowResponse = {
  success?: boolean;
  data?: {
    is_owner?: boolean | null;
    status?: string | null;
    examinationCode?: string | null;
    roomId?: number | string | null;
    roomName?: string | null;
    schedule?: {
      name?: string | null;
      examinationDateIso?: string | null;
    } | null;
    session?: {
      id?: string | number | null;
      examSessionId?: number | string | null;
      roomId?: string | number | null;
      roomName?: string | null;
      startTime?: string | null;
      endTime?: string | null;
      timeLabel?: string | null;
      startedAt?: string | null;
      totalQuestions?: number | null;
      questionBankId?: number | string | null;
    } | null;
    students?: ProctorSessionStudentApiItem[] | null;
  } | null;
};

const MAX_SCHEDULE_PAGES = 5;
const REQUEST_CONCURRENCY = 4;

function cloudResultsFilePath(proctorId: number): string {
  return `${FileSystem.documentDirectory ?? ''}metcc-cloud-results-${proctorId}.enc`;
}

function cloudResultsWebKey(proctorId: number): string {
  return `tcc.cloud.results.${proctorId}.enc`;
}

function positiveInt(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function parseFiniteScore(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function defaultCloudFetcher<T>(path: string): Promise<T> {
  return apiRequest<T>(path, {
    baseUrl: getCloudApiBaseUrl() || getApiBaseUrl(),
    timeoutMs: 12000,
  });
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (!items.length) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;

  const runWorker = async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index]);
    }
  };

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => runWorker());
  await Promise.all(workers);
  return results;
}

function isSkippableResourceError(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 403 || error.status === 404);
}

export async function getCachedCloudResults(
  proctorId: number,
): Promise<ProctorCloudResultsSnapshot | null> {
  if (!Number.isInteger(proctorId) || proctorId <= 0) return null;
  try {
    const res = await readEncryptedFile<ProctorCloudResultsSnapshot>(
      cloudResultsFilePath(proctorId),
      cloudResultsWebKey(proctorId),
      { type: 'proctor_cloud_results' },
    );
    const data = res.data;
    if (!data || Number(data.proctorId) !== proctorId) return null;
    return {
      proctorId,
      fetchedAt: typeof data.fetchedAt === 'string' ? data.fetchedAt : new Date().toISOString(),
      schedules: Array.isArray(data.schedules) ? data.schedules : [],
      openedRooms: data.openedRooms && typeof data.openedRooms === 'object' ? data.openedRooms : {},
      results: Array.isArray(data.results) ? data.results : [],
      otherProctorRoomKeys: Array.isArray(data.otherProctorRoomKeys)
        ? data.otherProctorRoomKeys
        : [],
    };
  } catch (error) {
    if (error instanceof StorageFileNotFoundError) return null;
    console.warn('[ProctorCloudResults] Failed to read cached cloud results:', {
      errorName: error instanceof Error ? error.name : 'StorageError',
    });
    return null;
  }
}

export async function saveCachedCloudResults(
  snapshot: ProctorCloudResultsSnapshot,
): Promise<void> {
  if (!Number.isInteger(snapshot.proctorId) || snapshot.proctorId <= 0) return;
  await writeEncryptedFile(
    cloudResultsFilePath(snapshot.proctorId),
    cloudResultsWebKey(snapshot.proctorId),
    snapshot,
    { meta: { type: 'proctor_cloud_results' } },
  );
}

export async function clearCachedCloudResults(proctorId: number): Promise<void> {
  if (!Number.isInteger(proctorId) || proctorId <= 0) return;
  await deleteEncryptedFile(
    cloudResultsFilePath(proctorId),
    cloudResultsWebKey(proctorId),
  );
}

function normalizeScheduleSummary(item: ProctorScheduleApiItem): CloudScheduleSummary | null {
  const id = positiveInt(item.id);
  if (!id) return null;
  return {
    id,
    title: item.title?.trim() || 'Entrance Examination',
    exam_date: item.exam_date || undefined,
    start_time: item.start_time || undefined,
    end_time: item.end_time || undefined,
    time_slot: item.time_slot || undefined,
    rooms: Array.isArray(item.rooms)
      ? item.rooms
          .map((room) => {
            const roomId = positiveInt(room.id);
            if (!roomId) return null;
            return {
              id: roomId,
              room_name: room.room_name?.trim() || 'Examination Room',
              capacity: room.capacity != null ? Number(room.capacity) : undefined,
              proctor_id: positiveInt(room.proctor_id),
            };
          })
          .filter((room): room is NonNullable<typeof room> => room !== null)
      : undefined,
  };
}

function shouldInspectScheduleRooms(
  schedule: ProctorScheduleApiItem,
  proctorId: number,
): boolean {
  if (Number(schedule.completed_rooms_count ?? 0) > 0) return true;
  if (!Array.isArray(schedule.rooms) || schedule.rooms.length === 0) return true;
  return schedule.rooms.some((room) => {
    const assigned = positiveInt(room.proctor_id);
    return assigned === null || assigned === proctorId;
  });
}

/**
 * Fetch the logged-in proctor's cloud-synced proctored rooms and student results
 * using only existing proctor-accessible API endpoints:
 *   1. GET /proctor/schedules
 *   2. GET /proctor/schedules/{scheduleId}/rooms
 *   3. GET /proctor/sessions/{examSessionId}
 */
export async function fetchProctorCloudResults(options: {
  proctorId: number;
  pack?: OfflinePack | null;
  passMark?: number;
  fetcher?: CloudResultsFetcher;
}): Promise<ProctorCloudResultsSnapshot> {
  const { proctorId, pack = null, passMark = 50, fetcher = defaultCloudFetcher } = options;
  if (!Number.isInteger(proctorId) || proctorId <= 0) {
    throw new Error('Valid proctorId is required to fetch cloud results.');
  }

  const scheduleMap = new Map<number, CloudScheduleSummary>();
  const candidateScheduleIds = new Set<number>();

  // 1. Fetch schedules from GET /proctor/schedules
  let page = 1;
  let lastPage = 1;
  do {
    const response = await fetcher<ProctorSchedulesResponse>(
      `/proctor/schedules?per_page=100&page=${page}`,
    );
    const items = Array.isArray(response?.data) ? response.data : [];
    for (const item of items) {
      const normalized = normalizeScheduleSummary(item);
      if (!normalized) continue;
      scheduleMap.set(normalized.id, normalized);
      if (shouldInspectScheduleRooms(item, proctorId)) {
        candidateScheduleIds.add(normalized.id);
      }
    }
    const metaLastPage = Number(response?.meta?.last_page ?? 1);
    lastPage = Number.isFinite(metaLastPage)
      ? Math.min(MAX_SCHEDULE_PAGES, Math.max(1, metaLastPage))
      : 1;
    page += 1;
  } while (page <= lastPage);

  // Also include pack schedules if any weren't returned above.
  for (const sched of pack?.schedules ?? []) {
    const sid = positiveInt(sched.id);
    if (!sid) continue;
    if (!scheduleMap.has(sid)) {
      scheduleMap.set(sid, {
        id: sid,
        title: sched.title || 'Entrance Examination',
        exam_date: sched.exam_date,
        start_time: sched.start_time,
        end_time: sched.end_time,
        time_slot: sched.time_slot,
        rooms: sched.rooms?.map((r) => ({
          id: r.id,
          room_name: r.room_name,
          capacity: r.capacity,
          proctor_id: r.proctor_id ?? null,
        })),
      });
    }
    const hasAccessibleRoom = !sched.rooms?.length
      || sched.rooms.some((r) => r.proctor_id == null || Number(r.proctor_id) === proctorId);
    if (hasAccessibleRoom) {
      candidateScheduleIds.add(sid);
    }
  }

  // 2. Fetch rooms for candidate schedules via GET /proctor/schedules/{id}/rooms
  type SessionTarget = {
    scheduleId: number;
    roomId: number;
    examSessionId: number;
    roomName: string;
    status: 'in_progress' | 'ended';
    code: string;
    assignedProctorId: number | null;
    mayUseLocalResultsIfDenied: boolean;
  };

  const otherProctorRoomKeys = new Set<string>();
  const sessionTargets: SessionTarget[] = [];
  const seenSessionIds = new Set<number>();

  await mapWithConcurrency(
    [...candidateScheduleIds],
    REQUEST_CONCURRENCY,
    async (scheduleId) => {
      let response: ProctorRoomsResponse;
      try {
        response = await fetcher<ProctorRoomsResponse>(
          `/proctor/schedules/${scheduleId}/rooms`,
        );
      } catch (error) {
        if (isSkippableResourceError(error)) return;
        throw error;
      }

      const rooms = Array.isArray(response?.data) ? response.data : [];
      const existingSchedule = scheduleMap.get(scheduleId);
      const roomList = existingSchedule?.rooms ? [...existingSchedule.rooms] : [];

      for (const room of rooms) {
        const roomId = positiveInt(room.id);
        if (!roomId) continue;

        const roomKey = `${scheduleId}:${roomId}`;
        const ownerId = positiveInt(room.owner_id);
        const sessionOrRoomProctorId = positiveInt(room.proctor_id);
        const assignedProctorId = positiveInt(room.assigned_proctor_id);
        const effectiveOwnerId = ownerId ?? sessionOrRoomProctorId;

        if (!roomList.some((r) => r.id === roomId)) {
          roomList.push({
            id: roomId,
            room_name: room.room_name?.trim() || 'Examination Room',
            capacity: room.capacity != null ? Number(room.capacity) : undefined,
            proctor_id: assignedProctorId ?? effectiveOwnerId,
          });
        }

        const assignedToCurrentProctor = assignedProctorId === proctorId;
        const roomIsOpenForAll = assignedProctorId === null;
        const mayUseLocalResultsIfDenied = assignedToCurrentProctor || roomIsOpenForAll;
        if (
          ((effectiveOwnerId !== null && effectiveOwnerId !== proctorId) && !mayUseLocalResultsIfDenied)
          || (effectiveOwnerId === null && assignedProctorId !== null && !assignedToCurrentProctor)
        ) {
          otherProctorRoomKeys.add(roomKey);
          continue;
        }

        const status = room.status === 'in_progress' || room.status === 'ended'
          ? room.status
          : null;
        const examSessionId = positiveInt(room.exam_session_id);
        if (!status || !examSessionId || seenSessionIds.has(examSessionId)) continue;

        const isOwnedByCurrentProctor =
          effectiveOwnerId === proctorId
          || room.can_control === true
          || mayUseLocalResultsIfDenied
          || (effectiveOwnerId === null && (assignedProctorId === proctorId || assignedProctorId === null));

        if (!isOwnedByCurrentProctor) {
          otherProctorRoomKeys.add(roomKey);
          continue;
        }

        seenSessionIds.add(examSessionId);
        sessionTargets.push({
          scheduleId,
          roomId,
          examSessionId,
          roomName: room.room_name?.trim() || 'Examination Room',
          status,
          code: room.examination_code?.trim().toUpperCase() || '',
          assignedProctorId,
          mayUseLocalResultsIfDenied,
        });
      }

      if (existingSchedule) {
        scheduleMap.set(scheduleId, { ...existingSchedule, rooms: roomList });
      }
    },
  );

  // 3. Fetch session snapshots via GET /proctor/sessions/{examSessionId}
  const openedRooms: Record<string, OpenedRoom> = {};
  const results: OfflineQueuedResult[] = [];

  await mapWithConcurrency(
    sessionTargets,
    REQUEST_CONCURRENCY,
    async (target) => {
      let response: ProctorSessionShowResponse;
      try {
        response = await fetcher<ProctorSessionShowResponse>(
          `/proctor/sessions/${target.examSessionId}`,
        );
      } catch (error) {
        if (isSkippableResourceError(error)) {
          if (!target.mayUseLocalResultsIfDenied) {
            otherProctorRoomKeys.add(`${target.scheduleId}:${target.roomId}`);
          }
          return;
        }
        throw error;
      }

      const payload = response?.data;
      if (!payload) return;

      const scheduleId = positiveInt(payload.session?.id) ?? target.scheduleId;
      const roomId = positiveInt(payload.roomId ?? payload.session?.roomId) ?? target.roomId;
      const roomKey = `${scheduleId}:${roomId}`;
      if (payload.is_owner === false) {
        if (!target.mayUseLocalResultsIfDenied) {
          otherProctorRoomKeys.add(roomKey);
          otherProctorRoomKeys.add(`${target.scheduleId}:${target.roomId}`);
        }
        return;
      }
      const roomName = payload.roomName?.trim() || payload.session?.roomName?.trim() || target.roomName;
      const sessionStatus: 'in_progress' | 'ended' =
        payload.status === 'in_progress' ? 'in_progress' : 'ended';
      const examCode = payload.examinationCode?.trim().toUpperCase() || target.code || '—';

      openedRooms[roomKey] = {
        code: examCode,
        openedAt: payload.session?.startedAt || new Date().toISOString(),
        status: sessionStatus,
        ownerId: proctorId,
      };

      // Enrich schedule metadata if missing from /proctor/schedules
      const existingSchedule = scheduleMap.get(scheduleId);
      const enrichedRooms = existingSchedule?.rooms ? [...existingSchedule.rooms] : [];
      if (!enrichedRooms.some((r) => r.id === roomId)) {
        enrichedRooms.push({ id: roomId, room_name: roomName, proctor_id: proctorId });
      }
      scheduleMap.set(scheduleId, {
        id: scheduleId,
        title: existingSchedule?.title || payload.schedule?.name?.trim() || 'Entrance Examination',
        exam_date: existingSchedule?.exam_date || payload.schedule?.examinationDateIso || undefined,
        start_time: existingSchedule?.start_time || payload.session?.startTime || undefined,
        end_time: existingSchedule?.end_time || payload.session?.endTime || undefined,
        time_slot: existingSchedule?.time_slot || payload.session?.timeLabel || undefined,
        rooms: enrichedRooms,
      });

      const totalQuestions = positiveInt(payload.session?.totalQuestions) ?? 0;
      const questionBankId = positiveInt(payload.session?.questionBankId);
      const students = Array.isArray(payload.students) ? payload.students : [];

      for (const student of students) {
        const numericScore = parseFiniteScore(student.score);
        const submittedAt = typeof student.submittedAt === 'string' && student.submittedAt.trim()
          ? student.submittedAt.trim()
          : '';
        const isFinished = student.status === 'finished';

        // Skip students who never submitted (absent / not_arrived / still taking without submission)
        if (numericScore === null && !submittedAt && !isFinished) continue;

        const applicantCode = String(student.applicantCode || student.studentId || '').trim();
        if (!applicantCode) continue;

        const registrationId = positiveInt(student.id);
        const hasAuthoritativeScore = numericScore !== null;
        const resultStatus = hasAuthoritativeScore
          ? numericScore >= passMark
            ? 'passed'
            : 'failed'
          : 'submitted';

        results.push({
          local_id: `cloud:${scheduleId}:${roomId}:${registrationId ?? applicantCode.toUpperCase()}`,
          registration_id: registrationId,
          proctor_id: proctorId,
          applicant_code: applicantCode,
          applicant_name: student.fullName?.trim() || undefined,
          course_applied: student.programName?.trim() || student.programCode?.trim() || undefined,
          examination_schedule_id: scheduleId,
          examination_room_id: roomId,
          question_bank_id: questionBankId,
          attendance_status: student.attendanceStatus?.trim() || 'present',
          result_status: resultStatus,
          exam_set: student.examSet ?? student.exam_set ?? null,
          violation_count: Math.max(0, Number(student.violationCount ?? 0) || 0),
          score: hasAuthoritativeScore ? numericScore : 0,
          items_correct: 0,
          items_total: totalQuestions,
          answers: [],
          submitted_at: submittedAt,
          synced: true,
          sync_status: 'synced',
          synced_at: submittedAt || new Date().toISOString(),
          score_source: hasAuthoritativeScore ? 'cloud' : 'cloud_pack',
          has_authoritative_score: hasAuthoritativeScore,
        });
      }
    },
  );

  return {
    proctorId,
    fetchedAt: new Date().toISOString(),
    schedules: [...scheduleMap.values()],
    openedRooms,
    results,
    otherProctorRoomKeys: [...otherProctorRoomKeys],
  };
}

/**
 * Fetch cloud results when online and cache them per proctor account.
 * Falls back cleanly to the last cached cloud snapshot for this proctor when offline or on error.
 */
export async function syncProctorCloudResults(options: {
  proctorId: number;
  pack?: OfflinePack | null;
  passMark?: number;
  fetcher?: CloudResultsFetcher;
}): Promise<{ snapshot: ProctorCloudResultsSnapshot | null; fromCache: boolean }> {
  const { proctorId } = options;
  if (!Number.isInteger(proctorId) || proctorId <= 0) {
    return { snapshot: null, fromCache: true };
  }

  try {
    const snapshot = await fetchProctorCloudResults(options);
    await saveCachedCloudResults(snapshot).catch(() => {});
    return { snapshot, fromCache: false };
  } catch (error) {
    console.warn('[ProctorCloudResults] Falling back to cached cloud results:', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    const cached = await getCachedCloudResults(proctorId);
    return { snapshot: cached, fromCache: true };
  }
}
