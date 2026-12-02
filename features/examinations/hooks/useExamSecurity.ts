import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import { AppState, Platform } from 'react-native';
import * as Network from 'expo-network';
import { ExamSecurityService, isPinned } from '@/features/examinations/services/ExamSecurityService';
import { ExamLifecycle } from '@/features/examinations/services/examLifecycle';
import { SecurityRepository } from '@/features/examinations/repositories/SecurityRepository';
import { useKioskMode } from '@/features/examinations/hooks/useKioskMode';
import { useViolationMonitor } from '@/features/monitoring/hooks/useViolationMonitor';
import { canRecordExitAttempt } from '@/features/examinations/services/unpinnedViolation';
import {
  clampViolationLimit,
  formatViolationCounter,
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
  /** Optional: open submit confirmation from the security overlay */
  onRequestSubmit?: () => void;
}

const LEAVE_MESSAGE = 'Remain in the examination. Leaving the app may be detected and reported.';
const EXIT_EVENT_DEDUPE_MS = 1000;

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
  const lastExitRecordedAtRef = useRef(0);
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
        now: Date.now(),
        suppressUntil: suppressUntilRef.current,
        lastExitRecordedAt: lastExitRecordedAtRef.current,
        dedupeMs: EXIT_EVENT_DEDUPE_MS,
      })
    ) {
      return;
    }

    exitInFlightRef.current = true;
    void (async () => {
      try {
        // Let the pin-state transition own this action if the app is already
        // unpinned; otherwise leaving the app and unpinning would double count.
        if (Platform.OS === 'android' && !(await isPinned().catch(() => false))) return;

        lastExitRecordedAtRef.current = Date.now();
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
  }, [enabled, isEndingExamRef, onMaxViolations, recordViolation]);

  const handleReturnToExam = useCallback(() => {
    if (pausedRef.current) {
      warningVisibleRef.current = true;
      setWarningVisible(true);
    }
  }, []);

  useKioskMode({
    enabled,
    onBackAttempt: () => {
      handleExitAttempt();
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

    const appStateSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        handleReturnToExam();
        return;
      }

      // 'inactive' / 'background' changes are caused by our own UI (Jump to
      // Question sheet, Settings popup, submit-confirm modal), keyboard,
      // permission/system dialogs, or OS-level app switching. None of these
      // are a deliberate student exit, so they must NOT record a violation.
      // The only deliberate exit path is the Android hardware back button
      // (handled by useKioskMode onBackAttempt → handleExitAttempt) and the
      // UNPINNED transition (handled by useUnpinnedViolationMonitor).
      return;
    });

    return () => {
      cancelled = true;
      armedRef.current = false;
      appStateSub.remove();
    };
  }, [enabled, handleExitAttempt, handleReturnToExam]);

  const acknowledgeWarning = useCallback(() => {
    warningVisibleRef.current = false;
    pausedRef.current = false;
    setWarningVisible(false);
    setPaused(false);
    suppressUntilRef.current = Date.now() + 1000;
    lastExitRecordedAtRef.current = Date.now();
  }, []);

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
    recordViolation,
    syncViolationCount,
    setViolationCount: incidentMonitor.setViolationCount,
  };
}
