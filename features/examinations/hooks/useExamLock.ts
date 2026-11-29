import { useCallback, useEffect, useRef, useState } from 'react';
import { Platform } from 'react-native';
import {
  startExamLock,
  stopExamLock,
  isExamLocked,
} from '@/features/examinations/services/ExamSecurityService';

interface UseExamLockOptions {
  /** Whether kiosk lock should be active. Pass false to skip locking. */
  enabled: boolean;
}

/**
 * useExamLock — Automatic Android Screen Pinning for exam sessions.
 *
 * Behaviour:
 * - Checks lock state immediately on mount.
 * - If not locked, calls startExamLock() and polls every 500ms for user confirmation.
 * - Confirms the initial pin request, then leaves active pin monitoring to the
 *   one-second UNPINNED violation monitor.
 * - On iOS: isKioskActive defaults to and remains true.
 * - Lock release is explicit at submit/exit; transient rerenders and Wi-Fi
 *   recovery must never unpin because some Android devices lock after unpinning.
 */
export function useExamLock({ enabled }: UseExamLockOptions) {
  const [isKioskActive, setIsKioskActive] = useState(Platform.OS !== 'android');
  const [examLockError, setExamLockError] = useState<string | null>(null);

  const enabledRef = useRef(enabled);
  useEffect(() => {
    enabledRef.current = enabled;
  }, [enabled]);

  // ── AppState monitoring (works on both Android + iOS) ────────────────────
  const requestLock = useCallback(async () => {
    if (Platform.OS !== 'android' || !enabledRef.current) return;
    try {
      await startExamLock();
      // Observe the system pinning prompt briefly; reconnect itself never waits on this poll.
      const start = Date.now();
      while (Date.now() - start < 5000) {
        await new Promise((r) => setTimeout(r, 400));
        const locked = await isExamLocked().catch(() => false);
        if (locked) {
          setIsKioskActive(true);
          setExamLockError(null);
          return;
        }
      }
      setIsKioskActive(false);
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Screen pinning request failed';
      setExamLockError(msg);
    }
  }, []);

  // ── Main lock lifecycle ───────────────────────────────────────────────────
  useEffect(() => {
    if (!enabled) {
      if (Platform.OS === 'android') {
        setIsKioskActive(false);
      }
      return;
    }

    if (Platform.OS !== 'android') {
      setIsKioskActive(true);
      return;
    }

    let cancelled = false;
    async function activateLock() {
      // First check if already locked (e.g. pinned earlier in terms/lobby)
      const alreadyLocked = await isExamLocked().catch(() => false);
      if (cancelled) return;

      if (alreadyLocked) {
        setIsKioskActive(true);
        setExamLockError(null);
      } else {
        try {
          await startExamLock();
        } catch (e) {
          if (cancelled) return;
          const msg = e instanceof Error ? e.message : 'Unknown error';
          setExamLockError(msg);
        }

        // Poll every 500ms for initial prompt confirmation
        const start = Date.now();
        while (Date.now() - start < 5000) {
          if (cancelled) return;
          await new Promise((r) => setTimeout(r, 500));
          if (cancelled) return;
          const locked = await isExamLocked().catch(() => false);
          if (locked) {
            setIsKioskActive(true);
            setExamLockError(null);
            break;
          }
        }
      }

    }

    void activateLock();

    return () => {
      cancelled = true;
      setIsKioskActive(false);
    };
  }, [enabled]);

  const releaseLock = useCallback(async () => {
    enabledRef.current = false;
    setIsKioskActive(false);
    setExamLockError(null);
    await stopExamLock().catch(() => undefined);
  }, []);

  return { isKioskActive, examLockError, requestLock, releaseLock };
}
