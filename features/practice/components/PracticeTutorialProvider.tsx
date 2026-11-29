import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { BackHandler, View } from 'react-native';
import { usePathname } from 'expo-router';
import { usePracticeStore } from '@/features/practice/practiceStore';
import { isPracticeTutorialTargetAllowed, PRACTICE_TUTORIAL_ROUTES, PRACTICE_TUTORIAL_STEPS } from '@/features/practice/tutorialEngine';
import {
  CoachMarkHost,
  TutorialContext,
  useTutorialTarget,
  type TargetNode,
  type TargetMeasurement,
  type TargetSource,
  type TutorialContextValue,
} from '@/features/tutorial/components/TutorialCoachMark';

export function usePracticeTutorialTarget(id: string, source: TargetSource = 'screen') {
  return useTutorialTarget(id, source);
}
export function PracticeTutorialProvider({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const tutorialActive = usePracticeStore((s) => s.tutorialActive);
  const tutorialIndex = usePracticeStore((s) => s.tutorialIndex);
  const tutorialPaused = usePracticeStore((s) => s.tutorialPaused);
  const advanceStore = usePracticeStore((s) => s.advanceTutorial);
  const skipStore = usePracticeStore((s) => s.skipTutorial);
  const completeStore = usePracticeStore((s) => s.completeTutorial);
  const pauseStore = usePracticeStore((s) => s.setTutorialPaused);
  const nodes = useRef(new Map<string, TargetNode>());
  const [targetVersion, setTargetVersion] = useState(0);
  const active = tutorialActive && !tutorialPaused;
  const step = PRACTICE_TUTORIAL_STEPS[tutorialIndex];
  const previousTour = useRef({ active: false, index: -1 });

  useEffect(() => {
    if (active && (!previousTour.current.active || (tutorialIndex === 0 && previousTour.current.index !== 0)) && __DEV__) {
      console.info('[PracticeTutorial] tour started', { step: 1, route: pathname });
    }
    previousTour.current = { active, index: tutorialIndex };
  }, [active, tutorialIndex, pathname]);

  const registerTarget = useCallback((id: string, node: TargetNode['node'], source: TargetSource) => {
    const current = nodes.current.get(id);
    // Callback refs run on every mount/unmount transition. Avoid publishing a
    // new version when React gives us the same node; that would restart the
    // coach mark's reveal animation while the user is reading it.
    if (node) {
      if (current?.node === node && current.source === source) return;
      nodes.current.set(id, { node, source });
    } else {
      if (!current) return;
      nodes.current.delete(id);
    }
    setTargetVersion((value) => value + 1);
  }, []);
  const remeasure = useCallback(() => setTargetVersion((value) => value + 1), []);

  const targetRect = useCallback((id: string, callback: (result: TargetMeasurement) => void) => {
    const node = nodes.current.get(id)?.node;
    if (!node?.measureInWindow) {
      callback({ found: Boolean(node), rect: null, rawRect: null });
      return;
    }
    node.measureInWindow((x, y, width, height) => {
      const rawRect = { x, y, width, height };
      callback({ found: true, rect: width > 0 && height > 0 ? rawRect : null, rawRect });
    });
  }, []);

  const runTargetAction = useCallback((id: string, action: () => void) => {
    if (!active) { action(); return; }
    if (!isPracticeTutorialTargetAllowed(tutorialIndex, id)) return;
    if (step.final) {
      action();
      pauseStore(true);
      return;
    }
    action();
    advanceStore();
  }, [active, step, tutorialIndex, pauseStore, advanceStore]);

  const context = useMemo<TutorialContextValue>(() => ({
    targetVersion,
    steps: PRACTICE_TUTORIAL_STEPS,
    routes: PRACTICE_TUTORIAL_ROUTES,
    stepIndex: tutorialIndex,
    registerTarget,
    targetRect,
    currentTarget: step?.target ?? null,
    currentAction: step?.action ?? false,
    currentSource: step?.source ?? 'screen',
    runTargetAction,
    advance: advanceStore,
    skip: skipStore,
    finish: completeStore,
    pause: pauseStore,
    remeasure,
    active,
  }), [registerTarget, targetRect, step, runTargetAction, advanceStore, skipStore, completeStore, pauseStore, active, targetVersion, remeasure]);

  const backHandler = useCallback(() => {
    if (!active) return false;
    skipStore();
    return true;
  }, [active, skipStore]);

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', backHandler);
    return () => sub.remove();
  }, [backHandler]);

  return (
    <TutorialContext.Provider value={context}>
      <View style={{ flex: 1, zIndex: 10000, elevation: 10000 }}>
        {children}
        <CoachMarkHost source="screen" targetVersion={targetVersion} />
      </View>
    </TutorialContext.Provider>
  );
}


export function PracticeTutorialModalHost() {
  const context = useContext(TutorialContext);
  return <CoachMarkHost source="modal" targetVersion={context?.targetVersion ?? 0} />;
}
