import { STORAGE_KEYS } from '@/shared/constants';
import { appStorage } from '@/shared/services/storage';
import { authStorageKeys } from '@/features/local-testing/localMode';
import { useProctorStore } from '@/features/proctors/stores/proctorStore';
import { traceEvent } from '@/shared/utils/debugDiagnostics';
import {
  bumpProctorSessionRevision,
  runSingleFlightProctorSessionExpiry,
  setProctorSessionExpiredMessage,
} from '@/features/authentication/services/proctorSessionBootstrap';

export const PROCTOR_SESSION_EXPIRED_MESSAGE = 'Your session expired. Please sign in again.';

/**
 * Clear only the proctor auth token/session on 401/expiry (preserving exam pack
 * and saved/unsynced results) and route once to Proctor Sign In.
 */
export function handleProctorSessionExpired(navigateToSignIn?: () => void): Promise<void> {
  return runSingleFlightProctorSessionExpiry(async () => {
    traceEvent('auth.session.clear', { reason: 'api-401-expired' });
    bumpProctorSessionRevision();
    setProctorSessionExpiredMessage(PROCTOR_SESSION_EXPIRED_MESSAGE);

    const authKeys = authStorageKeys();
    useProctorStore.getState().reset();
    await Promise.allSettled([
      appStorage.deleteItem(authKeys.session),
      appStorage.deleteItem(authKeys.token),
      appStorage.deleteItem(STORAGE_KEYS.bundledProctorSession),
    ]);

    if (navigateToSignIn) {
      navigateToSignIn();
      return;
    }

    try {
      const { router } = await import('expo-router');
      router.replace('/(proctor)/login');
    } catch {
      // Navigation may be unavailable in non-router unit test environments.
    }
  });
}
