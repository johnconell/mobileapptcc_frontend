import { Alert } from 'react-native';
import { router, type Href } from 'expo-router';
import { AuthRepository } from '@/features/authentication/repositories/AuthRepository';
import { PeerExamServer } from '@/features/examinations/services/peerExamServer';
import type { PersistedPeerRoomSession } from '@/features/examinations/services/restoreProctorDestination';
import { OfflineStore } from '@/features/synchronization/services/offlineStore';
import { findActiveLocalProctorRoom } from '@/features/authentication/services/activeProctorRoom';
import { useLobbyStore } from '@/features/lobby/stores/lobbyStore';
import { useProctorStore } from '@/features/proctors/stores/proctorStore';
import { userFacingError } from '@/shared/utils/userFacingError';
import { runProctorLogoutFlow } from '@/features/authentication/services/proctorSessionBootstrap';

let isLoggingOut = false;
let isResolvingLogoutPrompt = false;
let isLogoutPromptOpen = false;

type LogoutConfirmationPresenter = (onConfirm: () => void, onCancel: () => void) => void;

/**
 * Requires the proctor to close or end any active room before logout.
 * Returns to the public landing page after the session is cleared.
 */
export function confirmProctorLogout(
  onLogoutStarting?: () => void,
  onLogoutAborted?: () => void,
  presentConfirmation?: LogoutConfirmationPresenter,
) {
  console.info('[PROCTOR LOGOUT] button pressed');
  if (isLoggingOut || isResolvingLogoutPrompt || isLogoutPromptOpen) {
    console.info('[PROCTOR LOGOUT] duplicate press ignored');
    return;
  }

  isResolvingLogoutPrompt = true;
  void (async () => {
    try {
      const profile = useProctorStore.getState().profile;
      const [pack, openedRooms, peerSession] = await Promise.all([
        OfflineStore.getPack(),
        OfflineStore.getOpenedRooms(),
        OfflineStore.getPeerSession<PersistedPeerRoomSession>(),
      ]);
      const activeRoom = findActiveLocalProctorRoom({
        profile,
        liveLobby: useLobbyStore.getState().snapshot,
        peerSession,
        openedRooms,
        schedules: pack?.schedules ?? [],
      });

      if (activeRoom) {
        console.info('[PROCTOR LOGOUT] blocked because the examination room is active');
        const instruction =
          activeRoom.status === 'lobby_open'
            ? `${activeRoom.roomName} is still open. Leaving the lobby does not close it. Open the room and use Close lobby before logging out.`
            : `${activeRoom.roomName} is still active. Leaving the lobby does not close it. Open the room and use End & close examination room before logging out.`;
        Alert.alert(
          'Examination room is active',
          instruction,
          [
            { text: 'Stay here', style: 'cancel' },
            { text: 'Open rooms', onPress: () => router.replace(activeRoom.route as Href) },
          ],
        );
        return;
      }

      const peerInfo = PeerExamServer.info();
      const lobbyStatus = useLobbyStore.getState().snapshot?.status;
      if (
        (peerInfo.code && peerInfo.status !== 'ended') ||
        (lobbyStatus && lobbyStatus !== 'ended')
      ) {
        console.error('[PROCTOR LOGOUT] active room is running but its saved identity is unavailable');
        Alert.alert(
          'Unable to locate active room',
          'The room is still active, but its saved room details could not be read. Nothing was closed. Stay here and retry.',
        );
        return;
      }

      showLogoutConfirmation(onLogoutStarting, onLogoutAborted, presentConfirmation);
    } catch (error) {
      console.error('[PROCTOR LOGOUT] local room lookup failed:', {
        errorName: error instanceof Error ? error.name : 'StorageError',
      });
      Alert.alert(
        'Unable to check active room',
        userFacingError(error, 'Room data could not be checked. Nothing was closed or logged out. Retry.'),
      );
    } finally {
      isResolvingLogoutPrompt = false;
    }
  })();
}

function showLogoutConfirmation(
  onLogoutStarting?: () => void,
  onLogoutAborted?: () => void,
  presentConfirmation?: LogoutConfirmationPresenter,
) {
  const cancel = () => {
    isLogoutPromptOpen = false;
  };
  const confirm = () => {
    if (isLoggingOut) return;
    isLogoutPromptOpen = false;
    isLoggingOut = true;
    onLogoutStarting?.();
    void (async () => {
      try {
        console.info('[PROCTOR LOGOUT] start');
        await runProctorLogoutFlow(
          (onSessionCleared) => AuthRepository.logout(onSessionCleared),
          () => useProctorStore.getState().profile === null,
          () => {
            try {
              router.dismissAll();
            } catch (error) {
              console.warn('[PROCTOR LOGOUT] Could not dismiss proctor navigation history:', error);
            }
            router.replace({ pathname: '/', params: { stay: '1', from: 'logout' } });
          },
          () => router.setParams({ logoutCleanupWarning: '1' } as any),
        );
        console.info('[PROCTOR LOGOUT] cleanup complete');
      } catch (err) {
        console.error('[PROCTOR LOGOUT] failed:', err instanceof Error ? { message: err.message, stack: err.stack } : err);
        Alert.alert(
          'Unable to log out',
          err instanceof Error ? err.message : 'Please try again.',
        );
      } finally {
        if (useProctorStore.getState().profile) onLogoutAborted?.();
        isLoggingOut = false;
      }
    })();
  };

  isLogoutPromptOpen = true;
  if (presentConfirmation) {
    presentConfirmation(confirm, cancel);
    return;
  }

  Alert.alert(
    'Are you sure you want to log out?',
    'Your account will sign out. Saved examination data and unsynchronized results will remain on this device.',
    [
      { text: 'Cancel', style: 'cancel', onPress: cancel },
      { text: 'Yes, Logout', style: 'destructive', onPress: confirm },
    ],
    { onDismiss: cancel },
  );
}
