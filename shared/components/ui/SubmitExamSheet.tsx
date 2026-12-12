import React, { memo, useCallback, useEffect, useReducer, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  Animated,
  ActivityIndicator,
  findNodeHandle,
  Keyboard,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import { Flag } from 'lucide-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFontScale, useThemeTokens } from '@/shared/contexts/ThemeContext';
import { useReducedMotion } from '@/shared/hooks/useReducedMotion';
import { CONFIRM_PHRASE } from '@/features/examinations/services/submitGate';
import { setExamKeyboardInteractionState } from '@/features/examinations/services/ExamSecurityService';
import {
  logDiagnostic,
  setDiagnosticFocusedInput,
} from '@/features/examinations/utils/examDiagnostics';
import {
  canSubmitExam,
  confirmationPhraseReducer,
  formatAnsweredProgress,
  formatMarkedNotSure,
  getUnansweredSummary,
} from './SubmitExamSheet.model';

export interface SubmitExamSheetProps {
  visible: boolean;
  totalQuestions: number;
  answeredCount: number;
  markedNotSureCount: number;
  onKeepAnswering: () => void;
  onConfirmSubmit: (typedPhrase: string) => void;
  isSubmitting: boolean;
}

function SubmitExamSheetComponent({
  visible,
  totalQuestions,
  answeredCount,
  markedNotSureCount,
  onKeepAnswering,
  onConfirmSubmit,
  isSubmitting,
}: SubmitExamSheetProps) {
  const insets = useSafeAreaInsets();
  const fontScale = useFontScale();
  const { theme } = useThemeTokens();
  const reducedMotion = useReducedMotion();
  const { height: windowHeight } = useWindowDimensions();
  const [phrase, dispatchPhrase] = useReducer(confirmationPhraseReducer, '');
  const [sheetReady, setSheetReady] = useState(false);
  const titleRef = useRef<Text>(null);
  const confirmationInputRef = useRef<TextInput>(null);
  const keyboardOffset = useRef(new Animated.Value(0)).current;
  const submitEnabled = canSubmitExam(phrase, isSubmitting);
  const unansweredCount = Math.max(0, totalQuestions - answeredCount);
  const unansweredSummary = getUnansweredSummary(unansweredCount);
  const answeredProgress = formatAnsweredProgress(answeredCount, totalQuestions);
  const markedNotSureText = formatMarkedNotSure(markedNotSureCount);
  useEffect(() => {
    if (visible) {
      dispatchPhrase({ type: 'opened' });
      setSheetReady(false);
      keyboardOffset.setValue(0);
      setExamKeyboardInteractionState({ keyboardVisible: false, inputFocused: false });
      const timer = setTimeout(() => {
        const node = findNodeHandle(titleRef.current);
        if (node !== null) AccessibilityInfo.setAccessibilityFocus(node);
      }, 100);
      return () => clearTimeout(timer);
    }

    dispatchPhrase({ type: 'closed' });
    setSheetReady(false);
    keyboardOffset.setValue(0);
    setExamKeyboardInteractionState({ inputFocused: false });
    setDiagnosticFocusedInput(null);
    Keyboard.dismiss();
  }, [keyboardOffset, visible]);

  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillChangeFrame' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const showSubscription = Keyboard.addListener(showEvent, (event) => {
      const height = Math.max(0, event.endCoordinates?.height ?? 0);
      setExamKeyboardInteractionState({ keyboardVisible: height > 0 });
      if (reducedMotion) {
        keyboardOffset.setValue(height);
        return;
      }
      Animated.timing(keyboardOffset, {
        toValue: height,
        duration: Math.max(100, event.duration ?? 220),
        useNativeDriver: true,
      }).start();
    });
    const hideSubscription = Keyboard.addListener(hideEvent, (event) => {
      setExamKeyboardInteractionState({ keyboardVisible: false });
      if (reducedMotion) {
        keyboardOffset.setValue(0);
        return;
      }
      Animated.timing(keyboardOffset, {
        toValue: 0,
        duration: Math.max(100, event.duration ?? 220),
        useNativeDriver: true,
      }).start();
    });

    return () => {
      showSubscription.remove();
      hideSubscription.remove();
    };
  }, [keyboardOffset, reducedMotion]);

  const handleKeepAnswering = useCallback(() => {
    if (isSubmitting) return;
    dispatchPhrase({ type: 'closed' });
    Keyboard.dismiss();
    onKeepAnswering();
  }, [isSubmitting, onKeepAnswering]);

  const handleConfirm = useCallback(() => {
    if (!canSubmitExam(phrase, isSubmitting)) return;
    Keyboard.dismiss();
    onConfirmSubmit(phrase);
  }, [isSubmitting, onConfirmSubmit, phrase]);

  const handleSubmitEditing = useCallback(() => {
    if (canSubmitExam(phrase, isSubmitting)) {
      handleConfirm();
    } else {
      Keyboard.dismiss();
    }
  }, [handleConfirm, isSubmitting, phrase]);

  const submitButton = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Submit exam"
      accessibilityState={{ disabled: !submitEnabled, busy: isSubmitting }}
      disabled={!submitEnabled}
      onPress={handleConfirm}
      style={[
        styles.submitButton,
        { backgroundColor: submitEnabled ? theme.danger : theme.divider },
      ]}
    >
      {isSubmitting ? (
        <ActivityIndicator size="small" color={theme.textSecondary} />
      ) : null}
      <Text
        style={[
          styles.buttonText,
          { color: submitEnabled ? theme.onAccent : theme.textSecondary },
          { fontSize: 16 * fontScale },
        ]}
      >
        {isSubmitting ? 'Submitting...' : 'Submit exam'}
      </Text>
    </Pressable>
  );

  if (!visible) return null;

  return (
    <Modal
      transparent
      visible={visible}
      animationType={reducedMotion ? 'none' : 'slide'}
      statusBarTranslucent
      onShow={() => setSheetReady(true)}
      onRequestClose={handleKeepAnswering}
    >
      <View style={styles.overlay}>
        <Pressable
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          disabled={isSubmitting}
          onPress={handleKeepAnswering}
          style={[styles.backdrop, { backgroundColor: theme.overlay }]}
        />
        <Animated.View
          style={[
            styles.keyboardAvoiding,
            { transform: [{ translateY: Animated.multiply(keyboardOffset, -1) }] },
          ]}
        >
          <View style={styles.bottomAlign}>
            <View
              accessibilityViewIsModal
              importantForAccessibility="yes"
              style={[
                styles.sheet,
                {
                  backgroundColor: theme.surface,
                  paddingTop: 12,
                  paddingBottom: 28 + insets.bottom,
                  maxHeight: windowHeight,
                },
              ]}
            >
              <ScrollView
                bounces={false}
                keyboardShouldPersistTaps="handled"
                showsVerticalScrollIndicator={false}
                style={styles.contentScroll}
                contentContainerStyle={[
                  styles.content,
                  { paddingHorizontal: 20 },
                  styles.defaultContent,
                ]}
              >
                <View accessibilityElementsHidden style={[styles.grabber, { backgroundColor: theme.border }]} />

                <View style={styles.header}>
                  <Text
                    ref={titleRef}
                    accessibilityRole="header"
                    style={[
                      styles.title,
                      { color: theme.text, fontSize: 22 * fontScale },
                    ]}
                  >
                    Submit your exam?
                  </Text>
                  <Text
                    style={[
                      styles.description,
                      { color: theme.textSecondary, fontSize: 15 * fontScale, lineHeight: 22 * fontScale },
                    ]}
                  >
                    You can&apos;t change your answers after you submit.
                  </Text>
                </View>

                <View style={[styles.summaryCard, { backgroundColor: theme.surfaceAlt }]}>
                    <View style={styles.unansweredRow}>
                      <Text
                        style={[
                          styles.unansweredCount,
                          {
                            color: unansweredSummary.allAnswered
                              ? theme.success
                              : theme.danger,
                            fontSize: 36 * fontScale,
                          },
                        ]}
                      >
                        {unansweredSummary.allAnswered ? '' : unansweredCount}
                      </Text>
                      <Text
                        style={[
                          styles.unansweredLabel,
                          {
                            color: unansweredSummary.allAnswered
                              ? theme.success
                              : theme.text,
                            fontSize: 16 * fontScale,
                          },
                        ]}
                      >
                        {unansweredSummary.fullText}
                      </Text>
                    </View>

                    <View
                      accessible
                      accessibilityRole="progressbar"
                      accessibilityLabel={answeredProgress}
                      accessibilityValue={{
                        min: 0,
                        max: Math.max(0, totalQuestions),
                        now: Math.min(answeredCount, totalQuestions),
                      }}
                      style={[styles.progressTrack, { backgroundColor: theme.divider }]}
                    >
                      <View
                        style={[
                          styles.progressFill,
                          {
                            backgroundColor: theme.accent,
                            width: `${
                              totalQuestions > 0
                                ? Math.min(100, Math.max(0, (answeredCount / totalQuestions) * 100))
                                : 0
                            }%`,
                          },
                        ]}
                      />
                    </View>

                    <View style={styles.summaryFooter}>
                      <Text style={[styles.summaryFooterText, { color: theme.textSecondary, fontSize: 14 * fontScale }]}>
                        {answeredProgress}
                      </Text>
                      {markedNotSureText ? (
                        <View style={styles.markedNotSure}>
                          <Flag
                            size={16}
                            color={theme.warning}
                            strokeWidth={2}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                          <Text
                            style={[
                              styles.markedNotSureText,
                              { color: theme.warning, fontSize: 14 * fontScale },
                            ]}
                          >
                            {markedNotSureText}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                </View>

                <View style={styles.confirmationField}>
                  <Text
                    nativeID="submit-exam-confirm-label"
                    style={[styles.inputLabel, { color: theme.text, fontSize: 14 * fontScale }]}
                  >
                    To confirm, type {CONFIRM_PHRASE}
                  </Text>
                  <TextInput
                    ref={confirmationInputRef}
                    accessibilityLabel="To confirm, type EXAM SUBMIT"
                    accessibilityLabelledBy="submit-exam-confirm-label"
                    autoCapitalize="characters"
                    autoComplete="off"
                    autoCorrect={false}
                    blurOnSubmit={false}
                    editable={sheetReady && !isSubmitting}
                    onFocus={() => {
                      // TEMPORARY DEBUG-ONLY focus attribution for keyboard events.
                      logDiagnostic('EXAM-INPUT-FOCUS', {
                        input: 'submit-exam-confirmation',
                        focused: true,
                        inputTag: findNodeHandle(confirmationInputRef.current),
                      });
                      setDiagnosticFocusedInput('submit-exam-confirmation');
                      setExamKeyboardInteractionState({ inputFocused: true });
                    }}
                    onBlur={() => {
                      logDiagnostic('EXAM-INPUT-FOCUS', {
                        input: 'submit-exam-confirmation',
                        focused: false,
                        inputTag: findNodeHandle(confirmationInputRef.current),
                      });
                      setDiagnosticFocusedInput(null);
                      setExamKeyboardInteractionState({ inputFocused: false });
                    }}
                    onChangeText={(value) => dispatchPhrase({ type: 'changed', value })}
                    onSubmitEditing={handleSubmitEditing}
                    placeholder={CONFIRM_PHRASE}
                    placeholderTextColor={theme.textMuted}
                    returnKeyType="done"
                    spellCheck={false}
                    value={phrase}
                    style={[
                      styles.input,
                      {
                        backgroundColor: theme.inputBg,
                        borderColor: theme.inputBorder,
                        color: theme.text,
                        fontSize: 16 * fontScale,
                      },
                    ]}
                  />
                </View>

                <View style={styles.defaultActions}>
                  {submitButton}
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Keep answering"
                    accessibilityState={{ disabled: isSubmitting }}
                    disabled={isSubmitting}
                    onPress={handleKeepAnswering}
                    style={[
                      styles.keepButton,
                      { borderColor: theme.accent, backgroundColor: theme.surface },
                    ]}
                  >
                    <Text style={[styles.keepButtonText, { color: theme.accentText, fontSize: 16 * fontScale }]}>
                      Keep answering
                    </Text>
                  </Pressable>
                </View>
              </ScrollView>
            </View>
          </View>
        </Animated.View>
      </View>
    </Modal>
  );
}

export const SubmitExamSheet = memo(SubmitExamSheetComponent);

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
  },
  backdrop: {
    ...StyleSheet.absoluteFillObject,
  },
  keyboardAvoiding: {
    flex: 1,
  },
  bottomAlign: {
    flex: 1,
    justifyContent: 'flex-end',
    alignItems: 'center',
  },
  sheet: {
    width: '100%',
    maxWidth: 480,
    alignSelf: 'center',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    overflow: 'hidden',
  },
  contentScroll: {
    flexGrow: 0,
    flexShrink: 1,
  },
  content: {
    gap: 16,
  },
  defaultContent: {
    paddingBottom: 0,
  },
  grabber: {
    width: 40,
    height: 4,
    borderRadius: 2,
    alignSelf: 'center',
  },
  header: {
    alignSelf: 'stretch',
  },
  title: {
    fontFamily: 'Poppins_600SemiBold',
    flexShrink: 1,
  },
  description: {
    fontFamily: 'Poppins_400Regular',
    marginTop: 6,
  },
  summaryCard: {
    alignSelf: 'stretch',
    borderRadius: 16,
    padding: 16,
    gap: 12,
  },
  unansweredRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 8,
    flexWrap: 'wrap',
  },
  unansweredCount: {
    fontFamily: 'Poppins_600SemiBold',
    flexShrink: 1,
  },
  unansweredLabel: {
    fontFamily: 'Poppins_500Medium',
    flexShrink: 1,
  },
  progressTrack: {
    height: 8,
    borderRadius: 4,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: 4,
  },
  summaryFooter: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  summaryFooterText: {
    fontFamily: 'Poppins_400Regular',
    flexShrink: 1,
  },
  markedNotSure: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 1,
  },
  markedNotSureText: {
    fontFamily: 'Poppins_500Medium',
    flexShrink: 1,
  },
  confirmationField: {
    alignSelf: 'stretch',
    gap: 6,
  },
  inputLabel: {
    fontFamily: 'Poppins_600SemiBold',
    flexShrink: 1,
  },
  input: {
    minHeight: 52,
    borderWidth: 1.5,
    borderRadius: 12,
    paddingHorizontal: 16,
    paddingVertical: 10,
    fontFamily: 'Poppins_400Regular',
    letterSpacing: 1,
  },
  defaultActions: {
    alignSelf: 'stretch',
    gap: 10,
  },
  submitButton: {
    minHeight: 52,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  keepButton: {
    minHeight: 52,
    borderRadius: 12,
    borderWidth: 1.5,
    paddingHorizontal: 12,
    paddingVertical: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  keepButtonText: {
    fontFamily: 'Poppins_600SemiBold',
    textAlign: 'center',
    flexShrink: 1,
  },
  buttonText: {
    fontFamily: 'Poppins_600SemiBold',
    textAlign: 'center',
    flexShrink: 1,
  },
});
