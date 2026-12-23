import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import { AppState, Platform } from 'react-native';
import {
  addPinStateListener,
  clearExpectedUnpin,
  isExamLocked,
  isScreenInteractive,
  startExamLock,
  stopExamLock,
} from '@/features/examinations/services/ExamSecurityService';
import {
  clearExpectedBackground,
  markExpectedBackground,
  scheduleClearExpectedBackground,
} from '@/features/examinations/services/expectedBackground';
import { useExamStore } from '@/features/examinations/stores/examStore';
import {
  elapsedStudentExamStartMs,
  recordStudentExamStartStage,
} from '@/features/examinations/services/studentExamStartTiming';

interface UseExamLockOptions {
  /** Whether kiosk lock should be active. Pass false to skip locking. */
  enabled: boolean;
  /** Suppress automatic startLockTask() on resume (e.g. while reconnecting to proctor). */
  suspendAutoRepin?: boolean;
  /** Optional ref indicating another full-screen recovery overlay owns re-pinning. */
  recoveryOverlayOpenRef?: MutableRefObject<boolean>;
}

export const PIN_POLL_INTERVAL_MS = 1000;
const RETRY_POLL_TIMEOUT_MS = 2000;
const RETRY_POLL_INTERVAL_MS = 250;

function logPinStage(
  event: string,
  stage: 'pinRequestStartedAtMs' | 'pinRequestReturnedAtMs' | 'pinConfirmedAtMs',
): void {
  const startAt = useExamStore.getState().startedAt;
  recordStudentExamStartStage(startAt, stage);
  console.log('[TRACE]', {
    ts: new Date().toISOString(),
    event,
    startAt,
    elapsedFromSignalMs: elapsedStudentExamStartMs(startAt, 'signalReceivedAtMs', stage),
    elapsedFromCountdownEndMs: elapsedStudentExamStartMs(startAt, 'countdownEndedAtMs', stage),
    elapsedFromPinRequestMs: elapsedStudentExamStartMs(startAt, 'pinRequestStartedAtMs', stage),
  });
}

function logPinRequestFailure(error: unknown): void {
  const startAt = useExamStore.getState().startedAt;
  console.log('[TRACE]', {
    ts: new Date().toISOString(),
    event: 'exam-pin-request-failed',
    startAt,
    errorName: error instanceof Error ? error.name : 'UnknownError',
    elapsedFromSignalMs: elapsedStudentExamStartMs(startAt, 'signalReceivedAtMs'),
    elapsedFromCountdownEndMs: elapsedStudentExamStartMs(startAt, 'countdownEndedAtMs'),
    elapsedFromPinRequestMs: elapsedStudentExamStartMs(startAt, 'pinRequestStartedAtMs'),
  });
}

/**
 * useExamLock — Immediate Android Screen Pinning & Unlock Recovery for exam sessions.
 *
 * Behaviour:
 * - Checks lock state immediately on mount (no 5s delay before showing shield).
 * - Never calls stopLockTask() on AppState 'inactive' / 'background' (screen-off / sleep).
 * - Polls isPinned() every 1000ms while active and re-checks immediately on AppState 'active'.
 * - If isPinned() is false while active, immediately sets isKioskActive=false to cover
 *   the screen with the blocking "App Pinning Required" overlay and automatically calls
 *   startLockTask() on resume (unless another recovery overlay owns re-pinning).
 * - On iOS: isKioskActive defaults to and remains true.
 */
export function useExamLock({
  enabled,
  suspendAutoRepin = false,
  recoveryOverlayOpenRef,
}: UseExamLockOptions) {
  const [isKioskActive, setIsKioskActive] = useState(Platform.OS !== 'android');
  const [hasConfirmedPin, setHasConfirmedPin] = useState(Platform.OS !== 'android');
  const [examLockError, setExamLockError] = useState<string | null>(null);
  const [isRequestingLock, setIsRequestingLock] = useState(false);

  const enabledRef = useRef(enabled);
  const suspendAutoRepinRef = useRef(suspendAutoRepin);
  const recoveryOverlayRef = useRef(recoveryOverlayOpenRef);
  const requestInFlightRef = useRef(false);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    enabledRef.current = enabled;
  }, [enabled]);

  useEffect(() => {
    suspendAutoRepinRef.current = suspendAutoRepin;
  }, [suspendAutoRepin]);

  useEffect(() => {
    recoveryOverlayRef.current = recoveryOverlayOpenRef;
  }, [recoveryOverlayOpenRef]);

  const requestLock = useCallback(async (options?: { markExpectedBg?: boolean }) => {
    if (Platform.OS !== 'android' || !enabledRef.current || requestInFlightRef.current) return;
    const shouldMarkExpectedBg = options?.markExpectedBg !== false;
    requestInFlightRef.current = true;
    setIsRequestingLock(true);
    setExamLockError(null);
    try {
      if (shouldMarkExpectedBg) {
        markExpectedBackground('app_pin_prompt');
      }
      logPinStage('exam-pin-request-start', 'pinRequestStartedAtMs');
      await startExamLock();
      logPinStage('exam-pin-request-returned', 'pinRequestReturnedAtMs');
      const start = Date.now();
      while (Date.now() - start < RETRY_POLL_TIMEOUT_MS) {
        const locked = await isExamLocked().catch(() => false);
        if (locked) {
          logPinStage('exam-pin-confirmed', 'pinConfirmedAtMs');
          clearExpectedUnpin();
          clearExpectedBackground();
          if (isMountedRef.current) {
            setIsKioskActive(true);
            setHasConfirmedPin(true);
            setExamLockError(null);
          }
          return;
        }
        await new Promise((r) => setTimeout(r, RETRY_POLL_INTERVAL_MS));
      }
      if (shouldMarkExpectedBg) {
        scheduleClearExpectedBackground();
      }
      if (isMountedRef.current) {
        setIsKioskActive(false);
        setExamLockError('App pinning was declined or failed. Tap Pin Screen & Continue to try again.');
      }
    } catch (e) {
      logPinRequestFailure(e);
      if (shouldMarkExpectedBg) {
        scheduleClearExpectedBackground();
      }
      const msg = e instanceof Error ? e.message : 'Screen pinning request failed';
      if (isMountedRef.current) {
        setIsKioskActive(false);
        setExamLockError(msg);
      }
    } finally {
      requestInFlightRef.current = false;
      if (isMountedRef.current) {
        setIsRequestingLock(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!enabled) {
      if (Platform.OS === 'android') {
        setIsKioskActive(false);
        setHasConfirmedPin(false);
      }
      return;
    }

    if (Platform.OS !== 'android') {
      setIsKioskActive(true);
      setHasConfirmedPin(true);
      return;
    }

    let cancelled = false;
    let wasInactiveOrBackground = false;
    let wasLocked = false;

    const markConfirmedPinned = () => {
      const transitionedToPinned = !wasLocked;
      wasLocked = true;
      logPinStage('exam-pin-confirmed', 'pinConfirmedAtMs');
      if (transitionedToPinned) {
        clearExpectedUnpin();
        clearExpectedBackground();
      }
      setIsKioskActive(true);
      setHasConfirmedPin(true);
      setExamLockError(null);
    };

    const syncLockState = async (opts?: { autoRepinOnUnpinned?: boolean }) => {
      const locked = await isExamLocked().catch(() => false);
      if (cancelled) return locked;
      if (locked) {
        markConfirmedPinned();
        return true;
      }

      // While display is off or app is backgrounded/inactive, never flip UI
      // state or trigger unpinning. Re-evaluate immediately upon return to 'active'.
      if (AppState.currentState !== 'active') return false;
      if ((await isScreenInteractive().catch(() => null)) === false) return false;
      if (cancelled || AppState.currentState !== 'active') return false;

      // Immediately block exam UI whenever isPinned() is false during an active session.
      wasLocked = false;
      setIsKioskActive(false);

      if (
        opts?.autoRepinOnUnpinned &&
        !suspendAutoRepinRef.current &&
        !recoveryOverlayRef.current?.current &&
        !requestInFlightRef.current
      ) {
        // Automatically prompt re-pinning on unlock/resume without suppressing
        // unpin violation monitoring if the student manually unpinned.
        void requestLock({ markExpectedBg: false });
      }
      return false;
    };

    const pinListener = addPinStateListener((event) => {
      if (cancelled) return;
      if (event.pinned) {
        markConfirmedPinned();
        return;
      }
      wasLocked = false;
      if (AppState.currentState === 'active' && event.interactive !== false) {
        setIsKioskActive(false);
        if (
          event.cause === 'activity_resumed' &&
          !suspendAutoRepinRef.current &&
          !recoveryOverlayRef.current?.current &&
          !requestInFlightRef.current
        ) {
          void requestLock({ markExpectedBg: false });
        }
      }
    });

    const appStateSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        const resumedFromSleepOrBg = wasInactiveOrBackground;
        wasInactiveOrBackground = false;
        scheduleClearExpectedBackground();
        void syncLockState({ autoRepinOnUnpinned: resumedFromSleepOrBg });
        return;
      }
      // Do NOT unpin on sleep / screen-off / inactive transitions.
      wasInactiveOrBackground = true;
    });

    const pollInterval = setInterval(() => {
      if (cancelled || AppState.currentState !== 'active' || requestInFlightRef.current) return;
      void syncLockState();
    }, PIN_POLL_INTERVAL_MS);

    void (async () => {
      const alreadyLocked = await syncLockState();
      if (cancelled || alreadyLocked) return;
      try {
        markExpectedBackground('app_pin_prompt');
        logPinStage('exam-pin-request-start', 'pinRequestStartedAtMs');
        await startExamLock();
        logPinStage('exam-pin-request-returned', 'pinRequestReturnedAtMs');
      } catch (e) {
        if (cancelled) return;
        logPinRequestFailure(e);
        const msg = e instanceof Error ? e.message : 'Screen pinning request failed';
        setExamLockError(msg);
      }
      if (!cancelled) {
        await syncLockState();
      }
    })();

    return () => {
      cancelled = true;
      clearInterval(pollInterval);
      pinListener?.remove();
      appStateSub.remove();
      setIsKioskActive(false);
    };
  }, [enabled, requestLock]);

  const releaseLock = useCallback(async () => {
    enabledRef.current = false;
    setIsKioskActive(false);
    setHasConfirmedPin(false);
    setExamLockError(null);
    await stopExamLock().catch(() => undefined);
  }, []);

  return {
    isKioskActive,
    hasConfirmedPin,
    examLockError,
    isRequestingLock,
    requestLock,
    releaseLock,
  };
}
