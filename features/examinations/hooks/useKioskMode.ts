import { useEffect, useRef } from 'react';
import { AppState } from 'react-native';
import { ExamSecurityService } from '@/features/examinations/services/ExamSecurityService';

interface UseKioskModeOptions {
  enabled: boolean;
  /** Fired when the student presses Android Back (blocked). */
  onBackAttempt?: () => void;
  /** Fired when the window shrinks into split-screen / freeform. */
  onMultiWindow?: () => void;
}

/**
 * useKioskMode — locks the exam session into Secure Examination Mode.
 *
 * Build (plugins/withExamSecurity.js) + runtime:
 * - keep awake, portrait, FLAG_SECURE (screenshot + screen recording), back lock
 * - soft multi-window detection via Dimensions
 * - Android split-screen hard-blocked by resizeableActivity=false
 *
 * Device Owner Lock Task (Recent Apps / status bar) is still a future bridge.
 */
export function useKioskMode(options: UseKioskModeOptions) {
  const { enabled, onBackAttempt, onMultiWindow } = options;
  const backAttemptRef = useRef(onBackAttempt);
  const multiWindowRef = useRef(onMultiWindow);
  backAttemptRef.current = onBackAttempt;
  multiWindowRef.current = onMultiWindow;

  useEffect(() => {
    if (!enabled) {
      void ExamSecurityService.disableSecureExamMode();
      return;
    }

    let backLock: { remove: () => void } | null = null;
    let multiWindowSub: { remove: () => void } | null = null;
    let cancelled = false;

    async function start() {
      await ExamSecurityService.enableSecureExamMode();
      if (cancelled) return;

      backLock = ExamSecurityService.lockBackButton(() => {
        backAttemptRef.current?.();
      });

      multiWindowSub = ExamSecurityService.addMultiWindowListener(() => {
        multiWindowRef.current?.();
      });
    }

    void start();

    // Display off/on (power button) or any return to foreground: restore the
    // window-level protections that Android may drop behind the keyguard.
    const appStateSub = AppState.addEventListener('change', (state) => {
      if (state === 'active' && !cancelled) {
        void ExamSecurityService.restoreExamModeAfterResume();
      }
    });

    return () => {
      cancelled = true;
      appStateSub.remove();
      backLock?.remove();
      multiWindowSub?.remove();
      void ExamSecurityService.disableSecureExamMode();
    };
  }, [enabled]);
}
