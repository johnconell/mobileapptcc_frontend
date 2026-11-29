import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  Keyboard,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import Animated, {
  Easing,
  cancelAnimation,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import { usePathname } from 'expo-router';
import type { TutorialStep } from '@/features/tutorial/tutorialTypes';
import { NavigatorTutorialLayoutContext } from '@/shared/components/ui/QuestionNavigatorSheet';

type Rect = { x: number; y: number; width: number; height: number };
export type TargetSource = 'screen' | 'modal';
export type TargetNode = { node: { measureInWindow?: (cb: (x: number, y: number, width: number, height: number) => void) => void } | null; source: TargetSource };
export type TargetMeasurement = { found: boolean; rect: Rect | null; rawRect: Rect | null };

export interface TutorialContextValue {
  targetVersion: number;
  steps: readonly TutorialStep[];
  routes: readonly string[];
  stepIndex: number;
  registerTarget: (id: string, node: TargetNode['node'], source: TargetSource) => void;
  targetRect: (id: string, callback: (result: TargetMeasurement) => void) => void;
  currentTarget: string | null;
  currentAction: boolean;
  currentSource: TargetSource;
  runTargetAction: (id: string, action: () => void) => void;
  advance: () => void;
  skip: () => void;
  finish: () => void;
  pause: (paused: boolean) => void;
  remeasure: () => void;
  active: boolean;
}

export const TutorialContext = createContext<TutorialContextValue | null>(null);

export function useTutorialTarget(id: string, source: TargetSource = 'screen') {
  const context = useContext(TutorialContext);
  const registerTarget = context?.registerTarget;
  const ref = useCallback((node: TargetNode['node']) => {
    registerTarget?.(id, node, source);
  }, [registerTarget, id, source]);
  return {
    ref,
    isActive: Boolean(context?.active && context.currentTarget === id),
    active: Boolean(context?.active),
    run: (action: () => void) => context ? context.runTargetAction(id, action) : action(),
    skip: () => context?.skip(),
    finish: () => context?.finish(),
    remeasure: () => context?.remeasure(),
  };
}
export function CoachMarkHost({ source, targetVersion }: { source: TargetSource; targetVersion: number }) {
  const context = useContext(TutorialContext);
  const navigatorLayout = useContext(NavigatorTutorialLayoutContext);
  const pathname = usePathname();
  const { width, height } = useWindowDimensions();
  const reducedMotion = useReducedMotion();
  const rootRef = useRef<View>(null);
  const [rect, setRect] = useState<Rect | null>(null);
  const [fallback, setFallback] = useState(false);
  const [tipHeight, setTipHeight] = useState(0);
  const [shownIndex, setShownIndex] = useState(-1);
  const x = useSharedValue(0); const y = useSharedValue(0);
  const w = useSharedValue(0); const h = useSharedValue(0);
  const tipTop = useSharedValue(0); const tipOpacity = useSharedValue(0);
  const pulse = useSharedValue(0);
  const arrowBounce = useSharedValue(0);
  const active = context?.active ?? false;
  const targetRect = context?.targetRect;
  const steps = context?.steps ?? [];
  const index = context?.stepIndex ?? -1;
  const step = steps[index];
  const isJumpAnywhereStep = step?.target === 'tutorial-question-5' && source === 'modal';
  const isCorrectHost = context?.currentSource === source;
  const expectedRoute = context?.routes[index];
  const stepLogs = useRef(new Set<string>());
  const advancedStep = useRef<number | null>(null);

  const placeTip = useCallback((target: Rect, cardHeight: number) => {
    if (cardHeight <= 0) return;
    if (isJumpAnywhereStep && navigatorLayout.sheetTop !== null) {
      return Math.max(12, navigatorLayout.sheetTop - cardHeight - 12);
    }
    // Confirmation keeps its agreement checkbox and continue button in a
    // sticky footer. Keep the coach mark above that footer so it cannot cover
    // the control the student needs to tap on compact screens.
    if (step?.target === 'tutorial-agree' || step?.target === 'live-tutorial-agree' || step?.target === 'live-tutorial-continue') return 12;
    const topRoom = target.y - 26 - 10;
    const bottomRoom = height - target.y - target.height - 26 - 10;
    const canAbove = topRoom >= cardHeight;
    const canBelow = bottomRoom >= cardHeight;
    const lowerHalf = target.y + target.height / 2 > height / 2;
    let top = lowerHalf
      ? (canAbove ? target.y - 26 - cardHeight : target.y + target.height + 26)
      : (canBelow ? target.y + target.height + 26 : target.y - 26 - cardHeight);
    if (!canAbove && !canBelow) {
      top = topRoom >= bottomRoom ? target.y - 26 - cardHeight : target.y + target.height + 26;
    }
    return Math.max(10, Math.min(height - cardHeight - 10, top));
  }, [height, step?.target, isJumpAnywhereStep, navigatorLayout.sheetTop]);

  const measure = useCallback(() => {
    if (!targetRect || !step || !active || !isCorrectHost || pathname !== expectedRoute) return;
    targetRect(step.target, (measurement) => {
      if (!measurement.rect) return;
      rootRef.current?.measureInWindow((rootX, rootY) => {
        const local = { ...measurement.rect!, x: measurement.rect!.x - rootX, y: measurement.rect!.y - rootY };
        setRect(local);
        setFallback(false);
        const ringPadding = isJumpAnywhereStep ? 4 : 5;
        x.value = reducedMotion ? local.x - ringPadding : withTiming(local.x - ringPadding, { duration: 350, easing: Easing.out(Easing.ease) });
        y.value = reducedMotion ? local.y - ringPadding : withTiming(local.y - ringPadding, { duration: 350, easing: Easing.out(Easing.ease) });
        w.value = reducedMotion ? local.width + ringPadding * 2 : withTiming(local.width + ringPadding * 2, { duration: 350, easing: Easing.out(Easing.ease) });
        h.value = reducedMotion ? local.height + ringPadding * 2 : withTiming(local.height + ringPadding * 2, { duration: 350, easing: Easing.out(Easing.ease) });
        // The card's onLayout handler positions it using its measured height.
        // Keep the target measurement independent of card layout so changing
        // tipHeight cannot restart the reveal effect.
        const top = placeTip(local, 0);
        const resolvedTop = top ?? 10;
        tipTop.value = reducedMotion ? resolvedTop : withTiming(resolvedTop, { duration: 450, easing: Easing.bezier(0.3, 0.7, 0.2, 1) });
        setShownIndex(index);
        tipOpacity.value = reducedMotion ? 1 : withDelay(230, withTiming(1, { duration: 220 }));
      });
    });
  }, [targetRect, step, active, isCorrectHost, pathname, expectedRoute, reducedMotion, placeTip, index, x, y, w, h, tipTop, tipOpacity, isJumpAnywhereStep]);

  useEffect(() => {
    if (!active || !step || !isCorrectHost || pathname !== expectedRoute) {
      setRect(null);
      setFallback(false);
      tipOpacity.value = 0;
      return;
    }
    let cancelled = false;
    let resolved = false;
    let frame = 0;
    let startTimer: ReturnType<typeof setTimeout> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let lastMeasurement: TargetMeasurement = { found: false, rect: null, rawRect: null };
    const startedAt = Date.now();
    const logResult = (measurement: TargetMeasurement) => {
      if (!__DEV__) return;
      const key = `${index}:${pathname}`;
      if (stepLogs.current.has(key)) return;
      stepLogs.current.add(key);
      console.info('[PracticeTutorial] step target', {
        step: index + 1,
        route: pathname,
        targetFound: measurement.found ? 'yes' : 'no',
        rect: measurement.rect ?? measurement.rawRect,
      });
    };
    setRect(null);
    setFallback(false);
    setShownIndex(index);
    tipOpacity.value = reducedMotion ? 0 : withTiming(0, { duration: 220 });
    const revealFallback = (measurement: TargetMeasurement) => {
      if (cancelled || resolved) return;
      resolved = true;
      logResult(measurement);
      setFallback(true);
      setShownIndex(index);
      const centerTop = Math.max(12, (height - 250) / 2);
      tipTop.value = reducedMotion ? centerTop : withTiming(centerTop, { duration: 250 });
      tipOpacity.value = reducedMotion ? 1 : withTiming(1, { duration: 220 });
    };
    const poll = () => {
      if (cancelled) return;
      if (pathname === expectedRoute && targetRect) {
        targetRect(step.target, (measurement) => {
          if (cancelled) return;
          lastMeasurement = measurement;
          if (measurement.rect) {
            resolved = true;
            if (deadlineTimer) clearTimeout(deadlineTimer);
            logResult(measurement);
            measure();
            return;
          }
          if (Date.now() - startedAt >= 1000) {
            revealFallback(measurement);
            return;
          }
          frame = requestAnimationFrame(poll);
        });
        return;
      }
      if (Date.now() - startedAt >= 1000) {
        revealFallback(lastMeasurement);
        return;
      }
      frame = requestAnimationFrame(poll);
    };
    startTimer = setTimeout(poll, reducedMotion ? 0 : 360);
    deadlineTimer = setTimeout(() => revealFallback(lastMeasurement), 1000);
    return () => {
      cancelled = true;
      if (startTimer) clearTimeout(startTimer);
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [active, index, step, isCorrectHost, targetVersion, width, height, pathname, expectedRoute, targetRect, measure, reducedMotion, tipOpacity, tipTop]);

  useEffect(() => {
    if (reducedMotion || !active) { cancelAnimation(pulse); pulse.value = 0; return; }
    pulse.value = withRepeat(withSequence(withTiming(1, { duration: 700 }), withTiming(0, { duration: 700 })), -1, false);
    return () => cancelAnimation(pulse);
  }, [active, reducedMotion, pulse]);

  useEffect(() => {
    if (reducedMotion || !active || !step?.action || !rect) {
      cancelAnimation(arrowBounce);
      arrowBounce.value = 0;
      return;
    }
    arrowBounce.value = withRepeat(
      withSequence(withTiming(1, { duration: 420, easing: Easing.inOut(Easing.ease) }), withTiming(0, { duration: 420, easing: Easing.inOut(Easing.ease) })),
      -1,
      false,
    );
    return () => cancelAnimation(arrowBounce);
  }, [active, step?.action, rect, reducedMotion, arrowBounce]);

  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const a = Keyboard.addListener(showEvent, measure);
    const b = Keyboard.addListener(hideEvent, measure);
    return () => { a.remove(); b.remove(); };
  }, [measure]);

  const ringStyle = useAnimatedStyle(() => ({
    left: x.value, top: y.value, width: w.value, height: h.value,
    shadowRadius: reducedMotion ? 22 : 22 + pulse.value * 8,
    shadowOpacity: 0.55 - pulse.value * 0.18,
  }));
  const tipStyle = useAnimatedStyle(() => ({ top: tipTop.value, opacity: tipOpacity.value }));
  const arrowPointsDown = Boolean(rect && (placeTip(rect, tipHeight) ?? 0) + tipHeight / 2 < rect.y);
  const arrowLeft = rect ? Math.max(12, Math.min(width - 56, rect.x + rect.width / 2 - 21)) : 12;
  // Anchor the pointer beside its target. Positioning it beside the tooltip
  // leaves a large gap on confirmation screens where the card stays at top.
  const arrowTop = rect
    ? (arrowPointsDown ? rect.y - (isJumpAnywhereStep ? 18 : 42) : rect.y + rect.height - 4)
    : 0;
  const arrowStyle = useAnimatedStyle(() => ({
    top: arrowTop,
    left: arrowLeft,
    transform: [{ translateY: (arrowPointsDown ? 1 : -1) * arrowBounce.value * 7 }],
  }));
  const displayedStep = steps[shownIndex];

  if (!active || !step || !isCorrectHost || pathname !== expectedRoute) return null;
  const overlayVisible = Boolean((rect || fallback) && displayedStep);
  const left = rect ? Math.max(0, rect.x - 5) : 0;
  const top = rect ? Math.max(0, rect.y - 5) : 0;
  const right = rect ? Math.min(width, rect.x + rect.width + 5) : width;
  const bottom = rect ? Math.min(height, rect.y + rect.height + 5) : height;
  const targetIsAction = fallback ? false : displayedStep?.action;
  const blocker = (key: string, style: object) => <Pressable key={key} onPress={() => undefined} style={[isJumpAnywhereStep ? styles.touchBlocker : styles.scrim, style]} />;

  return (
    <View ref={rootRef} pointerEvents={overlayVisible ? 'box-none' : 'none'} style={[StyleSheet.absoluteFill, styles.overlayRoot]}>
      {overlayVisible && rect ? <>
        {blocker('top', { left: 0, top: 0, right: 0, height: top })}
        {blocker('left', { left: 0, top, width: left, bottom: Math.max(0, height - bottom) })}
        {blocker('right', { right: 0, top, left: right, bottom: Math.max(0, height - bottom) })}
        {blocker('bottom', { left: 0, right: 0, top: bottom, bottom: 0 })}
        {!targetIsAction ? blocker('target', { left, top, width: right - left, height: bottom - top, backgroundColor: 'transparent' }) : null}
        <Animated.View pointerEvents="none" style={[styles.ring, isJumpAnywhereStep && styles.jumpAnywhereRing, ringStyle]} />
      </> : overlayVisible ? blocker('fallback-scrim', { left: 0, top: 0, right: 0, bottom: 0 }) : null}
      {overlayVisible && targetIsAction && rect ? <Animated.Text pointerEvents="none" style={[styles.directionArrow, isJumpAnywhereStep && styles.jumpAnywhereArrow, arrowStyle, { color: isJumpAnywhereStep ? '#E8B84A' : '#F3D48A' }]} accessibilityLabel="Animated arrow pointing to the highlighted control">
        {arrowPointsDown ? '\u2193' : '\u2191'}
      </Animated.Text> : null}
      {overlayVisible && displayedStep ? <Animated.View
        onLayout={(event) => {
          const nextHeight = event.nativeEvent.layout.height;
          if (nextHeight !== tipHeight) setTipHeight(nextHeight);
          const nextTop = rect ? placeTip(rect, nextHeight) : Math.max(12, (height - nextHeight) / 2);
          if (nextTop !== undefined) tipTop.value = reducedMotion ? nextTop : withTiming(nextTop, { duration: 450, easing: Easing.bezier(0.3, 0.7, 0.2, 1) });
        }}
          style={[styles.tip, isJumpAnywhereStep && styles.jumpAnywhereTip, { left: 12, right: 12 }, tipStyle]}
      >
        <View style={styles.meta}><View style={styles.progressTrack}><View style={[styles.progressFill, { width: `${isJumpAnywhereStep ? (12 / 13) * 100 : ((shownIndex + 1) / steps.length) * 100}%` }]} /></View><Text style={styles.counter}>{isJumpAnywhereStep ? '12 of 13' : `${shownIndex + 1} of ${steps.length}`}</Text></View>
        <Text style={styles.title}>{displayedStep.title}</Text>
        <Text style={styles.body}>{displayedStep.body}</Text>
        <View style={styles.actions}>
          <Pressable onPress={() => context?.skip()} accessibilityRole="button"><Text style={styles.skip}>Skip tutorial</Text></Pressable>
          {displayedStep.action && !fallback ? <View style={styles.actionPill}><Text style={styles.actionText}>{isJumpAnywhereStep ? 'Tap 5' : 'Tap the glowing item'}</Text></View> : <Pressable onPress={() => {
            if (advancedStep.current === shownIndex) return;
            advancedStep.current = shownIndex;
            context?.advance();
          }} style={styles.next}><Text style={styles.nextText}>Next</Text></Pressable>}
        </View>
        {displayedStep.final ? <Pressable onPress={() => context?.finish()} accessibilityRole="button" style={styles.finishTutorial}>
          <Text style={styles.finishTutorialText}>Finish Tutorial</Text>
        </Pressable> : null}
      </Animated.View> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  host: { flex: 1, zIndex: 10000, elevation: 10000 },
  overlayRoot: { zIndex: 10001, elevation: 10001 },
  scrim: { position: 'absolute', backgroundColor: 'rgba(70,45,50,0.34)', zIndex: 9000, elevation: 9000 },
  touchBlocker: { position: 'absolute', backgroundColor: 'transparent', zIndex: 9000, elevation: 9000 },
  ring: { position: 'absolute', borderRadius: 20, borderWidth: 2, borderColor: '#F3D48A', backgroundColor: 'transparent', zIndex: 9001, shadowColor: '#F3D48A', shadowOffset: { width: 0, height: 0 }, shadowRadius: 22, shadowOpacity: 0.55, elevation: 9001 },
  jumpAnywhereRing: { borderRadius: 15, borderColor: '#E8B84A', shadowColor: '#E8B84A', shadowRadius: 10, shadowOpacity: 0.62 },
  jumpAnywhereArrow: { fontSize: 10, lineHeight: 8, textShadowColor: '#E8B84A', textShadowRadius: 3 },
  tip: { position: 'absolute', zIndex: 9003, backgroundColor: '#FFFDF9', borderRadius: 24, paddingHorizontal: 18, paddingVertical: 16, gap: 6, shadowColor: '#462830', shadowOffset: { width: 0, height: 12 }, shadowOpacity: 0.18, shadowRadius: 32, elevation: 9003 },
  jumpAnywhereTip: { paddingHorizontal: 14, paddingVertical: 10, gap: 4, maxHeight: 190 },
  meta: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  progressTrack: { height: 4, flex: 1, borderRadius: 4, backgroundColor: '#F1E8DA', overflow: 'hidden' },
  progressFill: { height: '100%', borderRadius: 4, backgroundColor: '#8A3A46' },
  counter: { color: '#6F6266', fontSize: 11 },
  title: { marginTop: 4, color: '#8A3A46', fontSize: 15, fontWeight: '600' },
  body: { color: '#5A4A4E', fontSize: 13, lineHeight: 20 },
  actions: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 8, minHeight: 38 },
  skip: { color: '#6F6266', textDecorationLine: 'underline', fontSize: 12 },
  next: { backgroundColor: '#8A3A46', borderRadius: 999, paddingHorizontal: 20, paddingVertical: 9 },
  nextText: { color: '#FFFFFF', fontSize: 13, fontWeight: '600' },
  actionPill: { backgroundColor: '#FBF0D6', borderRadius: 999, paddingHorizontal: 12, paddingVertical: 7 },
  actionText: { color: '#8A6A1F', fontSize: 12, fontWeight: '600' },
  directionArrow: { position: 'absolute', alignSelf: 'center', fontSize: 42, lineHeight: 46, fontWeight: '900', zIndex: 9004, textShadowColor: '#462830', textShadowRadius: 6, textShadowOffset: { width: 0, height: 2 } },
  finishTutorial: { minHeight: 42, alignItems: 'center', justifyContent: 'center', backgroundColor: '#8A3A46', borderRadius: 12, marginTop: 4, paddingHorizontal: 16 },
  finishTutorialText: { color: '#FFFFFF', fontSize: 14, fontWeight: '700' },
});


