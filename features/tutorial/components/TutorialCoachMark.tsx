import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  Keyboard,
  Platform,
  PixelRatio,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import Svg, { Path } from 'react-native-svg';
import Animated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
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
  const tipTop = useSharedValue(0); const tipOpacity = useSharedValue(0);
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
        const round = PixelRatio.roundToNearestPixel;
        const local = {
          x: round(measurement.rect!.x - rootX),
          y: round(measurement.rect!.y - rootY),
          width: round(measurement.rect!.width),
          height: round(measurement.rect!.height),
        };
        setRect(local);
        setFallback(false);
        // The card's onLayout handler positions it using its measured height.
        // Keep the target measurement independent of card layout so changing
        // tipHeight cannot restart the reveal effect.
        const top = placeTip(local, 0);
        const resolvedTop = PixelRatio.roundToNearestPixel(top ?? 10);
        tipTop.value = reducedMotion ? resolvedTop : withTiming(resolvedTop, { duration: 450, easing: Easing.bezier(0.3, 0.7, 0.2, 1) });
        setShownIndex(index);
        tipOpacity.value = reducedMotion ? 1 : withDelay(230, withTiming(1, { duration: 220 }));
      });
    });
  }, [targetRect, step, active, isCorrectHost, pathname, expectedRoute, reducedMotion, placeTip, index, tipTop, tipOpacity, isJumpAnywhereStep]);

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
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const a = Keyboard.addListener(showEvent, measure);
    const b = Keyboard.addListener(hideEvent, measure);
    return () => { a.remove(); b.remove(); };
  }, [measure]);

  const tipStyle = useAnimatedStyle(() => ({ top: tipTop.value, opacity: tipOpacity.value }));
  const displayedStep = steps[shownIndex];

  if (!active || !step || !isCorrectHost || pathname !== expectedRoute) return null;
  const overlayVisible = Boolean((rect || fallback) && displayedStep);
  const targetIsAction = fallback ? false : displayedStep?.action;
  const blocker = (key: string, style: object) => <Pressable key={key} onPress={() => undefined} style={[styles.touchBlocker, style]} />;
  const round = PixelRatio.roundToNearestPixel;
  const hole = rect ? {
    x: round(Math.max(0, rect.x - 5)),
    y: round(Math.max(0, rect.y - 5)),
    width: round(Math.min(width, rect.x + rect.width + 5) - Math.max(0, rect.x - 5)),
    height: round(Math.min(height, rect.y + rect.height + 5) - Math.max(0, rect.y - 5)),
  } : null;
  const left = hole?.x ?? 0;
  const top = hole?.y ?? 0;
  const right = hole ? round(hole.x + hole.width) : 0;
  const bottom = hole ? round(hole.y + hole.height) : 0;
  const blockerBottom = round(Math.max(0, height - bottom));
  const holeRadius = hole ? round(Math.min(20, hole.width / 2, hole.height / 2)) : 0;
  const roundedHolePath = hole
    ? `M ${round(hole.x + holeRadius)} ${hole.y} H ${round(hole.x + hole.width - holeRadius)} Q ${round(hole.x + hole.width)} ${hole.y} ${round(hole.x + hole.width)} ${round(hole.y + holeRadius)} V ${round(hole.y + hole.height - holeRadius)} Q ${round(hole.x + hole.width)} ${round(hole.y + hole.height)} ${round(hole.x + hole.width - holeRadius)} ${round(hole.y + hole.height)} H ${round(hole.x + holeRadius)} Q ${hole.x} ${round(hole.y + hole.height)} ${hole.x} ${round(hole.y + hole.height - holeRadius)} V ${round(hole.y + holeRadius)} Q ${hole.x} ${hole.y} ${round(hole.x + holeRadius)} ${hole.y} Z`
    : '';
  const maskPath = hole
    ? `M 0 0 H ${round(width)} V ${round(height)} H 0 Z ${roundedHolePath}`
    : '';
  const cardTop = rect
    ? (placeTip(rect, tipHeight) ?? Math.max(12, (height - tipHeight) / 2))
    : Math.max(12, (height - tipHeight) / 2);
  const arrowPointsDown = Boolean(rect && cardTop + tipHeight / 2 < rect.y + rect.height / 2);
  const cardLeft = 12;
  const cardRight = round(width - 12);
  const arrowLeft = rect
    ? round(Math.max(cardLeft + 16, Math.min(cardRight - 16 - 18, rect.x + rect.width / 2 - 9)))
    : cardLeft + 16;
  const arrowTop = round(arrowPointsDown ? cardTop + tipHeight : cardTop - 10);
  const arrowPath = rect && tipHeight > 0
    ? arrowPointsDown
      ? `M ${arrowLeft} ${arrowTop} L ${round(arrowLeft + 9)} ${round(arrowTop + 10)} L ${round(arrowLeft + 18)} ${arrowTop} Z`
      : `M ${arrowLeft} ${round(arrowTop + 10)} L ${round(arrowLeft + 9)} ${arrowTop} L ${round(arrowLeft + 18)} ${round(arrowTop + 10)} Z`
    : '';

  return (
    <View ref={rootRef} pointerEvents={overlayVisible ? 'box-none' : 'none'} style={[StyleSheet.absoluteFill, styles.overlayRoot]}>
      {overlayVisible && rect ? <>
        <Svg width={round(width)} height={round(height)} style={StyleSheet.absoluteFill} pointerEvents="none">
          <Path d={maskPath} fill="rgba(0,0,0,0.55)" fillRule="evenodd" />
          <Path d={roundedHolePath} fill="none" stroke="#F3D48A" strokeWidth={round(2.5)} strokeOpacity={0.95} />
          {arrowPath ? <Path d={arrowPath} fill="#F3D48A" /> : null}
        </Svg>
        {blocker('top', { left: 0, top: 0, right: 0, height: top })}
        {blocker('left', { left: 0, top, width: left, bottom: blockerBottom })}
        {blocker('right', { right: 0, top, left: right, bottom: blockerBottom })}
        {blocker('bottom', { left: 0, right: 0, top: bottom, bottom: 0 })}
      </> : null}
      {overlayVisible && displayedStep ? <Animated.View
        onLayout={(event) => {
          const nextHeight = event.nativeEvent.layout.height;
          if (nextHeight !== tipHeight) setTipHeight(nextHeight);
          const nextTop = rect ? placeTip(rect, nextHeight) : Math.max(12, (height - nextHeight) / 2);
          if (nextTop !== undefined) {
            const snappedTop = PixelRatio.roundToNearestPixel(nextTop);
            tipTop.value = reducedMotion ? snappedTop : withTiming(snappedTop, { duration: 450, easing: Easing.bezier(0.3, 0.7, 0.2, 1) });
          }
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
  overlayRoot: { zIndex: 10001 },
  touchBlocker: { position: 'absolute', backgroundColor: 'transparent', zIndex: 9000 },
  tip: { position: 'absolute', zIndex: 9003, backgroundColor: '#FFFDF9', borderRadius: 24, paddingHorizontal: 18, paddingVertical: 16, gap: 6 },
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
  finishTutorial: { minHeight: 42, alignItems: 'center', justifyContent: 'center', backgroundColor: '#8A3A46', borderRadius: 12, marginTop: 4, paddingHorizontal: 16 },
  finishTutorialText: { color: '#FFFFFF', fontSize: 14, fontWeight: '700' },
});


