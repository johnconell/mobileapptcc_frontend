import React, { useEffect, useRef } from 'react';
import {
  Animated,
  BackHandler,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { AlertCircle, ArrowLeft, LockKeyholeOpen, TriangleAlert } from 'lucide-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import {
  consumeViolationOverlayBack,
  createViolationWarningContent,
} from '@/features/examinations/services/violationWarning';

const C = {
  screen: '#14090A',
  band: '#A32D2D',
  bandText: '#FCEBEB',
  red: '#E24B4A',
  redSoft: '#F09595',
  redText: '#F7C1C1',
  circle: '#3A1010',
  barEmptyBorder: '#791F1F',
  boxFill: '#2A0D0D',
  boxBorder: '#A32D2D',
  white: '#FFFFFF',
};

interface ViolationWarningScreenProps {
  visible: boolean;
  current: number;
  max: number;
  title: string;
  message: string;
  error?: string | null;
  isBusy?: boolean;
  onReturn: () => void;
  secondaryAction?: { label: string; onPress: () => void };
}

export function ViolationWarningScreen({
  visible,
  current,
  max,
  title,
  message,
  error,
  isBusy = false,
  onReturn,
  secondaryAction,
}: ViolationWarningScreenProps) {
  const insets = useSafeAreaInsets();
  const scale = useRef(new Animated.Value(0.6)).current;
  const content = createViolationWarningContent(current, max);
  const shown = visible && content !== null;

  useEffect(() => {
    if (!shown) return;
    scale.setValue(0.6);
    Animated.spring(scale, { toValue: 1, friction: 5, useNativeDriver: true }).start();
  }, [scale, shown, current]);

  useEffect(() => {
    if (!shown) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => consumeViolationOverlayBack(shown));
    return () => subscription.remove();
  }, [shown]);

  if (!shown || !content) return null;

  return (
    <View style={styles.root} accessibilityViewIsModal accessibilityLiveRegion="assertive">
      <StatusBar style="light" backgroundColor={C.screen} />
      <View style={[styles.band, { paddingTop: insets.top + 10 }]}>
        <TriangleAlert size={14} color={C.bandText} />
        <Text style={styles.bandText}>SECURITY VIOLATION RECORDED</Text>
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
        bounces={false}
      >
        <Animated.View style={[styles.circle, { transform: [{ scale }] }]}>
          <LockKeyholeOpen size={38} color={C.redSoft} />
        </Animated.View>

        <Text style={styles.count}>{content.counterLabel}</Text>
        <Text style={styles.title}>{title}</Text>
        <Text style={styles.body}>{message}</Text>

        <View style={styles.bars} accessibilityLabel={`${content.current} of ${content.max} violations`}>
          {Array.from({ length: content.max }).map((_, index) => (
            <View key={index} style={[styles.bar, index < content.current ? styles.barOn : styles.barOff]} />
          ))}
        </View>
        <Text style={styles.left}>{content.remainingLabel}</Text>

        <View style={[styles.box, content.isLastWarning && styles.boxLastWarning]}>
          <AlertCircle size={18} color={C.red} style={styles.boxIcon} />
          <Text style={styles.boxText}>{content.consequence}</Text>
        </View>
        {error ? <Text style={styles.error}>{error}</Text> : null}
      </ScrollView>

      <View style={[styles.footer, { paddingBottom: Math.max(insets.bottom, 12) + 4 }]}>
        <Pressable
          onPress={onReturn}
          disabled={isBusy}
          accessibilityRole="button"
          accessibilityLabel="Return to examination"
          style={({ pressed }) => [styles.button, pressed && styles.buttonPressed, isBusy && styles.buttonBusy]}
        >
          <ArrowLeft size={20} color={C.white} />
          <Text style={styles.buttonText}>Return to examination</Text>
        </Pressable>
        {secondaryAction ? (
          <Pressable
            onPress={secondaryAction.onPress}
            accessibilityRole="button"
            style={styles.secondaryButton}
          >
            <Text style={styles.secondaryButtonText}>{secondaryAction.label}</Text>
          </Pressable>
        ) : null}
        <Text style={styles.saved}>Your answers are saved</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { ...StyleSheet.absoluteFillObject, backgroundColor: C.screen, zIndex: 999, elevation: 999 },
  band: {
    backgroundColor: C.band,
    paddingBottom: 9,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  bandText: { fontSize: 11, fontWeight: '600', letterSpacing: 1.2, color: C.bandText, textAlign: 'center' },
  scroll: { flex: 1 },
  content: { flexGrow: 1, alignItems: 'center', paddingHorizontal: 20, paddingTop: 24, paddingBottom: 12 },
  circle: {
    width: 80,
    height: 80,
    borderRadius: 40,
    backgroundColor: C.circle,
    borderWidth: 3,
    borderColor: C.red,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 14,
  },
  count: { fontSize: 12, fontWeight: '600', letterSpacing: 1, color: C.redSoft, marginBottom: 4, textAlign: 'center' },
  title: { fontSize: 21, fontWeight: '600', color: C.white, textAlign: 'center', marginBottom: 8 },
  body: { fontSize: 13, lineHeight: 20, color: C.redText, textAlign: 'center', marginBottom: 16 },
  bars: { flexDirection: 'row', gap: 6, width: '100%', marginBottom: 6 },
  bar: { flex: 1, height: 9, borderRadius: 5 },
  barOn: { backgroundColor: C.red },
  barOff: { backgroundColor: C.circle, borderWidth: 1, borderColor: C.barEmptyBorder },
  left: { fontSize: 12, color: C.redSoft, marginBottom: 16, textAlign: 'center' },
  box: {
    width: '100%',
    flexDirection: 'row',
    gap: 8,
    alignItems: 'flex-start',
    backgroundColor: C.boxFill,
    borderWidth: 1,
    borderColor: C.boxBorder,
    borderRadius: 12,
    paddingVertical: 10,
    paddingHorizontal: 12,
  },
  boxLastWarning: { borderColor: C.red },
  boxIcon: { marginTop: 1 },
  boxText: { flex: 1, fontSize: 12, lineHeight: 18, color: C.bandText },
  error: { marginTop: 12, fontSize: 13, lineHeight: 19, color: C.redSoft, textAlign: 'center' },
  footer: { paddingHorizontal: 18, paddingTop: 8, alignItems: 'center', backgroundColor: C.screen },
  button: {
    width: '100%',
    minHeight: 50,
    borderRadius: 12,
    backgroundColor: C.red,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 12,
  },
  buttonPressed: { opacity: 0.85, transform: [{ scale: 0.98 }] },
  buttonBusy: { opacity: 0.7 },
  buttonText: { fontSize: 15, fontWeight: '600', color: C.white, textAlign: 'center', flexShrink: 1 },
  secondaryButton: { minHeight: 40, justifyContent: 'center', paddingHorizontal: 12 },
  secondaryButtonText: { color: C.redSoft, fontSize: 14, fontWeight: '600', textAlign: 'center' },
  saved: { fontSize: 11, color: C.redSoft, marginTop: 4, textAlign: 'center' },
});
