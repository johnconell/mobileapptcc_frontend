import React from 'react';
import { AppState } from 'react-native';
import { useRouter } from 'expo-router';
import { clearApplicantExamMaterial } from '@/features/applicants/services/applicantExamCleanup';
import { useStudentStore } from '@/features/applicants/stores/studentStore';
import { useExamStore } from '@/features/examinations/stores/examStore';
import { useLobbyStore } from '@/features/lobby/stores/lobbyStore';
import { ExamSubmissionStore } from '@/features/examinations/services/examSubmissionStore';
import { ExamSubmissionCoordinator } from '@/features/examinations/services/examSubmissionCoordinator';
import { SecurityRepository } from '@/features/examinations/repositories/SecurityRepository';
import { LobbyRepository } from '@/features/lobby/repositories/LobbyRepository';
import * as Network from 'expo-network';
import { releaseForExamEnd } from '@/features/examinations/services/examSessionRestrictions';
import { ExamineeDoneScreen } from '@/features/examinations/components/ExamineeDoneScreen';

export default function CompletedScreen() {
  const router = useRouter();
  const resetExam = useExamStore((s) => s.reset);
  const terminationReason = useExamStore((s) => s.terminationReason);
  const resetStudent = useStudentStore((s) => s.reset);
  const verifiedStudent = useStudentStore((s) => s.verifiedStudent);

  React.useEffect(() => {
    if (terminationReason !== 'policy_violation') return;
    let active = true;
    let inFlight = false;
    const retryQueuedWork = async () => {
      if (!active || inFlight) return;
      inFlight = true;
      try {
        await Promise.allSettled([
          SecurityRepository.flushPending(),
          ExamSubmissionCoordinator.deliver(),
        ]);
        await LobbyRepository.sendHeartbeat().catch(() => undefined);
      } finally {
        inFlight = false;
      }
    };
    void retryQueuedWork();
    const interval = setInterval(() => void retryQueuedWork(), 15_000);
    const appState = AppState.addEventListener('change', (state) => {
      if (state === 'active') void retryQueuedWork();
    });
    const network = Network.addNetworkStateListener((state) => {
      if (state.isConnected) void retryQueuedWork();
    });
    return () => {
      active = false;
      clearInterval(interval);
      appState.remove();
      network.remove();
      ExamSubmissionCoordinator.cancelScheduledRetry();
    };
  }, [terminationReason]);

  const terminated =
    terminationReason === 'policy_violation' || terminationReason === 'proctor_terminated';
  const violationLimitReached = terminationReason === 'policy_violation';
  const timeExpired = terminationReason === 'time_expired';
  const gmailHint =
    verifiedStudent?.email?.includes('@')
      ? verifiedStudent.email
      : 'inyong Gmail';

  const [isReturningHome, setIsReturningHome] = React.useState(false);
  const goHomeInFlightRef = React.useRef(false);
  const isMountedRef = React.useRef(true);

  React.useEffect(() => {
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const goHome = React.useCallback(() => {
    if (goHomeInFlightRef.current) return;
    goHomeInFlightRef.current = true;
    setIsReturningHome(true);
    void (async () => {
      try {
        await clearApplicantExamMaterial().catch(() => undefined);
        const submission = await ExamSubmissionStore.load().catch((error) => {
          console.warn('[SUBMISSION] Could not inspect the completed receipt before cleanup:', {
            errorName: error instanceof Error ? error.name : 'StorageError',
          });
          return null;
        });
        if (submission?.status === 'confirmed') {
          await ExamSubmissionStore.clear().catch((error) => {
            console.warn('[SUBMISSION] Confirmed receipt could not be cleared after acknowledgement:', {
              errorName: error instanceof Error ? error.name : 'StorageError',
            });
          });
        }
        resetExam();
        resetStudent();
        useLobbyStore.getState().reset();
        router.replace('/');
      } finally {
        await releaseForExamEnd('startup_cleanup').catch(() => undefined);
        goHomeInFlightRef.current = false;
        if (isMountedRef.current) {
          setIsReturningHome(false);
        }
      }
    })();
  }, [resetExam, resetStudent, router]);

  const title = violationLimitReached
    ? 'Your Examination Was Submitted'
    : terminated
    ? terminationReason === 'proctor_terminated'
      ? 'Your Examination Was Ended by the Proctor'
      : 'Your Examination Was Terminated'
    : timeExpired
      ? 'Time Is Up — Examination Submitted'
      : 'Exam Submitted';

  const subtitle = violationLimitReached
    ? 'Your examination was submitted because you reached the maximum number of violations.'
    : terminated
    ? null
    : timeExpired
      ? 'Your answers were saved and submitted when the timer reached zero.'
      : 'Your answers were saved and verified.';

  const noticeParagraphs = terminated
    ? [
        violationLimitReached
          ? 'Your examination was submitted because you reached the maximum number of violations. Your answers were saved for review.'
          : 'The proctor ended your examination session. Your answers on this phone were saved for review.',
        'Pakibasa nang mabuti: tapos na ang inyong pagsusulit sa device na ito. Hindi na kayo makakabalik sa exam.',
      ]
    : undefined;

  const gmailBody = `Maghihintay lang kayo sa result sa inyong Gmail${
    verifiedStudent?.email?.includes('@') ? ` (${gmailHint})` : ''
  }. Please wait for the official examination result in your Gmail.`;

  return (
    <ExamineeDoneScreen
      variant={terminated ? 'violation' : 'success'}
      title={title}
      subtitle={subtitle}
      buttonLabel={terminated ? 'I Understand — Go to Home Page' : 'Go to Home Page'}
      buttonAccessibilityLabel={
        terminated ? 'I Understand and Go to Home Page' : 'Go to Home Page'
      }
      onPressButton={goHome}
      disabled={isReturningHome}
      loading={isReturningHome}
      noticeTitle={terminated ? 'Important notice' : undefined}
      noticeParagraphs={noticeParagraphs}
      gmailTitle="Hintayin ang resulta sa Gmail"
      gmailBody={gmailBody}
    />
  );
}
