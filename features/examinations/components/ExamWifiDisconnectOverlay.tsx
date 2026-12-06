import React, { useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
  StyleSheet,
} from 'react-native';
import { Check, QrCode, RefreshCw, Wifi, WifiOff } from 'lucide-react-native';
import { useThemeTokens } from '@/shared/contexts/ThemeContext';
import { userFacingError } from '@/shared/utils/userFacingError';

import { getProctorReconnectTheme } from '@/features/examinations/services/unpinnedViolation';

interface ExamWifiDisconnectOverlayProps {
  visible: boolean;
  requiresPin: boolean;
  loading?: boolean;
  error?: string | null;
  /** Proctor ended/closed the exam while this student was disconnected. */
  examinationEnded?: boolean;
  /**
   * Student is connected to a different Wi-Fi network (not the exam SSID).
   * This is a student-controlled action and counts as a violation.
   */
  wrongNetwork?: boolean;
  /** Proctor changed Wi‑Fi / LAN IP — not an examinee fault. */
  proctorNetworkChanged?: boolean;
  /** State 2: proctor reconnected and exam is ready to resume. */
  proctorConnected?: boolean;
  /** True when the app is confirmed pinned and the 3s countdown is running. */
  pinVerified?: boolean;
  /** Error shown when user declines the OS pin prompt. */
  pinError?: string | null;
  /** True when the 150s grace expired and the app unpinned itself. */
  autoUnpinned?: boolean;
  /** 3-second countdown before auto-resuming when still pinned. */
  reconnectCountdownSeconds?: number;
  /** A reconnect attempt failed or the connection has been down for 60 seconds. */
  reconnectFailed?: boolean;
  /** Seconds remaining in the 2-minute grace period before auto-submit. */
  graceSecondsRemaining?: number;
  wifiNetworkName?: string | null;
  lastSavedAt?: string | null;
  checkpointError?: string | null;
  kioskReleaseError?: string | null;
  onSubmitCode: (code: string) => void | Promise<void>;
  onRetry?: () => void | Promise<void>;
  onRetrySave?: () => void | Promise<void>;
  /** Opens the reconnect scanner without clearing the active attempt. */
  onScanUpdatedQr?: () => void | Promise<void>;
  /** Save-first action that opens system Wi-Fi controls without clearing the attempt. */
  onChangeWifiNetwork?: () => void | Promise<void>;
  onContinueExam?: () => void | Promise<void>;
  onExitEnded?: () => void | Promise<void>;
}

export function ExamWifiDisconnectOverlay({
  visible,
  requiresPin,
  loading = false,
  error = null,
  examinationEnded = false,
  wrongNetwork = false,
  proctorNetworkChanged = false,
  proctorConnected = false,
  pinVerified = false,
  pinError = null,
  autoUnpinned = false,
  reconnectCountdownSeconds = 3,
  reconnectFailed = false,
  graceSecondsRemaining,
  wifiNetworkName,
  lastSavedAt,
  checkpointError = null,
  kioskReleaseError = null,
  onSubmitCode,
  onRetry,
  onRetrySave,
  onScanUpdatedQr,
  onChangeWifiNetwork,
  onContinueExam,
  onExitEnded,
}: ExamWifiDisconnectOverlayProps) {
  const [code, setCode] = useState('');
  const { theme, isDark } = useThemeTokens();
  const reconnectPalette = getProctorReconnectTheme(isDark);
  const savedTime =
    lastSavedAt && Number.isFinite(Date.parse(lastSavedAt))
      ? new Date(lastSavedAt).toLocaleTimeString()
      : 'Just now';
  const renderAction = (
    title: string,
    onPress?: () => void | Promise<void>,
    disabled = false,
    danger = false,
    allowDuringLoading = false,
    icon?: React.ReactNode,
    secondary = false,
  ) => (
    <Pressable
      accessibilityRole="button"
      disabled={disabled || (loading && !allowDuringLoading)}
      onPress={() => void onPress?.()}
      style={({ pressed }) => [
        styles.actionButton,
        {
          backgroundColor: danger ? theme.timer.red.text : secondary ? theme.surfaceAlt : theme.accent,
          borderColor: secondary ? theme.border : 'transparent',
          borderWidth: secondary ? 1 : 0,
          opacity: disabled || (loading && !allowDuringLoading) ? 0.55 : pressed ? 0.86 : 1,
        },
      ]}
    >
          {loading && !allowDuringLoading ? (
        <ActivityIndicator color={theme.onAccent} />
      ) : (
        <View style={styles.actionContent}>
          {icon}
          <Text style={[styles.actionText, { color: secondary ? theme.text : theme.onAccent }]}>{title}</Text>
        </View>
      )}
    </Pressable>
  );

  return (
    <Modal visible={visible} animationType="fade" transparent={false}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        style={[styles.screen, { backgroundColor: theme.bg }]}
      >
        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
          showsVerticalScrollIndicator={false}
        >
          <View style={[styles.card, { backgroundColor: theme.surface, borderColor: theme.border, shadowColor: theme.text }]}>
          <View style={[styles.iconWrap, { backgroundColor: theme.accentSoft }]}>
            <WifiOff size={36} color={theme.accent} />
          </View>

          {examinationEnded ? (
            <>
              <Text style={[styles.title, { color: theme.text }]}>Examination ended</Text>
              <Text style={[styles.message, { color: theme.textSecondary }]}>
                Tapos na ang examination. Maghihintay lang kayo sa result sa inyong Gmail.
              </Text>
              <Text style={[styles.message, { color: theme.textSecondary }]}>
                Please wait for the official examination result in your Gmail. You can return to the
                home screen — you are no longer in an active exam.
              </Text>
              {renderAction('Return Home', onExitEnded)}
            </>
          ) : reconnectFailed ? (
            <>
              <Text style={[styles.title, { color: theme.text }]}>Connection Lost — Examination Progress Saved</Text>
              <Text style={[styles.message, { color: theme.textSecondary }]}>
                Connection Lost — Your saved examination progress is protected. The proctor phone is
                not reachable. Your answers, flags, timer, and current question remain saved on this
                phone. Reconnect to the examination Wi-Fi, then retry or scan
                the proctor's updated QR code.
              </Text>
              <Text style={[styles.hint, { color: theme.textMuted }]}>
                Android opens system Wi-Fi settings from the button below. iPhone/iPad does not expose a supported direct Wi-Fi intent; use the system Wi-Fi controls. Your saved attempt remains protected.
              </Text>
              {requiresPin ? (
                <View style={styles.pinInputGroup}>
                  <Text style={[styles.pinInputLabel, { color: theme.textSecondary }]}>Reconnect PIN, if provided</Text>
                  <TextInput
                    value={code}
                    onChangeText={(text) => setCode(text.replace(/\D/g, '').slice(0, 6))}
                    keyboardType="number-pad"
                    maxLength={6}
                    placeholder="6-digit PIN"
                    placeholderTextColor={theme.textMuted}
                    editable={!loading}
                    style={[styles.pinInput, { backgroundColor: theme.surfaceAlt, borderColor: theme.border, color: theme.text }]}
                  />
                </View>
              ) : null}
              {error ? (
                <Text style={[styles.error, { color: theme.timer.red.text }]}>
                  {userFacingError(error, 'Cannot reach the proctor.')}
                </Text>
              ) : null}
              {renderAction(
                'Reconnect',
                () =>
                  requiresPin && code.trim().length === 6
                    ? onSubmitCode(code.trim())
                    : onRetry?.(),
                requiresPin && code.trim().length > 0 && code.trim().length !== 6,
                false,
                false,
                <RefreshCw size={18} color={theme.onAccent} />,
              )}
              {renderAction('Change Connection', onScanUpdatedQr, false, false, false, <QrCode size={18} color={theme.text} />, true)}
              {onChangeWifiNetwork ? renderAction('Change Wi-Fi Network', onChangeWifiNetwork, false, false, false, <Wifi size={18} color={theme.text} />, true) : null}
            </>
          ) : wrongNetwork && !requiresPin ? (
            // Student deliberately connected to a different Wi-Fi network.
            <>
              <Text style={[styles.title, { color: theme.text }]}>Wrong Wi‑Fi Network</Text>
              <Text style={[styles.message, { color: theme.textSecondary }]}>
                You are connected to a different Wi‑Fi network — not the official examination
                network.
              </Text>
              <Text style={[styles.message, { color: theme.textSecondary }]}>
                Please switch back to the official examination Wi‑Fi network. Your exam remains
                paused until you reconnect to the correct room network.
              </Text>
              {error ? (
                <Text style={[styles.error, { color: theme.timer.red.text }]}>
                  {userFacingError(error, 'Unable to verify network. Please try again.')}
                </Text>
              ) : null}
              {onChangeWifiNetwork ? renderAction('Change Wi-Fi Network', onChangeWifiNetwork, false, false, false, <Wifi size={18} color={theme.text} />, true) : null}
              <Text style={[styles.disclaimer, { color: theme.textMuted }]}>Your answers remain saved locally on this phone.</Text>
            </>
          ) : (proctorConnected || (proctorNetworkChanged && !requiresPin)) ? (
            proctorConnected ? (
              <>
                <View style={styles.redesignHero}>
                  <View style={[styles.redesignRing, { backgroundColor: reconnectPalette.greenBg }]}>
                    <Check size={32} color={reconnectPalette.green} strokeWidth={2.5} />
                  </View>
                  <Text style={[styles.redesignTitle, { color: reconnectPalette.ink }]}>
                    {pinVerified ? 'Proctor connected' : 'Pin the app to continue'}
                  </Text>
                  <Text style={[styles.redesignSub, { color: reconnectPalette.mute }]}>
                    {pinVerified
                      ? `Returning to your exam in ${reconnectCountdownSeconds} seconds.`
                      : 'The proctor is back. Pin the app to resume your exam.'}
                  </Text>
                </View>

                <View style={[styles.redesignCard, { backgroundColor: reconnectPalette.card, borderColor: reconnectPalette.line }]}>
                  <View style={[styles.redesignRow, { borderBottomColor: reconnectPalette.line }]}>
                    <View style={[styles.redesignDot, { backgroundColor: reconnectPalette.green }]} />
                    <Text style={[styles.redesignRowLabel, { color: reconnectPalette.ink }]}>Same saved attempt</Text>
                    <Text style={[styles.redesignRowValue, { color: reconnectPalette.ink }]}>Restored</Text>
                  </View>
                  <View style={[styles.redesignRow, { borderBottomColor: reconnectPalette.line }]}>
                    <View style={[styles.redesignDot, { backgroundColor: reconnectPalette.green }]} />
                    <Text style={[styles.redesignRowLabel, { color: reconnectPalette.ink }]}>Question</Text>
                    <Text style={[styles.redesignRowValue, { color: reconnectPalette.ink }]}>Where you left off</Text>
                  </View>
                  <View style={[styles.redesignRow, { borderBottomWidth: 0 }]}>
                    <View style={[styles.redesignDot, { backgroundColor: reconnectPalette.green }]} />
                    <Text style={[styles.redesignRowLabel, { color: reconnectPalette.ink }]}>Violations</Text>
                    <Text style={[styles.redesignRowValue, { color: reconnectPalette.ink }]}>Unchanged</Text>
                  </View>
                </View>

                {pinError ? (
                  <Text style={[styles.error, { color: theme.timer.red.text }]}>
                    {pinError}
                  </Text>
                ) : (
                  <View style={[styles.redesignNote, { backgroundColor: reconnectPalette.greenBg }]}>
                    <Text style={[styles.redesignNoteText, { color: reconnectPalette.green }]}>
                      {pinVerified
                        ? '✓  Exam mode resumes automatically.'
                        : '✓  Tap Pin and continue to lock the screen and resume.'}
                    </Text>
                  </View>
                )}

                <Pressable
                  accessibilityRole="button"
                  onPress={() => void onContinueExam?.()}
                  style={({ pressed }) => [
                    styles.redesignBtn,
                    {
                      backgroundColor: reconnectPalette.primaryBtnBg,
                      borderColor: reconnectPalette.primaryBtnBg,
                      opacity: pressed ? 0.86 : 1,
                    },
                  ]}
                >
                  <Text style={[styles.redesignBtnText, { color: reconnectPalette.primaryBtnText }]}>
                    {pinVerified ? 'Continue exam now' : 'Pin and continue'}
                  </Text>
                </Pressable>
              </>
            ) : (
              <>
                <View style={styles.redesignHero}>
                  <View style={[styles.redesignRing, { backgroundColor: reconnectPalette.amberBg, borderColor: reconnectPalette.amber, borderWidth: 2 }]}>
                    <Wifi size={30} color={reconnectPalette.amber} />
                  </View>
                  <Text style={[styles.redesignTitle, { color: reconnectPalette.ink }]}>Waiting for the proctor</Text>
                  <Text style={[styles.redesignSub, { color: reconnectPalette.mute }]}>
                    Reconnecting automatically. Stay on the exam Wi-Fi and keep this screen open.
                  </Text>
                </View>

                <View style={[styles.redesignCard, { backgroundColor: reconnectPalette.card, borderColor: reconnectPalette.line }]}>
                  <View style={[styles.redesignRow, { borderBottomColor: reconnectPalette.line }]}>
                    <View style={[styles.redesignDot, { backgroundColor: reconnectPalette.green }]} />
                    <Text style={[styles.redesignRowLabel, { color: reconnectPalette.ink }]}>Your answers</Text>
                    <Text style={[styles.redesignRowValue, { color: reconnectPalette.ink }]}>Saved on this phone</Text>
                  </View>
                  <View style={[styles.redesignRow, { borderBottomColor: reconnectPalette.line }]}>
                    <View style={[styles.redesignDot, { backgroundColor: reconnectPalette.green }]} />
                    <Text style={[styles.redesignRowLabel, { color: reconnectPalette.ink }]}>Last saved</Text>
                    <Text style={[styles.redesignRowValue, { color: reconnectPalette.ink }]}>{savedTime}</Text>
                  </View>
                  <View style={[styles.redesignRow, { borderBottomColor: reconnectPalette.line }]}>
                    <View style={[styles.redesignDot, { backgroundColor: reconnectPalette.amber }]} />
                    <Text style={[styles.redesignRowLabel, { color: reconnectPalette.ink }]}>Proctor</Text>
                    <Text style={[styles.redesignRowValue, { color: reconnectPalette.ink }]}>Reconnecting…</Text>
                  </View>
                  <View style={[styles.redesignRow, { borderBottomWidth: 0 }]}>
                    <View style={[styles.redesignDot, { backgroundColor: reconnectPalette.green }]} />
                    <Text style={[styles.redesignRowLabel, { color: reconnectPalette.ink }]}>Wi-Fi</Text>
                    <Text style={[styles.redesignRowValue, { color: reconnectPalette.ink }]}>{wifiNetworkName || 'Exam Wi-Fi'}</Text>
                  </View>
                </View>

                <View style={[styles.redesignNote, { backgroundColor: reconnectPalette.amberBg }]}>
                  <Text style={[styles.redesignNoteText, { color: reconnectPalette.amber }]}>
                    {autoUnpinned
                      ? 'ⓘ  This is not a violation. The app was unpinned automatically so you are not stuck. Your timer, answers and flags are kept.'
                      : 'ⓘ  This is not a violation. Stay on the exam Wi-Fi; your timer, answers and flags are kept.'}
                  </Text>
                </View>

                {error ? (
                  <Text style={[styles.error, { color: theme.timer.red.text }]}>
                    {userFacingError(error, 'Unable to reconnect. Please try again.')}
                  </Text>
                ) : null}

                <Pressable
                  accessibilityRole="button"
                  disabled={loading}
                  onPress={() => void onRetry?.()}
                  style={({ pressed }) => [
                    styles.redesignBtn,
                    {
                      backgroundColor: reconnectPalette.primaryBtnBg,
                      borderColor: reconnectPalette.primaryBtnBg,
                      opacity: loading ? 0.6 : pressed ? 0.86 : 1,
                    },
                  ]}
                >
                  {loading ? (
                    <ActivityIndicator size="small" color={reconnectPalette.primaryBtnText} />
                  ) : (
                    <Text style={[styles.redesignBtnText, { color: reconnectPalette.primaryBtnText }]}>
                      Try reconnecting now
                    </Text>
                  )}
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  onPress={() => void onChangeWifiNetwork?.()}
                  style={({ pressed }) => [
                    styles.redesignBtn,
                    {
                      backgroundColor: reconnectPalette.secondaryBtnBg,
                      borderColor: reconnectPalette.secondaryBtnBorder,
                      borderWidth: 1.5,
                      opacity: pressed ? 0.86 : 1,
                    },
                  ]}
                >
                  <Text style={[styles.redesignBtnText, { color: reconnectPalette.secondaryBtnText }]}>
                    Change Wi-Fi connection
                  </Text>
                </Pressable>
              </>
            )
          ) : (
            // wifi_lost — or wrong_network/proctor_change after grace expiry (PIN required).
            <>
              <Text style={[styles.title, { color: theme.text }]}>{requiresPin ? 'Examination locked' : 'Reconnecting...'}</Text>
              <Text style={[styles.message, { color: theme.textSecondary }]}>
                {requiresPin
                  ? 'Disconnection exceeded 2 minutes. Campus Wi‑Fi must be restored and a proctor must issue a 6-digit PIN to unlock your exam.'
                  : 'Wi‑Fi connection lost. Attempting to reconnect automatically...'}
              </Text>

              {/* Grace period countdown — shown while not yet PIN-locked */}
              {!requiresPin && typeof graceSecondsRemaining === 'number' && graceSecondsRemaining > 0 && (
                <Text style={[styles.graceCountdown, { color: theme.timer.orange.text }]}>
                  {`Connection grace period: ${graceSecondsRemaining}s remaining.`}
                </Text>
              )}

              {requiresPin ? (
                <>
                  <View style={styles.pinInputGroup}>
                    <Text style={[styles.pinInputLabel, { color: theme.textSecondary }]}>6-digit reconnect PIN</Text>
                    <TextInput
                    value={code}
                    onChangeText={(text) => setCode(text.replace(/\D/g, '').slice(0, 6))}
                    keyboardType="number-pad"
                    maxLength={6}
                    placeholder="e.g. 482917"
                    placeholderTextColor={theme.textMuted}
                    editable={!loading}
                    autoFocus
                    style={[styles.pinInput, { backgroundColor: theme.surfaceAlt, borderColor: theme.border, color: theme.text }]}
                    />
                  </View>
                  {error ? (
                    <Text style={[styles.error, { color: theme.timer.red.text }]}>
                      {userFacingError(error, 'Invalid reconnect code. Please try again.')}
                    </Text>
                  ) : null}
                  {renderAction('Unlock & Resume', () => onSubmitCode(code.trim()), code.trim().length !== 6)}
                </>
              ) : (
                <>
                  <Text style={[styles.hint, { color: theme.textSecondary }]}>Connection interrupted. Your saved answers and examination progress are preserved while we reconnect.</Text>
                  {renderAction('Reconnect', onRetry, false, false, false, <RefreshCw size={18} color={theme.onAccent} />)}
                  {renderAction('Change Connection', onScanUpdatedQr, false, false, false, <QrCode size={18} color={theme.text} />, true)}
                  {onChangeWifiNetwork ? renderAction('Change Wi-Fi Network', onChangeWifiNetwork, false, false, false, <Wifi size={18} color={theme.text} />, true) : null}
                </>
              )}

              {requiresPin && onChangeWifiNetwork ? renderAction('Change Wi-Fi Network', onChangeWifiNetwork, false, false, false, <Wifi size={18} color={theme.text} />, true) : null}
              <Text style={[styles.disclaimer, { color: theme.textMuted }]}>Your answers remain saved locally on this phone.</Text>
            </>
          )}
          <View style={[styles.recoveryStatus, { borderColor: theme.border, backgroundColor: theme.surfaceAlt }]}>
            <Text style={[styles.statusText, { color: theme.textSecondary }]}>
              {`Wi-Fi network: ${wifiNetworkName || 'Name unavailable'}`}
            </Text>
            <Text style={[styles.statusText, { color: theme.textSecondary }]}>
              {savedTime
                ? `Last progress saved locally at ${savedTime}.`
                : 'Saving your current progress to this phone before recovery.'}
            </Text>
            {checkpointError ? (
              <>
                <Text accessibilityRole="alert" style={[styles.statusError, { color: theme.timer.red.text }]}>
                  {checkpointError}
                </Text>
                {onRetrySave
                  ? renderAction('Retry Save', onRetrySave, false, false, false, undefined, true)
                  : null}
              </>
            ) : null}
            {kioskReleaseError ? (
              <Text accessibilityRole="alert" style={[styles.statusError, { color: theme.timer.orange.text }]}>
                {kioskReleaseError}
              </Text>
            ) : null}
          </View>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  scroll: {
    flex: 1,
    width: '100%',
  },
  scrollContent: {
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  card: {
    width: '100%',
    maxWidth: 400,
    borderWidth: 1,
    borderRadius: 16,
    padding: 24,
    gap: 14,
    elevation: 4,
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.14,
    shadowRadius: 8,
  },
  iconWrap: {
    width: 64,
    height: 64,
    borderRadius: 32,
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'center',
  },
  title: {
    fontSize: 20,
    fontWeight: '800',
    textAlign: 'center',
  },
  message: {
    fontSize: 14,
    lineHeight: 21,
    fontWeight: '500',
    textAlign: 'center',
  },
  error: {
    fontSize: 13,
    fontWeight: '600',
    textAlign: 'center',
  },
  hint: {
    fontSize: 13,
    textAlign: 'center',
    fontWeight: '700',
  },
  disclaimer: {
    fontSize: 11,
    textAlign: 'center',
    marginTop: 8,
    fontWeight: '500',
  },
  graceCountdown: {
    fontSize: 13,
    textAlign: 'center',
    fontWeight: '700',
  },
  pinInputGroup: {
    width: '100%',
    gap: 6,
  },
  pinInputLabel: {
    fontSize: 13,
    fontWeight: '600',
  },
  pinInput: {
    minHeight: 52,
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 14,
    fontSize: 15,
  },
  recoveryStatus: {
    width: '100%',
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    gap: 7,
  },
  statusText: {
    fontSize: 12,
    lineHeight: 17,
    textAlign: 'center',
  },
  statusError: {
    fontSize: 12,
    lineHeight: 17,
    fontWeight: '600',
    textAlign: 'center',
  },
  actionButton: {
    width: '100%',
    minHeight: 48,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  actionContent: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 9,
  },
  actionText: {
    fontSize: 15,
    fontWeight: '600',
  },
  redesignHero: {
    alignItems: 'center',
    paddingTop: 4,
    gap: 6,
  },
  redesignRing: {
    width: 68,
    height: 68,
    borderRadius: 34,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 6,
  },
  redesignTitle: {
    fontSize: 20,
    fontWeight: '700',
    textAlign: 'center',
  },
  redesignSub: {
    fontSize: 14,
    lineHeight: 20,
    textAlign: 'center',
  },
  redesignCard: {
    width: '100%',
    borderRadius: 16,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 4,
  },
  redesignRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 11,
    borderBottomWidth: 1,
  },
  redesignDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
  redesignRowLabel: {
    fontSize: 14,
  },
  redesignRowValue: {
    marginLeft: 'auto',
    fontSize: 14,
    fontWeight: '600',
    textAlign: 'right',
  },
  redesignNote: {
    width: '100%',
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  redesignNoteText: {
    fontSize: 13,
    lineHeight: 18,
  },
  redesignBtn: {
    width: '100%',
    minHeight: 50,
    borderRadius: 14,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  redesignBtnText: {
    fontSize: 16,
    fontWeight: '600',
  },
});
