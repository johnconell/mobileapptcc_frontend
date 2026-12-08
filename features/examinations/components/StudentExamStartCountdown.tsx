import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { usePathname, useRouter } from 'expo-router';
import { usePracticeStore } from '@/features/practice/practiceStore';
import { useExamStartCountdownStore } from '@/features/examinations/stores/examStartCountdownStore';

export function StudentExamStartCountdown() {
  const pathname = usePathname();
  const router = useRouter();
  const startAt = useExamStartCountdownStore((state) => state.startAt);
  const clockOffsetMs = useExamStartCountdownStore((state) => state.clockOffsetMs);
  const clockOffsetReady = useExamStartCountdownStore((state) => state.clockOffsetReady);
  const clear = useExamStartCountdownStore((state) => state.clear);
  const [now, setNow] = useState(Date.now());
  const [dismissedStartAt, setDismissedStartAt] = useState<string | null>(null);
  const resetPractice = usePracticeStore((state) => state.resetPractice);
  const practiceRoute = pathname.startsWith('/practice/');
  const remainingMs = startAt && clockOffsetReady ? Date.parse(startAt) - (now + clockOffsetMs) : null;
  const visible = Boolean(startAt && remainingMs !== null && remainingMs > 0 && dismissedStartAt !== startAt);
  const count = remainingMs === null ? 0 : Math.max(1, Math.ceil(remainingMs / 1000));

  useEffect(() => {
    if (!startAt) return;
    const timer = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(timer);
  }, [startAt]);

  useEffect(() => {
    if (!startAt || !clockOffsetReady || remainingMs === null || remainingMs > 0) return;
    setDismissedStartAt(startAt);
    clear();
    if (practiceRoute) {
      resetPractice();
      router.replace('/(student)/lobby' as any);
    }
  }, [startAt, clockOffsetReady, remainingMs, clear, practiceRoute, resetPractice, router]);

  useEffect(() => {
    if (!startAt) setDismissedStartAt(null);
  }, [startAt]);

  if (!visible) return null;

  return (
    <View style={styles.overlay} accessibilityViewIsModal accessibilityRole="alert">
      <Text style={styles.title}>Exam starting in</Text>
      <Text accessibilityLiveRegion="assertive" style={styles.count}>{count}</Text>
      <Text style={styles.caption}>Please get ready</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 50000,
    elevation: 50,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
    backgroundColor: '#151515',
  },
  title: { color: '#FFFFFF', fontSize: 26, fontWeight: '600', textAlign: 'center' },
  count: { color: '#FFFFFF', fontSize: 112, lineHeight: 132, fontWeight: '700', textAlign: 'center' },
  caption: { color: '#FFFFFF', fontSize: 17, opacity: 0.85, textAlign: 'center' },
});
