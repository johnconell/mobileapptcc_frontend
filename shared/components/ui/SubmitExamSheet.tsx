import React, { memo, useCallback, useEffect, useReducer, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  ActivityIndicator,
  findNodeHandle,
  Keyboard,
  KeyboardAvoidingView,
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
import { CONFIRM_PHRASE } from '@/features/examinations/services/submitGate';
import {
  canSubmitExam,
  confirmationPhraseReducer,
  formatAnsweredProgress,
  formatMarkedNotSure,
  getUnansweredSummary,
} from './SubmitExamSheet.model';

const palette = {
  text: '#1B1D2A',
  secondary: '#4A4D5E',
  primary: '#2B2F7A',
  destructive: '#B42318',
  warning: '#8A5A00',
  card: '#F3F4F9',
  track: '#D9DBE8',
  disabledText: '#5B5E72',
  inputBorder: '#9A9DB3',
  grabber: '#C9CAD6',
  white: '#FFFFFF',
  scrim: 'rgba(141, 143, 160, 0.58)',
};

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
  const { height: windowHeight } = useWindowDimensions();
  const [phrase, dispatchPhrase] = useReducer(confirmationPhraseReducer, '');
  const [keyboardVisible, setKeyboardVisible] = useState(false);
  const titleRef = useRef<Text>(null);
  const submitEnabled = canSubmitExam(phrase, isSubmitting);
  const unansweredCount = Math.max(0, totalQuestions - answeredCount);
  const unansweredSummary = getUnansweredSummary(unansweredCount);
  const answeredProgress = formatAnsweredProgress(answeredCount, totalQuestions);
  const markedNotSureText = formatMarkedNotSure(markedNotSureCount);
  const compact = keyboardVisible;

  useEffect(() => {
    if (visible) {
      dispatchPhrase({ type: 'opened' });
      setKeyboardVisible(false);
      const timer = setTimeout(() => {
        const node = findNodeHandle(titleRef.current);
        if (node !== null) AccessibilityInfo.setAccessibilityFocus(node);
      }, 100);
      return () => clearTimeout(timer);
    }

    dispatchPhrase({ type: 'closed' });
    setKeyboardVisible(false);
    Keyboard.dismiss();
  }, [visible]);

  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const showSubscription = Keyboard.addListener(showEvent, () => setKeyboardVisible(true));
    const hideSubscription = Keyboard.addListener(hideEvent, () => setKeyboardVisible(false));

    return () => {
      showSubscription.remove();
      hideSubscription.remove();
    };
  }, []);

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
        compact && styles.compactButton,
        { backgroundColor: submitEnabled ? palette.destructive : palette.track },
      ]}
    >
      {isSubmitting ? (
        <ActivityIndicator size="small" color={palette.disabledText} />
      ) : null}
      <Text
        style={[
          styles.buttonText,
          compact && styles.compactButtonText,
          { color: submitEnabled ? palette.white : palette.disabledText },
          { fontSize: (compact ? 15 : 16) * fontScale },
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
      animationType="none"
      statusBarTranslucent
      onRequestClose={handleKeepAnswering}
    >
      <View style={styles.overlay}>
        <Pressable
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          disabled={isSubmitting}
          onPress={handleKeepAnswering}
          style={styles.backdrop}
        />
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          style={styles.keyboardAvoiding}
        >
          <View style={styles.bottomAlign}>
            <View
              accessibilityViewIsModal
              importantForAccessibility="yes"
              style={[
                styles.sheet,
                {
                  paddingTop: compact ? 20 : 12,
                  paddingBottom: (compact ? 16 : 28) + (compact ? 0 : insets.bottom),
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
                  compact ? styles.compactContent : styles.defaultContent,
                ]}
              >
                {!compact ? <View accessibilityElementsHidden style={styles.grabber} /> : null}

                <View style={styles.header}>
                  <Text
                    ref={titleRef}
                    accessibilityRole="header"
                    style={[
                      styles.title,
                      { fontSize: (compact ? 20 : 22) * fontScale },
                    ]}
                  >
                    Submit your exam?
                  </Text>
                  {compact ? (
                    <Text style={[styles.compactSummary, { fontSize: 14 * fontScale }]}>
                      <Text
                        style={{
                          color: unansweredSummary.allAnswered
                            ? theme.success
                            : palette.destructive,
                          fontWeight: '600',
                        }}
                      >
                        {unansweredSummary.compactText}
                      </Text>
                      <Text style={styles.compactProgress}>
                        {' · '}
                        {answeredProgress}
                      </Text>
                    </Text>
                  ) : (
                    <Text
                      style={[
                        styles.description,
                        { fontSize: 15 * fontScale, lineHeight: 22 * fontScale },
                      ]}
                    >
                      You can't change your answers after you submit.
                    </Text>
                  )}
                </View>

                {!compact ? (
                  <View style={styles.summaryCard}>
                    <View style={styles.unansweredRow}>
                      <Text
                        style={[
                          styles.unansweredCount,
                          {
                            color: unansweredSummary.allAnswered
                              ? theme.success
                              : palette.destructive,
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
                              : palette.text,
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
                      style={styles.progressTrack}
                    >
                      <View
                        style={[
                          styles.progressFill,
                          {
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
                      <Text style={[styles.summaryFooterText, { fontSize: 14 * fontScale }]}>
                        {answeredProgress}
                      </Text>
                      {markedNotSureText ? (
                        <View style={styles.markedNotSure}>
                          <Flag
                            size={16}
                            color={palette.warning}
                            strokeWidth={2}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                          <Text
                            style={[
                              styles.markedNotSureText,
                              { fontSize: 14 * fontScale },
                            ]}
                          >
                            {markedNotSureText}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                  </View>
                ) : null}

                <View style={styles.confirmationField}>
                  <Text
                    nativeID="submit-exam-confirm-label"
                    style={[styles.inputLabel, { fontSize: 14 * fontScale }]}
                  >
                    To confirm, type {CONFIRM_PHRASE}
                  </Text>
                  <TextInput
                    accessibilityLabel="To confirm, type EXAM SUBMIT"
                    accessibilityLabelledBy="submit-exam-confirm-label"
                    autoCapitalize="characters"
                    autoComplete="off"
                    autoCorrect={false}
                    blurOnSubmit={false}
                    editable={!isSubmitting}
                    onChangeText={(value) => dispatchPhrase({ type: 'changed', value })}
                    onSubmitEditing={handleSubmitEditing}
                    placeholder={CONFIRM_PHRASE}
                    placeholderTextColor={palette.secondary}
                    returnKeyType="done"
                    spellCheck={false}
                    value={phrase}
                    style={[
                      styles.input,
                      compact && styles.compactInput,
                      {
                        borderColor: compact ? palette.primary : palette.inputBorder,
                        fontSize: 16 * fontScale,
                      },
                    ]}
                  />
                </View>

                <View style={compact ? styles.compactActions : styles.defaultActions}>
                  {compact ? (
                    <>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="Keep answering"
                        accessibilityState={{ disabled: isSubmitting }}
                        disabled={isSubmitting}
                        onPress={handleKeepAnswering}
                        style={[styles.keepButton, styles.compactButton]}
                      >
                        <Text
                          style={[
                            styles.keepButtonText,
                            styles.compactButtonText,
                            { fontSize: 15 * fontScale },
                          ]}
                        >
                          Keep answering
                        </Text>
                      </Pressable>
                      {submitButton}
                    </>
                  ) : (
                    <>
                      {submitButton}
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="Keep answering"
                        accessibilityState={{ disabled: isSubmitting }}
                        disabled={isSubmitting}
                        onPress={handleKeepAnswering}
                        style={styles.keepButton}
                      >
                        <Text style={[styles.keepButtonText, { fontSize: 16 * fontScale }]}>
                          Keep answering
                        </Text>
                      </Pressable>
                    </>
                  )}
                </View>
              </ScrollView>
            </View>
          </View>
        </KeyboardAvoidingView>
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
    backgroundColor: palette.scrim,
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
    backgroundColor: palette.white,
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
  compactContent: {
    gap: 14,
    paddingBottom: 0,
  },
  grabber: {
    width: 40,
    height: 4,
    borderRadius: 2,
    backgroundColor: palette.grabber,
    alignSelf: 'center',
  },
  header: {
    alignSelf: 'stretch',
  },
  title: {
    color: palette.text,
    fontFamily: 'Poppins_600SemiBold',
    fontWeight: '700',
    flexShrink: 1,
  },
  description: {
    color: palette.secondary,
    fontFamily: 'Poppins_400Regular',
    marginTop: 6,
  },
  compactSummary: {
    color: palette.secondary,
    fontFamily: 'Poppins_400Regular',
    marginTop: 4,
    flexWrap: 'wrap',
  },
  compactProgress: {
    color: palette.secondary,
    fontFamily: 'Poppins_400Regular',
    fontWeight: '400',
  },
  summaryCard: {
    alignSelf: 'stretch',
    backgroundColor: palette.card,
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
    color: palette.destructive,
    fontFamily: 'Poppins_600SemiBold',
    fontWeight: '700',
    flexShrink: 1,
  },
  unansweredLabel: {
    color: palette.text,
    fontFamily: 'Poppins_500Medium',
    fontWeight: '500',
    flexShrink: 1,
  },
  progressTrack: {
    height: 8,
    borderRadius: 4,
    backgroundColor: palette.track,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: 4,
    backgroundColor: palette.primary,
  },
  summaryFooter: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  summaryFooterText: {
    color: palette.secondary,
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
    color: palette.warning,
    fontFamily: 'Poppins_500Medium',
    flexShrink: 1,
  },
  confirmationField: {
    alignSelf: 'stretch',
    gap: 6,
  },
  inputLabel: {
    color: palette.text,
    fontFamily: 'Poppins_600SemiBold',
    fontWeight: '600',
    flexShrink: 1,
  },
  input: {
    height: 52,
    borderWidth: 1.5,
    borderColor: palette.inputBorder,
    borderRadius: 12,
    paddingHorizontal: 16,
    backgroundColor: palette.white,
    color: palette.text,
    fontFamily: 'Poppins_400Regular',
    letterSpacing: 1,
  },
  compactInput: {
    height: 48,
    borderColor: palette.primary,
  },
  defaultActions: {
    alignSelf: 'stretch',
    gap: 10,
  },
  compactActions: {
    alignSelf: 'stretch',
    flexDirection: 'row',
    gap: 10,
  },
  submitButton: {
    minHeight: 52,
    borderRadius: 12,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  keepButton: {
    minHeight: 52,
    borderRadius: 12,
    borderWidth: 1.5,
    borderColor: palette.primary,
    backgroundColor: palette.white,
    paddingHorizontal: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  keepButtonText: {
    color: palette.primary,
    fontFamily: 'Poppins_600SemiBold',
    fontWeight: '600',
    textAlign: 'center',
    flexShrink: 1,
  },
  buttonText: {
    fontFamily: 'Poppins_600SemiBold',
    fontWeight: '600',
    textAlign: 'center',
    flexShrink: 1,
  },
  compactButton: {
    minHeight: 48,
    flex: 1,
  },
  compactButtonText: {
    fontSize: 15,
  },
});
