import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getPersistedOpenLobbySnapshot,
  getProctorDestinationForState,
  restoredScheduleRouteId,
  withProctorDestinationTimeout,
} from './restoreProctorDestination';
import type { ProctorProfile } from '../../../shared/types';
import { findActiveLocalProctorRoom } from '@/features/authentication/services/activeProctorRoom';

const profile: ProctorProfile = {
  id: '7',
  username: 'proctor',
  displayName: 'Proctor',
  roleLabel: 'Proctor',
  token: 'valid-token',
};

const openLobby = {
  status: 'lobby_open',
  roomId: 2,
  examinationCode: '4821',
  schedule: { id: 105 },
  session: { scheduleId: 105, id: 'offline-105-r2', examSessionId: 9001 },
};

const persistedPeerSession = {
  scheduleId: 105,
  roomId: 2,
  examCode: '4821',
  status: 'lobby_open' as const,
};

const openedRooms = {
  '105:2': { code: '4821', status: 'lobby_open' as const },
};

test('restored lobby route uses schedule ID instead of composite room session ID', () => {
  assert.equal(
    restoredScheduleRouteId({
      schedule: { id: 105 },
      session: { scheduleId: 105, id: 'offline-105-r2' },
    }),
    '105',
  );
});

test('restored lobby route extracts schedule ID from legacy composite local ID', () => {
  assert.equal(restoredScheduleRouteId({ session: { id: 'offline-105-r2' } }), '105');
});

test('cold start with an open lobby restores its exact schedule and room route', () => {
  const persistedLobby = getPersistedOpenLobbySnapshot(persistedPeerSession, openedRooms);
  assert.equal(
    getProctorDestinationForState(profile, persistedLobby).route,
    '/(proctor)/lobby?sessionId=105&scheduleId=105&roomId=2',
  );
});

test('cold start with no open lobby routes a valid proctor to Examination Schedules', () => {
  assert.equal(
    getProctorDestinationForState(profile, null).route,
    '/(proctor)/(tabs)/examination',
  );
});

test('cold start without a proctor session routes to the public landing page', () => {
  assert.equal(getProctorDestinationForState(null, openLobby).route, '/');
});

test('a saved peer session without an open-room flag routes to schedules', () => {
  assert.equal(
    getProctorDestinationForState(
      profile,
      getPersistedOpenLobbySnapshot(persistedPeerSession, {}),
    ).route,
    '/(proctor)/(tabs)/examination',
  );
});

test('leaving to schedules preserves the same open lobby for return', () => {
  const persistedLobby = getPersistedOpenLobbySnapshot(persistedPeerSession, openedRooms);
  const beforeLeave = getProctorDestinationForState(profile, persistedLobby).route;
  const leaveDestination = getProctorDestinationForState(profile, persistedLobby, 'leave').route;
  const returnDestination = getProctorDestinationForState(profile, persistedLobby).route;

  assert.equal(leaveDestination, '/(proctor)/(tabs)/examination');
  assert.equal(returnDestination, beforeLeave);
});

test('slow persisted-room lookup falls back to schedules and never to landing', async () => {
  const pendingRestore = new Promise<never>(() => {});
  const destination = await withProctorDestinationTimeout(profile, pendingRestore, 5);

  assert.equal(destination.route, '/(proctor)/(tabs)/examination');
  assert.notEqual(destination.route, '/');
});

test('a cleared or ended lobby does not reopen after restart', () => {
  assert.equal(
    getProctorDestinationForState(profile, null).route,
    '/(proctor)/(tabs)/examination',
  );
  assert.equal(
    getProctorDestinationForState(profile, { ...openLobby, status: 'ended' }).route,
    '/(proctor)/(tabs)/examination',
  );
  assert.equal(
    getProctorDestinationForState(profile, { ...openLobby, status: 'closed' }).route,
    '/(proctor)/(tabs)/examination',
  );
});

test('active local peer room resolves directly to its lobby and gets its pack room name', () => {
  const activeRoom = findActiveLocalProctorRoom({
    profile,
    peerSession: persistedPeerSession,
    openedRooms: {
      '105:2': { code: '4821', status: 'lobby_open', ownerId: 7 },
    },
    schedules: [{ id: 105, rooms: [{ id: 2, room_name: 'Room 105' }] }],
  });

  assert.deepEqual(activeRoom, {
    route: '/(proctor)/lobby?sessionId=105&scheduleId=105&roomId=2',
    roomName: 'Room 105',
    status: 'lobby_open',
  });
});

test('active opened-room flag resolves without relying on a peer server or network', () => {
  const activeRoom = findActiveLocalProctorRoom({
    profile,
    openedRooms: {
      '105:2': { code: '4821', status: 'lobby_open', ownerId: 7 },
    },
    schedules: [{ id: 105, rooms: [{ id: 2, room_name: 'Room 105' }] }],
  });

  assert.equal(activeRoom?.route, '/(proctor)/lobby?sessionId=105&scheduleId=105&roomId=2');
});

test('active room owned by another proctor is not selected for logout recovery', () => {
  const activeRoom = findActiveLocalProctorRoom({
    profile,
    openedRooms: {
      '105:2': { code: '4821', status: 'lobby_open', ownerId: 99 },
    },
    schedules: [{ id: 105, rooms: [{ id: 2, room_name: 'Room 105' }] }],
  });

  assert.equal(activeRoom, null);
});
