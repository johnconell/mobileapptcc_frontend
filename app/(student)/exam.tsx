import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  ActivityIndicator,
  AppState,
  FlatList,
  Keyboard,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import type { ViewToken } from 'react-native';
import { useNavigation, useRouter } from 'expo-router';
import { useKeepAwake } from 'expo-keep-awake';
import NetInfo from '@react-native-community/netinfo';
import { StatusBar } from 'expo-status-bar';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  ChevronLeft,
  ChevronRight,
  Layers,
  List,
  ShieldAlert,
} from 'lucide-react-native';

import { appStorage } from '@/shared/services/storage';
import {
  ApplicantTutorialModalHost,
  useApplicantTutorialTarget,
} from '@/features/tutorial/components/ApplicantExamTutorialProvider';
import { STORAGE_KEYS } from '@/shared/constants';
import { ThemeProvider, useThemeTokens } from '@/shared/contexts/ThemeContext';
import { ErrorBoundary } from '@/shared/components/ErrorBoundary';
import {
  BottomBar,
  ExamViewToggle,
  ExamHeader,
  QuestionCard,
  QuestionNavigatorSheet,
  SubmitExamSheet,
  Row,
  type CategoryItem,
} from '@/shared/components/ui';
import { ReconnectingOverlay } from '@/features/examinations/components/ReconnectingOverlay';
import { ExamSecurityOverlay } from '@/features/examinations/components/ExamSecurityOverlay';
import { UnpinnedViolationOverlay } from '@/features/examinations/components/UnpinnedViolationOverlay';
import { computeReconnectState } from '@/features/examinations/services/reconnectState';
import { ExamQuestionWorkspace, type ExamQuestionWorkspaceHandle } from '@/features/examinations/components/ExamQuestionWorkspace';
import { buildCategoryProgress } from '@/features/examinations/components/ExamCategoryNav';
import { useStudentStore } from '@/features/applicants/stores/studentStore';
import { useExamStore, type ExamNavMode } from '@/features/examinations/stores/examStore';
import { useLobbyStore } from '@/features/lobby/stores/lobbyStore';
import { useExamTimer } from '@/features/examinations/hooks/useExamTimer';
import { useExamSecurity } from '@/features/examinations/hooks/useExamSecurity';
import { useExamLock } from '@/features/examinations/hooks/useExamLock';
import { useUnpinnedViolationMonitor } from '@/features/examinations/hooks/useUnpinnedViolationMonitor';
import { useGuidedAccessStatus } from '@/features/examinations/hooks/useGuidedAccessStatus';
import { useWifiExamGate } from '@/features/monitoring/hooks/useWifiExamGate';
import { usePeerAutoReconnect } from '@/features/monitoring/hooks/usePeerAutoReconnect';
import { resolveDisconnectGraceSeconds } from '@/shared/utils/gracePeriod';
import { LobbyRepository } from '@/features/lobby/repositories/LobbyRepository';
import type { StudentHeartbeat } from '@/features/lobby/repositories/LobbyRepository';
import { QuestionRepository } from '@/features/examinations/repositories/QuestionRepository';
import { clearApplicantExamMaterial } from '@/features/applicants/services/applicantExamCleanup';
import { ExamProgressStore } from '@/features/examinations/services/examProgressStore';
import {
  ExamSubmissionStore,
  type FinalizedSubmission,
} from '@/features/examinations/services/examSubmissionStore';
import { SUBMISSION_RETRY_CONFIG } from '@/features/examinations/services/examSubmissionCoordinator';
import { OfflineStore } from '@/features/synchronization/services/offlineStore';
import { ExamLifecycle } from '@/features/examinations/services/examLifecycle';
import { PeerExamClient } from '@/features/examinations/services/peerExamClient';
import { parseStartPulse } from '@/features/examinations/services/examStartCoordinator';
import { playExamTimeWarning } from '@/features/examinations/services/examTimeWarning';
import {
  releaseForExamEnd,
  releaseKioskForNetworkRecovery,
  restoreKioskAfterNetworkRecovery,
} from '@/features/examinations/services/examSessionRestrictions';
import {
  clearExpectedUnpin,
  isPinned,
  pin,
} from '@/features/examinations/services/ExamSecurityService';
import {
  openWifiSettings,
  WIFI_RECOVERY_STARTED_AT_KEY,
} from '@/features/examinations/services/ExamSecurityService';
import { recordStudentDisconnect } from '@/features/monitoring/services/studentDisconnectAudit';
import type { StudentDisconnectReason } from '@/features/monitoring/services/studentDisconnectAudit';
import { classifyPeerReconnectError } from '@/features/examinations/services/peerReconnectErrors';
import { userFacingError } from '@/shared/utils/userFacingError';
import {
  createSubmitController,
  type SubmitReason,
} from '@/features/examinations/services/submitGate';
import type { ChoiceKey, ExamAnswer, Question } from '@/shared/types';
import { resolveClampedJumpIndex, safeScrollToIndex } from '@/features/examinations/utils/questionNavigation';
import { SecurityRepository } from '@/features/examinations/repositories/SecurityRepository';
import {
  applyHeartbeatViolationPulse,
  applyReconnectViolationPulse,
  initialReconnectNoticeState,
  markReconnectNoticeDisconnected,
} from '@/features/examinations/services/reconnectViolationNotice';
import { DEFAULT_MAX_VIOLATIONS } from '@/shared/utils/violationLimit';

function categoryKeyOf(question: Question): string {
  return (question.category || question.subjectId || 'General').trim() || 'General';
}

const SHOW_BUILD_STAMP = __DEV__ || process.env.EXPO_PUBLIC_DEBUG_BUILD_STAMP === '1';

interface ExamQuestionItemProps {
  question: Question;
  index: number;
  totalQuestions: number;
  disabled: boolean;
  onSelectChoice: (questionId: string, choice: ChoiceKey, index: number) => void;
  onToggleFlag: (questionId: string) => void;
}

const ExamQuestionItem = React.memo(function ExamQuestionItem({
  question,
  index,
  totalQuestions,
  disabled,
  onSelectChoice,
  onToggleFlag,
}: ExamQuestionItemProps) {
  const selectAnswer = useExamStore(
    useCallback((state) => state.answers[question.id]?.selectedAnswer ?? null, [question.id]),
  );
  const isFlagged = useExamStore(
    useCallback((state) => Boolean(state.flags[question.id]), [question.id]),
  );
  const handleSelect = useCallback(
    (choice: ChoiceKey) => onSelectChoice(question.id, choice, index),
    [question.id, index, onSelectChoice],
  );
  const handleFlag = useCallback(
    () => onToggleFlag(question.id),
    [question.id, onToggleFlag],
  );

  return (
    <QuestionCard
      question={question}
      questionNumber={question.number ?? index + 1}
      totalQuestions={totalQuestions}
      selectedAnswer={selectAnswer}
      isFlagged={isFlagged}
      onSelect={handleSelect}
      onToggleFlag={handleFlag}
      disabled={disabled}
    />
  );
});

function ExamScreenInner() {
  useKeepAwake();
  const router = useRouter();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { theme, isDark } = useThemeTokens();

  const flatListRef = useRef<ExamQuestionWorkspaceHandle>(null);
  const liveViewModeTutorial = useApplicantTutorialTarget('live-tutorial-view-mode');
  const liveNextTutorial = useApplicantTutorialTarget('live-tutorial-next');
  const liveQuestionsTutorial = useApplicantTutorialTarget('live-tutorial-open-questions');
  const liveQuestionNumberTutorial = useApplicantTutorialTarget('live-tutorial-question-number', 'modal');
  const liveSubmitTutorial = useApplicantTutorialTarget('live-tutorial-submit');
  const tutorialPreviousNavMode = useRef<ExamNavMode | null>(null);

  // Modals & Navigation state
  const [navigatorOpen, setNavigatorOpen] = useState(false);
  const [submitConfirmOpen, setSubmitConfirmOpen] = useState(false);
  const [selectedCategoryFilter, setSelectedCategoryFilter] = useState<string | null | undefined>(undefined);
  const openSubmitConfirmation = useCallback(() => {
    setNavigatorOpen(false);
    setSubmitConfirmOpen(true);
  }, []);
  const closeSubmitConfirmation = useCallback(() => {
    setSubmitConfirmOpen(false);
  }, []);
  const closeNavigator = useCallback(() => {
    setNavigatorOpen(false);
  }, []);

  // Network & Lifecycle state
  const [reconnectLoading, setReconnectLoading] = useState(false);
  const [changingWifi, setChangingWifi] = useState(false);
  const changingWifiRef = useRef(false);
  const [reconnectScannerOpen, setReconnectScannerOpen] = useState(false);
  const [reconnectError, setReconnectError] = useState<string | null>(null);
  const [reconnectSuccess, setReconnectSuccess] = useState(false);
  const [roomEnded, setRoomEnded] = useState(false);
  const [emergencySuspended, setEmergencySuspended] = useState(false);
  const [emergencyReason, setEmergencyReason] = useState<string | null>(null);
  const [manualReconnectFailed, setManualReconnectFailed] = useState(false);
  const [proctorConnectedState, setProctorConnectedState] = useState(false);
  const [pinVerifiedAfterReconnect, setPinVerifiedAfterReconnect] = useState(false);
  const [pinPromptError, setPinPromptError] = useState<string | null>(null);
  const [autoUnpinnedByGrace, setAutoUnpinnedByGrace] = useState(false);
  const [reconnectCountdown, setReconnectCountdown] = useState(3);
  const [isLeavingExam, setIsLeavingExam] = useState(false);
  const [checkpointError, setCheckpointError] = useState<string | null>(null);
  const [checkpointLoadRetry, setCheckpointLoadRetry] = useState(0);
  const [recoveryReleaseAuthorized, setRecoveryReleaseAuthorized] = useState(false);
  const [kioskRecoveryPending, setKioskRecoveryPending] = useState(false);
  const [kioskReleaseError, setKioskReleaseError] = useState<string | null>(null);
  const [consecutiveHeartbeatFailures, setConsecutiveHeartbeatFailures] = useState(0);
  const [isOnline, setIsOnline] = useState<boolean | null>(null);

  // Store state & selectors
  const questions = useExamStore((s) => s.questions);
  const answers = useExamStore((s) => s.answers);
  const flags = useExamStore((s) => s.flags);
  const currentIndex = useExamStore((s) => s.currentIndex);
  const setCurrentIndex = useExamStore((s) => s.setCurrentIndex);
  const remainingSeconds = useExamTimer(questions.length > 0);
  const totalDurationSeconds = useExamStore((s) => s.totalDurationSeconds);
  const toggleFlag = useExamStore((s) => s.toggleFlag);
  const navMode = useExamStore((s) => s.navMode);
  const setNavMode = useExamStore((s) => s.setNavMode);
  const sessionId = useExamStore((s) => s.sessionId);
  const startedAt = useExamStore((s) => s.startedAt);
  const checkpointRevision = useExamStore((s) => s.checkpointRevision);
  const selectAnswer = useExamStore((s) => s.selectAnswer);
  const markAutoSaved = useExamStore((s) => s.markAutoSaved);
  const autoSavedAt = useExamStore((s) => s.autoSavedAt);
  const unansweredCount = useExamStore((s) => s.unansweredCount);
  const answeredCount = useExamStore((s) => s.answeredCount);
  const setPaused = useExamStore((s) => s.setPaused);
  const markSubmitting = useExamStore((s) => s.markSubmitting);
  const isSubmitting = useExamStore((s) => s.isSubmitting);
  const markSubmitted = useExamStore((s) => s.markSubmitted);
  const restoreProgress = useExamStore((s) => s.restoreProgress);
  const timerStatus = useExamStore((s) => s.timerStatus);
  const isReconciling = timerStatus === 'reconciliation_required';

  const restoredRef = useRef(false);
  const checkpointRecoveryBlocked = useRef(false);
  const lowTimeWarnedRef = useRef(false);
  const autoSubmittedRef = useRef(false);
  const forceEndSubmissionStarted = useRef(false);
  const maxViolationSubmitStartedRef = useRef(false);
  const exitStartedRef = useRef(false);
  const isEndingExamRef = useRef(false);
  const recoveryReleaseAttemptRef = useRef<string | null>(null);
  const violationPulseHandlerRef = useRef<
    ((pulse: StudentHeartbeat, showNotice: boolean) => Promise<void>) | null
  >(null);
  const violationReconnectNoticeStateRef = useRef(initialReconnectNoticeState());
  const wasDisconnectedForViolationNoticeRef = useRef(false);
  const violationResumeNoticeCheckedRef = useRef(false);
  const unpinnedWarningOpenRef = useRef(false);
  const lastViolationRecordedAtRef = useRef(0);

  const verifiedStudent = useStudentStore((s) => s.verifiedStudent);
  const securityEnabled = questions.length > 0;
  const [guidedAccess] = useGuidedAccessStatus();

  const persistLocalCheckpoint = useCallback(async () => {
    if (checkpointRecoveryBlocked.current) return false;
    const state = useExamStore.getState();
    const student = useStudentStore.getState().verifiedStudent;
    if (!state.sessionId || !student?.id || !state.questions.length) return false;

    try {
      await ExamProgressStore.save({
        sessionId: state.sessionId,
        studentId: student.id,
        attemptId: state.attemptId ?? undefined,
        answers: state.answers,
        flags: state.flags,
        navMode: state.navMode,
        currentIndex: state.currentIndex,
        remainingSeconds: state.remainingSeconds,
        totalDurationSeconds: state.totalDurationSeconds,
        startedAt: state.startedAt,
        deadline: state.deadline,
        scheduleClosingTime: state.scheduleClosingTime,
        timeSync: state.timeSync ?? undefined,
        revision: state.checkpointRevision,
        questionOrder: state.questions.map((q) => q.id),
        choiceMaps: state.choiceMaps,
      });
      markAutoSaved();
      setCheckpointError(null);
      return true;
    } catch (error) {
      console.warn('[EXAM CHECKPOINT] Local save failed:', {
        errorName: error instanceof Error ? error.name : 'StorageError',
      });
      setCheckpointError(
        'Unable to save your answers on this device. Your answers remain on this screen; keep the exam open and retry.',
      );
      return false;
    }
  }, [markAutoSaved]);

  // Sync mode with local storage
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const storedNavMode = await appStorage.getItem('tcc.settings.exam.nav_mode');
        if (active && (storedNavMode === 'one_at_a_time' || storedNavMode === 'scroll')) {
          setNavMode(storedNavMode as ExamNavMode);
        }
      } catch {
        /* fallback */
      }
    })();
    return () => {
      active = false;
    };
  }, [setNavMode]);

  const handleSetNavMode = useCallback(
    (mode: ExamNavMode) => {
      setNavMode(mode);
      void appStorage.setItem('tcc.settings.exam.nav_mode', mode);
    },
    [setNavMode],
  );

  useEffect(() => {
    if (!liveViewModeTutorial.active && tutorialPreviousNavMode.current) {
      setNavMode(tutorialPreviousNavMode.current);
      tutorialPreviousNavMode.current = null;
    }
  }, [liveViewModeTutorial.active, setNavMode]);

  useEffect(() => () => {
    if (tutorialPreviousNavMode.current) setNavMode(tutorialPreviousNavMode.current);
  }, [setNavMode]);

  const handleTutorialViewModePress = useCallback((_toggle: () => void) => {
    if (!liveViewModeTutorial.isActive) {
      handleSetNavMode(navMode === 'scroll' ? 'one_at_a_time' : 'scroll');
      return;
    }
    if (!tutorialPreviousNavMode.current) tutorialPreviousNavMode.current = navMode;
    liveViewModeTutorial.run(() => setNavMode('one_at_a_time'));
  }, [liveViewModeTutorial.isActive, liveViewModeTutorial.run, handleSetNavMode, navMode, setNavMode]);

  // Compute categories
  const categories = useMemo(() => buildCategoryProgress(questions, answers), [questions, answers]);

  const categoriesList: CategoryItem[] = useMemo(() => {
    return categories.map((c) => ({
      key: c.key,
      name: c.label || c.key,
      answered: c.answered,
      total: c.total,
    }));
  }, [categories]);

  const answered = answeredCount();
  const total = questions.length;
  const unanswered = unansweredCount();
  const flaggedCount = useMemo(() => Object.values(flags).filter(Boolean).length, [flags]);

  const safeIndex = Math.min(Math.max(0, currentIndex), Math.max(0, questions.length - 1));
  const activeQuestion = questions[safeIndex] ?? null;
  const tutorialQuestionNumber = questions[safeIndex] && Number.isFinite(questions[safeIndex].number)
    ? questions[safeIndex].number
    : safeIndex + 1;

  useEffect(() => {
    console.log('[STUDENT] Exam Screen Opened');
    if (!questions.length) return;
    void ExamLifecycle.apply('ACTIVE');
    void LobbyRepository.acknowledgeStart('entered');
  }, [questions.length]);

  // Flush encrypted exam progress before the OS backgrounds or closes the app.
  useEffect(() => {
    const flush = () => {
      const state = useExamStore.getState();
      const student = useStudentStore.getState().verifiedStudent;
      if (!state.sessionId || !student?.id || !state.questions.length) return;
      void persistLocalCheckpoint();
      if (state.checkpointRevision > 0) {
        const payload = Object.fromEntries(
          Object.values(state.answers).map((answer) => [answer.questionId, answer.selectedAnswer]),
        );
        void QuestionRepository.saveProgress(payload, {
          revision: state.checkpointRevision,
          flags: state.flags,
          currentIndex: state.currentIndex,
          navMode: state.navMode,
          startedAt: state.startedAt,
          deadline: state.deadline,
          scheduleClosingTime: state.scheduleClosingTime,
          timeSync: state.timeSync ?? undefined,
          choiceMaps: state.choiceMaps,
        }).catch((error) => {
          const isTransferred =
            (error as any)?.code === 'DEVICE_TRANSFERRED' ||
            (error as any)?.error_code === 'DEVICE_TRANSFERRED' ||
            (error instanceof Error && error.message.includes('moved to another device'));
          if (isTransferred) {
            void exitToLandingRef.current?.('proctor_removed', 'This examination was moved to another device.');
            return;
          }
          const isDeclined =
            (error as any)?.code === 'ADMISSION_DECLINED' ||
            (error as any)?.error_code === 'ADMISSION_DECLINED' ||
            (error instanceof Error && error.message.toLowerCase().includes('declined'));
          if (isDeclined) {
            void exitToLandingRef.current?.('proctor_removed', 'The proctor declined your admission to this examination.');
            return;
          }
          console.warn('[EXAM CHECKPOINT] Lifecycle flush unavailable:', {
            errorName: error instanceof Error ? error.name : 'UnknownError',
          });
        });
      }
    };
    const appStateSubscription = AppState.addEventListener('change', (state) => {
      if (state === 'inactive' || state === 'background') flush();
    });
    let battery: { level: number; addEventListener: (type: 'levelchange', listener: () => void) => void; removeEventListener: (type: 'levelchange', listener: () => void) => void } | null = null;
    let batteryListener: (() => void) | null = null;
    if (typeof navigator !== 'undefined') {
      const batteryNavigator = navigator as Navigator & {
        getBattery?: () => Promise<{ level: number; addEventListener: (type: 'levelchange', listener: () => void) => void; removeEventListener: (type: 'levelchange', listener: () => void) => void }>;
      };
      void batteryNavigator.getBattery?.().then((manager) => {
        battery = manager;
        batteryListener = () => {
          if (manager.level <= 0.05) flush();
        };
        manager.addEventListener('levelchange', batteryListener);
        if (manager.level <= 0.05) flush();
      }).catch(() => undefined);
    }
    if (typeof document !== 'undefined') {
      const onVisibility = () => {
        if (document.visibilityState === 'hidden') flush();
      };
      document.addEventListener('visibilitychange', onVisibility);
      window.addEventListener('pagehide', flush);
      return () => {
        appStateSubscription.remove();
        if (battery && batteryListener) battery.removeEventListener('levelchange', batteryListener);
        document.removeEventListener('visibilitychange', onVisibility);
        window.removeEventListener('pagehide', flush);
      };
    }
    return () => {
      appStateSubscription.remove();
      if (battery && batteryListener) battery.removeEventListener('levelchange', batteryListener);
    };
  }, [persistLocalCheckpoint]);

  const onWifiDisconnect = useCallback(
    (reason: 'wifi_lost' | 'wrong_network' | 'proctor_network_change') => {
      if (reason === 'proctor_network_change') return;
      void LobbyRepository.reportWifiDisconnect(reason, sessionId).catch(() => undefined);
    },
    [sessionId],
  );

  const handleChangeWifiNetwork = useCallback(async () => {
    if (changingWifiRef.current) return;
    changingWifiRef.current = true;
    setChangingWifi(true);
    try {
      // Flush the current answer/flag/timer checkpoint before releasing Android
      // Lock Task so network settings can be opened safely.
      setKioskReleaseError(null);
      const saved = await persistLocalCheckpoint();
      if (!saved) {
        setKioskReleaseError('Your exam progress could not be saved yet. Try Change Connection again in a moment.');
        return;
      }
      setRecoveryReleaseAuthorized(true);
      setKioskReleaseError(null);
      if (Platform.OS === 'android') {
        try {
          await appStorage.setItem(WIFI_RECOVERY_STARTED_AT_KEY, String(Date.now()));
        } catch {
          setRecoveryReleaseAuthorized(false);
          setKioskReleaseError('Wi-Fi recovery could not be safely recorded. Stay in the examination and ask your proctor for help.');
          return;
        }
        const opened = await openWifiSettings();
        if (opened) return;
        await appStorage.deleteItem(WIFI_RECOVERY_STARTED_AT_KEY).catch(() => undefined);
        setRecoveryReleaseAuthorized(false);
        setKioskReleaseError(
          'Android Wi-Fi settings could not be opened. Use the system unpin gesture and reconnect; your saved attempt is still on this phone.',
        );
        return;
      }
      if (Platform.OS === 'ios') {
        try {
          const released = await releaseKioskForNetworkRecovery();
          if (!released) {
            setKioskReleaseError(
              'Guided Access cannot be stopped automatically on this device. Use the iOS accessibility shortcut to open Settings > Wi-Fi; your saved attempt is still on this phone.',
            );
            return;
          }
        } catch (error) {
          setKioskReleaseError(
            'Guided Access could not be released. Use the iOS accessibility shortcut to open Settings > Wi-Fi.',
          );
          console.warn('[EXAM RECOVERY] Guided Access release failed:', {
            errorName: error instanceof Error ? error.name : 'UnknownError',
          });
          return;
        }
      }
      // iOS does not expose a supported public Wi-Fi settings intent. Open the
      // app settings as the supported fallback and keep the attempt intact.
      await Linking.openSettings().catch(() => undefined);
    } finally {
      changingWifiRef.current = false;
      setChangingWifi(false);
    }
  }, [persistLocalCheckpoint]);

  const [gracePeriodSeconds, setGracePeriodSeconds] = useState(120);

  useEffect(() => {
    void resolveDisconnectGraceSeconds().then((val) => {
      if (typeof val === 'number' && val > 0) {
        setGracePeriodSeconds(val);
      }
    });
  }, []);

  const {
    wifiLocked,
    requiresPin,
    unlockAfterReconnect,
    disconnectReason,
    graceSecondsRemaining,
    reconnectFailed,
    proctorDisconnectConfirmed,
    wifiNetworkName,
  } = useWifiExamGate({
    enabled: securityEnabled,
    onDisconnect: onWifiDisconnect,
    gracePeriodSeconds,
  });

  const exitToLandingRef = useRef<((reason: StudentDisconnectReason, message: string) => Promise<void>) | null>(null);

  const restoreKioskForRecovery = useCallback(async () => {
    try {
      const restored = await restoreKioskAfterNetworkRecovery();
      if (!restored) {
        setRecoveryReleaseAuthorized(true);
        setKioskRecoveryPending(true);
        setKioskReleaseError(
          Platform.OS === 'ios'
            ? 'Guided Access needs to be enabled before the exam can resume. Use the iOS accessibility shortcut, then tap Reconnect.'
            : 'Screen pinning could not be restored. Confirm the Android pinning prompt, then tap Reconnect.',
        );
        return false;
      }
      setRecoveryReleaseAuthorized(false);
      setKioskRecoveryPending(false);
      setKioskReleaseError(null);
      return true;
    } catch (error) {
      console.warn('[EXAM RECOVERY] Kiosk restore failed:', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      setRecoveryReleaseAuthorized(true);
      setKioskRecoveryPending(true);
      setKioskReleaseError(
        Platform.OS === 'ios'
          ? 'Guided Access could not be restored automatically. Use the iOS accessibility shortcut, then tap Reconnect.'
          : 'Screen pinning could not be restored. Use the Android system pinning prompt, then tap Reconnect.',
      );
      return false;
    }
  }, []);

  const { networkBanner, reconnecting, recoveryPending, showQrFallback, retryNow } = usePeerAutoReconnect({
    enabled: securityEnabled && !isLeavingExam && !isSubmitting && !roomEnded,
    onReconnected: async (pulse) => {
      if (exitStartedRef.current) return;
      const roomEnded =
        pulse.roomStatus === 'ended' ||
        pulse.roomStatus === 'idle' ||
        (!pulse.roomStatus && ExamLifecycle.peek().status === 'ENDED');
      if (
        roomEnded
      ) {
        await exitToLandingRef.current?.(
          'session_ended',
          'This examination session has ended. The app has been unlocked.',
        );
        return;
      }
      void SecurityRepository.flushPending().catch(() => undefined);
      await violationPulseHandlerRef.current?.(pulse, true);
      if (isEndingExamRef.current || exitStartedRef.current) return;

      const checkpoint = await ExamProgressStore.load().catch((error) => {
        console.warn('[EXAM RECOVERY] Could not read the local checkpoint after reconnect:', {
          errorName: error instanceof Error ? error.name : 'StorageError',
        });
        return null;
      });
      if (sessionId) {
        let remote: Awaited<ReturnType<typeof QuestionRepository.getPeerCheckpoint>> = null;
        try {
          remote = await QuestionRepository.getPeerCheckpoint();
        } catch (error) {
          console.warn('[EXAM RECOVERY] Could not read the proctor checkpoint after reconnect:', {
            errorName: error instanceof Error ? error.name : 'UnknownError',
          });
        }

        const exam = useExamStore.getState();
        const localRevision = Math.max(
          exam.checkpointRevision,
          checkpoint?.sessionId === sessionId ? Number(checkpoint.revision ?? 0) : 0,
        );
        if (remote && remote.revision > localRevision) {
          const remoteAnswers: Record<string, ExamAnswer> = Object.fromEntries(
            exam.questions.map((question) => [
              question.id,
              {
                questionId: question.id,
                selectedAnswer: (remote!.answers[question.id] ?? null) as ChoiceKey | null,
                answeredAt: remote!.savedAt,
              },
            ]),
          );
          exam.restoreProgress({
            answers: remoteAnswers,
            flags: remote.flags,
            navMode: remote.navMode,
            currentIndex: remote.currentIndex,
            remainingSeconds: pulse.remainingSeconds ?? checkpoint?.remainingSeconds,
            totalDurationSeconds: exam.totalDurationSeconds,
            startedAt: remote.startedAt ?? pulse.startedAt ?? checkpoint?.startedAt ?? exam.startedAt,
            deadline: remote.endsAt ?? remote.deadline ?? pulse.endsAt ?? checkpoint?.deadline ?? exam.deadline,
            scheduleClosingTime: checkpoint?.scheduleClosingTime,
            attemptId: exam.attemptId ?? checkpoint?.attemptId ?? undefined,
            timeSync: exam.timeSync ?? checkpoint?.timeSync,
            revision: remote.revision,
            choiceMaps: exam.choiceMaps,
          });
          await ExamProgressStore.save({
            sessionId,
            studentId: String(verifiedStudent?.id ?? ''),
            attemptId: exam.attemptId ?? checkpoint?.attemptId,
            answers: remoteAnswers,
            flags: remote.flags,
            navMode: remote.navMode,
            currentIndex: remote.currentIndex,
            remainingSeconds: pulse.remainingSeconds ?? checkpoint?.remainingSeconds ?? exam.remainingSeconds,
            totalDurationSeconds: exam.totalDurationSeconds,
            startedAt: remote.startedAt ?? pulse.startedAt ?? checkpoint?.startedAt ?? exam.startedAt,
            deadline: remote.endsAt ?? remote.deadline ?? pulse.endsAt ?? checkpoint?.deadline ?? exam.deadline,
            scheduleClosingTime: checkpoint?.scheduleClosingTime,
            timeSync: exam.timeSync ?? checkpoint?.timeSync ?? undefined,
            questionOrder: checkpoint?.questionOrder ?? exam.questions.map((question) => question.id),
            choiceMaps: exam.choiceMaps,
            revision: remote.revision,
          }).catch((error) => {
            console.warn('[EXAM RECOVERY] Could not persist the restored proctor checkpoint:', {
              errorName: error instanceof Error ? error.name : 'StorageError',
            });
          });
        } else {
          const latest = useExamStore.getState();
          const saved = await QuestionRepository.saveProgress(
            ExamProgressStore.answersPayload(latest.answers),
            {
              revision: localRevision > 0 ? localRevision : undefined,
              flags: latest.flags,
              currentIndex: latest.currentIndex,
              navMode: latest.navMode,
              startedAt: latest.startedAt,
              deadline: latest.deadline,
              scheduleClosingTime: checkpoint?.scheduleClosingTime,
              timeSync: latest.timeSync ?? checkpoint?.timeSync,
              choiceMaps: latest.choiceMaps,
            },
          );
          if (!saved.saved) {
            console.warn('[EXAM RECOVERY] Local answers remain saved but could not yet sync to the proctor.');
          }
        }
      }

      if (pulse.serverTime || typeof pulse.remainingSeconds === 'number') {
        useExamStore.getState().reconcileWithServerTime({
          serverTime: pulse.serverTime,
          startedAt: pulse.startedAt,
          endsAt: pulse.endsAt,
          remainingSeconds: pulse.remainingSeconds,
          durationMinutes: pulse.durationMinutes,
        });
      }

      const unlocked = await unlockAfterReconnect();
      if (unlocked || requiresPin) {
        setReconnectError(null);
        setManualReconnectFailed(false);
        setReconnectSuccess(true);
        setRecoveryReleaseAuthorized(false);
        setKioskReleaseError(null);
        setProctorConnectedState(true);
        setPinVerifiedAfterReconnect(false);
        setPinPromptError(null);
        setReconnectCountdown(3);
      } else {
        throw new Error('The proctor is still unreachable. Continuing recovery.');
      }
    },
    onDeviceTransferred: async () => {
      await exitToLandingRef.current?.('proctor_removed', 'This examination was moved to another device.');
    },
    onAdmissionDeclined: async () => {
      await exitToLandingRef.current?.('proctor_removed', 'The proctor declined your admission to this examination.');
    },
    onRemoved: async () => {
      await exitToLandingRef.current?.('proctor_removed', 'The proctor removed you from this examination.');
    },
    onSessionEnded: async () => {
      await exitToLandingRef.current?.(
        'session_ended',
        'This examination session has ended. The app has been unlocked.',
      );
    },
  });
  const connectionInterrupted = wifiLocked || reconnecting || recoveryPending || kioskRecoveryPending;

  // Unified reconnect state machine — single source of truth for variant/state.
  const { variant: reconnectVariant, state: reconnectState } = computeReconnectState({
    connectionInterrupted,
    disconnectReason,
    proctorDisconnectConfirmed,
    proctorConnectedState,
    pinVerifiedAfterReconnect,
    reconnectSuccess,
    requiresPin,
    reconnectFailed,
    manualReconnectFailed,
    isOnline,
    consecutiveHeartbeatFailures,
    error: reconnectError,
    maxOfflineExceeded: false,
    roomEnded,
    isLeavingExam,
  });

  useEffect(() => {
    if (reconnectState === null) return;
    setNavigatorOpen(false);
    setSubmitConfirmOpen(false);
  }, [reconnectState]);

  const releaseKioskForRecovery = useCallback(async () => {
    setRecoveryReleaseAuthorized(true);
    setKioskReleaseError(null);
    try {
      const released = await releaseKioskForNetworkRecovery();
      if (released) return;
      setKioskReleaseError(
        Platform.OS === 'ios'
          ? 'Guided Access cannot be stopped automatically on this device. Use the iOS accessibility shortcut to open Wi-Fi settings; your exam progress will remain saved.'
          : 'Screen pinning could not be released. Use the Android system unpin gesture, then reconnect; your exam progress will remain saved.',
      );
    } catch (error) {
      console.warn('[EXAM RECOVERY] Kiosk release failed:', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      setKioskReleaseError(
        Platform.OS === 'ios'
          ? 'Guided Access could not be released automatically. Use the iOS accessibility shortcut to open Wi-Fi settings.'
          : 'Screen pinning could not be released. Use the Android system unpin gesture, then reconnect.',
      );
    }
  }, []);
  useEffect(() => {
    if (!connectionInterrupted) {
      recoveryReleaseAttemptRef.current = null;
      setRecoveryReleaseAuthorized(false);
      setKioskReleaseError(null);
      return;
    }

    // Auto-unpin on ANY proctor disconnect so the student is not left stuck
    // pinned inside kiosk mode while the proctor is unreachable. On reconnect,
    // handleContinueAfterProctorReconnect will require re-pinning before the
    // exam can resume. Wrong-network (student's fault) is excluded — the
    // student must fix their own Wi-Fi.
    if (
      (Platform.OS !== 'android' && Platform.OS !== 'ios') ||
      !wifiLocked ||
      disconnectReason === 'wrong_network' ||
      isLeavingExam ||
      isSubmitting
    ) {
      return;
    }

    const attemptKey = sessionId ?? 'active-exam';
    if (recoveryReleaseAttemptRef.current === attemptKey) return;
    recoveryReleaseAttemptRef.current = attemptKey;
    let cancelled = false;
    void (async () => {
      const saved = await persistLocalCheckpoint();
      if (cancelled || !saved) return;
      await releaseKioskForRecovery();
      if (!cancelled) {
        setAutoUnpinnedByGrace(true);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    connectionInterrupted,
    disconnectReason,
    isLeavingExam,
    isSubmitting,
    persistLocalCheckpoint,
    releaseKioskForRecovery,
    sessionId,
    wifiLocked,
  ]);

  const handleContinueAfterProctorReconnect = useCallback(async () => {
    if (!pinVerifiedAfterReconnect) {
      await pin().catch(() => undefined);
      const actuallyPinned = Platform.OS === 'android'
        ? await isPinned().catch(() => false)
        : true;
      if (!actuallyPinned) {
        setPinPromptError('You must pin the app to continue the exam');
        return;
      }
      clearExpectedUnpin();
      setPinPromptError(null);
      setPinVerifiedAfterReconnect(true);
      setReconnectCountdown(3);
      void LobbyRepository.sendHeartbeat().catch(() => undefined);
      return;
    }
    setProctorConnectedState(false);
    setPinVerifiedAfterReconnect(false);
    setAutoUnpinnedByGrace(false);
    setPinPromptError(null);
  }, [pinVerifiedAfterReconnect]);

  useEffect(() => {
    if (!proctorConnectedState || !pinVerifiedAfterReconnect) return;
    if (reconnectCountdown <= 0) {
      void handleContinueAfterProctorReconnect();
      return;
    }
    const timer = setTimeout(() => {
      setReconnectCountdown((c) => c - 1);
    }, 1000);
    return () => clearTimeout(timer);
  }, [proctorConnectedState, pinVerifiedAfterReconnect, reconnectCountdown, handleContinueAfterProctorReconnect]);

  const retryRecoveryCheckpoint = useCallback(async () => {
    const saved = await persistLocalCheckpoint();
    if (!saved) return;
    if (
      wifiLocked &&
      disconnectReason === 'proctor_network_change' &&
      proctorDisconnectConfirmed
    ) {
      recoveryReleaseAttemptRef.current = null;
      await releaseKioskForRecovery();
    }
  }, [
    disconnectReason,
    persistLocalCheckpoint,
    proctorDisconnectConfirmed,
    releaseKioskForRecovery,
    wifiLocked,
  ]);

  useEffect(() => {
    if (wifiLocked) setReconnectSuccess(false);
  }, [wifiLocked]);

  useEffect(() => {
    if (!reconnectSuccess) return;
    const timer = setTimeout(() => setReconnectSuccess(false), 3000);
    return () => clearTimeout(timer);
  }, [reconnectSuccess]);

  const exitToLanding = useCallback(
    async (reason: StudentDisconnectReason, message: string) => {
      if (exitStartedRef.current) return;
      exitStartedRef.current = true;
      isEndingExamRef.current = true;
      setIsLeavingExam(true);

      // Release Android Lock Task before any storage cleanup so a failed local
      // write can never keep the student inside kiosk mode.
      await releaseForExamEnd(reason === 'session_ended' ? 'reconnect_ended' : 'kick').catch(() => undefined);

      const token = await appStorage.getItem(STORAGE_KEYS.participationToken).catch(() => null);
      if (token) {
        // This is local-only. Bound the wait so a storage failure cannot block
        // the offline Exit exam action or the landing-page navigation.
        await Promise.race([
          recordStudentDisconnect(reason, token, sessionId).catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, 1500)),
        ]);
      }

      useExamStore.getState().reset();
      useStudentStore.getState().reset();
      useLobbyStore.getState().reset();
      router.replace({ pathname: '/', params: { examExitNotice: message } } as any);

      // Cleanup continues after navigation; the native kiosk has already been
      // stopped and the in-memory exam state is cleared synchronously above.
      void ExamLifecycle.clear().catch(() => undefined);
      void clearApplicantExamMaterial().catch(() => undefined);
      void appStorage.deleteItem('tcc.student.transferred_restored_notice_pending').catch(() => undefined);
    },
    [router, sessionId],
  );
  exitToLandingRef.current = exitToLanding;

  const [isInactiveOrBackground, setIsInactiveOrBackground] = useState(
    Platform.OS === 'ios' && AppState.currentState !== 'active',
  );

  useEffect(() => {
    if (Platform.OS !== 'ios') return;
    const sub = AppState.addEventListener('change', (state) => {
      setIsInactiveOrBackground(state !== 'active');
    });
    return () => sub.remove();
  }, []);

  // Periodic autosave to backend API
  useEffect(() => {
    if (questions.length === 0 || connectionInterrupted) return;
    const timer = setTimeout(() => {
      const state = useExamStore.getState();
      // Do not create a server revision for the initial blank paper. The first
      // answer/flag/navigation change creates revision 1 and owns the stream.
      if (state.checkpointRevision <= 0) return;
      const payload = Object.fromEntries(
        Object.values(state.answers).map((a) => [a.questionId, a.selectedAnswer]),
      );
      void QuestionRepository.saveProgress(payload, {
        revision: state.checkpointRevision,
        flags: state.flags,
        currentIndex: state.currentIndex,
        navMode: state.navMode,
        startedAt: state.startedAt,
        deadline: state.deadline,
        scheduleClosingTime: state.scheduleClosingTime,
        timeSync: state.timeSync ?? undefined,
        choiceMaps: state.choiceMaps,
      }).catch((error) => {
        const isTransferred =
          (error as any)?.code === 'DEVICE_TRANSFERRED' ||
          (error as any)?.error_code === 'DEVICE_TRANSFERRED' ||
          (error instanceof Error && error.message.includes('moved to another device'));
        if (isTransferred) {
          void exitToLandingRef.current?.('proctor_removed', 'This examination was moved to another device.');
          return;
        }
        const isDeclined =
          (error as any)?.code === 'ADMISSION_DECLINED' ||
          (error as any)?.error_code === 'ADMISSION_DECLINED' ||
          (error instanceof Error && error.message.toLowerCase().includes('declined'));
        if (isDeclined) {
          void exitToLandingRef.current?.('proctor_removed', 'The proctor declined your admission to this examination.');
          return;
        }
        console.warn('[EXAM CHECKPOINT] Server autosave unavailable:', {
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
      });
    }, 1200);
    return () => clearTimeout(timer);
  }, [answers, flags, currentIndex, navMode, questions.length, connectionInterrupted, checkpointRevision]);

  // Periodic autosave to local offline store
  useEffect(() => {
    if (!questions.length || !sessionId || !verifiedStudent?.id) return;
    const timer = setTimeout(() => {
      void persistLocalCheckpoint();
    }, 2000);
    return () => clearTimeout(timer);
  }, [answers, flags, navMode, currentIndex, sessionId, verifiedStudent?.id, startedAt, questions.length, persistLocalCheckpoint]);

  // Restore progress on mount
  useEffect(() => {
    if (restoredRef.current || !questions.length || !sessionId || !verifiedStudent?.id) return;
    restoredRef.current = true;
    void (async () => {
      const checkpoint = await ExamProgressStore.load();
      const localMatches = Boolean(
        checkpoint && checkpoint.sessionId === sessionId && checkpoint.studentId === verifiedStudent.id,
      );
      let remote: Awaited<ReturnType<typeof QuestionRepository.getPeerCheckpoint>> = null;
      try {
        remote = await QuestionRepository.getPeerCheckpoint();
      } catch {
        // The encrypted local checkpoint remains authoritative while the LAN
        // is unavailable; the next heartbeat/autosave retries reconciliation.
      }

      const localRevision = localMatches ? Number(checkpoint?.revision ?? 0) : 0;
      const remoteRevision = Number(remote?.revision ?? 0);
      const useRemote = Boolean(remote && remoteRevision > localRevision);
      if (useRemote && remote) {
        const remoteAnswers: Record<string, ExamAnswer> = Object.fromEntries(
          questions.map((question) => [
            question.id,
            {
              questionId: question.id,
              selectedAnswer: (remote.answers[question.id] ?? null) as ChoiceKey | null,
              answeredAt: remote.savedAt,
            },
          ]),
        );
        restoreProgress({
          answers: remoteAnswers,
          flags: remote.flags,
          navMode: remote.navMode,
          currentIndex: remote.currentIndex,
          startedAt: remote.startedAt ?? checkpoint?.startedAt ?? null,
          deadline: remote.endsAt ?? remote.deadline ?? checkpoint?.deadline ?? null,
          totalDurationSeconds: checkpoint?.totalDurationSeconds,
          attemptId: checkpoint?.attemptId,
          revision: remote.revision,
          timeSync: checkpoint?.timeSync,
        });
        if (remote.savedAt) markAutoSaved(remote.savedAt);
        const pendingNotice = await appStorage.getItem('tcc.student.transferred_restored_notice_pending');
        if (pendingNotice === 'true') {
          await appStorage.deleteItem('tcc.student.transferred_restored_notice_pending');
          const hasContent = Boolean(
            (remote.answers && Object.values(remote.answers).some((val) => val != null)) ||
            (remote.flags && Object.values(remote.flags).some(Boolean))
          );
          if (hasContent) {
            const timeStr = remote.savedAt
              ? new Date(remote.savedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })
              : 'earlier';
            Alert.alert(
              'Progress Restored',
              `Your progress was restored up to ${timeStr}. Please check your last answers.`,
              [{ text: 'OK' }],
            );
          }
        }
      } else if (localMatches && checkpoint) {
        restoreProgress({
          answers: checkpoint.answers,
          flags: checkpoint.flags,
          navMode: checkpoint.navMode,
          currentIndex: checkpoint.currentIndex,
          remainingSeconds: checkpoint.remainingSeconds,
          totalDurationSeconds: checkpoint.totalDurationSeconds,
          startedAt: checkpoint.startedAt,
          deadline: checkpoint.deadline,
          scheduleClosingTime: checkpoint.scheduleClosingTime,
          attemptId: checkpoint.attemptId,
          timeSync: checkpoint.timeSync,
          revision: checkpoint.revision,
        });
        markAutoSaved(checkpoint.savedAt);
      } else if (remote && remoteRevision > 0) {
        // A local file may be absent after a process restart; the proctor
        // checkpoint still restores the full paper state.
        const remoteAnswers: Record<string, ExamAnswer> = Object.fromEntries(
          questions.map((question) => [
            question.id,
            {
              questionId: question.id,
              selectedAnswer: (remote.answers[question.id] ?? null) as ChoiceKey | null,
              answeredAt: remote.savedAt,
            },
          ]),
        );
        restoreProgress({
          answers: remoteAnswers,
          flags: remote.flags,
          navMode: remote.navMode,
          currentIndex: remote.currentIndex,
          startedAt: remote.startedAt,
          deadline: remote.endsAt ?? remote.deadline,
          revision: remote.revision,
        });
        if (remote.savedAt) markAutoSaved(remote.savedAt);
        const pendingNotice = await appStorage.getItem('tcc.student.transferred_restored_notice_pending');
        if (pendingNotice === 'true') {
          await appStorage.deleteItem('tcc.student.transferred_restored_notice_pending');
          const hasContent = Boolean(
            (remote.answers && Object.values(remote.answers).some((val) => val != null)) ||
            (remote.flags && Object.values(remote.flags).some(Boolean))
          );
          if (hasContent) {
            const timeStr = remote.savedAt
              ? new Date(remote.savedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })
              : 'earlier';
            Alert.alert(
              'Progress Restored',
              `Your progress was restored up to ${timeStr}. Please check your last answers.`,
              [{ text: 'OK' }],
            );
          }
        }
      }
      checkpointRecoveryBlocked.current = false;
      setCheckpointError(null);
      setPaused(false);
    })().catch((error) => {
      console.warn('[EXAM CHECKPOINT] Could not restore local answers:', {
        errorName: error instanceof Error ? error.name : 'StorageError',
      });
      checkpointRecoveryBlocked.current = true;
      setPaused(true);
      setCheckpointError(
        'Saved exam progress could not be read. Answering is paused to protect your existing data. Retry loading the saved progress.',
      );
    });
  }, [questions, sessionId, verifiedStudent?.id, restoreProgress, markAutoSaved, setPaused, checkpointLoadRetry]);

  // Heartbeat & Timer Sync with proctor
  useEffect(() => {
    if (!securityEnabled) return;
    let cancelled = false;
    const beat = async () => {
      const pulse = await LobbyRepository.sendHeartbeat();
      await violationPulseHandlerRef.current?.(pulse, false);
      if (isEndingExamRef.current || exitStartedRef.current) return;
      if (typeof pulse.emergencySuspended === 'boolean') {
        setEmergencySuspended(pulse.emergencySuspended);
        setEmergencyReason(pulse.emergencySuspended ? pulse.emergencyReason ?? null : null);
      }
      if (pulse.transferred || pulse.myStatus === 'transferred') {
        cancelled = true;
        await exitToLanding('proctor_removed', 'This examination was moved to another device.');
        return;
      }
      if (
        pulse.isDeclined ||
        pulse.approvalStatus === 'declined' ||
        pulse.myStatus === 'declined' ||
        pulse.removed ||
        pulse.myStatus === 'terminated'
      ) {
        cancelled = true;
        await exitToLanding(
          'proctor_removed',
          pulse.isDeclined || pulse.approvalStatus === 'declined' || pulse.myStatus === 'declined'
            ? 'The proctor declined your admission to this examination.'
            : 'The proctor removed you from this examination.',
        );
        return;
      }
      if (pulse.sessionNotFound) {
        cancelled = true;
        await exitToLanding(
          'session_ended',
          'This examination session has ended or is no longer available. The app has been unlocked.',
        );
        return;
      }
      const parsed = parseStartPulse(pulse);
      if (cancelled) return;
      if (parsed?.roomStatus === 'terminated') {
        cancelled = true;
        await exitToLanding('proctor_removed', 'The proctor removed you from this examination.');
        return;
      }
      if (parsed?.roomStatus === 'ended') {
        await ExamLifecycle.applyFromServer('ended');
        setRoomEnded(true);
        return;
      }
      if (pulse.serverTime || typeof pulse.remainingSeconds === 'number') {
        useExamStore.getState().reconcileWithServerTime({
          serverTime: pulse.serverTime,
          startedAt: pulse.startedAt,
          endsAt: pulse.endsAt,
          remainingSeconds: pulse.remainingSeconds,
          durationMinutes: pulse.durationMinutes,
        });
      }
      if (pulse.ok) {
        setConsecutiveHeartbeatFailures(0);
      }
      if (!pulse.ok) {
        setConsecutiveHeartbeatFailures((c) => c + 1);
        const global = await PeerExamClient.getGlobalStatus();
        if (!cancelled && global?.roomStatus === 'ended') {
          await ExamLifecycle.applyFromServer('ended');
          setRoomEnded(true);
          return;
        }
        const health = await PeerExamClient.probeHealth();
        if (!cancelled && health === 'ended') {
          await ExamLifecycle.applyFromServer('ended');
          setRoomEnded(true);
          return;
        }
        if (!cancelled && health === 'idle') {
          await exitToLanding(
            'session_ended',
            'This examination session is closed or no longer available. The app has been unlocked.',
          );
        }
      }
    };

    const interval = setInterval(() => {
      void beat();
    }, 10000);
    const appStateSubscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') void beat();
    });
    void beat();
    return () => {
      cancelled = true;
      clearInterval(interval);
      appStateSubscription.remove();
    };
  }, [securityEnabled, exitToLanding]);

  // Track online status for the reconnect state machine.
  useEffect(() => {
    const unsubscribe = NetInfo.addEventListener((state) => {
      setIsOnline(state.isConnected ?? null);
    });
    void NetInfo.fetch().then((state) => {
      setIsOnline(state.isConnected ?? null);
    });
    return () => unsubscribe();
  }, []);

  const finalizeSubmission = useCallback(
    async (reason: SubmitReason) => {
      const finalReason =
        reason === 'manual'
          ? 'submitted'
          : reason === 'timeout'
            ? 'time_expired'
            : reason === 'violation_limit'
              ? 'policy_violation'
              : 'proctor_terminated';
      const payload = Object.fromEntries(
        Object.values(answers).map((answer) => [answer.questionId, answer.selectedAnswer]),
      );

      // 1. Freeze answering and mark submitting
      markSubmitting(true);

      // Persist the finalized record before releasing the exam lock or leaving this screen.
      try {
        const state = useExamStore.getState();
        const sid = sessionId ?? 'unknown';
        const stid = verifiedStudent?.id ?? 'unknown';
        const appCode = verifiedStudent?.studentId || verifiedStudent?.id || 'unknown';
        const currentAttemptId =
          state.attemptId || `att_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const idempotencyKey = `sub_${sid}_${appCode}_${currentAttemptId}`;

        const destination = (await PeerExamClient.isActive())
          ? 'proctor_peer'
          : (await OfflineStore.isOfflineMode())
            ? 'local_offline'
            : 'cloud';

        const finalizedRecord: FinalizedSubmission = {
          submissionId: `sub_${Date.now()}`,
          attemptId: currentAttemptId,
          idempotencyKey,
          sessionId: sid,
          studentId: stid,
          applicantCode: appCode,
          studentName: verifiedStudent?.fullName,
          answers: payload,
          choiceMaps: state.choiceMaps,
          finalReason,
          status: 'pending',
          destination,
          attemptCount: 0,
          maxAttempts: SUBMISSION_RETRY_CONFIG.maxAttempts,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };

        await ExamSubmissionStore.save(finalizedRecord);
        useExamStore.getState().markSubmitted(finalReason);
      } catch (error) {
        console.warn('[SUBMIT] Finalized submission could not be saved:', {
          errorName: error instanceof Error ? error.name : 'StorageError',
        });
        markSubmitting(false);
        if (reason === 'proctor_ended') {
          await releaseForExamEnd('proctor_end').catch((releaseError) => {
            console.error('[EXAM SECURITY] Could not release restrictions after proctor force-end:', {
              errorName: releaseError instanceof Error ? releaseError.name : 'SecurityError',
            });
          });
        }
        await persistLocalCheckpoint();
        throw new Error(
          'Unable to safely save your submission on this device. Your answers remain on this screen; retry before leaving.',
        );
      }

      // Flush any queued security violations (such as the Nth violation that triggered
      // auto-submit) before leaving this screen. If offline, they remain encrypted in
      // the local queue and submitting.tsx retries delivery once connection returns.
      if (reason !== 'violation_limit') {
        await Promise.race([
          SecurityRepository.flushPending().catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, 2500)),
        ]);
      }

      // Do NOT unpin or release kiosk mode here.
      // Calling stopLockTask on personal Android devices triggers OS-level Keyguard (device lock),
      // interrupting navigation to /submitting and aborting automatic LAN transmission.
      // Clear transfer restored notice flag on submission
      void appStorage.deleteItem('tcc.student.transferred_restored_notice_pending').catch(() => undefined);
      void appStorage.deleteItem('tcc.student.violation_resume_notice_pending').catch(() => undefined);
      router.replace('/(student)/submitting');
    },
    [answers, sessionId, verifiedStudent, markSubmitting, router, persistLocalCheckpoint],
  );
  const finalizeSubmissionRef = useRef(finalizeSubmission);
  finalizeSubmissionRef.current = finalizeSubmission;

  const submitController = useMemo(
    () =>
      createSubmitController({
        finalizeSubmission: (reason) => finalizeSubmissionRef.current(reason),
        onFailure: (error) => {
          Alert.alert(
            'Submission failed',
            userFacingError(
              error,
              'Unable to safely save your submission on this device. Your answers remain on this screen; retry before leaving.',
            ),
          );
        },
      }),
    [],
  );
  const requestSubmit = useCallback(
    (reason: SubmitReason, typedPhrase?: string) => {
      const result = submitController.requestSubmit(reason, typedPhrase);
      if (result.ok) {
        isEndingExamRef.current = true;
        setSubmitConfirmOpen(false);
        setNavigatorOpen(false);
        Keyboard.dismiss();
      }
      return result;
    },
    [submitController],
  );

  const leaveEndedExam = useCallback(() => {
    requestSubmit('proctor_ended');
  }, [requestSubmit]);

  const forceSubmitForViolationLimit = useCallback(() => {
    if (maxViolationSubmitStartedRef.current) return;
    maxViolationSubmitStartedRef.current = true;
    void (async () => {
      const limit = await SecurityRepository.getMaxViolations().catch(() => DEFAULT_MAX_VIOLATIONS);
      await Promise.allSettled([
        appStorage.setItem('tcc.student.max_violation_notice_limit', String(limit)),
        appStorage.setItem('tcc.student.max_violation_notice_pending', '1'),
      ]);
      requestSubmit('violation_limit');
    })();
  }, [requestSubmit]);

  useEffect(() => {
    if (!roomEnded || forceEndSubmissionStarted.current) return;
    forceEndSubmissionStarted.current = true;
    requestSubmit('proctor_ended');
  }, [roomEnded, requestSubmit]);

  const confirmSubmit = useCallback(
    (typedPhrase: string) => {
      requestSubmit('manual', typedPhrase);
    },
    [requestSubmit],
  );
  // Android Kiosk Pinning
  const { isKioskActive, requestLock } = useExamLock({
    enabled:
      securityEnabled &&
      !roomEnded &&
      !isLeavingExam &&
      !isEndingExamRef.current &&
      !isSubmitting &&
      remainingSeconds > 0,
  });

  const isIosUnguided = Platform.OS === 'ios' && guidedAccess !== 'enabled' && !isSubmitting;
  const paused =
    connectionInterrupted ||
    emergencySuspended ||
    isIosUnguided ||
    roomEnded ||
    isLeavingExam ||
    isEndingExamRef.current ||
    remainingSeconds <= 0 ||
    isReconciling;

  useEffect(() => {
    setPaused(paused);
  }, [paused, setPaused]);

  const examSecurity = useExamSecurity({
    enabled:
      securityEnabled &&
      !roomEnded &&
      !isLeavingExam &&
      !isEndingExamRef.current &&
      !isSubmitting &&
      remainingSeconds > 0,
    sessionId,
    studentId: verifiedStudent?.id ?? null,
    studentName: verifiedStudent?.fullName ?? null,
    isEndingExamRef,
    unpinnedWarningVisibleRef: unpinnedWarningOpenRef,
    lastViolationRecordedAtRef,
    onMaxViolations: forceSubmitForViolationLimit,
    onRequestSubmit: openSubmitConfirmation,
  });
  violationPulseHandlerRef.current = async (pulse, showNotice) => {
    if (!Number.isInteger(pulse.violationCount)) return;
    const result = await examSecurity.syncViolationCount(
      pulse.violationCount as number,
      pulse.violationLimit,
    );
    const isEnding = isEndingExamRef.current || exitStartedRef.current;
    if (!showNotice) {
      const next = applyHeartbeatViolationPulse(violationReconnectNoticeStateRef.current);
      violationReconnectNoticeStateRef.current = next.state;
      return;
    }

    const next = applyReconnectViolationPulse(violationReconnectNoticeStateRef.current, {
      violationCount: result.violationCount,
      maxViolations: result.maxViolations,
      isEndingExam: isEnding,
    });
    violationReconnectNoticeStateRef.current = next.state;
    if (next.shouldShow && next.message) {
      Alert.alert('Violation count', next.message);
    }
  };

  const isDisconnectedForViolationNotice = wifiLocked || reconnecting;
  useEffect(() => {
    if (isDisconnectedForViolationNotice) {
      wasDisconnectedForViolationNoticeRef.current = true;
      violationReconnectNoticeStateRef.current = markReconnectNoticeDisconnected();
      return;
    }

    if (!wasDisconnectedForViolationNoticeRef.current) return;
    wasDisconnectedForViolationNoticeRef.current = false;

    const next = applyReconnectViolationPulse(violationReconnectNoticeStateRef.current, {
      violationCount: examSecurity.violationCount,
      maxViolations: examSecurity.maxViolations,
      isEndingExam: isEndingExamRef.current || exitStartedRef.current,
    });
    violationReconnectNoticeStateRef.current = next.state;
    if (next.shouldShow && next.message) {
      Alert.alert('Violation count', next.message);
    }
  }, [
    examSecurity.maxViolations,
    examSecurity.violationCount,
    isDisconnectedForViolationNotice,
  ]);

  useEffect(() => {
    if (
      violationResumeNoticeCheckedRef.current ||
      !securityEnabled ||
      examSecurity.violationCount <= 0 ||
      isEndingExamRef.current ||
      exitStartedRef.current
    ) {
      return;
    }
    let active = true;
    void (async () => {
      const pending = await appStorage
        .getItem('tcc.student.violation_resume_notice_pending')
        .catch(() => null);
      if (!active || pending !== '1') return;
      violationResumeNoticeCheckedRef.current = true;
      await appStorage.deleteItem('tcc.student.violation_resume_notice_pending').catch(() => undefined);
      const next = applyReconnectViolationPulse(violationReconnectNoticeStateRef.current, {
        violationCount: examSecurity.violationCount,
        maxViolations: examSecurity.maxViolations,
        isEndingExam: isEndingExamRef.current || exitStartedRef.current,
      });
      violationReconnectNoticeStateRef.current = next.state;
      if (next.shouldShow && next.message) {
        Alert.alert('Violation count', next.message);
      }
    })();
    return () => {
      active = false;
    };
  }, [examSecurity.maxViolations, examSecurity.violationCount, securityEnabled]);

  const unpinnedMonitor = useUnpinnedViolationMonitor({
    enabled:
      Platform.OS === 'android' &&
      securityEnabled &&
      !roomEnded &&
      !isLeavingExam &&
      !isEndingExamRef.current &&
      !isSubmitting &&
      remainingSeconds > 0,
    pinConfirmed: isKioskActive,
    isEndingExamRef,
    warningOpenRef: unpinnedWarningOpenRef,
    lastViolationRecordedAtRef,
    violationCount: examSecurity.violationCount,
    maxViolations: examSecurity.maxViolations,
    recordViolation: examSecurity.recordViolation,
    onForceSubmit: forceSubmitForViolationLimit,
  });

  const handleReconnect = useCallback(
    async (code: string) => {
      const releaseReconnectLock = PeerExamClient.acquireReconnectLock();
      if (!releaseReconnectLock) return;
      setReconnectLoading(true);
      setReconnectError(null);
      setManualReconnectFailed(false);
      try {
        const result = await LobbyRepository.reconnectWithCode(code);
        if (!result.ok) {
          const message = result.message || 'Cannot reach the proctor';
          if (message === 'Removed by proctor' || message.toLowerCase().includes('declined')) {
            await exitToLanding(
              'proctor_removed',
              message.toLowerCase().includes('declined')
                ? 'The proctor declined your admission to this examination.'
                : 'The proctor removed you from this examination.',
            );
            return;
          }
          if (message === 'Session ended') {
            await exitToLanding(
              'session_ended',
              'This examination session has ended or is no longer available. The app has been unlocked.',
            );
            return;
          }
          setReconnectError(message);
          setManualReconnectFailed(true);
          return;
        }

        const pulse = await LobbyRepository.sendHeartbeat();
        await violationPulseHandlerRef.current?.(pulse, true);
        if (isEndingExamRef.current || exitStartedRef.current) return;
        if (
          pulse.isDeclined ||
          pulse.approvalStatus === 'declined' ||
          pulse.myStatus === 'declined' ||
          pulse.removed ||
          pulse.myStatus === 'terminated'
        ) {
          await exitToLanding(
            'proctor_removed',
            pulse.isDeclined || pulse.approvalStatus === 'declined' || pulse.myStatus === 'declined'
              ? 'The proctor declined your admission to this examination.'
              : 'The proctor removed you from this examination.',
          );
          return;
        }
        if (pulse.sessionNotFound) {
          await exitToLanding(
            'session_ended',
            'This examination session has ended or is no longer available. The app has been unlocked.',
          );
          return;
        }
        if (!pulse.ok) {
          const message = classifyPeerReconnectError(pulse.message || 'Cannot reach the proctor');
          setReconnectError(
            message === 'Cannot reach the proctor'
              ? "Cannot connect to the proctor's device. Check your local Wi-Fi connection and retry."
              : message,
          );
          setManualReconnectFailed(true);
          return;
        }

        if (!(await restoreKioskForRecovery())) {
          setManualReconnectFailed(true);
          return;
        }
        const unlocked = await unlockAfterReconnect(true);
        if (!unlocked) {
          setReconnectError('Cannot reach the proctor. Check the exam Wi-Fi and try again.');
          setManualReconnectFailed(true);
          return;
        }
        setReconnectError(null);
        setRecoveryReleaseAuthorized(false);
        setKioskRecoveryPending(false);
        setKioskReleaseError(null);
        setReconnectSuccess(true);
      } catch (error) {
        const rawMessage = error instanceof Error ? error.message : '';
        const peerMessage = classifyPeerReconnectError(rawMessage);
        setReconnectError(
          peerMessage === 'Cannot reach the proctor'
            ? "Cannot connect to the proctor's device. Check your local Wi-Fi connection and retry."
            : userFacingError(error, 'Unable to reconnect to the proctor. Check your local Wi-Fi and retry.'),
        );
        setManualReconnectFailed(true);
      } finally {
        if (!exitStartedRef.current) setReconnectLoading(false);
        releaseReconnectLock();
      }
    },
    [exitToLanding, restoreKioskForRecovery, unlockAfterReconnect],
  );

  const handleProctorNetworkRetry = useCallback(() => {
    setReconnectError(null);
    setManualReconnectFailed(false);
    retryNow();
  }, [retryNow]);
  const handleScanQrInstead = useCallback(() => {
    router.push({ pathname: '/(student)/scan', params: { mode: 'reconnect' } } as any);
  }, [router]);
  useEffect(() => {
    navigation.setOptions({
      gestureEnabled: false,
      fullScreenGestureEnabled: false,
      headerShown: false,
    });

    const unsubscribe = navigation.addListener('beforeRemove', (event) => {
      const actionType = event.data.action.type;
      if (actionType === 'REPLACE' || actionType === 'RESET') return;
      event.preventDefault();
    });

    return unsubscribe;
  }, [navigation]);

  useEffect(() => {
    return navigation.addListener('focus', () => {
      setReconnectScannerOpen(false);
    });
  }, [navigation]);

  useEffect(() => {
    if (remainingSeconds > 10) {
      lowTimeWarnedRef.current = false;
      return;
    }
    if (remainingSeconds <= 10 && remainingSeconds > 0 && !lowTimeWarnedRef.current) {
      lowTimeWarnedRef.current = true;
      playExamTimeWarning();
    }
  }, [remainingSeconds]);

  useEffect(() => {
    if (autoSubmittedRef.current) return;
    if (roomEnded) {
      autoSubmittedRef.current = true;
      requestSubmit('proctor_ended');
      return;
    }
    // If the proctor is unreachable when time expires, keep the reconnect
    // screen available (including its offline Exit exam action). Once the
    // connection returns this effect submits the saved answers as usual.
    if (questions.length > 0 && remainingSeconds <= 0 && !connectionInterrupted) {
      autoSubmittedRef.current = true;
      requestSubmit('timeout');
    }
  }, [remainingSeconds, questions.length, roomEnded, connectionInterrupted, requestSubmit]);

  // Answer selection & instant local persistence
  const handleSelectChoice = useCallback(
    (questionId: string, choice: ChoiceKey, index: number) => {
      if (paused) return;
      selectAnswer(questionId, choice);
      setCurrentIndex(index);
      if (verifiedStudent?.id) {
        void LobbyRepository.touchActivity(verifiedStudent.id);
        void persistLocalCheckpoint();
      }
    },
    [paused, selectAnswer, setCurrentIndex, verifiedStudent?.id, persistLocalCheckpoint],
  );

  const handleToggleFlag = useCallback(
    (questionId: string) => {
      toggleFlag(questionId);
      if (verifiedStudent?.id) {
        void persistLocalCheckpoint();
      }
    },
    [toggleFlag, verifiedStudent?.id, persistLocalCheckpoint],
  );

  const handleJumpToQuestion = useCallback(
    (questionNumber: number) => {
      const index = resolveClampedJumpIndex(questionNumber, questions.length);
      if (index === null) return;
      if (__DEV__) {
        console.info('[ExamScreen] jump callback received', {
          questionNumber,
          resolvedIndex: index,
          questionId: questions[index]?.id,
          displayedQuestionNumber: questions[index]?.number ?? index + 1,
          navMode,
        });
      }
      setCurrentIndex(index);
      safeScrollToIndex(flatListRef.current, index, questions.length, false);
    },
    [navMode, questions.length, setCurrentIndex],
  );

  const handleSelectCategory = useCallback(
    (catKey: string | null) => {
      setSelectedCategoryFilter(catKey);
      if (catKey) {
        const targetIdx = questions.findIndex((q) => categoryKeyOf(q) === catKey);
        if (targetIdx >= 0) {
          handleJumpToQuestion(targetIdx + 1);
        }
      }
    },
    [questions, handleJumpToQuestion],
  );

  const keyExtractor = useCallback((item: Question) => item.id, []);

  useEffect(() => {
    if (navMode !== 'scroll') return;
    const timer = setTimeout(() => {
      const index = useExamStore.getState().currentIndex;
      if (index > 0) {
        safeScrollToIndex(flatListRef.current, index, questions.length, false);
      }
    }, 0);
    return () => clearTimeout(timer);
  }, [navMode, questions.length]);

  const renderQuestionItem = useCallback(
    ({ item, index }: { item: Question; index: number }) => {
      return (
        <ExamQuestionItem
          question={item}
          index={index}
          totalQuestions={total}
          disabled={paused}
          onSelectChoice={handleSelectChoice}
          onToggleFlag={handleToggleFlag}
        />
      );
    },
    [total, handleSelectChoice, handleToggleFlag, paused],
  );

  const onViewableItemsChanged = useRef(
    ({ viewableItems }: { viewableItems: ViewToken[] }) => {
      const firstVisible = viewableItems.find((item) => item.isViewable && item.index !== null);
      if (typeof firstVisible?.index === 'number') {
        useExamStore.getState().setCurrentIndex(firstVisible.index);
      }
    },
  ).current;
  const viewabilityConfig = useRef({ itemVisiblePercentThreshold: 20 }).current;

  const openNavigator = useCallback(() => {
    setSubmitConfirmOpen(false);
    setNavigatorOpen(true);
  }, []);

  const handleRenderError = useCallback(() => {
    void persistLocalCheckpoint();
  }, [persistLocalCheckpoint]);

  const reconnectModal = reconnectState !== null && !reconnectScannerOpen ? (
    <Modal
      visible
      transparent={false}
      animationType="fade"
      presentationStyle="fullScreen"
      onRequestClose={() => undefined}
      hardwareAccelerated
    >
      <ReconnectingOverlay
        visible
        variant={reconnectVariant}
        state={reconnectState}
        loading={reconnectLoading || reconnecting}
        waitingForProctor={recoveryPending && !reconnecting && !reconnectLoading}
        showQrFallback={showQrFallback && recoveryPending}
        changingWifi={changingWifi}
        error={reconnectError}
        actionError={kioskReleaseError}
        wifiNetworkName={wifiNetworkName}
        lastSavedAt={autoSavedAt}
        reconnectCountdownSeconds={reconnectCountdown}
        onTryReconnect={handleProctorNetworkRetry}
        onScanQrInstead={handleScanQrInstead}
        onChangeWifi={handleChangeWifiNetwork}
        onContinueExam={handleContinueAfterProctorReconnect}
        onContactProctor={leaveEndedExam}
        onErrorAction={handleProctorNetworkRetry}
      />
    </Modal>
  ) : null;

  if (!questions.length) {
    return (
      <ErrorBoundary
        fallbackTitle="Something went wrong."
        fallbackMessage="Tap to return to your exam"
        fallbackActionLabel="Tap to return to your exam"
        onError={handleRenderError}
        onReset={handleRenderError}
      >
        <View style={[styles.screen, { backgroundColor: theme.bg, alignItems: 'center', justifyContent: 'center', padding: 24 }]}>
          <ActivityIndicator size="large" color={theme.accent} />
          <Text style={{ color: theme.text, fontSize: 17, fontWeight: '700', marginTop: 16, textAlign: 'center' }}>
            Preparing examination…
          </Text>
          <Text style={{ color: theme.textSecondary, fontSize: 13, lineHeight: 19, marginTop: 8, textAlign: 'center' }}>
            Your session is still active. The examination interface is loading from the verified offline pack.
          </Text>
        </View>
        {reconnectModal}
      </ErrorBoundary>
    );
  }

  return (
    <ErrorBoundary
      fallbackTitle="Something went wrong."
      fallbackMessage="Tap to return to your exam"
      fallbackActionLabel="Tap to return to your exam"
      onError={handleRenderError}
      onReset={handleRenderError}
    >
    <View style={[styles.screen, { backgroundColor: theme.bg }]}>
      <StatusBar hidden={true} />

      {SHOW_BUILD_STAMP ? (
        <Text style={[styles.buildStamp, { color: theme.textMuted }]}>build 2026-09-28-A</Text>
      ) : null}

      {/* iOS Privacy Blackout Shield */}
      {Platform.OS === 'ios' && isInactiveOrBackground && reconnectState === null ? (
        <View
          style={[
            styles.iosPrivacyBlackoutShield,
            { backgroundColor: `${isDark ? theme.bg : theme.text}F2` },
          ]}
          pointerEvents="auto"
        >
          <ShieldAlert size={64} color={theme.timer.red.text} strokeWidth={2.2} />
          <Text style={[styles.iosPrivacyShieldTitle, { color: theme.timer.red.text }]}>EXAMINATION PRIVACY SHIELD</Text>
          <Text style={[styles.iosPrivacyShieldSubtitle, { color: theme.onAccent }]}>
            Leaving the examination screen or accessing system drawers is strictly prohibited.
          </Text>
          <Text style={[styles.iosPrivacyShieldInstruction, { color: theme.onAccent }]}>
            Return to the app immediately and maintain Guided Access.
          </Text>
        </View>
      ) : null}

      {/* Android Mandatory App Pinning Shield */}
      {Platform.OS === 'android' && !isKioskActive && !connectionInterrupted && !roomEnded && !isLeavingExam && !isSubmitting && remainingSeconds > 0 ? (
        <View
          style={[
            styles.pinRequiredBlockingShield,
            { backgroundColor: `${isDark ? theme.bg : theme.text}F2` },
          ]}
          pointerEvents="auto"
        >
          <View style={[styles.pinRequiredCard, { backgroundColor: theme.surface, borderColor: theme.border }]}>
            <View style={[styles.pinRequiredIconWrap, { backgroundColor: theme.accentSoft }]}>
              <ShieldAlert size={48} color={theme.accent} strokeWidth={2.2} />
            </View>
            <Text style={[styles.pinRequiredTitle, { color: theme.text }]}>App Pinning Required</Text>
            <Text style={[styles.pinRequiredSubtitle, { color: theme.textSecondary }]}>
              You must approve App Pinning to continue answering the examination.
            </Text>
            <Text style={[styles.pinRequiredInstruction, { color: theme.textMuted }]}>
              If you tap &quot;No thanks&quot;, you cannot continue the examination. Please tap &quot;Got it&quot; on the system prompt to proceed.
            </Text>
            <Pressable
              style={[styles.pinRequiredBtn, { backgroundColor: theme.accent, borderColor: theme.accent }]}
              onPress={() => void requestLock()}
              accessibilityRole="button"
              accessibilityLabel="Pin Screen & Continue"
            >
              <Text style={[styles.pinRequiredBtnText, { color: theme.onAccent }]}>Pin Screen &amp; Continue</Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {/* 1. Exam Header (Title, Light/Dark Switch, TimerCard, CategoryDropdown, A-/A+) */}
      <View style={{ paddingTop: Math.max(insets.top, 8) }}>
        <ExamHeader
          remainingSeconds={remainingSeconds}
          totalDurationSeconds={totalDurationSeconds}
          violationCount={examSecurity.violationCount}
          maxViolations={examSecurity.maxViolations}
          categories={categoriesList}
          selectedCategory={
            selectedCategoryFilter === undefined
              ? activeQuestion
                ? categoryKeyOf(activeQuestion)
                : null
              : selectedCategoryFilter
          }
          onSelectCategory={handleSelectCategory}
          disabled={paused}
        />
      </View>

      {/* Time Verification Alert Banner */}
      {isReconciling ? (
        <View
          style={{
            marginHorizontal: 16,
            marginTop: 8,
            marginBottom: 4,
            padding: 12,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.accent,
            backgroundColor: theme.accentSoft,
          }}
        >
          <Text style={{ color: theme.accent, fontWeight: '700', fontSize: 13, marginBottom: 2 }}>
            Time Verification Required
          </Text>
          <Text style={{ color: theme.textSecondary, fontSize: 12, lineHeight: 16 }}>
            A system clock change was detected. Your examination answers are safely preserved. Please stay connected to the exam Wi‑Fi to synchronize time with the proctor.
          </Text>
        </View>
      ) : null}

      {networkBanner || reconnectSuccess ? (
        <View
          accessibilityRole="alert"
          style={{
            marginHorizontal: 16,
            marginTop: 8,
            marginBottom: 4,
            padding: 12,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.accent,
            backgroundColor: theme.accentSoft,
          }}
        >
          <Text style={{ color: theme.accent, fontWeight: '700', fontSize: 13 }}>
            {reconnectSuccess ? 'Connected Successfully' : networkBanner}
          </Text>
        </View>
      ) : null}

      {emergencySuspended ? (
        <View
          accessibilityRole="alert"
          style={{
            marginHorizontal: 16,
            marginTop: 8,
            marginBottom: 4,
            padding: 12,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.accent,
            backgroundColor: theme.accentSoft,
          }}
        >
          <Text style={{ color: theme.text, fontWeight: '700', fontSize: 13, marginBottom: 3 }}>
            Emergency suspension
          </Text>
          <Text style={{ color: theme.textSecondary, fontSize: 12, lineHeight: 17 }}>
            {emergencyReason || 'The proctor has temporarily paused this examination. Your saved answers are preserved.'}
          </Text>
        </View>
      ) : null}

      {checkpointError ? (
        <View
          accessibilityRole={checkpointError ? 'alert' : undefined}
          style={{
            marginHorizontal: 16,
            marginTop: 8,
            marginBottom: 4,
            padding: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: checkpointError ? theme.accent : theme.border,
            backgroundColor: checkpointError ? theme.accentSoft : theme.surface,
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
          }}
        >
          <Text style={{ flex: 1, color: checkpointError ? theme.text : theme.textSecondary, fontSize: 12, lineHeight: 17 }}>
            {checkpointError}
          </Text>
          {checkpointError ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                if (checkpointRecoveryBlocked.current) {
                  restoredRef.current = false;
                  setCheckpointLoadRetry((attempt) => attempt + 1);
                } else {
                  void persistLocalCheckpoint();
                }
              }}
              style={{ paddingHorizontal: 10, paddingVertical: 6 }}
            >
              <Text style={{ color: theme.accent, fontSize: 12, fontWeight: '700' }}>
                {checkpointRecoveryBlocked.current ? 'Retry load' : 'Retry save'}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {/* 2. Info Row: "X of 100 answered" on left, "Scroll | One by one" on right */}
      <Row style={styles.infoRow}>
        <Text
          numberOfLines={1}
          ellipsizeMode="tail"
          style={[styles.infoAnsweredText, { color: theme.textSecondary }]}
        >
          <Text style={[styles.infoAnsweredBold, { color: theme.text }]}>{answered}</Text>
          {` of ${total} answered`}
        </Text>

        <ExamViewToggle
          mode={navMode}
          onToggle={() => handleSetNavMode(navMode === 'scroll' ? 'one_at_a_time' : 'scroll')}
          testID="live-tutorial-view-mode"
          tutorialRef={liveViewModeTutorial.ref}
          onTutorialPress={liveViewModeTutorial.active ? handleTutorialViewModePress : undefined}
          disabled={paused}
        />
      </Row>

      {/* 3. Question Area: one persistent workspace shared with practice mode */}
      <ExamQuestionWorkspace
        ref={flatListRef}
        questions={questions}
        currentIndex={safeIndex}
        navMode={navMode}
        disabled={paused}
        nextTutorialRef={liveNextTutorial.ref}
        onNextTutorialPress={liveNextTutorial.run}
        onCurrentIndexChange={setCurrentIndex}
        onVisibleIndexChange={(index) => useExamStore.getState().setCurrentIndex(index)}
        renderQuestion={(question, index) => (
          <ExamQuestionItem
            question={question}
            index={index}
            totalQuestions={total}
            disabled={paused}
            onSelectChoice={handleSelectChoice}
            onToggleFlag={handleToggleFlag}
          />
        )}
      />

      {/* 4. Fixed Bottom Bar (Progress Bar + Questions / Submit actions) */}
      <BottomBar
        answeredCount={answered}
        totalQuestions={total}
        flaggedCount={flaggedCount}
        onOpenQuestions={openNavigator}
        onSubmit={openSubmitConfirmation}
        questionsTutorialRef={liveQuestionsTutorial.ref}
        onQuestionsTutorialPress={liveQuestionsTutorial.run}
        submitTutorialRef={liveSubmitTutorial.ref}
        onSubmitTutorialPress={liveSubmitTutorial.run}
        disabled={paused}
      />

      {/* Question Navigator Sheet ("Jump to question") */}
      <QuestionNavigatorSheet
        visible={navigatorOpen && reconnectState === null}
        onClose={closeNavigator}
        questions={questions}
        answers={answers}
        flags={flags}
        currentIndex={safeIndex}
        onJumpToQuestion={(questionNumber) => liveQuestionNumberTutorial.run(() => handleJumpToQuestion(questionNumber))}
        tutorialQuestionNumber={tutorialQuestionNumber}
        tutorialQuestionRef={liveQuestionNumberTutorial.ref}
        tutorialOverlay={<ApplicantTutorialModalHost />}
        tutorialOnScroll={liveQuestionNumberTutorial.remeasure}
      />

      {/* Unified Reconnecting Overlay — full-screen Modal so it covers the exam behind it */}
      {reconnectModal}

      <ExamSecurityOverlay
        visible={
          examSecurity.warningVisible &&
          examSecurity.violationCount < examSecurity.maxViolations &&
          !isSubmitting &&
          !isEndingExamRef.current
        }
        violationCount={examSecurity.violationCount}
        maxViolations={examSecurity.maxViolations}
        message={examSecurity.warningMessage}
        onContinue={examSecurity.acknowledgeWarning}
        onSubmit={examSecurity.requestSubmitFromWarning}
      />

      <UnpinnedViolationOverlay
        visible={
          unpinnedMonitor.warningOpen &&
          unpinnedMonitor.warningCount < unpinnedMonitor.warningMax &&
          reconnectState === null &&
          !roomEnded &&
          !isLeavingExam &&
          !isSubmitting
        }
        current={unpinnedMonitor.warningCount}
        max={unpinnedMonitor.warningMax}
        message={unpinnedMonitor.violationMessage}
        error={unpinnedMonitor.pinError}
        isRepinning={unpinnedMonitor.isRepinning}
        onReturn={() => void unpinnedMonitor.returnToExam()}
      />

      {/* Submit confirmation must be last so it covers the footer and exam overlays. */}
      <SubmitExamSheet
        visible={submitConfirmOpen && reconnectState === null && !roomEnded}
        totalQuestions={total}
        answeredCount={answered}
        markedNotSureCount={flaggedCount}
        onKeepAnswering={closeSubmitConfirmation}
        onConfirmSubmit={confirmSubmit}
        isSubmitting={isSubmitting}
      />
    </View>
    </ErrorBoundary>
  );
}

export default function ExamScreen() {
  return (
    <ThemeProvider>
      <ExamScreenInner />
    </ThemeProvider>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  buildStamp: {
    position: 'absolute',
    top: 4,
    right: 8,
    zIndex: 1000000,
    fontSize: 9,
    opacity: 0.7,
  },
  infoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 10,
  },
  infoAnsweredText: {
    fontSize: 13,
    flexShrink: 1,
    minWidth: 0,
  },
  infoAnsweredBold: {
    fontWeight: '600',
  },
  modeSwitch: {
    height: 32,
    flexShrink: 0,
    borderRadius: 10,
    borderWidth: 1,
    padding: 2,
    flexDirection: 'row',
  },
  modeSegment: {
    paddingHorizontal: 10,
    borderRadius: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    height: '100%',
  },
  modeSegmentText: {
    fontSize: 12,
    flexShrink: 1,
  },
  questionArea: {
    flex: 1,
  },
  scrollListContent: {
    paddingHorizontal: 16,
    paddingTop: 2,
    paddingBottom: 16,
  },
  oneByOneScroll: {
    flex: 1,
  },
  oneByOneContent: {
    paddingHorizontal: 16,
    paddingTop: 2,
    paddingBottom: 16,
  },
  oneByOneNavControls: {
    justifyContent: 'space-between',
    marginTop: 12,
  },
  oneByOneNavBtn: {
    height: 44,
    borderRadius: 12,
    borderWidth: 1,
    minWidth: 110,
    flexShrink: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: 14,
  },
  oneByOneNavBtnText: {
    fontSize: 14,
    fontWeight: '500',
    flexShrink: 1,
  },
  oneByOneCenterIndex: {
    fontSize: 13,
    fontWeight: '500',
    flexShrink: 1,
    textAlign: 'center',
  },
  iosPrivacyBlackoutShield: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 999999,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 32,
  },
  iosPrivacyShieldTitle: {
    fontSize: 20,
    fontWeight: '800',
    marginTop: 18,
    marginBottom: 8,
    textAlign: 'center',
    letterSpacing: 0.5,
  },
  iosPrivacyShieldSubtitle: {
    fontSize: 15,
    fontWeight: '600',
    textAlign: 'center',
    marginBottom: 12,
    lineHeight: 22,
  },
  iosPrivacyShieldInstruction: {
    fontSize: 13,
    textAlign: 'center',
    lineHeight: 18,
  },
  pinRequiredBlockingShield: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 99999,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  pinRequiredCard: {
    width: '100%',
    maxWidth: 380,
    borderRadius: 16,
    borderWidth: 1,
    padding: 24,
    alignItems: 'center',
  },
  pinRequiredIconWrap: {
    width: 64,
    height: 64,
    borderRadius: 32,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 16,
  },
  pinRequiredTitle: {
    fontSize: 20,
    fontWeight: '700',
    marginBottom: 8,
    textAlign: 'center',
  },
  pinRequiredSubtitle: {
    fontSize: 14,
    fontWeight: '600',
    textAlign: 'center',
    marginBottom: 12,
    lineHeight: 20,
  },
  pinRequiredInstruction: {
    fontSize: 13,
    textAlign: 'center',
    lineHeight: 18,
    marginBottom: 20,
  },
  pinRequiredBtn: {
    width: '100%',
    height: 44,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pinRequiredBtnText: {
    fontSize: 15,
    fontWeight: '600',
  },
});
