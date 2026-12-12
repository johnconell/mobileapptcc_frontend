import React, { useEffect } from 'react';
import {
  ActivityIndicator,
  BackHandler,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import {
  LockKeyholeOpen,
  ShieldCheck,
  TriangleAlert,
  Wifi,
  WifiOff,
} from 'lucide-react-native';
import type { UnpinRecoveryPhase } from '@/features/examinations/services/unpinRecoveryStateMachine';

const COLORS = {
  screen: '#14090A',
  band: '#A32D2D',
  bandText: '#FCEBEB',
  red: '#E24B4A',
  redSoft: '#F09595',
  redText: '#F7C1C1',
  circle: '#3A1010',
  barBorder: '#791F1F',
  boxFill: '#2A0D0D',
  boxBorder: '#A32D2D',
  reconnectBg: '#14161F',
  reconnectCard: '#1D2030',
  reconnectAccent: '#6366F1',
  reconnectText: '#F1F2F7',
  reconnectMuted: '#A4A9BD',
  white: '#FFFFFF',
};

interface UnpinnedViolationOverlayProps {
  visible: boolean;
  phase: UnpinRecoveryPhase;
  current: number;
  max: number;
  message: string;
  reconnectError?: string | null;
  pinError?: string | null;
  isBusy: boolean;
  onReturn: () => void;
  onRetryReconnect: () => void;
  onOpenWifiSettings: () => void;
  onAgreePin: () => void;
}

export function UnpinnedViolationOverlay({
  visible,
  phase,
  current,
  max,
  message,
  reconnectError,
  pinError,
  isBusy,
  onReturn,
  onRetryReconnect,
  onOpenWifiSettings,
  onAgreePin,
}: UnpinnedViolationOverlayProps) {
  const insets = useSafeAreaInsets();
  const shown = visible && phase !== 'EXAM';

  useEffect(() => {
    if (!shown) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => true);
    return () => subscription.remove();
  }, [shown]);

  const isReconnectOrPin = phase === 'RECONNECTING' || phase === 'APP_PIN';
  const bg = isReconnectOrPin ? COLORS.reconnectBg : COLORS.screen;
  const safeMax = Math.max(1, max);
  const safeCurrent = Math.max(0, Math.min(current, safeMax));

  return (
    <Modal
      visible={shown}
      animationType="none"
      transparent={false}
      statusBarTranslucent
      onRequestClose={() => undefined}
    >
      <View
        style={[styles.root, { backgroundColor: bg }]}
        accessibilityViewIsModal
        accessibilityLiveRegion="assertive"
      >
        <StatusBar style="light" backgroundColor={bg} />

        {phase === 'WARNING' || phase === 'VIOLATION' ? (
          <View style={[styles.band, { paddingTop: insets.top + 10 }]}>
            <TriangleAlert size={14} color={COLORS.bandText} />
            <Text style={styles.bandText}>
              {phase === 'WARNING' ? 'APP UNPINNED WARNING' : 'SECURITY VIOLATION RECORDED'}
            </Text>
          </View>
        ) : (
          <View style={{ height: insets.top + 16 }} />
        )}

        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.content}
          showsVerticalScrollIndicator={false}
          bounces={false}
        >
          {phase === 'WARNING' ? (
            <>
              <View style={styles.circle}>
                <LockKeyholeOpen size={36} color={COLORS.redSoft} />
              </View>
              <Text style={styles.title}>You unpinned the app</Text>
              <Text style={styles.body}>
                {message || 'You unpinned the app. Return to the exam.'}
              </Text>
              <View style={styles.box}>
                <Text style={styles.boxTitle}>App Pinning Required</Text>
                <Text style={styles.boxText}>
                  Return to the examination and re-pin the app to continue. Leaving or closing the
                  app now will record a security violation to your proctor.
                </Text>
              </View>
            </>
          ) : null}

          {phase === 'VIOLATION' ? (
            <>
              <View style={styles.circle}>
                <LockKeyholeOpen size={36} color={COLORS.redSoft} />
              </View>
              <Text style={styles.count}>
                VIOLATION {safeCurrent} OF {safeMax}
              </Text>
              <Text style={styles.title}>You left the examination.</Text>
              <Text style={styles.body}>
                Leaving the examination was recorded and reported to your proctor.
              </Text>
              <View
                style={styles.bars}
                accessibilityLabel={`${safeCurrent} of ${safeMax} violations`}
              >
                {Array.from({ length: safeMax }).map((_, index) => (
                  <View
                    key={index}
                    style={[styles.bar, index < safeCurrent ? styles.barOn : styles.barOff]}
                  />
                ))}
              </View>
              <View style={styles.box}>
                <Text style={styles.boxText}>
                  Your answers are saved. Tap Return to Examination to reconnect and re-pin the app.
                </Text>
              </View>
            </>
          ) : null}

          {phase === 'RECONNECTING' ? (
            <>
              <View style={styles.reconnectCircle}>
                {reconnectError ? (
                  <WifiOff size={34} color={COLORS.redSoft} />
                ) : (
                  <Wifi size={34} color={COLORS.reconnectAccent} />
                )}
              </View>
              {reconnectError ? (
                <>
                  <Text style={styles.title}>Could not reconnect</Text>
                  <Text style={styles.reconnectBody}>
                    Check that you are connected to the proctor’s Wi-Fi network, then retry.
                  </Text>
                </>
              ) : (
                <>
                  <ActivityIndicator
                    size="large"
                    color={COLORS.reconnectAccent}
                    style={{ marginBottom: 14 }}
                  />
                  <Text style={styles.title}>Reconnecting to the proctor...</Text>
                  <Text style={styles.reconnectBody}>
                    Verifying your examination connection. Your answers and timer are preserved.
                  </Text>
                </>
              )}
            </>
          ) : null}

          {phase === 'APP_PIN' ? (
            <>
              <View style={styles.reconnectCircle}>
                <ShieldCheck size={36} color={COLORS.reconnectAccent} />
              </View>
              <Text style={styles.title}>App Pinning Required</Text>
              <Text style={styles.reconnectBody}>
                To resume your examination, you must agree to pin the app on this device. You
                cannot skip this step.
              </Text>
              {pinError ? <Text style={styles.error}>{pinError}</Text> : null}
            </>
          ) : null}
        </ScrollView>

        <View
          style={[
            styles.footer,
            {
              backgroundColor: bg,
              paddingBottom: Math.max(insets.bottom, 14) + 6,
            },
          ]}
        >
          {phase === 'WARNING' || phase === 'VIOLATION' ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Return to Examination"
              accessibilityState={{ disabled: isBusy, busy: isBusy }}
              disabled={isBusy}
              onPress={onReturn}
              style={({ pressed }) => [
                styles.primaryButton,
                { backgroundColor: COLORS.red },
                pressed && !isBusy && styles.buttonPressed,
                isBusy && styles.buttonDisabled,
              ]}
            >
              {isBusy ? (
                <ActivityIndicator color={COLORS.white} size="small" />
              ) : (
                <Text style={styles.buttonText}>Return to Examination</Text>
              )}
            </Pressable>
          ) : null}

          {phase === 'RECONNECTING' && reconnectError ? (
            <View style={styles.buttonStack}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Retry"
                accessibilityState={{ disabled: isBusy, busy: isBusy }}
                disabled={isBusy}
                onPress={onRetryReconnect}
                style={({ pressed }) => [
                  styles.primaryButton,
                  { backgroundColor: COLORS.reconnectAccent },
                  pressed && !isBusy && styles.buttonPressed,
                  isBusy && styles.buttonDisabled,
                ]}
              >
                {isBusy ? (
                  <ActivityIndicator color={COLORS.white} size="small" />
                ) : (
                  <Text style={styles.buttonText}>Retry</Text>
                )}
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Open Wi-Fi settings"
                accessibilityState={{ disabled: isBusy }}
                disabled={isBusy}
                onPress={onOpenWifiSettings}
                style={({ pressed }) => [
                  styles.secondaryButton,
                  pressed && !isBusy && styles.buttonPressed,
                  isBusy && styles.buttonDisabled,
                ]}
              >
                <Text style={styles.secondaryButtonText}>Open Wi-Fi settings</Text>
              </Pressable>
            </View>
          ) : null}

          {phase === 'APP_PIN' ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="I Agree"
              accessibilityState={{ disabled: isBusy, busy: isBusy }}
              disabled={isBusy}
              onPress={onAgreePin}
              style={({ pressed }) => [
                styles.primaryButton,
                { backgroundColor: COLORS.reconnectAccent },
                pressed && !isBusy && styles.buttonPressed,
                isBusy && styles.buttonDisabled,
              ]}
            >
              {isBusy ? (
                <ActivityIndicator color={COLORS.white} size="small" />
              ) : (
                <Text style={styles.buttonText}>I Agree</Text>
              )}
            </Pressable>
          ) : null}

          <Text style={styles.saved}>Your answers are saved</Text>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  band: {
    backgroundColor: COLORS.band,
    paddingBottom: 9,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  bandText: {
    fontSize: 11,
    fontFamily: 'Poppins_600SemiBold',
    letterSpacing: 1.1,
    color: COLORS.bandText,
    textAlign: 'center',
  },
  scroll: {
    flex: 1,
  },
  content: {
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 22,
    paddingVertical: 24,
  },
  circle: {
    width: 78,
    height: 78,
    borderRadius: 39,
    backgroundColor: COLORS.circle,
    borderWidth: 2,
    borderColor: COLORS.red,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 16,
  },
  reconnectCircle: {
    width: 78,
    height: 78,
    borderRadius: 39,
    backgroundColor: COLORS.reconnectCard,
    borderWidth: 1,
    borderColor: '#2C3045',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 16,
  },
  count: {
    fontSize: 12,
    fontFamily: 'Poppins_600SemiBold',
    letterSpacing: 1,
    color: COLORS.redSoft,
    marginBottom: 4,
    textAlign: 'center',
  },
  title: {
    fontSize: 21,
    fontFamily: 'Poppins_700Bold',
    color: COLORS.white,
    textAlign: 'center',
    marginBottom: 8,
  },
  body: {
    fontSize: 14,
    fontFamily: 'Poppins_400Regular',
    lineHeight: 21,
    color: COLORS.redText,
    textAlign: 'center',
    marginBottom: 16,
  },
  reconnectBody: {
    fontSize: 14,
    fontFamily: 'Poppins_400Regular',
    lineHeight: 21,
    color: COLORS.reconnectMuted,
    textAlign: 'center',
    marginBottom: 16,
  },
  bars: {
    flexDirection: 'row',
    gap: 6,
    width: '100%',
    marginBottom: 14,
  },
  bar: {
    flex: 1,
    height: 9,
    borderRadius: 5,
  },
  barOn: {
    backgroundColor: COLORS.red,
  },
  barOff: {
    backgroundColor: COLORS.circle,
    borderWidth: 1,
    borderColor: COLORS.barBorder,
  },
  box: {
    width: '100%',
    backgroundColor: COLORS.boxFill,
    borderWidth: 1,
    borderColor: COLORS.boxBorder,
    borderRadius: 12,
    paddingVertical: 12,
    paddingHorizontal: 14,
  },
  boxTitle: {
    fontSize: 13,
    fontFamily: 'Poppins_600SemiBold',
    color: COLORS.white,
    textAlign: 'center',
    marginBottom: 4,
  },
  boxText: {
    fontSize: 13,
    fontFamily: 'Poppins_400Regular',
    lineHeight: 19,
    color: COLORS.bandText,
    textAlign: 'center',
  },
  error: {
    marginTop: 12,
    fontSize: 13,
    fontFamily: 'Poppins_500Medium',
    lineHeight: 19,
    color: COLORS.redSoft,
    textAlign: 'center',
  },
  footer: {
    paddingHorizontal: 20,
    paddingTop: 10,
    alignItems: 'center',
  },
  buttonStack: {
    width: '100%',
    gap: 10,
  },
  primaryButton: {
    width: '100%',
    minHeight: 52,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  secondaryButton: {
    width: '100%',
    minHeight: 52,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: COLORS.reconnectAccent,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  buttonPressed: {
    opacity: 0.82,
    transform: [{ scale: 0.985 }],
  },
  buttonDisabled: {
    opacity: 0.6,
  },
  buttonText: {
    fontSize: 16,
    fontFamily: 'Poppins_600SemiBold',
    color: COLORS.white,
    textAlign: 'center',
  },
  secondaryButtonText: {
    fontSize: 16,
    fontFamily: 'Poppins_600SemiBold',
    color: COLORS.reconnectText,
    textAlign: 'center',
  },
  saved: {
    fontSize: 11,
    fontFamily: 'Poppins_400Regular',
    color: COLORS.reconnectMuted,
    marginTop: 8,
    textAlign: 'center',
  },
});
