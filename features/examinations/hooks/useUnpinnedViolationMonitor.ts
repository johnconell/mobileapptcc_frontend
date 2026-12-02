import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import { Platform } from 'react-native';
import { ExamLifecycle } from '@/features/examinations/services/examLifecycle';
import { isPinned, pin } from '@/features/examinations/services/ExamSecurityService';
import {
  dispatchViolationLimitAction,
  initialPinMonitorState,
  observePinState,
} from '@/features/examinations/services/unpinnedViolation';
import type { SecurityViolationType } from '@/shared/types';

const PIN_POLL_MS = 1000;
const PIN_CONFIRM_TIMEOUT_MS = 5000;

type ViolationRecord = {
  violationCount: number;
  maxViolations: number;
} | null;

interface UseUnpinnedViolationMonitorOptions {
  enabled: boolean;
  pinConfirmed: boolean;
  recoveryReleaseAuthorized?: boolean;
  isEndingExamRef: MutableRefObject<boolean>;
  violationCount: number;
  maxViolations: number;
  warningOpenRef: MutableRefObject<boolean>;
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
  optionsRef.current = options;

  useEffect(() => {
    if (Platform.OS !== 'android') {
      options.warningOpenRef.current = false;
      currentPinnedRef.current = true;
      return;
    }

    if (!options.enabled || !options.pinConfirmed) {
      options.warningOpenRef.current = false;
      pinStateRef.current = initialPinMonitorState();
      currentPinnedRef.current = false;
      return;
    }

    let disposed = false;
    let inFlight = false;
    pinStateRef.current = initialPinMonitorState(true);
    currentPinnedRef.current = true;

    const poll = async () => {
      if (disposed || inFlight || optionsRef.current.isEndingExamRef.current) return;
      if (ExamLifecycle.peek().status !== 'ACTIVE') {
        pinStateRef.current = initialPinMonitorState();
        return;
      }

      inFlight = true;
      try {
        const pinned = await isPinned().catch(() => false);
        if (disposed) return;
        currentPinnedRef.current = pinned;

        const currentOptions = optionsRef.current;
        if (currentOptions.recoveryReleaseAuthorized) {
          pinStateRef.current = initialPinMonitorState();
          return;
        }
        const transition = observePinState(pinStateRef.current, {
          active: ExamLifecycle.peek().status === 'ACTIVE',
          isEndingExam: currentOptions.isEndingExamRef.current,
          isPinned: pinned,
          warningOpen: currentOptions.warningOpenRef.current,
        });
        pinStateRef.current = transition.state;
        if (!transition.unpinned || currentOptions.isEndingExamRef.current) return;

        currentOptions.warningOpenRef.current = true;
        const result = await currentOptions.recordViolation(
          'UNPINNED',
          'The examinee unpinned the app during the examination.',
        );
        if (disposed || currentOptions.isEndingExamRef.current) return;

        const count = result?.violationCount ?? currentOptions.violationCount + 1;
        const limit = result?.maxViolations ?? currentOptions.maxViolations;
        dispatchViolationLimitAction(count, limit, {
          showWarning: () => {
            setWarningCount(count);
            setWarningMax(limit);
            setViolationMessage('Your phone was unpinned. This was recorded and sent to your proctor.');
            setPinError(null);
            setWarningOpen(true);
          },
          forceSubmit: () => {
            currentOptions.warningOpenRef.current = false;
            setWarningOpen(false);
            currentOptions.isEndingExamRef.current = true;
            currentOptions.onForceSubmit();
          },
        });
      } finally {
        inFlight = false;
      }
    };

    void poll();
    const timer = setInterval(() => void poll(), PIN_POLL_MS);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [
    options.enabled,
    options.pinConfirmed,
    options.recoveryReleaseAuthorized,
    options.warningOpenRef,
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
    returnToExam,
  };
}
