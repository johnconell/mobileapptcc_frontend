import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import { AppState, Platform, ToastAndroid } from 'react-native';
import * as Network from 'expo-network';
import {
  consumeExpectedUnpin,
  ExamSecurityService,
  isPinned,
} from '@/features/examinations/services/ExamSecurityService';
import { ExamLifecycle } from '@/features/examinations/services/examLifecycle';
import { SecurityRepository } from '@/features/examinations/repositories/SecurityRepository';
import { useKioskMode } from '@/features/examinations/hooks/useKioskMode';
import { useViolationMonitor } from '@/features/monitoring/hooks/useViolationMonitor';
import {
  BACKGROUND_EXIT_GRACE_MS,
  canRecordExitAttempt,
  shouldIgnoreBlockedBackPress,
  VIOLATION_DEDUPE_WINDOW_MS,
} from '@/features/examinations/services/unpinnedViolation';
import {
  clampViolationLimit,
  shouldAutoSubmitForViolation,
} from '@/shared/utils/violationLimit';
import type { ExamSecurityCapabilities } from '@/shared/types';

interface UseExamSecurityOptions {
  enabled: boolean;
  sessionId: string | null;
  studentId: string | null;
  studentName: string | null;
  onMaxViolations?: () => void;
  isEndingExamRef?: MutableRefObject<boolean>;
  unpinnedWarningVisibleRef?: MutableRefObject<boolean>;
  lastViolationRecordedAtRef?: MutableRefObject<number>;
  /** Optional: open submit confirmation from the security overlay */
  onRequestSubmit?: () => void;
}

const LEAVE_MESSAGE = 'Remain in the examination. Leaving the app may be detected and reported.';
const BACK_HINT_THROTTLE_MS = 2000;

/**
 * Orchestrates best-effort exam restrictions and records detected security events.
 */
export function useExamSecurity(options: UseExamSecurityOptions) {
  const {
    enabled,
    onMaxViolations,
    onRequestSubmit,
    isEndingExamRef,
    unpinnedWarningVisibleRef,
    lastViolationRecordedAtRef: externalLastViolationAtRef,
  } = options;

  const [paused, setPaused] = useState(false);
  const [warningVisible, setWarningVisible] = useState(false);
  const [warningMessage, setWarningMessage] = useState(LEAVE_MESSAGE);
  const [capabilities, setCapabilities] = useState<ExamSecurityCapabilities | null>(null);
  const armedRef = useRef(false);
  const maxViolationsHandledRef = useRef(false);
  const suppressUntilRef = useRef(0);
  const pausedRef = useRef(false);
  const warningVisibleRef = useRef(false);
  const exitInFlightRef = useRef(false);
  const localLastExitRecordedAtRef = useRef(0);
  const lastViolationAtRef = externalLastViolationAtRef ?? localLastExitRecordedAtRef;
  const lastBackHintAtRef = useRef(0);
  const backgroundGraceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const incidentMonitor = useViolationMonitor({
    enabled,
    sessionId: options.sessionId,
    studentId: options.studentId,
    studentName: options.studentName,
  });
  const recordViolation = incidentMonitor.recordViolation;

  const syncViolationCount = useCallback(async (serverCount: number, serverLimit?: number) => {
    const count = await incidentMonitor.syncServerCount(serverCount, serverLimit);
    const limit = serverLimit == null
      ? incidentMonitor.maxViolations
      : clampViolationLimit(serverLimit);
    if (
      shouldAutoSubmitForViolation(count, limit) &&
      !maxViolationsHandledRef.current &&
      !isEndingExamRef?.current
    ) {
      maxViolationsHandledRef.current = true;
      armedRef.current = false;
      warningVisibleRef.current = false;
      pausedRef.current = true;
      setWarningVisible(false);
      setPaused(true);
      onMaxViolations?.();
    }
    return { violationCount: count, maxViolations: limit };
  }, [incidentMonitor.maxViolations, incidentMonitor.syncServerCount, isEndingExamRef, onMaxViolations]);

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  const handleExitAttempt = useCallback(() => {
    const now = Date.now();
    if (
      !canRecordExitAttempt({
        enabled,
        isEndingExam: Boolean(isEndingExamRef?.current),
        armed: armedRef.current,
        active: ExamLifecycle.peek().status === 'ACTIVE',
        exitInFlight: exitInFlightRef.current,
        maxViolationsHandled: maxViolationsHandledRef.current,
        warningActive:
          warningVisibleRef.current || pausedRef.current || Boolean(unpinnedWarningVisibleRef?.current),
        now,
        suppressUntil: suppressUntilRef.current,
        lastExitRecordedAt: lastViolationAtRef.current,
        dedupeMs: VIOLATION_DEDUPE_WINDOW_MS,
      })
    ) {
      return;
    }

    exitInFlightRef.current = true;
    lastViolationAtRef.current = now;
    void (async () => {
      try {
        const result = await recordViolation(
          'EXIT_EXAMINATION',
          'The examinee left the examination app.',
        );
        if (!result || !enabled || maxViolationsHandledRef.current) return;

        if (shouldAutoSubmitForViolation(result.violationCount, result.maxViolations)) {
          maxViolationsHandledRef.current = true;
          armedRef.current = false;
          warningVisibleRef.current = false;
          pausedRef.current = true;
          setPaused(true);
          setWarningVisible(false);
          onMaxViolations?.();
          return;
        }

        pausedRef.current = true;
        warningVisibleRef.current = true;
        setPaused(true);
        setWarningVisible(true);
        setWarningMessage('Your attempt to leave the examination was recorded and sent to your proctor.');
      } catch (error) {
        console.error('[SECURITY INCIDENT] Could not record exit event.', error);
      } finally {
        exitInFlightRef.current = false;
      }
    })();
  }, [enabled, isEndingExamRef, lastViolationAtRef, onMaxViolations, recordViolation, unpinnedWarningVisibleRef]);

  const handleBackAttempt = useCallback(() => {
    if (!enabled || isEndingExamRef?.current || ExamLifecycle.peek().status !== 'ACTIVE') return;
    void (async () => {
      const pinned = Platform.OS === 'android'
        ? await isPinned().catch(() => false)
        : true;
      if (shouldIgnoreBlockedBackPress(AppState.currentState, pinned)) {
        if (Platform.OS === 'android') {
          const now = Date.now();
          if (now - lastBackHintAtRef.current >= BACK_HINT_THROTTLE_MS) {
            lastBackHintAtRef.current = now;
            ToastAndroid.show('Back is disabled during the exam', ToastAndroid.SHORT);
          }
        }
        return;
      }
      // Only record if the app is no longer active/pinned and no expected unpin is in flight.
      if (Platform.OS === 'android' && consumeExpectedUnpin()) return;
      handleExitAttempt();
    })();
  }, [enabled, handleExitAttempt, isEndingExamRef]);

  const handleReturnToExam = useCallback(() => {
    if (pausedRef.current) {
      warningVisibleRef.current = true;
      setWarningVisible(true);
    }
  }, []);

  useKioskMode({
    enabled,
    onBackAttempt: () => {
      handleBackAttempt();
    },
  });

  useEffect(() => {
    if (!enabled) return;
    const retryPending = () => {
      void SecurityRepository.flushPending().catch((error) =>
        console.error('[SECURITY INCIDENT] Could not retry incident delivery.', error),
      );
    };

    retryPending();
    const retryTimer = setInterval(retryPending, 15_000);
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        retryPending();
      }
    });
    const networkSubscription = Network.addNetworkStateListener((state) => {
      if (state.isConnected) {
        retryPending();
      }
    });
    return () => {
      clearInterval(retryTimer);
      subscription.remove();
      networkSubscription.remove();
    };
  }, [enabled]);

  useEffect(() => {
    if (!enabled) {
      armedRef.current = false;
      maxViolationsHandledRef.current = false;
      warningVisibleRef.current = false;
      void ExamSecurityService.getCapabilities().then(setCapabilities);
      return;
    }

    let cancelled = false;
    void ExamSecurityService.getCapabilities().then((caps) => {
      if (cancelled) return;
      setCapabilities(caps);
      suppressUntilRef.current = Date.now() + 1500;
      armedRef.current = true;
    });

    const clearBackgroundGrace = () => {
      if (backgroundGraceTimerRef.current) {
        clearTimeout(backgroundGraceTimerRef.current);
        backgroundGraceTimerRef.current = null;
      }
    };

    const appStateSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        clearBackgroundGrace();
        handleReturnToExam();
        return;
      }

      // Transient 'inactive' states (system gesture hint, notification shade,
      // keyboard, dialogs) must never count as a violation.
      if (state !== 'background') {
        return;
      }

      if (!backgroundGraceTimerRef.current) {
        backgroundGraceTimerRef.current = setTimeout(() => {
          backgroundGraceTimerRef.current = null;
          void (async () => {
            if (
              cancelled ||
              !enabled ||
              isEndingExamRef?.current ||
              ExamLifecycle.peek().status !== 'ACTIVE' ||
              AppState.currentState !== 'background'
            ) {
              return;
            }
            if (Platform.OS === 'android') {
              const pinned = await isPinned().catch(() => false);
              if (pinned || consumeExpectedUnpin()) return;
            }
            handleExitAttempt();
          })();
        }, BACKGROUND_EXIT_GRACE_MS);
      }
    });

    return () => {
      cancelled = true;
      armedRef.current = false;
      clearBackgroundGrace();
      appStateSub.remove();
    };
  }, [enabled, handleExitAttempt, handleReturnToExam, isEndingExamRef]);

  const acknowledgeWarning = useCallback(() => {
    warningVisibleRef.current = false;
    pausedRef.current = false;
    setWarningVisible(false);
    setPaused(false);
    suppressUntilRef.current = Date.now() + 1000;
    lastViolationAtRef.current = Date.now();
  }, [lastViolationAtRef]);

  const requestSubmitFromWarning = useCallback(() => {
    warningVisibleRef.current = false;
    pausedRef.current = false;
    setWarningVisible(false);
    setPaused(false);
    onRequestSubmit?.();
  }, [onRequestSubmit]);

  return {
    paused,
    warningVisible,
    warningMessage,
    capabilities,
    violationCount: incidentMonitor.violationCount,
    maxViolations: incidentMonitor.maxViolations,
    latestViolation: incidentMonitor.latestViolation,
    acknowledgeWarning,
    requestSubmitFromWarning,
    triggerInAppExitViolation: handleExitAttempt,
    recordViolation,
    syncViolationCount,
    setViolationCount: incidentMonitor.setViolationCount,
  };
}
