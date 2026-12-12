import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, AppState, Pressable, StyleSheet, Text, View } from 'react-native';
import { usePathname, useRouter } from 'expo-router';
import { usePracticeStore } from '@/features/practice/practiceStore';
import { useExamStartCountdownStore } from '@/features/examinations/stores/examStartCountdownStore';
import { useStudentStore } from '@/features/applicants/stores/studentStore';
import {
  parseStartPulse,
  resolveStartCountdownDisplay,
  resolveStartSignal,
  START_COUNTDOWN_SECONDS,
  STUDENT_MONITOR_INTERVAL_MS,
} from '@/features/examinations/services/examStartCoordinator';
import { LobbyRepository } from '@/features/lobby/repositories/LobbyRepository';
import { claimExamNavigation } from '@/features/examinations/services/studentStartTransition';
import {
  preflightStudentExamEntry,
  prepareStudentExamEntry,
  type StudentExamEntryPreflight,
} from '@/features/examinations/services/prepareStudentExamEntry';
import {
  elapsedStudentExamStartMs,
  recordStudentExamStartStage,
} from '@/features/examinations/services/studentExamStartTiming';

export const HANDOFF_SAFETY_TIMEOUT_MS = 10_000;

export function StudentExamStartCountdown() {
  const pathname = usePathname();
  const router = useRouter();
  const scannedSessionId = useStudentStore((state) => state.scannedSessionId);
  const verifiedStudent = useStudentStore((state) => state.verifiedStudent);
  const startAt = useExamStartCountdownStore((state) => state.startAt);
  const clockOffsetMs = useExamStartCountdownStore((state) => state.clockOffsetMs);
  const clockOffsetReady = useExamStartCountdownStore((state) => state.clockOffsetReady);
  const handoffPending = useExamStartCountdownStore((state) => state.handoffPending);
  const setStartAt = useExamStartCountdownStore((state) => state.setStartAt);
  const markHandoffPending = useExamStartCountdownStore((state) => state.markHandoffPending);
  const completeExamHandoff = useExamStartCountdownStore((state) => state.completeExamHandoff);

  const [now, setNow] = useState(Date.now());
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const [isRetrying, setIsRetrying] = useState(false);

  const loggedStartRef = React.useRef<string | null>(null);
  const handoffTriggeredForRef = React.useRef<string | null>(null);
  const retryInFlightRef = React.useRef(false);
  const preflightRef = React.useRef<{
    startAt: string;
    promise: Promise<StudentExamEntryPreflight | null>;
  } | null>(null);
  const safetyTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const pathnameRef = React.useRef(pathname);
  pathnameRef.current = pathname;

  const isPracticeMode = usePracticeStore((state) => state.isPracticeMode);
  const setPracticeMode = usePracticeStore((state) => state.setPracticeMode);
  const resetPractice = usePracticeStore((state) => state.resetPractice);
  const inPracticeRef = React.useRef(false);

  useEffect(() => {
    const onPracticePath = pathname === '/practice' || pathname.startsWith('/practice/');
    if (isPracticeMode && pathname && !onPracticePath) {
      setPracticeMode(false);
    }
  }, [isPracticeMode, pathname, setPracticeMode]);

  const display = resolveStartCountdownDisplay({
    startAt,
    clockOffsetMs,
    clockOffsetReady,
    now,
    pathname,
    isPracticeMode,
    handoffPending,
    hasHandoffError: Boolean(handoffError),
  });
  const {
    inPractice,
    remainingMs,
    shouldHandoff,
    visible,
    count,
  } = display;
  inPracticeRef.current = inPractice;
  const studentId = String(verifiedStudent?.id ?? verifiedStudent?.studentId ?? scannedSessionId ?? 'unknown');

  const runHandoff = useCallback(async () => {
    setHandoffError(null);
    if (safetyTimerRef.current) clearTimeout(safetyTimerRef.current);
    safetyTimerRef.current = setTimeout(() => {
      safetyTimerRef.current = null;
      setHandoffError('Could not open the examination. Check your connection and tap Retry.');
    }, HANDOFF_SAFETY_TIMEOUT_MS);

    try {
      if (inPracticeRef.current || pathnameRef.current.startsWith('/practice/')) {
        resetPractice();
      }
      const preflight = preflightRef.current?.startAt === startAt
        ? await preflightRef.current.promise
        : null;
      const prepared = await prepareStudentExamEntry({
        startedAt: startAt,
        clockOffsetMs,
        preflight,
      });
      if (!prepared) {
        if (safetyTimerRef.current) {
          clearTimeout(safetyTimerRef.current);
          safetyTimerRef.current = null;
        }
        setHandoffError('Examination questions are not ready yet. Tap Retry to load and enter.');
        return;
      }
      const navigationAtMs = Date.now();
      recordStudentExamStartStage(startAt, 'navigationAtMs', navigationAtMs);
      console.log('[TRACE]', {
        ts: new Date().toISOString(),
        event: 'exam-navigation',
        startAt,
        elapsedFromSignalMs: elapsedStudentExamStartMs(startAt, 'signalReceivedAtMs', 'navigationAtMs'),
        elapsedFromCountdownEndMs: elapsedStudentExamStartMs(startAt, 'countdownEndedAtMs', 'navigationAtMs'),
      });
      router.replace('/(student)/exam' as any);
    } catch (error) {
      if (safetyTimerRef.current) {
        clearTimeout(safetyTimerRef.current);
        safetyTimerRef.current = null;
      }
      console.warn('[COUNTDOWN] Direct exam handoff failed:', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      setHandoffError('Could not open the examination. Tap Retry to try again.');
    }
  }, [clockOffsetMs, resetPractice, router, startAt]);

  useEffect(() => {
    if (!startAt || !clockOffsetReady || preflightRef.current?.startAt === startAt) return;
    recordStudentExamStartStage(startAt, 'countdownObservedAtMs');
    const promise = preflightStudentExamEntry(startAt, clockOffsetMs);
    void promise.catch((error) => {
      console.warn('[COUNTDOWN] Exam entry preflight failed:', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    });
    preflightRef.current = { startAt, promise };
  }, [clockOffsetMs, clockOffsetReady, startAt]);

  // Keep listening for the proctor's start signal while a joined student is inside Try Examination.
  useEffect(() => {
    if (!inPractice || !scannedSessionId || !verifiedStudent || startAt || handoffPending) return;
    let cancelled = false;
    let inFlight = false;

    const pollStartSignal = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        const beat = await LobbyRepository.sendHeartbeat();
        if (cancelled || !beat.ok) return;
        if (beat.approvalStatus && beat.approvalStatus !== 'approved') return;
        if (beat.myStatus === 'disconnected' || beat.myStatus === 'terminated') return;
        const pulse = parseStartPulse(beat);
        const startSignal = resolveStartSignal(pulse);
        if (startSignal) {
          setStartAt(startSignal.startAt, startSignal.serverTime);
        }
      } catch {
        // Ignore transient LAN poll failures while in practice mode; next tick retries.
      } finally {
        inFlight = false;
      }
    };

    void pollStartSignal();
    const timer = setInterval(() => void pollStartSignal(), STUDENT_MONITOR_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [handoffPending, inPractice, scannedSessionId, setStartAt, startAt, verifiedStudent]);

  const handleRetryHandoff = useCallback(async () => {
    if (retryInFlightRef.current) return;
    retryInFlightRef.current = true;
    setIsRetrying(true);
    try {
      await runHandoff();
    } finally {
      retryInFlightRef.current = false;
      setIsRetrying(false);
    }
  }, [runHandoff]);

  // Tick every 100ms while countdown is active, and re-sync immediately on AppState 'active'.
  useEffect(() => {
    if (!startAt) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 100);
    const appStateSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        setNow(Date.now());
      }
    });
    return () => {
      clearInterval(timer);
      appStateSub.remove();
    };
  }, [startAt]);

  useEffect(() => {
    if (!startAt || !clockOffsetReady || loggedStartRef.current === startAt) return;
    loggedStartRef.current = startAt;
    console.log('[TRACE]', {
      ts: new Date().toISOString(),
      event: 'countdown-start',
      studentId,
      startAt,
      remainingMs,
      practiceRoute: inPractice,
      durationSeconds: START_COUNTDOWN_SECONDS,
      signalToCountdownMs: elapsedStudentExamStartMs(startAt, 'signalReceivedAtMs', 'countdownObservedAtMs'),
    });
  }, [startAt, clockOffsetReady, studentId, remainingMs, inPractice]);

  // Single owner of countdown-end -> /(student)/exam transition (idempotent per startAt).
  useEffect(() => {
    if (!shouldHandoff || !startAt) return;
    if (handoffTriggeredForRef.current === startAt) return;
    handoffTriggeredForRef.current = startAt;

    recordStudentExamStartStage(startAt, 'countdownEndedAtMs');
    console.log('[TRACE]', {
      ts: new Date().toISOString(),
      event: 'countdown-end',
      studentId,
      startAt,
      practiceRoute: inPracticeRef.current || pathnameRef.current.startsWith('/practice/'),
      signalToCountdownEndMs: elapsedStudentExamStartMs(startAt, 'signalReceivedAtMs', 'countdownEndedAtMs'),
    });

    markHandoffPending();
    if (scannedSessionId) {
      claimExamNavigation(scannedSessionId, false);
    }
    void runHandoff();
  }, [
    markHandoffPending,
    runHandoff,
    scannedSessionId,
    shouldHandoff,
    startAt,
    studentId,
  ]);

  // Clear safety timer if exam.tsx mounted and called completeExamHandoff().
  useEffect(() => {
    if (!handoffPending && safetyTimerRef.current) {
      clearTimeout(safetyTimerRef.current);
      safetyTimerRef.current = null;
    }
    if (!startAt && !handoffPending) {
      loggedStartRef.current = null;
      handoffTriggeredForRef.current = null;
      preflightRef.current = null;
      setHandoffError(null);
    }
  }, [startAt, handoffPending, completeExamHandoff]);

  useEffect(() => {
    return () => {
      if (safetyTimerRef.current) {
        clearTimeout(safetyTimerRef.current);
        safetyTimerRef.current = null;
      }
    };
  }, []);

  if (!visible) return null;

  return (
    <View style={styles.overlay} accessibilityViewIsModal accessibilityRole="alert">
      {handoffError ? (
        <View style={styles.errorBox}>
          <Text style={styles.title}>Unable to Start Exam</Text>
          <Text style={styles.errorText}>{handoffError}</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Retry"
            accessibilityState={{ disabled: isRetrying, busy: isRetrying }}
            disabled={isRetrying}
            onPress={() => void handleRetryHandoff()}
            style={({ pressed }) => [
              styles.retryButton,
              pressed && !isRetrying && styles.retryPressed,
              isRetrying && styles.retryDisabled,
            ]}
          >
            {isRetrying ? (
              <ActivityIndicator color="#FFFFFF" size="small" />
            ) : (
              <Text style={styles.retryText}>Retry</Text>
            )}
          </Pressable>
        </View>
      ) : handoffPending ? (
        <>
          <ActivityIndicator size="large" color="#FFFFFF" style={{ marginBottom: 16 }} />
          <Text style={styles.title}>Preparing exam…</Text>
          <Text style={styles.caption}>Opening your examination</Text>
        </>
      ) : (
        <>
          <Text style={styles.title}>Exam starting in</Text>
          <Text accessibilityLiveRegion="assertive" style={styles.count}>{count}</Text>
          <Text style={styles.caption}>Please get ready</Text>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 50000,
    elevation: 50,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    backgroundColor: '#151515',
  },
  title: { color: '#FFFFFF', fontSize: 26, fontFamily: 'Poppins_600SemiBold', textAlign: 'center' },
  count: { color: '#FFFFFF', fontSize: 112, lineHeight: 132, fontFamily: 'Poppins_700Bold', textAlign: 'center' },
  caption: { color: '#FFFFFF', fontSize: 17, fontFamily: 'Poppins_400Regular', opacity: 0.85, textAlign: 'center', marginTop: 6 },
  errorBox: { width: '100%', maxWidth: 340, alignItems: 'center', gap: 14 },
  errorText: { color: '#FCA5A5', fontSize: 15, fontFamily: 'Poppins_400Regular', textAlign: 'center', lineHeight: 22 },
  retryButton: {
    width: '100%',
    minHeight: 52,
    borderRadius: 12,
    backgroundColor: '#4F46E5',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 20,
    marginTop: 6,
  },
  retryPressed: { opacity: 0.85 },
  retryDisabled: { opacity: 0.6 },
  retryText: { color: '#FFFFFF', fontSize: 16, fontFamily: 'Poppins_600SemiBold', textAlign: 'center' },
});
