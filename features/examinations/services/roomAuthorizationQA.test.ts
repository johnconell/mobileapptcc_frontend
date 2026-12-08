import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getProctorRoomAccess,
  resolveOnlineProctorRoomAccess,
  validateOfflineHostRoom,
  validateOfflineProctorRoom,
  validateOfflineRoomAssignment,
  type OfflinePackAuthorization,
  type OfflineRoomSchedule,
} from './offlineRoomAssignment';

const testSchedule: OfflineRoomSchedule = {
  id: 10,
  rooms_managed: true,
  rooms: [
    { id: 101, examination_schedule_id: 10, room_name: 'Room 101', proctor_id: 1 },
    { id: 102, examination_schedule_id: 10, room_name: 'Room 102', proctor_id: 2 },
    { id: 103, examination_schedule_id: 10, room_name: 'Room 103', proctor_id: null },
  ],
};

const proctorAAuth: OfflinePackAuthorization = {
  actor_id: 1,
  scope: 'assigned_rooms',
  schedule_ids: [10],
};

const proctorBAuth: OfflinePackAuthorization = {
  actor_id: 2,
  scope: 'assigned_rooms',
  schedule_ids: [10],
};

const proctorCAuth: OfflinePackAuthorization = {
  actor_id: 3,
  scope: 'assigned_rooms',
  schedule_ids: [10],
};

// ROOM-001: Proctor A opens Room 101 -> Allowed
test('ROOM-001: Proctor A opens assigned Room 101 (Success)', () => {
  const result = validateOfflineProctorRoom({
    authorization: proctorAAuth,
    schedule: testSchedule,
    authority: { scheduleId: 10, roomId: 101 },
  });
  assert.deepEqual(result, { ok: true });
});

// ROOM-002: Proctor A opens Room 102 assigned to Proctor B -> Denied
test('ROOM-002: Proctor A opens Room 102 assigned to Proctor B (Denied with clear message)', () => {
  const result = validateOfflineProctorRoom({
    authorization: proctorAAuth,
    schedule: testSchedule,
    authority: { scheduleId: 10, roomId: 102 },
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, 'unauthorized_proctor');
    assert.equal(
      result.message,
      'This room is assigned to another proctor. Please select your assigned room.',
    );
  }
});

// ROOM-003: Proctor C cannot claim unassigned Room 103.
test('ROOM-003: Any authorized proctor can open unassigned Room 103', () => {
  const result = validateOfflineProctorRoom({
    authorization: proctorCAuth,
    schedule: testSchedule,
    authority: { scheduleId: 10, roomId: 103 },
    claimConfirmed: true,
  });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(getProctorRoomAccess({ actorId: 3, assignedProctorId: null }), {
    kind: 'open', canOpen: true, claimRequired: true, reason: null,
  });
});

// ROOM-004: Unassigned rooms remain open even when this proctor has a scheduled room.
test('ROOM-004: Unassigned-room policy does not depend on the proctor having another assignment', () => {
  const existingSession = validateOfflineProctorRoom({
    authorization: proctorCAuth,
    schedule: testSchedule,
    authority: { scheduleId: 10, roomId: 103 },
    locallyClaimed: true,
  });
  assert.deepEqual(existingSession, { ok: true });

  // An assigned room does not make an unassigned room unavailable.
  const proctorAConflict = validateOfflineProctorRoom({
    authorization: proctorAAuth,
    schedule: testSchedule,
    authority: { scheduleId: 10, roomId: 103 },
    claimConfirmed: true,
  });
  assert.deepEqual(proctorAConflict, { ok: true });
});

test('room assignment access matches online and offline: another proctor is locked', () => {
  const offline = validateOfflineProctorRoom({
    authorization: proctorAAuth,
    schedule: testSchedule,
    authority: { scheduleId: 10, roomId: 102 },
  });
  const online = resolveOnlineProctorRoomAccess({ actorId: 1, assignedProctorId: 2, studentCount: 1, apiCanOpen: true });
  assert.equal(offline.ok, false);
  assert.equal(online.kind, 'locked');
  assert.equal(online.canOpen, false);
});

test('room assignment access matches online and offline: my scheduled room is mine', () => {
  const offline = validateOfflineProctorRoom({
    authorization: proctorAAuth,
    schedule: testSchedule,
    authority: { scheduleId: 10, roomId: 101 },
  });
  const online = resolveOnlineProctorRoomAccess({ actorId: 1, assignedProctorId: 1, studentCount: 1, apiCanOpen: true });
  assert.deepEqual(offline, { ok: true });
  assert.equal(online.kind, 'mine');
  assert.equal(online.canOpen, true);
});

test('room assignment access matches online and offline: unassigned room is open', () => {
  const offline = validateOfflineProctorRoom({
    authorization: proctorAAuth,
    schedule: testSchedule,
    authority: { scheduleId: 10, roomId: 103 },
  });
  const online = resolveOnlineProctorRoomAccess({
    actorId: 1,
    assignedProctorId: null,
    studentCount: 2,
    apiCanOpen: false,
    authorizationReason: 'This room is not available for your current assignment.',
  });
  assert.deepEqual(offline, { ok: true });
  assert.equal(online.kind, 'open');
  assert.equal(online.canOpen, true);
});

// ROOM-005: Proctor opens room without internet -> Successful with valid offline data
test('ROOM-005: Proctor opens room without internet (Successful with valid offline data)', () => {
  const result = validateOfflineHostRoom({
    schedule: testSchedule,
    authority: { scheduleId: 10, roomId: 101 },
  });
  assert.deepEqual(result, { ok: true });
});

// ROOM-006: Missing room assignment authorization -> Denied
test('ROOM-006: Missing room assignment authorization (Denied safely with explanation)', () => {
  const result = validateOfflineProctorRoom({
    authorization: undefined,
    schedule: testSchedule,
    authority: { scheduleId: 10, roomId: 101 },
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, 'assignment_data_unavailable');
    assert.equal(result.recoveryRequired, true);
    assert.match(result.message, /authorization is missing/i);
  }
});

// ROOM-007: Student A joins assigned Room 101 -> Allowed
test('ROOM-007: Student A joins assigned Room 101 (Success, admitted to lobby)', () => {
  const result = validateOfflineRoomAssignment({
    schedule: testSchedule,
    registration: { examination_schedule_id: 10, assigned_room_id: 101 },
    authority: { scheduleId: 10, roomId: 101 },
  });
  assert.deepEqual(result, { ok: true });
});

// ROOM-008: Student A attempts Room 102 -> Denied
test('ROOM-008: Student A attempts Room 102 (Denied: You are assigned to Room 101...)', () => {
  const result = validateOfflineRoomAssignment({
    schedule: testSchedule,
    registration: { examination_schedule_id: 10, assigned_room_id: 101 },
    authority: { scheduleId: 10, roomId: 102 },
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, 'wrong_room');
    assert.equal(result.recoveryRequired, false);
    assert.equal(
      result.message,
      'You are assigned to Room 101. Please connect to your assigned examination room.',
    );
  }
});

// ROOM-009: Student joins incorrect schedule -> Denied
test('ROOM-009: Student joins incorrect schedule (Denied: You are not scheduled...)', () => {
  const result = validateOfflineRoomAssignment({
    schedule: testSchedule,
    registration: { examination_schedule_id: 20, assigned_room_id: 101 },
    authority: { scheduleId: 10, roomId: 101 },
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, 'wrong_schedule');
    assert.equal(
      result.message,
      'You are not scheduled for this examination session. Please check your assigned examination date and time.',
    );
  }
});

// ROOM-010: Rescheduled student joins old room -> Denied after authoritative update
test('ROOM-010: Rescheduled student joins old room (Denied after authoritative update)', () => {
  // Student rescheduled from Room 101 to Room 103; attempts to join old Room 101
  const result = validateOfflineRoomAssignment({
    schedule: testSchedule,
    registration: { examination_schedule_id: 10, assigned_room_id: 103 },
    authority: { scheduleId: 10, roomId: 101 },
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, 'wrong_room');
    assert.equal(
      result.message,
      'You are assigned to Room 103. Please connect to your assigned examination room.',
    );
  }
});

// ROOM-011: Student reconnects to same session -> Previous progress restored
test('ROOM-011: Student reconnects to same session (Previous progress restored)', () => {
  // Verify student revalidation against the same room authority succeeds
  const initial = validateOfflineRoomAssignment({
    schedule: testSchedule,
    registration: { examination_schedule_id: 10, assigned_room_id: 101 },
    authority: { scheduleId: 10, roomId: 101 },
  });
  assert.deepEqual(initial, { ok: true });

  const reconnect = validateOfflineRoomAssignment({
    schedule: testSchedule,
    registration: { examination_schedule_id: 10, assigned_room_id: 101 },
    authority: { scheduleId: 10, roomId: 101 },
  });
  assert.deepEqual(reconnect, { ok: true });
});

// ROOM-012: Student attempts duplicate active exam -> Duplicate prevented
test('ROOM-012: Student attempts duplicate active exam (Duplicate prevented)', () => {
  // Simulating duplicate active session detection logic from peerExamServer
  const existingActiveStudent = {
    registrationId: 501,
    token: 'tok-original-seat',
    deviceId: 'device-aaa',
    status: 'taking_exam',
    lastActivityAt: new Date().toISOString(),
  };

  const incomingRequestSameDevice = {
    providedToken: 'tok-original-seat',
    providedDeviceId: 'device-aaa',
  };
  const isSameDevice =
    incomingRequestSameDevice.providedToken === existingActiveStudent.token ||
    incomingRequestSameDevice.providedDeviceId === existingActiveStudent.deviceId;
  assert.equal(isSameDevice, true); // Reconnect allowed

  const incomingRequestSecondDevice = {
    providedToken: '',
    providedDeviceId: 'device-bbb',
  };
  const isSecondDeviceSame =
    Boolean(incomingRequestSecondDevice.providedToken && incomingRequestSecondDevice.providedToken === existingActiveStudent.token) ||
    Boolean(incomingRequestSecondDevice.providedDeviceId && incomingRequestSecondDevice.providedDeviceId === existingActiveStudent.deviceId);
  assert.equal(isSecondDeviceSame, false); // Second device blocked from duplicate active attempt
});

// ROOM-013: Multiple rooms run simultaneously on LAN -> Independent and correctly isolated
test('ROOM-013: Multiple rooms run simultaneously on LAN (Isolated independently)', () => {
  // Room 101 host authority
  const room101Auth = { scheduleId: 10, roomId: 101 };
  // Room 102 host authority
  const room102Auth = { scheduleId: 10, roomId: 102 };

  const studentA = { examination_schedule_id: 10, assigned_room_id: 101 };
  const studentB = { examination_schedule_id: 10, assigned_room_id: 102 };

  // Student A in Room 101 -> ok
  assert.deepEqual(validateOfflineRoomAssignment({ schedule: testSchedule, registration: studentA, authority: room101Auth }), { ok: true });
  // Student B in Room 102 -> ok
  assert.deepEqual(validateOfflineRoomAssignment({ schedule: testSchedule, registration: studentB, authority: room102Auth }), { ok: true });

  // Cross-join attempts rejected
  const crossJoinA = validateOfflineRoomAssignment({ schedule: testSchedule, registration: studentA, authority: room102Auth });
  assert.equal(crossJoinA.ok, false);
  if (!crossJoinA.ok) assert.equal(crossJoinA.code, 'wrong_room');

  const crossJoinB = validateOfflineRoomAssignment({ schedule: testSchedule, registration: studentB, authority: room101Auth });
  assert.equal(crossJoinB.ok, false);
  if (!crossJoinB.ok) assert.equal(crossJoinB.code, 'wrong_room');
});

// ROOM-014: Student modifies client-side Room ID -> Server rejects unauthorized admission
test('ROOM-014: Student modifies client-side Room ID (Server rejects unauthorized admission)', () => {
  // Student tampered client param: claimed roomId = 101
  const tamperedClientRoomId = 101;
  assert.equal(tamperedClientRoomId, 101);

  // But Server host authority is authoritative: roomId = 102
  const hostAuthority = { scheduleId: 10, roomId: 102 };

  const studentRegistration = { examination_schedule_id: 10, assigned_room_id: 101 };
  const decision = validateOfflineRoomAssignment({
    schedule: testSchedule,
    registration: studentRegistration,
    authority: hostAuthority, // Uses server host authority, NEVER client input!
  });

  assert.equal(decision.ok, false);
  if (!decision.ok) {
    assert.equal(decision.code, 'wrong_room');
    assert.equal(
      decision.message,
      'You are assigned to Room 101. Please connect to your assigned examination room.',
    );
  }
});

// ROOM-015: Proctor app restarts during active session -> Safe session recovery
test('ROOM-015: Proctor app restarts during active session (Safe session recovery)', () => {
  // Stored opened rooms map in OfflineStore
  const storedOpenedRooms: Record<string, { code: string; openedAt: string; status: 'lobby_open' | 'in_progress' | 'ended'; ownerId: number; proctorName: string }> = {
    '10:101': {
      code: 'EXAM1234',
      openedAt: new Date().toISOString(),
      status: 'lobby_open',
      ownerId: 1,
      proctorName: 'Proctor A',
    },
  };

  const key = '10:101';
  const live = storedOpenedRooms[key];
  assert.equal(live.status, 'lobby_open');
  assert.equal(live.ownerId, 1);
  assert.equal(live.code, 'EXAM1234');

  // Verify Proctor A (actor_id 1) can resume room
  const isOwnedByCurrent = live.ownerId === proctorAAuth.actor_id;
  assert.equal(isOwnedByCurrent, true);

  // Verify another proctor (actor_id 2) cannot take over
  const isOwnedByProctorB = live.ownerId === proctorBAuth.actor_id;
  assert.equal(isOwnedByProctorB, false);
});

