export type OfflineRoomAuthority = {
  scheduleId: number;
  roomId: number | null;
};

export type OfflineRoomSchedule = {
  id: number;
  status?: string;
  rooms_managed?: boolean;
  rooms?: Array<{
    id: number;
    examination_schedule_id?: number;
    room_name?: string;
    proctor_id?: number | null;
    student_count?: number;
    emergency_suspended?: boolean;
  }>;
};

export type OfflinePackAuthorization = {
  actor_id: number | null;
  scope: 'assigned_rooms' | 'schedule_preview' | 'administrator';
  schedule_ids: number[];
};

export type OfflineRoomRegistration = {
  examination_schedule_id: number;
  assigned_room_id?: number | null;
};

export type OfflineRoomDecision =
  | { ok: true }
  | {
      ok: false;
      code:
        | 'wrong_schedule'
        | 'schedule_suspended'
        | 'room_suspended'
        | 'schedule_cancelled'
        | 'wrong_room'
        | 'empty_room'
        | 'assignment_data_unavailable'
        | 'unauthorized_proctor'
        | 'unassigned_room'
        | 'active_room_conflict';
      message: string;
      recoveryRequired: boolean;
    };

export type ProctorRoomAccess = {
  kind: 'mine' | 'open' | 'locked';
  canOpen: boolean;
  claimRequired: boolean;
  reason: 'assigned_to_another' | 'owned_by_another' | 'active_room_conflict' | 'ended' | null;
};

/** Shared assignment rule for online room-list responses and offline packs. */
export function getProctorRoomAccess(input: {
  actorId: number | null | undefined;
  assignedProctorId: number | null | undefined;
  ownerId?: number | null;
  hasOtherActiveRoom?: boolean;
  ended?: boolean;
}): ProctorRoomAccess {
  const actorId = positiveInteger(input.actorId);
  const assignedProctorId = positiveInteger(input.assignedProctorId);
  const ownerId = positiveInteger(input.ownerId);

  if (assignedProctorId != null && assignedProctorId !== actorId) {
    return { kind: 'locked', canOpen: false, claimRequired: false, reason: 'assigned_to_another' };
  }
  if (ownerId != null && ownerId !== actorId) {
    return { kind: 'locked', canOpen: false, claimRequired: false, reason: 'owned_by_another' };
  }
  if (input.ended) {
    return { kind: 'locked', canOpen: false, claimRequired: false, reason: 'ended' };
  }
  if (input.hasOtherActiveRoom) {
    return { kind: 'locked', canOpen: false, claimRequired: false, reason: 'active_room_conflict' };
  }
  if (
    actorId != null &&
    (assignedProctorId === actorId || ownerId === actorId)
  ) {
    return { kind: 'mine', canOpen: true, claimRequired: false, reason: null };
  }
  return { kind: 'open', canOpen: true, claimRequired: true, reason: null };
}

/** Apply the shared assignment rule to the online rooms endpoint response. */
export function resolveOnlineProctorRoomAccess(input: {
  actorId: number | null | undefined;
  assignedProctorId: number | null | undefined;
  ownerId?: number | null;
  status?: string | null;
  studentCount: number;
  apiCanOpen?: boolean;
  authorizationReason?: string | null;
}): ProctorRoomAccess {
  const ended = String(input.status ?? '').toLowerCase() === 'ended';
  const access = getProctorRoomAccess({
    actorId: input.actorId,
    assignedProctorId: input.assignedProctorId,
    ownerId: input.ownerId,
    ended,
  });
  const legacyAssignmentDenial = /not available for your current assignment|already have an assigned room|only rooms assigned to you/i
    .test(input.authorizationReason ?? '');
  const canOpen = positiveInteger(input.actorId) != null && access.canOpen && !ended && input.studentCount > 0 &&
    (input.apiCanOpen === true || (access.kind === 'open' && legacyAssignmentDenial));
  return { ...access, canOpen, claimRequired: access.claimRequired && canOpen };
}

const RECOVERY_MESSAGE =
  'Room assignment data is missing or outdated on the proctor phone. Ask the proctor to connect to the internet, update the examination pack, and reopen this room.';

function positiveInteger(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Mirrors Laravel ExamSessionService::assertAssignedRoom for an offline pack.
 * The authority must come from the active peer host session, never student input.
 */
export function validateOfflineRoomAssignment(input: {
  schedule: OfflineRoomSchedule | undefined;
  registration: OfflineRoomRegistration;
  authority: OfflineRoomAuthority;
}): OfflineRoomDecision {
  const { schedule, registration, authority } = input;
  const scheduleId = positiveInteger(authority.scheduleId);
  if (!scheduleId || !schedule || Number(schedule.id) !== scheduleId) {
    return {
      ok: false,
      code: 'wrong_schedule',
      message:
        'You are not scheduled for this examination session. Please check your assigned examination date and time.',
      recoveryRequired: false,
    };
  }
  if (Number(registration.examination_schedule_id) !== scheduleId) {
    return {
      ok: false,
      code: 'wrong_schedule',
      message:
        'You are not scheduled for this examination session. Please check your assigned examination date and time.',
      recoveryRequired: false,
    };
  }
  const scheduleStatus = schedule.status?.trim().toLowerCase();
  if (scheduleStatus === 'suspended' || scheduleStatus === 'cancelled') {
    return unavailableScheduleDecision(scheduleStatus);
  }

  // The backend always exports this boolean. Undefined means a legacy or
  // incomplete pack; allowing it would silently bypass a possibly managed room.
  if (typeof schedule.rooms_managed !== 'boolean') {
    return {
      ok: false,
      code: 'assignment_data_unavailable',
      message: RECOVERY_MESSAGE,
      recoveryRequired: true,
    };
  }
  if (schedule.rooms_managed === false) return { ok: true };

  const targetRoomId = positiveInteger(authority.roomId);
  const assignedRoomId = positiveInteger(registration.assigned_room_id);
  if (!targetRoomId || !assignedRoomId || !Array.isArray(schedule.rooms)) {
    return {
      ok: false,
      code: 'assignment_data_unavailable',
      message: RECOVERY_MESSAGE,
      recoveryRequired: true,
    };
  }

  function unavailableScheduleDecision(status: 'suspended' | 'cancelled'): OfflineRoomDecision {
    return {
      ok: false,
      code: status === 'suspended' ? 'schedule_suspended' : 'schedule_cancelled',
      message: status === 'suspended'
        ? 'This examination schedule is suspended by the administrator. Rooms cannot be opened until it is resumed.'
        : 'This examination schedule was cancelled and cannot be opened.',
      recoveryRequired: false,
    };
  }

  const roomBelongsToSchedule = (room: NonNullable<OfflineRoomSchedule['rooms']>[number]) =>
    Number(room.id) > 0 &&
    Number(room.examination_schedule_id) === scheduleId;
  const targetRoom = schedule.rooms.find(
    (room) => Number(room.id) === targetRoomId && roomBelongsToSchedule(room),
  );
  const assignedRoom = schedule.rooms.find(
    (room) => Number(room.id) === assignedRoomId && roomBelongsToSchedule(room),
  );
  if (!targetRoom || !assignedRoom) {
    return {
      ok: false,
      code: 'assignment_data_unavailable',
      message: RECOVERY_MESSAGE,
      recoveryRequired: true,
    };
  }
  if (targetRoom.emergency_suspended || assignedRoom.emergency_suspended) {
    return {
      ok: false,
      code: 'room_suspended',
      message: 'This examination room is suspended by an active emergency incident.',
      recoveryRequired: false,
    };
  }
  if (assignedRoomId !== targetRoomId) {
    const roomName = assignedRoom.room_name?.trim() || `Room ${assignedRoomId}`;
    return {
      ok: false,
      code: 'wrong_room',
      message: `You are assigned to ${roomName}. Please connect to your assigned examination room.`,
      recoveryRequired: false,
    };
  }
  return { ok: true };
}

export function validateOfflineProctorRoom(input: {
  authorization: OfflinePackAuthorization | undefined;
  schedule: OfflineRoomSchedule | undefined;
  authority: OfflineRoomAuthority;
  locallyClaimed?: boolean;
  hasOtherActiveRoom?: boolean;
  claimConfirmed?: boolean;
  assignedStudentCount?: number;
  hasExistingActiveSession?: boolean;
}): OfflineRoomDecision {
  const { authorization, schedule, authority } = input;
  const hostRoom = validateOfflineHostRoom({
    schedule,
    authority,
    assignedStudentCount: input.assignedStudentCount,
    hasExistingActiveSession: input.hasExistingActiveSession,
  });
  if (!hostRoom.ok) return hostRoom;

  const actorId = positiveInteger(authorization?.actor_id);
  const scheduleId = positiveInteger(authority.scheduleId);
  if (
    !actorId ||
    !scheduleId ||
    !authorization ||
    !authorization.schedule_ids.some((id) => Number(id) === scheduleId)
  ) {
    return {
      ok: false,
      code: 'assignment_data_unavailable',
      message:
        'Room authorization is missing or does not belong to the signed-in proctor. Update the examination pack while signed in to the correct account.',
      recoveryRequired: true,
    };
  }

  const roomId = positiveInteger(authority.roomId);
  const room = schedule?.rooms?.find((candidate) => Number(candidate.id) === roomId);
  if (!room || !Object.prototype.hasOwnProperty.call(room, 'proctor_id')) {
    return {
      ok: false,
      code: 'assignment_data_unavailable',
      message: RECOVERY_MESSAGE,
      recoveryRequired: true,
    };
  }

  if (authorization.scope === 'administrator') return { ok: true };

  const assignedProctorId = positiveInteger(room.proctor_id);
  if (assignedProctorId && assignedProctorId !== actorId) {
    return {
      ok: false,
      code: 'unauthorized_proctor',
      message:
        'This room is assigned to another proctor. Please select your assigned room.',
      recoveryRequired: false,
    };
  }
  const access = getProctorRoomAccess({
    actorId,
    assignedProctorId,
    ownerId: input.locallyClaimed ? actorId : null,
    hasOtherActiveRoom: input.hasOtherActiveRoom,
  });
  if (access.kind === 'locked') {
    return {
      ok: false,
      code: access.reason === 'assigned_to_another' || access.reason === 'owned_by_another'
        ? 'unauthorized_proctor'
        : 'active_room_conflict',
      message: access.reason === 'assigned_to_another'
        ? 'This room is assigned to another proctor. Please select your assigned room.'
        : 'You already manage another active examination room. Close it before opening this room.',
      recoveryRequired: false,
    };
  }
  return { ok: true };
}

export function validateOfflineHostRoom(input: {
  schedule: OfflineRoomSchedule | undefined;
  authority: OfflineRoomAuthority;
  assignedStudentCount?: number;
  hasExistingActiveSession?: boolean;
}): OfflineRoomDecision {
  const { schedule, authority } = input;
  const scheduleId = positiveInteger(authority.scheduleId);
  if (!scheduleId || !schedule || Number(schedule.id) !== scheduleId) {
    return {
      ok: false,
      code: 'wrong_schedule',
      message: 'The selected examination schedule is not available in this offline pack.',
      recoveryRequired: false,
    };
  }
  const scheduleStatus = schedule.status?.trim().toLowerCase();
  if (scheduleStatus === 'suspended' || scheduleStatus === 'cancelled') {
    return unavailableScheduleDecision(scheduleStatus);
  }
  if (typeof schedule.rooms_managed !== 'boolean') {
    return { ok: false, code: 'assignment_data_unavailable', message: RECOVERY_MESSAGE, recoveryRequired: true };
  }
  if (!schedule.rooms_managed) return { ok: true };
  const roomId = positiveInteger(authority.roomId);
  const room = roomId == null
    ? undefined
    : schedule.rooms?.find(
        (candidate) =>
          Number(candidate.id) === roomId &&
          Number(candidate.examination_schedule_id) === scheduleId,
      );
  if (
    room &&
    input.assignedStudentCount !== undefined &&
    (!Number.isFinite(input.assignedStudentCount) || input.assignedStudentCount < 1) &&
    !input.hasExistingActiveSession
  ) {
    return {
      ok: false,
      code: 'empty_room',
      message: 'This room has no assigned students for the selected examination batch.',
      recoveryRequired: false,
    };
  }
  return room
    ? room.emergency_suspended
      ? {
          ok: false,
          code: 'room_suspended',
          message: 'This examination room is suspended by an active emergency incident.',
          recoveryRequired: false,
        }
      : { ok: true }
    : { ok: false, code: 'assignment_data_unavailable', message: RECOVERY_MESSAGE, recoveryRequired: true };
}

export function countOfflineAssignedStudents(
  registrations: readonly OfflineRoomRegistration[],
  scheduleId: unknown,
  roomId: unknown,
): number {
  const targetScheduleId = positiveInteger(scheduleId);
  const targetRoomId = positiveInteger(roomId);
  if (!targetScheduleId || !targetRoomId) return 0;

  return registrations.filter(
    (registration) =>
      positiveInteger(registration.examination_schedule_id) === targetScheduleId &&
      positiveInteger(registration.assigned_room_id) === targetRoomId,
  ).length;
}

export function filterOfflineRoomsWithAssignedStudents<T extends { id: number }>(input: {
  rooms: readonly T[];
  registrations: readonly OfflineRoomRegistration[];
  scheduleId: unknown;
  preserveRoom?: (room: T) => boolean;
}): T[] {
  return input.rooms.filter(
    (room) =>
      countOfflineAssignedStudents(input.registrations, input.scheduleId, room.id) > 0 ||
      input.preserveRoom?.(room) === true,
  );
}

function unavailableScheduleDecision(status: 'suspended' | 'cancelled'): OfflineRoomDecision {
  return {
    ok: false,
    code: status === 'suspended' ? 'schedule_suspended' : 'schedule_cancelled',
    message: status === 'suspended'
      ? 'This examination schedule is suspended by the administrator. Rooms cannot be opened until it is resumed.'
      : 'This examination schedule was cancelled and cannot be opened.',
    recoveryRequired: false,
  };
}
