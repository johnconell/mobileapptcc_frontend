import React from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Check, Mail } from 'lucide-react-native';
import { useReducedMotion } from '@/shared/hooks/useReducedMotion';
import {
  examineeRedesignLayout,
  useExamineeRedesignTheme,
} from '@/shared/theme/examineeRedesign';
import { ExamineeRedesignProgress } from './ExamineeRedesignProgress';

export type ExamineeDoneVariant = 'success' | 'violation' | 'receipt';

export type ExamineeDoneReceiptRow = {
  label: string;
  value: string;
  tone?: 'default' | 'green' | 'maroon';
  mono?: boolean;
};

export type ExamineeDoneScreenProps = {
  variant: ExamineeDoneVariant;
  title: string;
  subtitle?: string | null;
  buttonLabel: string;
  buttonAccessibilityLabel?: string;
  onPressButton: () => void;
  disabled?: boolean;
  loading?: boolean;
  spinner?: React.ReactNode;
  noticeTitle?: string;
  noticeParagraphs?: string[];
  gmailTitle?: string;
  gmailBody?: string;
  receiptRows?: ExamineeDoneReceiptRow[];
};

export function ExamineeDoneScreen({
  variant,
  title,
  subtitle,
  buttonLabel,
  buttonAccessibilityLabel,
  onPressButton,
  disabled = false,
  loading = false,
  spinner,
  noticeTitle,
  noticeParagraphs,
  gmailTitle,
  gmailBody,
  receiptRows,
}: ExamineeDoneScreenProps) {
  const theme = useExamineeRedesignTheme();
  const reducedMotion = useReducedMotion();
  const isViolation = variant === 'violation';
  const isReceipt = variant === 'receipt';

  return (
    <SafeAreaView
      style={[styles.safeArea, { backgroundColor: theme.background }]}
      edges={['top', 'bottom']}
    >
      <View style={styles.header}>
        <ExamineeRedesignProgress step={5} label="Done" />
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        <View
          style={[
            styles.iconCircle,
            isViolation
              ? [styles.iconCircleViolation, { backgroundColor: theme.warningBackground }]
              : isReceipt
                ? { backgroundColor: theme.successBackground }
                : { backgroundColor: theme.primary },
          ]}
        >
          {isViolation ? (
            <Text style={[styles.violationBang, { color: theme.primary }]}>!</Text>
          ) : isReceipt ? (
            <Check size={38} color={theme.successText} strokeWidth={3.2} />
          ) : (
            <Check size={38} color={theme.gold} strokeWidth={3.2} />
          )}
        </View>

        <Text style={[styles.title, { color: theme.text }]}>{title}</Text>

        {subtitle ? (
          <Text style={[styles.subtitle, { color: theme.secondaryText }]}>{subtitle}</Text>
        ) : null}

        {isViolation && noticeParagraphs && noticeParagraphs.length > 0 ? (
          <View
            style={[
              styles.noticeCard,
              {
                backgroundColor: theme.warningBackground,
                borderColor: theme.warningBorder,
              },
            ]}
          >
            {noticeTitle ? (
              <Text style={[styles.noticeTitle, { color: theme.text }]}>{noticeTitle}</Text>
            ) : null}
            {noticeParagraphs.map((paragraph, index) => (
              <Text
                key={index}
                style={[
                  styles.noticeBody,
                  { color: theme.text },
                  index === noticeParagraphs.length - 1 && styles.noticeBodyLast,
                ]}
              >
                {paragraph}
              </Text>
            ))}
          </View>
        ) : null}

        {gmailTitle || gmailBody ? (
          <View
            style={[
              styles.card,
              {
                backgroundColor: theme.card,
                borderColor: theme.cardBorder,
              },
            ]}
          >
            <View style={styles.mailRow}>
              <View style={[styles.mailIconCircle, { backgroundColor: theme.primarySoft }]}>
                <Mail size={18} color={theme.primary} />
              </View>
              <View style={styles.mailCopy}>
                {gmailTitle ? (
                  <Text style={[styles.mailTitle, { color: theme.text }]}>{gmailTitle}</Text>
                ) : null}
                {gmailBody ? (
                  <Text style={[styles.mailBody, { color: theme.secondaryText }]}>{gmailBody}</Text>
                ) : null}
              </View>
            </View>
          </View>
        ) : null}

        {isReceipt && receiptRows && receiptRows.length > 0 ? (
          <View
            style={[
              styles.receiptCard,
              {
                backgroundColor: theme.card,
                borderColor: theme.cardBorder,
              },
            ]}
          >
            {receiptRows.map((row, index) => {
              const isLast = index === receiptRows.length - 1;
              return (
                <View
                  key={row.label}
                  style={[
                    styles.kvRow,
                    { borderBottomColor: theme.cardBorder },
                    isLast && styles.kvRowLast,
                  ]}
                >
                  <Text style={[styles.kvLabel, { color: theme.secondaryText }]}>{row.label}</Text>
                  <Text
                    style={[
                      styles.kvValue,
                      { color: theme.text },
                      row.mono && styles.kvValueMono,
                      row.tone === 'green' && { color: theme.successText },
                      row.tone === 'maroon' && { color: theme.primary },
                    ]}
                  >
                    {row.value}
                  </Text>
                </View>
              );
            })}
          </View>
        ) : null}
      </ScrollView>

      <View style={[styles.footer, { backgroundColor: theme.background }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={buttonAccessibilityLabel || buttonLabel}
          accessibilityState={{ disabled: disabled || loading, busy: loading }}
          disabled={disabled || loading}
          onPress={onPressButton}
          style={({ pressed }) => [
            styles.button,
            { backgroundColor: theme.primary },
            (disabled || loading) && styles.buttonDisabled,
            pressed &&
              !disabled &&
              !loading && [
                styles.buttonPressed,
                !reducedMotion && styles.buttonPressedScale,
              ],
          ]}
        >
          {loading ? (
            spinner ?? <ActivityIndicator color={theme.white} size="small" />
          ) : (
            <Text style={[styles.buttonText, { color: '#000000' }]}>{buttonLabel}</Text>
          )}
        </Pressable>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
  },
  header: {
    paddingHorizontal: examineeRedesignLayout.screenPadding,
    paddingTop: 14,
    paddingBottom: 6,
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    flexGrow: 1,
    alignItems: 'center',
    paddingHorizontal: examineeRedesignLayout.screenPadding,
    paddingTop: 22,
    paddingBottom: 16,
  },
  iconCircle: {
    width: 78,
    height: 78,
    borderRadius: 39,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconCircleViolation: {
    width: 68,
    height: 68,
    borderRadius: 34,
  },
  violationBang: {
    fontSize: 32,
    lineHeight: 38,
    fontFamily: 'Poppins_700Bold',
  },
  title: {
    marginTop: 18,
    fontSize: 22,
    lineHeight: 30,
    fontFamily: 'Poppins_700Bold',
    textAlign: 'center',
  },
  subtitle: {
    marginTop: 8,
    fontSize: 14,
    lineHeight: 21,
    fontFamily: 'Poppins_400Regular',
    textAlign: 'center',
  },
  noticeCard: {
    alignSelf: 'stretch',
    marginTop: 16,
    borderWidth: 1.5,
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  noticeTitle: {
    fontSize: 14,
    lineHeight: 20,
    fontFamily: 'Poppins_700Bold',
    marginBottom: 5,
  },
  noticeBody: {
    fontSize: 13,
    lineHeight: 20,
    fontFamily: 'Poppins_400Regular',
    marginBottom: 5,
  },
  noticeBodyLast: {
    marginBottom: 0,
  },
  card: {
    alignSelf: 'stretch',
    marginTop: 14,
    borderWidth: 1,
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 13,
  },
  mailRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 11,
  },
  mailIconCircle: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  mailCopy: {
    flex: 1,
    minWidth: 0,
  },
  mailTitle: {
    fontSize: 14,
    lineHeight: 20,
    fontFamily: 'Poppins_700Bold',
  },
  mailBody: {
    marginTop: 3,
    fontSize: 13,
    lineHeight: 19,
    fontFamily: 'Poppins_400Regular',
  },
  receiptCard: {
    alignSelf: 'stretch',
    marginTop: 14,
    borderWidth: 1,
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 4,
  },
  kvRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 10,
    borderBottomWidth: 1,
  },
  kvRowLast: {
    borderBottomWidth: 0,
  },
  kvLabel: {
    fontSize: 13,
    lineHeight: 18,
    fontFamily: 'Poppins_400Regular',
    flexShrink: 0,
  },
  kvValue: {
    fontSize: 13,
    lineHeight: 18,
    fontFamily: 'Poppins_600SemiBold',
    textAlign: 'right',
    flexGrow: 1,
    flexShrink: 1,
  },
  kvValueMono: {
    fontFamily: 'monospace',
    fontWeight: '700',
  },
  footer: {
    paddingHorizontal: examineeRedesignLayout.screenPadding,
    paddingTop: 10,
    paddingBottom: 14,
  },
  button: {
    width: '100%',
    minHeight: examineeRedesignLayout.buttonHeight,
    borderRadius: examineeRedesignLayout.buttonRadius,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  buttonDisabled: {
    opacity: 0.6,
  },
  buttonPressed: {
    opacity: 0.9,
  },
  buttonPressedScale: {
    transform: [{ scale: 0.985 }],
  },
  buttonText: {
    fontSize: 16,
    lineHeight: 22,
    fontFamily: 'Poppins_600SemiBold',
    textAlign: 'center',
  },
});
