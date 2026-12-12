import React, { useEffect, useRef, useCallback } from 'react';
import {
  Animated,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { Check, Wifi, WifiOff } from 'lucide-react-native';
import { useThemeTokens } from '@/shared/contexts/ThemeContext';
import { getProctorReconnectTheme } from '@/features/examinations/services/unpinnedViolation';

export type ReconnectVariant = 'proctor' | 'connection';
export type ReconnectState = 'lost' | 'restored' | 'error' | 'max-offline';

interface ReconnectingOverlayProps {
  visible: boolean;
  variant: ReconnectVariant | null;
  state: ReconnectState | null;
  loading: boolean;
  waitingForProctor?: boolean;
  showQrFallback?: boolean;
  changingWifi?: boolean;
  error: string | null;
  actionError?: string | null;
  wifiNetworkName: string | null;
  lastSavedAt: string | null;
  reconnectCountdownSeconds: number;
  onTryReconnect: () => void | Promise<void>;
  onScanQrInstead?: () => void | Promise<void>;
  onChangeWifi: () => void | Promise<void>;
  onContinueExam: () => void | Promise<void>;
  onContactProctor: () => void | Promise<void>;
  onErrorAction: () => void | Promise<void>;
  onGoToLandingPage?: () => void | Promise<void>;
}

function formatLastSavedAt(lastSavedAt: string | null): string {
  if (!lastSavedAt) return 'Just now';
  if (!Number.isFinite(Date.parse(lastSavedAt))) return 'Just now';
  return new Date(lastSavedAt).toLocaleTimeString([], {
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function ReconnectingOverlay({
  visible,
  variant,
  state,
  loading = false,
  waitingForProctor = false,
  showQrFallback = false,
  changingWifi = false,
  error = null,
  actionError = null,
  wifiNetworkName = null,
  lastSavedAt = null,
  reconnectCountdownSeconds = 3,
  onTryReconnect,
  onScanQrInstead,
  onChangeWifi,
  onContinueExam,
  onContactProctor,
  onErrorAction,
  onGoToLandingPage,
}: ReconnectingOverlayProps) {
  const { isDark } = useThemeTokens();
  const palette = getProctorReconnectTheme(isDark);

  const spinAnim = useRef(new Animated.Value(0)).current;
  const pulseAnim = useRef(new Animated.Value(1)).current;

  const startAnimations = useCallback(() => {
    if (!visible || state !== 'lost') return;
    spinAnim.setValue(0);
    pulseAnim.setValue(1);
    Animated.loop(
      Animated.timing(spinAnim, {
        toValue: 1,
        duration: 1100,
        useNativeDriver: false,
      })
    ).start();
    Animated.loop(
      Animated.timing(pulseAnim, {
        toValue: 0.3,
        duration: 1200,
        useNativeDriver: false,
      })
    ).start();
  }, [visible, state, spinAnim, pulseAnim]);

  const stopAnimations = useCallback(() => {
    spinAnim.stopAnimation();
    pulseAnim.stopAnimation();
  }, [spinAnim, pulseAnim]);

  useEffect(() => {
    startAnimations();
    return stopAnimations;
  }, [startAnimations, stopAnimations]);

  const isLost = state === 'lost';
  const isRestored = state === 'restored';
  const isError = state === 'error';
  const isMaxOffline = state === 'max-offline';
  const isProctor = variant === 'proctor';
  const isConnection = variant === 'connection';

  const savedTime = formatLastSavedAt(lastSavedAt);

  const title =
    isError
      ? 'Connection error'
      : isMaxOffline
        ? 'Please raise your hand'
        : isRestored
          ? isProctor
            ? 'Reconnected to proctor'
            : 'Connection restored'
            : loading
              ? 'Reconnecting to proctor...'
              : isProctor
            ? 'Connection to the proctor was lost.'
              : 'Connection lost. Connect to the proctor’s Wi-Fi.';

  const subtext =
    isError
      ? error ?? 'Cannot reach the exam server. Please check your connection and try again.'
      : isMaxOffline
        ? 'Your connection has been lost for too long. Please raise your hand and contact the proctor. Your answers are saved on this phone.'
        : isRestored
          ? isProctor
            ? 'The proctor is back. Tap Pin and continue to re-pin and resume your exam.'
            : `Returning to your exam in ${reconnectCountdownSeconds} seconds.`
          : loading
            ? 'Searching for the proctor on your current Wi-Fi. Your exam progress is saved.'
            : waitingForProctor
              ? 'Still looking for the proctor... make sure you are on the same Wi-Fi.'
              : isProctor
            ? 'Reconnecting automatically. Stay on the exam Wi-Fi and keep this screen open.'
            : 'Trying to reconnect automatically. Move closer to the router and keep this screen open.';

  const renderStatusRows = () => {
    if (isRestored) {
      return (
        <View style={[styles.card, { backgroundColor: palette.card, borderColor: palette.line }]}>
          <View style={[styles.row, { borderBottomColor: palette.line }]}>
            <View style={[styles.dot, { backgroundColor: palette.green }]} />
            <Text style={[styles.rowLabel, { color: palette.ink }]}>
              {isProctor ? 'Same saved attempt' : 'Answers synced'}
            </Text>
            <Text style={[styles.rowValue, { color: palette.ink }]}>
              {isProctor ? 'Restored' : 'Up to date'}
            </Text>
          </View>
          <View style={[styles.row, { borderBottomColor: palette.line }]}>
            <View style={[styles.dot, { backgroundColor: palette.green }]} />
            <Text style={[styles.rowLabel, { color: palette.ink }]}>Question</Text>
            <Text style={[styles.rowValue, { color: palette.ink }]}>Where you left off</Text>
          </View>
          <View style={[styles.row, { borderBottomWidth: 0 }]}>
            <View style={[styles.dot, { backgroundColor: palette.green }]} />
            <Text style={[styles.rowLabel, { color: palette.ink }]}>Violations</Text>
            <Text style={[styles.rowValue, { color: palette.ink }]}>Unchanged</Text>
          </View>
        </View>
      );
    }

    if (isError || isMaxOffline) {
      return (
        <View style={[styles.card, { backgroundColor: palette.card, borderColor: palette.line }]}>
          <View style={styles.row}>
            <View style={[styles.dot, { backgroundColor: palette.amber }]} />
            <Text style={[styles.rowLabel, { color: palette.ink }]}>Status</Text>
            <Text style={[styles.rowValue, { color: palette.ink }]}>
              {isMaxOffline ? 'Max offline limit reached' : 'Reconnect failed'}
            </Text>
          </View>
        </View>
      );
    }

    const wifiValue = wifiNetworkName || (isProctor ? 'Exam Wi-Fi' : 'Not connected');
    const wifiDotColor = isProctor || wifiNetworkName ? palette.green : palette.amber;

    return (
      <View style={[styles.card, { backgroundColor: palette.card, borderColor: palette.line }]}>
        <View style={[styles.row, { borderBottomColor: palette.line }]}>
          <View style={[styles.dot, { backgroundColor: palette.green }]} />
          <Text style={[styles.rowLabel, { color: palette.ink }]}>Your answers</Text>
          <Text style={[styles.rowValue, { color: palette.ink }]}>Saved on this phone</Text>
        </View>
        <View style={[styles.row, { borderBottomColor: palette.line }]}>
          <View style={[styles.dot, { backgroundColor: palette.green }]} />
          <Text style={[styles.rowLabel, { color: palette.ink }]}>Last saved</Text>
          <Text style={[styles.rowValue, { color: palette.ink }]}>{savedTime}</Text>
        </View>
        <View style={[styles.row, { borderBottomColor: palette.line }]}>
          <Animated.View style={[styles.dot, { backgroundColor: palette.amber, opacity: pulseAnim }]} />
          <Text style={[styles.rowLabel, { color: palette.ink }]}>
            {isProctor ? 'Proctor' : 'Connection'}
          </Text>
          <Text style={[styles.rowValue, { color: palette.ink }]}>
            {waitingForProctor && !loading ? 'Still looking...' : 'Reconnecting…'}
          </Text>
        </View>
        <View style={[styles.row, { borderBottomWidth: 0 }]}>
          <View style={[styles.dot, { backgroundColor: wifiDotColor }]} />
          <Text style={[styles.rowLabel, { color: palette.ink }]}>Wi-Fi</Text>
          <Text style={[styles.rowValue, { color: palette.ink }]}>{wifiValue}</Text>
        </View>
      </View>
    );
  };

  const renderNote = () => {
    if (isRestored) {
      return (
        <View style={[styles.note, { backgroundColor: palette.greenBg }]}>
          <Text style={styles.noteIcon}>✓</Text>
          <Text style={[styles.noteText, { color: palette.green }]}>
            {isProctor
              ? 'Tap Pin and continue to re-pin and resume your exam.'
              : 'Your exam will resume automatically.'}
          </Text>
        </View>
      );
    }

    if (isError || isMaxOffline) {
      return (
        <View style={[styles.note, { backgroundColor: palette.amberBg }]}>
          <Text style={styles.noteIcon}>ⓘ</Text>
          <Text style={[styles.noteText, { color: palette.amber }]}>
            {isMaxOffline
              ? 'This is not a violation. Your answers are kept on this phone. Raise your hand and ask the proctor for help.'
              : 'This is not a violation. Your answers remain saved on this phone.'}
          </Text>
        </View>
      );
    }

    return (
      <View style={[styles.note, { backgroundColor: palette.amberBg }]}>
        <Text style={styles.noteIcon}>ⓘ</Text>
        <Text style={[styles.noteText, { color: palette.amber }]}>
          This is not a violation.
          {isProctor ? (
            <>
              {' '}
              The app was <Text style={styles.noteBold}>unpinned automatically</Text> so you are not stuck.
              Your timer, answers and flags are kept.
            </>
          ) : (
            <>
              {' '}
              Your timer, answers and flags are kept on this phone and will sync when you are back online.
            </>
          )}
        </Text>
      </View>
    );
  };

  const renderButtons = () => {
    if (isRestored) {
      return (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Pin and continue"
          onPress={() => void onContinueExam?.()}
          disabled={loading}
          style={[
            styles.btnMain,
            { backgroundColor: palette.indigo, borderColor: palette.indigo, opacity: loading ? 0.6 : 1 },
          ]}
        >
          <Text style={[styles.btnText, { color: '#ffffff' }]}>
            {loading ? 'Reconnecting…' : isProctor ? 'Pin and continue' : 'Continue exam now'}
          </Text>
        </Pressable>
      );
    }

    if (isError || isMaxOffline) {
      return (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={isMaxOffline ? 'Contact proctor' : 'Try again'}
            onPress={isMaxOffline ? () => void onContactProctor?.() : () => void onErrorAction?.()}
            disabled={loading}
            style={[
              styles.btnMain,
              { backgroundColor: palette.indigo, borderColor: palette.indigo, opacity: loading ? 0.6 : 1 },
            ]}
          >
            <Text style={[styles.btnText, { color: '#ffffff' }]}>
              {loading ? 'Reconnecting…' : isMaxOffline ? 'Raise hand / contact proctor' : 'Try again'}
            </Text>
          </Pressable>
          {onGoToLandingPage ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Go to Landing Page"
              onPress={() => void onGoToLandingPage()}
              style={styles.btnLink}
            >
              <Text style={[styles.btnText, { color: palette.indigo }]}>Go to Landing Page</Text>
            </Pressable>
          ) : null}
        </>
      );
    }

    return (
      <>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Reconnect"
          onPress={() => void onTryReconnect?.()}
          disabled={loading}
          style={[
            styles.btnMain,
            { backgroundColor: palette.indigo, borderColor: palette.indigo, opacity: loading ? 0.6 : 1 },
          ]}
        >
          {loading ? (
            <View style={styles.btnLoading}>
              <Animated.View style={[styles.spinner, { transform: [{ rotate: spinAnim.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] }) }] }]} />
              <Text style={[styles.btnText, { color: '#ffffff' }]}>Reconnecting…</Text>
            </View>
          ) : (
            <Text style={[styles.btnText, { color: palette.primaryBtnText }]}>Reconnect</Text>
          )}
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={changingWifi ? 'Opening connection settings' : 'Change Connection'}
          onPress={() => void onChangeWifi?.()}
          disabled={changingWifi}
          style={[
            styles.btnOutline,
            { borderColor: palette.indigo, opacity: changingWifi ? 0.6 : 1 },
          ]}
        >
          <Text style={[styles.btnText, { color: palette.indigo }]}>
            {changingWifi ? 'Opening settings…' : 'Change Connection'}
          </Text>
        </Pressable>
        {showQrFallback ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Scan QR instead"
            onPress={() => void onScanQrInstead?.()}
            style={styles.btnLink}
          >
            <Text style={[styles.btnText, { color: palette.indigo }]}>Scan QR instead</Text>
          </Pressable>
        ) : null}
        {onGoToLandingPage ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Go to Landing Page"
            onPress={() => void onGoToLandingPage()}
            style={styles.btnLink}
          >
            <Text style={[styles.btnText, { color: palette.indigo }]}>Go to Landing Page</Text>
          </Pressable>
        ) : null}
      </>
    );
  };

  const heroIcon = isRestored ? (
    <Check size={34} color={palette.green} strokeWidth={2.5} />
  ) : isConnection ? (
    <WifiOff size={34} color={palette.amber} />
  ) : (
    <Wifi size={34} color={palette.amber} />
  );

  const ringBg = isRestored ? palette.greenBg : palette.amberBg;

  return (
    <View
      style={[styles.screen, { backgroundColor: palette.bg }]}
      accessibilityViewIsModal
      accessibilityLiveRegion="assertive"
    >
        <ScrollView
          contentContainerStyle={styles.scrollContent}
          showsVerticalScrollIndicator={false}
          scrollEnabled={visible}
        >
          {visible ? (
            <View style={styles.phoneContainer}>
              <View style={styles.hero}>
                <View style={[styles.ring, { backgroundColor: ringBg }]}>
                  {isLost ? (
                    <Animated.View style={[styles.spinRing, { transform: [{ rotate: spinAnim.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] }) }] }]} />
                  ) : null}
                  {heroIcon}
                </View>
                <Text style={[styles.title, { color: palette.ink }]}>{title}</Text>
                <Text style={[styles.sub, { color: palette.mute }]}>{subtext}</Text>
              </View>

              {renderStatusRows()}

              {renderNote()}

              {actionError ? (
                <Text
                  accessibilityRole="alert"
                  style={[styles.actionError, { color: palette.amber }]}
                >
                  {actionError}
                </Text>
              ) : null}

              <View style={styles.spacer} />

              {renderButtons()}
            </View>
          ) : null}
        </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  scrollContent: {
    flexGrow: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  phoneContainer: {
    width: '100%',
    maxWidth: 340,
    paddingHorizontal: 16,
    paddingVertical: 24,
    alignItems: 'center',
  },
  hero: {
    alignItems: 'center',
    marginBottom: 12,
  },
  ring: {
    width: 72,
    height: 72,
    borderRadius: 36,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 12,
    position: 'relative',
  },
  spinRing: {
    position: 'absolute',
    top: -5,
    left: -5,
    right: -5,
    bottom: -5,
    borderRadius: 41,
    borderWidth: 3,
    borderColor: 'transparent',
    borderTopColor: '#b45309',
  },
  title: {
    fontSize: 20,
    fontWeight: '700',
    textAlign: 'center',
    marginBottom: 6,
  },
  sub: {
    fontSize: 14,
    lineHeight: 21,
    color: '#5d6477',
    textAlign: 'center',
    marginBottom: 14,
  },
  card: {
    width: '100%',
    borderWidth: 1,
    borderRadius: 16,
    paddingHorizontal: 14,
    paddingVertical: 6,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 11,
    borderBottomWidth: 1,
  },
  dot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    flexShrink: 0,
  },
  rowLabel: {
    fontSize: 14,
    flex: 1,
    minWidth: 0,
  },
  rowValue: {
    fontSize: 14,
    fontWeight: '600',
    textAlign: 'right',
  },
  note: {
    width: '100%',
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    flexDirection: 'row',
    gap: 8,
    alignItems: 'flex-start',
    marginBottom: 14,
  },
  noteIcon: {
    fontSize: 13,
    lineHeight: 18,
  },
  noteText: {
    fontSize: 13,
    lineHeight: 18,
    flex: 1,
    minWidth: 0,
  },
  noteBold: {
    fontWeight: '700',
  },
  actionError: {
    width: '100%',
    fontSize: 13,
    lineHeight: 18,
    marginBottom: 12,
  },
  spacer: {
    flex: 1,
  },
  btnMain: {
    width: '100%',
    minHeight: 50,
    borderRadius: 14,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
    marginBottom: 10,
  },
  btnOutline: {
    width: '100%',
    minHeight: 50,
    borderRadius: 14,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  btnLink: {
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
    marginTop: 4,
  },
  btnLoading: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  spinner: {
    width: 20,
    height: 20,
  },
  btnText: {
    fontSize: 16,
    fontWeight: '600',
  },
});
