import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import {
  AppState,
  Text,
  View,
  StyleSheet,
  Pressable,
  ActivityIndicator,
  Modal,
  ScrollView,
  SafeAreaView,
} from 'react-native';
import { useRouter } from 'expo-router';
import {
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  ShieldCheck,
  FileText,
  X,
} from 'lucide-react-native';
import { ExamProcessChrome } from '@/features/examinations/components/ExamProcessChrome';
import {
  ExamSubmissionCoordinator,
  generateSubmissionDigest,
} from '@/features/examinations/services/examSubmissionCoordinator';
import {
  ExamSubmissionStore,
  type FinalizedSubmission,
} from '@/features/examinations/services/examSubmissionStore';
import { useExamStore } from '@/features/examinations/stores/examStore';
import { useStudentStore } from '@/features/applicants/stores/studentStore';
import { useLobbyStore } from '@/features/lobby/stores/lobbyStore';
import { LobbyRepository } from '@/features/lobby/repositories/LobbyRepository';
import { releaseForExamEnd } from '@/features/examinations/services/examSessionRestrictions';
import { clearApplicantExamMaterial } from '@/features/applicants/services/applicantExamCleanup';
import { SecurityRepository } from '@/features/examinations/repositories/SecurityRepository';
import { useAppTheme } from '@/shared/hooks/useAppTheme';
import { userFacingError } from '@/shared/utils/userFacingError';
import { appStorage } from '@/shared/services/storage';
import { DEFAULT_MAX_VIOLATIONS, clampViolationLimit } from '@/shared/utils/violationLimit';

export default function SubmittingScreen() {
  const router = useRouter();
  const { colors: themeColors, isDark } = useAppTheme();

  const [submission, setSubmission] = useState<FinalizedSubmission | null>(null);
  const [isDelivering, setIsDelivering] = useState(false);
  const [operationError, setOperationError] = useState<string | null>(null);
  const [retryLoad, setRetryLoad] = useState(0);
  const [countdownSeconds, setCountdownSeconds] = useState<number | null>(null);
  const [showProofModal, setShowProofModal] = useState(false);
  const [maxViolationNoticePending, setMaxViolationNoticePending] = useState(false);
  const [maxViolationLimit, setMaxViolationLimit] = useState(DEFAULT_MAX_VIOLATIONS);
  const [noticeStateReady, setNoticeStateReady] = useState(false);
  const confirmedEndHandledRef = useRef(false);

  useEffect(() => {
    let active = true;
    void (async () => {
      const [pending, storedLimit, configuredLimit, savedSubmission] = await Promise.all([
        appStorage.getItem('tcc.student.max_violation_notice_pending').catch(() => null),
        appStorage.getItem('tcc.student.max_violation_notice_limit').catch(() => null),
        SecurityRepository.getMaxViolations().catch(() => DEFAULT_MAX_VIOLATIONS),
        ExamSubmissionStore.load().catch(() => null),
      ]);
      if (!active) return;
      const shouldShowNotice = pending === '1' || savedSubmission?.finalReason === 'policy_violation';
      setMaxViolationNoticePending(shouldShowNotice);
      if (shouldShowNotice && pending !== '1') {
        await appStorage.setItem('tcc.student.max_violation_notice_pending', '1').catch(() => undefined);
      }
      setMaxViolationLimit(clampViolationLimit(storedLimit ?? configuredLimit));
      setNoticeStateReady(true);
    })();
    return () => { active = false; };
  }, []);

  // 1. Subscribe to submission coordinator updates
  useEffect(() => {
    let active = true;
    const unsubscribe = ExamSubmissionCoordinator.subscribe((updated) => {
      if (active) {
        setSubmission(updated);
      }
    });

    return () => {
      active = false;
      unsubscribe();
      ExamSubmissionCoordinator.cancelScheduledRetry();
    };
  }, []);

  // 2. Trigger initial delivery if submission is pending or retrying
  useEffect(() => {
    let active = true;
    void (async () => {
      setOperationError(null);
      let current: FinalizedSubmission | null;
      try {
        current = await ExamSubmissionCoordinator.getActiveSubmission();
      } catch (error) {
        console.warn('[SUBMISSION] Could not recover the saved submission:', {
          errorName: error instanceof Error ? error.name : 'StorageError',
        });
        if (active) {
          setOperationError(
            'Unable to read the saved submission on this device. Your answers have not been deleted. Retry loading the saved submission.',
          );
        }
        return;
      }
      if (!current) {
        // If no submission is stored, check if already completed in store
        const store = useExamStore.getState();
        if (store.submittedAt) {
          router.replace('/(student)/completed');
        }
        if (active && !store.submittedAt) {
          setOperationError('The saved submission could not be found on this device. Keep the app open and ask your proctor for help.');
        }
        return;
      }
      if (active) setSubmission(current);
      if (current.status !== 'confirmed' && current.destination === 'proctor_peer') {
        try {
          const pulse = await LobbyRepository.sendHeartbeat();
          if (pulse.submissionConfirmed && pulse.submittedAt) {
            await ExamSubmissionCoordinator.confirmFromPeerAcknowledgement(pulse.submittedAt);
            return;
          }
        } catch (error) {
          console.warn('[SUBMISSION] Could not check for a proctor result acknowledgement:', {
            errorName: error instanceof Error ? error.name : 'NetworkError',
          });
        }
      }
      if (current.status !== 'confirmed') {
        setIsDelivering(true);
        try {
          await ExamSubmissionCoordinator.deliver();
        } catch (error) {
          const isTransferred =
            (error as any)?.code === 'DEVICE_TRANSFERRED' ||
            (error as any)?.error_code === 'DEVICE_TRANSFERRED' ||
            (error instanceof Error && error.message.includes('moved to another device'));
          if (isTransferred) {
            active = false;
            ExamSubmissionCoordinator.cancelScheduledRetry();
            await releaseForExamEnd('kick').catch(() => undefined);
            await ExamSubmissionStore.clear().catch(() => undefined);
            await clearApplicantExamMaterial().catch(() => undefined);
            useExamStore.getState().reset();
            useStudentStore.getState().reset();
            useLobbyStore.getState().reset();
            router.replace({ pathname: '/', params: { examExitNotice: 'This examination was moved to another device.' } } as any);
            return;
          }
          if (active) {
            setOperationError(
              userFacingError(
                error,
                'Unable to deliver the saved submission. Your answers remain on this device; retry or ask your proctor for help.',
              ),
            );
          }
        } finally {
          if (active) setIsDelivering(false);
        }
      }
    })();
    return () => {
      active = false;
    };
  }, [router, retryLoad]);

  // 3. Countdown timer for retrying state
  useEffect(() => {
    if (submission?.status !== 'retrying' || !submission.nextRetryAt) {
      setCountdownSeconds(null);
      return;
    }

    const updateCountdown = () => {
      const diffMs = (submission.nextRetryAt ?? 0) - Date.now();
      const seconds = Math.max(0, Math.ceil(diffMs / 1000));
      setCountdownSeconds(seconds);
    };

    updateCountdown();
    const interval = setInterval(updateCountdown, 1000);
    return () => clearInterval(interval);
  }, [submission?.status, submission?.nextRetryAt]);

  // 4. Heartbeat keeping connection open
  useEffect(() => {
    let active = true;
    let inFlight = false;
    const heartbeat = async () => {
      if (!active || inFlight) return;
      inFlight = true;
      try {
        const pulse = await LobbyRepository.sendHeartbeat();
        if (pulse.transferred || pulse.myStatus === 'transferred') {
          active = false;
          ExamSubmissionCoordinator.cancelScheduledRetry();
          await releaseForExamEnd('kick').catch(() => undefined);
          await ExamSubmissionStore.clear().catch(() => undefined);
          await clearApplicantExamMaterial().catch(() => undefined);
          useExamStore.getState().reset();
          useStudentStore.getState().reset();
          useLobbyStore.getState().reset();
          router.replace({ pathname: '/', params: { examExitNotice: 'This examination was moved to another device.' } } as any);
          return;
        }
        if (pulse.ok) {
          await SecurityRepository.flushPending().catch(() => undefined);
        }
        if (active && pulse.submissionConfirmed && pulse.submittedAt) {
          await ExamSubmissionCoordinator.confirmFromPeerAcknowledgement(pulse.submittedAt);
          return;
        }
        // Proctor server responded: LAN connection is confirmed available!
        // If our submission is pending or retrying, immediately attempt delivery.
        const currentSub = await ExamSubmissionCoordinator.getActiveSubmission();
        if (active && currentSub && currentSub.status !== 'confirmed') {
          void ExamSubmissionCoordinator.deliver();
        }
      } catch (error) {
        console.warn('[SUBMISSION] Proctor heartbeat failed:', {
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
      } finally {
        inFlight = false;
      }
    };

    void heartbeat();
    const interval = setInterval(() => void heartbeat(), 10_000);
    const appStateSubscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        void heartbeat();
        void SecurityRepository.flushPending().catch(() => undefined);
        void ExamSubmissionCoordinator.deliver();
      }
    });

    return () => {
      active = false;
      clearInterval(interval);
      appStateSubscription.remove();
    };
  }, []);

  // Release Android pinning only after the proctor has confirmed the saved record.
  useEffect(() => {
    if (!noticeStateReady || submission?.status !== 'confirmed' || confirmedEndHandledRef.current) return;
    if (submission.finalReason === 'policy_violation') return;
    confirmedEndHandledRef.current = true;
    let active = true;

    void (async () => {
      await Promise.race([
        SecurityRepository.flushPending().catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, 2500)),
      ]);
      const endPath =
        submission.finalReason === 'policy_violation'
          ? 'force_submit'
          : submission.finalReason === 'time_expired'
            ? 'timeout'
            : submission.finalReason === 'proctor_terminated'
              ? 'proctor_end'
              : 'submit';
      await releaseForExamEnd(endPath).catch((error) => {
        console.warn('[EXAM SECURITY] Could not release restrictions after confirmation:', {
          errorName: error instanceof Error ? error.name : 'SecurityError',
        });
      });
      if (!active || submission.finalReason !== 'policy_violation') return;

      await ExamSubmissionStore.clear().catch(() => undefined);
      await clearApplicantExamMaterial().catch(() => undefined);
      useExamStore.getState().reset();
      useStudentStore.getState().reset();
      useLobbyStore.getState().reset();
      router.replace({
        pathname: '/',
        params: {
          examExitNotice:
            'Your examination was submitted because you reached the maximum number of violations.',
        },
      } as any);
    })();

    return () => {
      active = false;
    };
  }, [noticeStateReady, router, submission?.finalReason, submission?.status]);

  // 6. Auto-redirect upon confirmation
  useEffect(() => {
    if (submission?.status === 'confirmed' && submission.finalReason !== 'policy_violation') {
      const timer = setTimeout(() => {
        handleExit();
      }, 3500);
      return () => clearTimeout(timer);
    }
  }, [submission?.finalReason, submission?.status]);

  const handleManualRetry = useCallback(async () => {
    if (isDelivering) return;
    setIsDelivering(true);
    setOperationError(null);
    try {
      await ExamSubmissionCoordinator.deliver({ isManualRetry: true });
    } catch (error) {
      setOperationError(
        userFacingError(
          error,
          'Unable to deliver the saved submission. Your answers remain on this device; retry or ask your proctor for help.',
        ),
      );
    } finally {
      setIsDelivering(false);
    }
  }, [isDelivering]);

  const handleExit = useCallback(() => {
    setOperationError(null);
    useLobbyStore.getState().reset();
    router.replace('/(student)/completed');
  }, [router]);

  const closeMaxViolationNotice = useCallback(async () => {
    await appStorage.deleteItem('tcc.student.max_violation_notice_pending').catch(() => undefined);
    setMaxViolationNoticePending(false);
    await releaseForExamEnd('max_notice_closed').catch(() => undefined);
    router.replace('/(student)/completed');
  }, [router]);

  const verificationDigest = useMemo(() => {
    return submission ? generateSubmissionDigest(submission) : '----';
  }, [submission]);

  const answeredCount = useMemo(() => {
    if (!submission?.answers) return 0;
    return Object.values(submission.answers).filter((a) => a != null && a !== '').length;
  }, [submission?.answers]);

  const totalQuestions = useMemo(() => {
    if (!submission?.answers) return 0;
    return Object.keys(submission.answers).length;
  }, [submission?.answers]);

  const destinationLabel = useMemo(() => {
    if (!submission) return 'Examination Destination';
    if (submission.destination === 'proctor_peer') {
      return 'Proctor Server (Local LAN)';
    }
    if (submission.destination === 'cloud') {
      return 'Campus Cloud Backend';
    }
    return 'Offline Local Store';
  }, [submission]);

  return (
    <>
    <Modal
      visible={maxViolationNoticePending}
      animationType="none"
      transparent={false}
      statusBarTranslucent
      onRequestClose={() => undefined}
    >
      <SafeAreaView style={noticeStyles.screen}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close notice"
          hitSlop={8}
          onPress={() => void closeMaxViolationNotice()}
          style={noticeStyles.closeButton}
        >
          <X color="#FFFFFF" size={26} strokeWidth={3} />
        </Pressable>
        <View style={noticeStyles.content}>
          <Text style={noticeStyles.title}>Examination Auto-Submitted</Text>
          <Text style={noticeStyles.counter}>Violation {maxViolationLimit} of {maxViolationLimit}</Text>
          <View style={noticeStyles.strikeRow}>
            {Array.from({ length: maxViolationLimit }, (_, index) => (
              <View key={index} style={noticeStyles.strike} />
            ))}
          </View>
          <View style={noticeStyles.consequence}>
            <Text style={noticeStyles.message}>
              You reached the maximum of {maxViolationLimit} violations (leaving or unpinning the app). Your examination has been submitted automatically. Your answers were saved. Results will be sent to your Gmail.
            </Text>
          </View>
        </View>
      </SafeAreaView>
    </Modal>
    <ExamProcessChrome step={5} title="Submission" stepLabel="Step 6 of 6 · Finalize">
      <View style={styles.container}>
        {/* State 1: Confirmed Success */}
        {operationError ? (
          <View
            style={[
              styles.card,
              {
                backgroundColor: isDark ? themeColors.dangerMuted : '#FEF2F2',
                borderColor: themeColors.danger,
              },
            ]}
          >
            <View style={styles.iconCircleError}>
              <AlertTriangle color={themeColors.danger} size={42} strokeWidth={2.2} />
            </View>
            <Text style={[styles.title, { color: themeColors.danger }]}>
              Submission recovery needed
            </Text>
            <Text style={[styles.description, { color: themeColors.textPrimary }]}>
              {operationError}
            </Text>
            <Pressable
              onPress={() => setRetryLoad((attempt) => attempt + 1)}
              disabled={isDelivering}
              style={[styles.primaryButton, { backgroundColor: themeColors.accent, opacity: isDelivering ? 0.6 : 1 }]}
            >
              {isDelivering ? (
                <ActivityIndicator color={isDark ? themeColors.card : '#FFFFFF'} size="small" />
              ) : (
                <Text style={[styles.buttonText, { color: isDark ? themeColors.card : '#FFFFFF' }]}>Retry recovery</Text>
              )}
            </Pressable>
          </View>
        ) : submission?.status === 'confirmed' ? (
          <View
            style={[
              styles.card,
              {
                backgroundColor: isDark ? themeColors.successMuted : '#F0FDF4',
                borderColor: themeColors.success,
              },
            ]}
          >
            <View style={styles.iconCircleSuccess}>
              <CheckCircle2 color={themeColors.success} size={42} strokeWidth={2.5} />
            </View>

            <Text style={[styles.title, { color: themeColors.textPrimary }]}>
              Examination Submitted Successfully
            </Text>

            <Text style={[styles.description, { color: themeColors.textSecondary }]}>
              {submission.receipt?.destination === 'proctor_peer'
                ? 'Your answers were received and graded by the proctor phone. They will sync to the central system.'
                : submission.receipt?.destination === 'cloud'
                  ? 'Your answers were received and confirmed by the examination system.'
                  : 'Your answers are saved on this device and will sync when a connection is available.'}
            </Text>

            <View
              style={[
                styles.receiptBox,
                {
                  backgroundColor: isDark ? themeColors.cardMuted : '#FFFFFF',
                  borderColor: isDark ? themeColors.cardBorder : '#E5E7EB',
                },
              ]}
            >
              <View style={styles.receiptRow}>
                <Text style={[styles.receiptLabel, { color: themeColors.textSecondary }]}>Status</Text>
                <Text style={[styles.receiptValue, { color: themeColors.success }]}>
                  {submission.receipt?.alreadySubmitted ? 'Confirmed (Duplicate ACK)' : 'Confirmed'}
                </Text>
              </View>
              <View style={styles.receiptRow}>
                <Text style={[styles.receiptLabel, { color: themeColors.textSecondary }]}>Destination</Text>
                <Text style={[styles.receiptValue, { color: themeColors.textPrimary }]}>
                  {destinationLabel}
                </Text>
              </View>
              <View style={styles.receiptRow}>
                <Text style={[styles.receiptLabel, { color: themeColors.textSecondary }]}>Receipt Code</Text>
                <Text style={[styles.receiptValueMono, { color: themeColors.accent }]}>
                  {verificationDigest}
                </Text>
              </View>
              <View style={styles.receiptRow}>
                <Text style={[styles.receiptLabel, { color: themeColors.textSecondary }]}>Answers Saved</Text>
                <Text style={[styles.receiptValue, { color: themeColors.textPrimary }]}>
                  {answeredCount} of {totalQuestions}
                </Text>
              </View>
            </View>

            <Pressable
              onPress={handleExit}
              style={[styles.primaryButton, { backgroundColor: themeColors.success }]}
            >
              <Text style={[styles.buttonText, { color: isDark ? themeColors.card : '#FFFFFF' }]}>
                Complete & Finish
              </Text>
            </Pressable>
          </View>
        ) : submission?.status === 'action_required' ? (
          /* State 2: Action Required / Terminal Error / Max Retries Exceeded */
          <View
            style={[
              styles.card,
              {
                backgroundColor: isDark ? themeColors.dangerMuted : '#FEF2F2',
                borderColor: themeColors.danger,
              },
            ]}
          >
            <View style={styles.iconCircleError}>
              <AlertTriangle color={themeColors.danger} size={42} strokeWidth={2.2} />
            </View>

            <Text style={[styles.title, { color: themeColors.danger }]}>
              Delivery Requires Attention
            </Text>

            <Text style={[styles.description, { color: themeColors.textPrimary }]}>
              {submission.lastError?.message ||
                'Unable to confirm delivery to the examination server after multiple attempts.'}
            </Text>

            <View
              style={[
                styles.noticeBanner,
                {
                  backgroundColor: isDark ? themeColors.cardMuted : '#F3F4F6',
                  borderColor: isDark ? themeColors.cardBorder : '#E5E7EB',
                },
              ]}
            >
              <ShieldCheck size={18} color={themeColors.success} style={{ marginRight: 8 }} />
              <Text style={[styles.noticeText, { color: themeColors.textSecondary }]}>
                Your examination answers are safely preserved on this device.
              </Text>
            </View>

            <View style={styles.buttonRow}>
              <Pressable
                onPress={handleManualRetry}
                disabled={isDelivering}
                style={[
                  styles.primaryButton,
                  {
                    backgroundColor: themeColors.accent,
                    opacity: isDelivering ? 0.6 : 1,
                  },
                ]}
              >
                {isDelivering ? (
                  <ActivityIndicator color={isDark ? themeColors.card : '#FFFFFF'} size="small" />
                ) : (
                  <>
                    <RefreshCw size={16} color={isDark ? themeColors.card : '#FFFFFF'} style={{ marginRight: 6 }} />
                    <Text style={[styles.buttonText, { color: isDark ? themeColors.card : '#FFFFFF' }]}>Retry Delivery</Text>
                  </>
                )}
              </Pressable>

              <Pressable
                onPress={() => setShowProofModal(true)}
                style={[
                  styles.secondaryButton,
                  {
                    borderColor: themeColors.cardBorder,
                    backgroundColor: isDark ? themeColors.cardMuted : '#FFFFFF',
                  },
                ]}
              >
                <FileText size={16} color={themeColors.textPrimary} style={{ marginRight: 6 }} />
                <Text style={[styles.secondaryButtonText, { color: themeColors.textPrimary }]}>
                  Proctor Assistance
                </Text>
              </Pressable>
            </View>
          </View>
        ) : (
          /* State 3: Pending or Bounded Retrying in Progress */
          <View
            style={[
              styles.card,
              {
                backgroundColor: isDark ? themeColors.card : '#FFFFFF',
                borderColor: themeColors.cardBorder,
              },
            ]}
          >
            <View style={styles.spinnerContainer}>
              <ActivityIndicator size="large" color={themeColors.accent} />
            </View>

            <Text style={[styles.title, { color: themeColors.textPrimary }]}>
              {submission?.status === 'retrying'
                ? 'Re-attempting Submission…'
                : 'Delivering Examination…'}
            </Text>

            <Text style={[styles.description, { color: themeColors.textSecondary }]}>
              {submission?.status === 'retrying' && countdownSeconds !== null
                ? `Connection paused. Automatically retrying in ${countdownSeconds}s (Attempt ${submission.attemptCount + 1} of ${submission.maxAttempts})…`
                : `Communicating with ${destinationLabel} (Attempt ${(submission?.attemptCount ?? 0) + 1} of ${submission?.maxAttempts ?? 5})…`}
            </Text>

            <View
              style={[
                styles.noticeBanner,
                {
                  backgroundColor: isDark ? themeColors.cardMuted : '#F9FAFB',
                  borderColor: isDark ? themeColors.cardBorder : '#E5E7EB',
                },
              ]}
            >
              <Text style={[styles.noticeText, { color: themeColors.textSecondary }]}>
                Please stay on this screen and keep Wi-Fi connected. Your answers are frozen and
                safely stored.
              </Text>
            </View>

            <View style={styles.buttonRow}>
              <Pressable
                onPress={handleManualRetry}
                disabled={isDelivering}
                style={[
                  styles.primaryButton,
                  {
                    backgroundColor: themeColors.accent,
                    opacity: isDelivering ? 0.6 : 1,
                  },
                ]}
              >
                {isDelivering ? (
                  <ActivityIndicator color={isDark ? themeColors.card : '#FFFFFF'} size="small" />
                ) : (
                  <>
                    <RefreshCw size={16} color={isDark ? themeColors.card : '#FFFFFF'} style={{ marginRight: 6 }} />
                    <Text style={[styles.buttonText, { color: isDark ? themeColors.card : '#FFFFFF' }]}>Retry Now</Text>
                  </>
                )}
              </Pressable>

              <Pressable
                onPress={() => setShowProofModal(true)}
                style={[
                  styles.secondaryButton,
                  {
                    borderColor: themeColors.cardBorder,
                    backgroundColor: isDark ? themeColors.cardMuted : '#FFFFFF',
                  },
                ]}
              >
                <FileText size={16} color={themeColors.textPrimary} style={{ marginRight: 6 }} />
                <Text style={[styles.secondaryButtonText, { color: themeColors.textPrimary }]}>
                  View Proof
                </Text>
              </Pressable>
            </View>
          </View>
        )}
      </View>

      {/* Proctor Proof & Assistance Modal */}
      <Modal visible={showProofModal} transparent animationType="fade">
        <View style={styles.modalBackdrop}>
          <View
            style={[
              styles.modalCard,
              {
                backgroundColor: isDark ? themeColors.modal : '#FFFFFF',
                borderColor: themeColors.cardBorder,
              },
            ]}
          >
            <View style={styles.modalHeader}>
              <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                <ShieldCheck size={20} color={themeColors.accent} style={{ marginRight: 8 }} />
                <Text style={[styles.modalTitle, { color: themeColors.textPrimary }]}>
                  Submission Proof
                </Text>
              </View>
              <Pressable onPress={() => setShowProofModal(false)} hitSlop={12}>
                <X size={20} color={themeColors.textSecondary} />
              </Pressable>
            </View>

            <ScrollView style={{ maxHeight: 320, marginVertical: 8 }}>
              <Text style={[styles.modalInstruction, { color: themeColors.textSecondary }]}>
                Show this screen to your examination proctor to verify your finalized answers and
                submission receipt code.
              </Text>

              <View
                style={[
                  styles.proofDetailsBox,
                  {
                    backgroundColor: isDark ? themeColors.cardMuted : '#F9FAFB',
                    borderColor: isDark ? themeColors.cardBorder : '#E5E7EB',
                  },
                ]}
              >
                <View style={styles.receiptRow}>
                  <Text style={[styles.receiptLabel, { color: themeColors.textSecondary }]}>Candidate</Text>
                  <Text style={[styles.receiptValue, { color: themeColors.textPrimary }]}>
                    {submission?.studentName || submission?.applicantCode || 'Examinee'}
                  </Text>
                </View>
                <View style={styles.receiptRow}>
                  <Text style={[styles.receiptLabel, { color: themeColors.textSecondary }]}>Applicant Code</Text>
                  <Text style={[styles.receiptValueMono, { color: themeColors.textPrimary }]}>
                    {submission?.applicantCode || '----'}
                  </Text>
                </View>
                <View style={styles.receiptRow}>
                  <Text style={[styles.receiptLabel, { color: themeColors.textSecondary }]}>Attempt ID</Text>
                  <Text style={[styles.receiptValueMono, { color: themeColors.textSecondary }]}>
                    {submission?.attemptId || '----'}
                  </Text>
                </View>
                <View style={styles.receiptRow}>
                  <Text style={[styles.receiptLabel, { color: themeColors.textSecondary }]}>Answers Recorded</Text>
                  <Text style={[styles.receiptValue, { color: themeColors.success }]}>
                    {answeredCount} of {totalQuestions} answered
                  </Text>
                </View>
                <View style={styles.receiptRow}>
                  <Text style={[styles.receiptLabel, { color: themeColors.textSecondary }]}>Finalized At</Text>
                  <Text style={[styles.receiptValue, { color: themeColors.textPrimary }]}>
                    {submission?.createdAt
                      ? new Date(submission.createdAt).toLocaleTimeString([], {
                          hour: 'numeric',
                          minute: '2-digit',
                          second: '2-digit',
                        })
                      : '----'}
                  </Text>
                </View>

                <View style={{ marginTop: 12, borderTopWidth: 1, borderColor: isDark ? themeColors.cardBorder : '#E5E7EB', paddingTop: 8 }}>
                  <Text style={[styles.receiptLabel, { color: themeColors.textSecondary, marginBottom: 4 }]}>
                    Verification Code (Checksum):
                  </Text>
                  <Text
                    style={{
                      fontSize: 18,
                      fontWeight: '800',
                      letterSpacing: 1.5,
                      fontFamily: 'monospace',
                      color: themeColors.accent,
                      textAlign: 'center',
                    }}
                  >
                    {verificationDigest}
                  </Text>
                </View>
              </View>
            </ScrollView>

            <Pressable
              onPress={() => setShowProofModal(false)}
              style={[styles.primaryButton, { backgroundColor: themeColors.accent, marginTop: 8 }]}
            >
              <Text style={[styles.buttonText, { color: isDark ? themeColors.card : '#FFFFFF' }]}>Dismiss</Text>
            </Pressable>
          </View>
        </View>
      </Modal>
    </ExamProcessChrome>
    </>
  );
}

const noticeStyles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#3B080B', justifyContent: 'center', padding: 28 },
  closeButton: {
    position: 'absolute', top: 16, right: 16, zIndex: 2, width: 48, height: 48,
    alignItems: 'center', justifyContent: 'center', borderRadius: 24,
    backgroundColor: '#7F1D1D', borderWidth: 1, borderColor: '#FCA5A5',
  },
  content: { alignItems: 'center', gap: 22 },
  title: { color: '#FFFFFF', fontSize: 28, fontWeight: '800', textAlign: 'center' },
  counter: { color: '#FECACA', fontSize: 18, fontWeight: '700' },
  strikeRow: { flexDirection: 'row', gap: 8, justifyContent: 'center', flexWrap: 'wrap' },
  strike: { width: 36, height: 8, borderRadius: 4, backgroundColor: '#FCA5A5' },
  consequence: { width: '100%', borderRadius: 16, borderWidth: 1, borderColor: '#B91C1C', backgroundColor: '#551014', padding: 20 },
  message: { color: '#FFFFFF', fontSize: 17, lineHeight: 26, textAlign: 'center' },
});

const styles = StyleSheet.create({
  container: {
    padding: 16,
    flex: 1,
    justifyContent: 'center',
  },
  card: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 24,
    alignItems: 'center',
  },
  iconCircleSuccess: {
    width: 68,
    height: 68,
    borderRadius: 34,
    backgroundColor: 'rgba(16, 185, 129, 0.12)',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 16,
  },
  iconCircleError: {
    width: 68,
    height: 68,
    borderRadius: 34,
    backgroundColor: 'rgba(239, 68, 68, 0.12)',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 16,
  },
  spinnerContainer: {
    marginBottom: 16,
  },
  title: {
    fontSize: 20,
    fontWeight: '700',
    textAlign: 'center',
    marginBottom: 8,
  },
  description: {
    fontSize: 14,
    textAlign: 'center',
    lineHeight: 20,
    marginBottom: 16,
  },
  receiptBox: {
    width: '100%',
    borderRadius: 10,
    borderWidth: 1,
    padding: 14,
    marginBottom: 20,
  },
  noticeBanner: {
    width: '100%',
    borderRadius: 8,
    borderWidth: 1,
    padding: 12,
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 20,
  },
  noticeText: {
    fontSize: 12,
    lineHeight: 16,
    flex: 1,
  },
  receiptRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 5,
  },
  receiptLabel: {
    fontSize: 12,
    color: '#6B7280',
    fontWeight: '500',
  },
  receiptValue: {
    fontSize: 13,
    fontWeight: '600',
  },
  receiptValueMono: {
    fontSize: 12,
    fontWeight: '700',
    fontFamily: 'monospace',
  },
  buttonRow: {
    width: '100%',
    flexDirection: 'row',
    gap: 10,
  },
  primaryButton: {
    flex: 1,
    height: 46,
    borderRadius: 8,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  secondaryButton: {
    flex: 1,
    height: 46,
    borderRadius: 8,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  buttonText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '600',
  },
  secondaryButtonText: {
    fontSize: 13,
    fontWeight: '600',
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.55)',
    justifyContent: 'center',
    padding: 20,
  },
  modalCard: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 20,
  },
  modalHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  modalTitle: {
    fontSize: 17,
    fontWeight: '700',
  },
  modalInstruction: {
    fontSize: 13,
    lineHeight: 18,
    marginBottom: 12,
  },
  proofDetailsBox: {
    borderRadius: 8,
    borderWidth: 1,
    padding: 12,
  },
});
