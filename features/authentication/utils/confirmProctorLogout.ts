import { Alert, Platform } from 'react-native';
import { router } from 'expo-router';
import { AuthRepository } from '@/features/authentication/repositories/AuthRepository';
import { useProctorStore } from '@/features/proctors/stores/proctorStore';
import {
  resetProctorNavigationToLogin,
  runProctorLogoutFlow,
} from '@/features/authentication/services/proctorSessionBootstrap';
export { resetProctorNavigationToLogin } from '@/features/authentication/services/proctorSessionBootstrap';

let isLoggingOut = false;
let isLogoutPromptOpen = false;

type LogoutConfirmationPresenter = (onConfirm: () => void, onCancel: () => void) => void;

/**
 * Logout closes any active room before clearing the proctor session.
 */
export function confirmProctorLogout(
  onLogoutStarting?: () => void,
  onLogoutAborted?: () => void,
  presentConfirmation?: LogoutConfirmationPresenter,
  resetNavigation?: () => void,
) {
  console.info('[PROCTOR LOGOUT] button pressed');
  if (isLoggingOut || isLogoutPromptOpen) {
    console.info('[PROCTOR LOGOUT] duplicate press ignored');
    return;
  }

  showLogoutConfirmation(onLogoutStarting, onLogoutAborted, presentConfirmation, resetNavigation);
}

function showLogoutConfirmation(
  onLogoutStarting?: () => void,
  onLogoutAborted?: () => void,
  presentConfirmation?: LogoutConfirmationPresenter,
  resetNavigation?: () => void,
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
      const navigateToLanding = () => {
        if (resetNavigation) {
          resetNavigation();
        } else {
          resetProctorNavigationToLogin(null, () => {
            try {
              if (router.canDismiss()) router.dismissAll();
            } catch {
              // Ignore if there are no screens to dismiss.
            }
            router.replace('/(proctor)/login');
          });
        }
      };
      try {
        console.info('[PROCTOR LOGOUT] start');
        await runProctorLogoutFlow(
          (onSessionCleared) => AuthRepository.logout(onSessionCleared),
          () => useProctorStore.getState().profile === null,
          navigateToLanding,
          () => undefined,
        );
        console.info('[PROCTOR LOGOUT] cleanup complete');
      } catch (err) {
        console.error('[PROCTOR LOGOUT] failed:', err instanceof Error ? { message: err.message, stack: err.stack } : err);
        navigateToLanding();
      } finally {
        if (useProctorStore.getState().profile) onLogoutAborted?.();
        isLogoutPromptOpen = false;
        isLoggingOut = false;
      }
    })();
  };

  isLogoutPromptOpen = true;
  if (presentConfirmation) {
    presentConfirmation(confirm, cancel);
    return;
  }

  if (Platform.OS === 'web') {
    const confirmed =
      typeof globalThis.confirm === 'function'
        ? globalThis.confirm(
            'Are you sure you want to log out?\n\nYour account will sign out. Saved examination data and unsynchronized results will remain on this device.',
          )
        : true;
    if (confirmed) {
      confirm();
    } else {
      cancel();
    }
    return;
  }

  Alert.alert(
    'Are you sure you want to log out?',
    'Your account will sign out. Saved examination data and unsynchronized results will remain on this device.',
    [
      { text: 'Cancel', style: 'cancel', onPress: cancel },
      { text: 'Yes, Logout', style: 'destructive', onPress: confirm },
    ],
    { cancelable: true, onDismiss: cancel },
  );
}
