import { getProctorDestinationForState } from '@/features/examinations/services/restoreProctorDestination';
import type { PersistedPeerRoomSession } from '@/features/examinations/services/restoreProctorDestination';
import type { ProctorProfile, LobbySnapshot } from '@/shared/types';

type OpenedRoom = {
  code: string;
  status: 'lobby_open' | 'in_progress' | 'ended';
  ownerId?: number | null;
  proctorName?: string | null;
};

type RoomSchedule = {
  id: string | number;
  rooms?: Array<{
    id?: string | number;
    room_id?: string | number | null;
    room_name?: string;
  }>;
};

export type ActiveProctorRoom = {
  route: string;
  roomName: string;
  status: 'lobby_open' | 'in_progress';
};

function isOpenStatus(status: string | null | undefined): status is 'lobby_open' | 'in_progress' {
  return status === 'lobby_open' || status === 'in_progress';
}

function roomNameFor(
  scheduleId: number,
  roomId: number,
  schedules: RoomSchedule[],
): string {
  const schedule = schedules.find((item) => Number(item.id) === scheduleId);
  const room = schedule?.rooms?.find(
    (item) => Number(item.id) === roomId || Number(item.room_id) === roomId,
  );
  return room?.room_name?.trim() || `Room ${roomId}`;
}

function routeForRoom(
  profile: ProctorProfile,
  scheduleId: number,
  roomId: number,
  status: 'lobby_open' | 'in_progress',
  roomName: string,
): ActiveProctorRoom | null {
  const destination = getProctorDestinationForState(profile, {
    status,
    roomId,
    schedule: { id: scheduleId },
    session: { scheduleId, id: String(scheduleId) },
  });
  if (!destination.route.includes('/lobby')) return null;
  return { route: destination.route, roomName, status };
}

function roomBelongsToProctor(room: OpenedRoom, profile: ProctorProfile): boolean {
  if (room.ownerId != null) return String(room.ownerId) === String(profile.id);
  const storedName = room.proctorName?.trim().toLowerCase();
  if (!storedName) return true;
  return [profile.displayName, profile.username].some(
    (name) => name.trim().toLowerCase() === storedName,
  );
}

export function findActiveLocalProctorRoom(input: {
  profile: ProctorProfile | null | undefined;
  liveLobby?: LobbySnapshot | null;
  peerSession?: PersistedPeerRoomSession | null;
  openedRooms: Record<string, OpenedRoom>;
  schedules: RoomSchedule[];
}): ActiveProctorRoom | null {
  const { profile, liveLobby, peerSession, openedRooms, schedules } = input;
  if (!profile?.token) return null;

  if (liveLobby && isOpenStatus(liveLobby.status)) {
    const scheduleId = Number(liveLobby.schedule?.id ?? liveLobby.session?.scheduleId);
    const roomId = Number(liveLobby.roomId);
    if (scheduleId > 0 && roomId > 0) {
      const liveDestination = getProctorDestinationForState(profile, liveLobby);
      if (liveDestination.route.includes('/lobby')) {
        return {
          route: liveDestination.route,
          roomName:
            liveLobby.roomName?.trim() || roomNameFor(scheduleId, roomId, schedules),
          status: liveLobby.status,
        };
      }
    }
  }

  if (
    peerSession &&
    isOpenStatus(peerSession.status) &&
    peerSession.roomId != null &&
    peerSession.scheduleId > 0 &&
    peerSession.roomId > 0
  ) {
    const peerDestination = routeForRoom(
      profile,
      peerSession.scheduleId,
      peerSession.roomId,
      peerSession.status,
      roomNameFor(peerSession.scheduleId, peerSession.roomId, schedules),
    );
    if (peerDestination) return peerDestination;
  }

  for (const [key, room] of Object.entries(openedRooms)) {
    if (!isOpenStatus(room.status) || !roomBelongsToProctor(room, profile)) continue;
    const [scheduleId, roomId] = key.split(':').map(Number);
    if (!Number.isInteger(scheduleId) || !Number.isInteger(roomId) || scheduleId <= 0 || roomId <= 0) {
      continue;
    }
    const destination = routeForRoom(
      profile,
      scheduleId,
      roomId,
      room.status,
      roomNameFor(scheduleId, roomId, schedules),
    );
    if (destination) return destination;
  }

  return null;
}
