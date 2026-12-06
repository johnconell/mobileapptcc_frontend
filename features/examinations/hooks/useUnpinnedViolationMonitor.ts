import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import { AppState, Platform } from 'react-native';
import { ExamLifecycle } from '@/features/examinations/services/examLifecycle';
import {
  addPinStateListener,
  consumeExpectedUnpin,
  consumeWifiRecoveryReturn,
  isPinned,
  pin,
  WIFI_RECOVERY_RETURN_LIMIT_MS,
} from '@/features/examinations/services/ExamSecurityService';
import {
  canRecordSharedViolation,
  dispatchViolationLimitAction,
  initialPinMonitorState,
  observePinState,
  shouldSuppressUnpin,
} from '@/features/examinations/services/unpinnedViolation';
import type { SecurityViolationType } from '@/shared/types';

const PIN_CONFIRM_TIMEOUT_MS = 5000;
const APP_REPIN_GRACE_MS = 1500;
const PIN_STATE_FALLBACK_POLL_MS = 1000;

type ViolationRecord = {
  violationCount: number;
  maxViolations: number;
} | null;

interface UseUnpinnedViolationMonitorOptions {
  enabled: boolean;
  pinConfirmed: boolean;
  isEndingExamRef: MutableRefObject<boolean>;
  violationCount: number;
  maxViolations: number;
  warningOpenRef: MutableRefObject<boolean>;
  lastViolationRecordedAtRef?: MutableRefObject<number>;
  recordViolation: (
    type: SecurityViolationType,
    message?: string,
  ) => Promise<ViolationRecord>;
  onForceSubmit: () => void;
}

export function useUnpinnedViolationMonitor(options: UseUnpinnedViolationMonitorOptions) {
  const [warningOpen, setWarningOpen] = useState(false);
  const [violationMessage, setViolationMessage] = useState('');
  const [warningCount, setWarningCount] = useState(0);
  const [warningMax, setWarningMax] = useState(options.maxViolations);
  const [pinError, setPinError] = useState<string | null>(null);
  const [isRepinning, setIsRepinning] = useState(false);
  const pinStateRef = useRef(initialPinMonitorState());
  const currentPinnedRef = useRef(false);
  const optionsRef = useRef(options);
  const appRepinGraceUntilRef = useRef(0);
  const recordingRef = useRef(false);
  const localLastViolationAtRef = useRef(0);
  const wifiRecoveryUnpinAuthorizedRef = useRef(false);
  const wifiRecoveryReturnCheckRef = useRef<Promise<{ found: boolean; exceededLimit: boolean }> | null>(null);
  optionsRef.current = options;

  const recordUnpinViolation = useCallback(async (message?: string) => {
    const currentOptions = optionsRef.current;
    const sharedLastViolationRef = currentOptions.lastViolationRecordedAtRef ?? localLastViolationAtRef;
    const now = Date.now();
    if (
      !currentOptions.enabled ||
      currentOptions.isEndingExamRef.current ||
      ExamLifecycle.peek().status !== 'ACTIVE' ||
      recordingRef.current ||
      currentOptions.warningOpenRef.current ||
      !canRecordSharedViolation(now, sharedLastViolationRef.current)
    ) return null;

    recordingRef.current = true;
    currentOptions.warningOpenRef.current = true;
    sharedLastViolationRef.current = now;
    try {
      const result = await currentOptions.recordViolation(
        'UNPINNED',
        message ?? 'The examinee unpinned the app during the examination.',
      );
      const latestOptions = optionsRef.current;
      if (!result || latestOptions.isEndingExamRef.current) {
        latestOptions.warningOpenRef.current = false;
        return result;
      }
      const count = result.violationCount;
      const limit = result.maxViolations;
      dispatchViolationLimitAction(count, limit, {
        showWarning: () => {
          setWarningCount(count);
          setWarningMax(limit);
          setViolationMessage('Your phone was unpinned. This was recorded and will be sent to your proctor when connected.');
          setPinError(null);
          setWarningOpen(true);
        },
        forceSubmit: () => {
          latestOptions.warningOpenRef.current = false;
          setWarningOpen(false);
          latestOptions.isEndingExamRef.current = true;
          latestOptions.onForceSubmit();
        },
      });
      return result;
    } finally {
      recordingRef.current = false;
    }
  }, []);

  const checkWifiRecoveryReturn = useCallback(async () => {
    if (wifiRecoveryReturnCheckRef.current) return wifiRecoveryReturnCheckRef.current;
    const operation = consumeWifiRecoveryReturn().then(async (result) => {
      if (result.found) wifiRecoveryUnpinAuthorizedRef.current = true;
      if (result.exceededLimit) {
        await recordUnpinViolation(
          `The student did not return from Wi-Fi settings within ${WIFI_RECOVERY_RETURN_LIMIT_MS / 1000} seconds.`,
        );
      }
      return result;
    });
    wifiRecoveryReturnCheckRef.current = operation;
    try {
      return await operation;
    } finally {
      if (wifiRecoveryReturnCheckRef.current === operation) wifiRecoveryReturnCheckRef.current = null;
    }
  }, [recordUnpinViolation]);

  useEffect(() => {
    if (Platform.OS !== 'android') {
      options.warningOpenRef.current = false;
      currentPinnedRef.current = true;
      return;
    }

    if (!options.enabled) {
      options.warningOpenRef.current = false;
      pinStateRef.current = initialPinMonitorState();
      currentPinnedRef.current = false;
      return;
    }

    let disposed = false;
    const appState = AppState.addEventListener('change', (state) => {
      if (state === 'active') void checkWifiRecoveryReturn();
    });
    void checkWifiRecoveryReturn();

    if (!options.pinConfirmed) {
      pinStateRef.current = initialPinMonitorState();
      currentPinnedRef.current = false;
      return () => {
        disposed = true;
        appState.remove();
      };
    }

    pinStateRef.current = initialPinMonitorState(true);
    currentPinnedRef.current = true;
    const handlePinState = (event: { pinned: boolean; initial?: boolean }) => {
      void (async () => {
      if (disposed) return;
      let expectedReason = !event.pinned ? consumeExpectedUnpin() : null;
      if (!event.pinned && !expectedReason && event.initial) {
        const wifiRecovery = await checkWifiRecoveryReturn();
        if (wifiRecovery.found || wifiRecoveryUnpinAuthorizedRef.current) {
          expectedReason = 'wifi_recovery';
          wifiRecoveryUnpinAuthorizedRef.current = false;
        }
      }
      if (disposed) return;
      if (event.pinned) wifiRecoveryUnpinAuthorizedRef.current = false;
      currentPinnedRef.current = event.pinned;
      if (event.initial) {
        const currentOptions = optionsRef.current;
        pinStateRef.current = initialPinMonitorState(currentOptions.pinConfirmed);
        if (event.pinned) return;
      }
      const currentOptions = optionsRef.current;
      if (
        shouldSuppressUnpin(Boolean(expectedReason), Date.now(), appRepinGraceUntilRef.current) ||
        recordingRef.current
      ) {
        pinStateRef.current = event.pinned
          ? initialPinMonitorState(true)
          : { armed: pinStateRef.current.armed, wasPinned: false };
        return;
      }
      if (ExamLifecycle.peek().status !== 'ACTIVE') {
        pinStateRef.current = initialPinMonitorState(event.pinned);
        return;
      }
      const transition = observePinState(pinStateRef.current, {
        active: true,
        isEndingExam: currentOptions.isEndingExamRef.current,
        isPinned: event.pinned,
        warningOpen: currentOptions.warningOpenRef.current,
      });
      pinStateRef.current = transition.state;
      if (!transition.unpinned || currentOptions.isEndingExamRef.current) return;
      void recordUnpinViolation();
      })();
    };
    const listener = addPinStateListener(handlePinState);
    // Older native builds or devices without the monitoring bridge still expose
    // isPinned(). Keep a low-frequency fallback so an unpin cannot go unnoticed.
    const fallbackTimer = listener
      ? null
      : setInterval(() => {
          if (disposed || recordingRef.current || optionsRef.current.isEndingExamRef.current) return;
          void isPinned().then((pinned) => {
            if (!disposed) handlePinState({ pinned });
          });
        }, PIN_STATE_FALLBACK_POLL_MS);
    return () => {
      disposed = true;
      if (fallbackTimer) clearInterval(fallbackTimer);
      listener?.remove();
      appState.remove();
    };
  }, [
    options.enabled,
    options.pinConfirmed,
    options.warningOpenRef,
    recordUnpinViolation,
    checkWifiRecoveryReturn,
  ]);

  const returnToExam = useCallback(async () => {
    if (isRepinning || optionsRef.current.isEndingExamRef.current) return;
    setIsRepinning(true);
    setPinError(null);
    try {
      await pin();
      if (optionsRef.current.isEndingExamRef.current) return;
      const deadline = Date.now() + PIN_CONFIRM_TIMEOUT_MS;
      while (Date.now() < deadline) {
        if (currentPinnedRef.current) {
          pinStateRef.current = initialPinMonitorState(true);
          appRepinGraceUntilRef.current = Date.now() + APP_REPIN_GRACE_MS;
          optionsRef.current.warningOpenRef.current = false;
          setWarningOpen(false);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      setPinError('App Pinning could not be confirmed. Tap Return to exam to try again.');
    } catch {
      setPinError('App Pinning could not be started. Tap Return to exam to try again.');
    } finally {
      setIsRepinning(false);
    }
  }, [isRepinning]);

  return {
    warningOpen,
    warningCount,
    warningMax,
    violationMessage,
    pinError,
    isRepinning,
    recordViolation: recordUnpinViolation,
    returnToExam,
  };
}
