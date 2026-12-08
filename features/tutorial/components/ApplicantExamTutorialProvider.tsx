import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BackHandler, Pressable, StyleSheet, Text, View } from 'react-native';
import { usePathname } from 'expo-router';
import { appStorage } from '@/shared/services/storage';
import { useStudentStore } from '@/features/applicants/stores/studentStore';
import { APPLICANT_EXAM_TUTORIAL_ROUTES, APPLICANT_EXAM_TUTORIAL_STEPS } from '@/features/tutorial/applicantExamTutorial';
import {
  CoachMarkHost,
  TutorialContext,
  useTutorialTarget,
  type TargetNode,
  type TargetSource,
  type TutorialContextValue,
} from '@/features/tutorial/components/TutorialCoachMark';

const APPLICANT_TUTORIAL_SEEN_KEY = 'tcc.applicant.exam_tutorial_seen.v1';

/** Live applicant guidance has its own state and never reads practiceStore. */
export function ApplicantExamTutorialProvider({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const applicantId = useStudentStore((state) => state.verifiedStudent?.id ?? state.selectedStudent?.id ?? 'unknown');
  const seenKey = `${APPLICANT_TUTORIAL_SEEN_KEY}:${applicantId}`;
  const [ready, setReady] = useState(false);
  const [completed, setCompleted] = useState(false);
  const [active, setActive] = useState(false);
  const [stepIndex, setStepIndex] = useState(0);
  const [targetVersion, setTargetVersion] = useState(0);
  const nodes = useRef(new Map<string, TargetNode>());
  const started = useRef<string | null>(null);
  const step = APPLICANT_EXAM_TUTORIAL_STEPS[stepIndex];
  const expectedRoute = APPLICANT_EXAM_TUTORIAL_ROUTES[stepIndex];

  useEffect(() => {
    let mounted = true;
    setReady(false);
    setCompleted(false);
    setActive(false);
    setStepIndex(0);
    void appStorage.getItem(seenKey).then((value) => {
      if (!mounted) return;
      setCompleted(value === '1');
      setReady(true);
    }).catch(() => {
      if (mounted) setReady(true);
    });
    return () => { mounted = false; };
  }, [seenKey]);

  useEffect(() => {
    if (!ready || completed || started.current === applicantId || pathname !== '/confirmation') return;
    started.current = applicantId;
    setActive(true);
    setStepIndex(0);
  }, [ready, completed, pathname, applicantId]);

  const finish = useCallback(() => {
    setActive(false);
    setCompleted(true);
    void appStorage.setItem(seenKey, '1').catch(() => undefined);
  }, [seenKey]);

  useEffect(() => {
    if (active && (pathname === '/submitting' || pathname === '/completed')) finish();
  }, [active, pathname, finish]);

  const registerTarget = useCallback((id: string, node: TargetNode['node'], source: TargetSource) => {
    const current = nodes.current.get(id);
    if (node) {
      if (current?.node === node && current.source === source) return;
      nodes.current.set(id, { node, source });
    } else {
      if (!current) return;
      nodes.current.delete(id);
    }
    setTargetVersion((value) => value + 1);
  }, []);

  const targetRect = useCallback((id: string, callback: (result: { found: boolean; rect: { x: number; y: number; width: number; height: number } | null; rawRect: { x: number; y: number; width: number; height: number } | null }) => void) => {
    const target = nodes.current.get(id)?.node;
    if (!target?.measureInWindow) {
      callback({ found: Boolean(target), rect: null, rawRect: null });
      return;
    }
    target.measureInWindow((x, y, width, height) => {
      const rawRect = { x, y, width, height };
      callback({ found: true, rect: width > 0 && height > 0 ? rawRect : null, rawRect });
    });
  }, []);

  const remeasure = useCallback(() => setTargetVersion((value) => value + 1), []);
  const advance = useCallback(() => {
    setStepIndex((current) => Math.min(APPLICANT_EXAM_TUTORIAL_STEPS.length - 1, current + 1));
  }, []);
  useEffect(() => {
    if (active && step?.advanceOnRouteChange && pathname !== APPLICANT_EXAM_TUTORIAL_ROUTES[stepIndex]) {
      advance();
    }
  }, [active, step, pathname, stepIndex, advance]);
  const runTargetAction = useCallback((id: string, action: () => void) => {
    if (!active) { action(); return; }
    // Keep other live navigation available (for example, reviewing from submit).
    if (step?.target !== id) { action(); return; }
    action();
    if (!step.final && !step.advanceOnRouteChange) advance();
  }, [active, step, advance]);

  const context = useMemo<TutorialContextValue>(() => ({
    targetVersion,
    steps: APPLICANT_EXAM_TUTORIAL_STEPS,
    routes: APPLICANT_EXAM_TUTORIAL_ROUTES,
    stepIndex,
    registerTarget,
    targetRect,
    currentTarget: step?.target ?? null,
    currentAction: step?.action ?? false,
    currentSource: step?.source ?? 'screen',
    runTargetAction,
    advance,
    skip: finish,
    finish,
    pause: () => undefined,
    remeasure,
    active: active && ready && pathname !== '/exam',
  }), [targetVersion, stepIndex, registerTarget, targetRect, step, runTargetAction, advance, finish, remeasure, active, ready, pathname]);

  const backHandler = useCallback(() => {
    if (!active) return false;
    finish();
    return true;
  }, [active, finish]);
  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', backHandler);
    return () => subscription.remove();
  }, [backHandler]);

  return (
    <TutorialContext.Provider value={context}>
      <View style={{ flex: 1, zIndex: 10000 }}>
        {children}
        <CoachMarkHost source="screen" targetVersion={targetVersion} />
        {/* The examination lobby must keep applicants in the required tutorial flow. */}
        {active &&
        ready &&
        pathname !== '/confirmation' &&
        pathname !== '/lobby' &&
        pathname !== expectedRoute ? (
          <Pressable onPress={finish} accessibilityRole="button" style={styles.transitionSkip}>
            <Text style={styles.transitionSkipText}>Skip Tutorial</Text>
          </Pressable>
        ) : null}
      </View>
    </TutorialContext.Provider>
  );
}

export function useApplicantTutorialTarget(id: string, source: TargetSource = 'screen') {
  return useTutorialTarget(id, source);
}

export function ApplicantTutorialModalHost() {
  const context = React.useContext(TutorialContext);
  return <CoachMarkHost source="modal" targetVersion={context?.targetVersion ?? 0} />;
}

const styles = StyleSheet.create({
  transitionSkip: {
    position: 'absolute',
    right: 16,
    bottom: 24,
    zIndex: 10020,
    borderRadius: 999,
    paddingHorizontal: 16,
    paddingVertical: 10,
    backgroundColor: '#FFFDF9',
    borderWidth: 1,
    borderColor: '#8A3A46',
  },
  transitionSkipText: { color: '#8A3A46', fontSize: 13, fontWeight: '700' },
});
