import React, { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { FlatList, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import type { LayoutChangeEvent, NativeScrollEvent, NativeSyntheticEvent, ViewToken } from 'react-native';
import { ChevronLeft, ChevronRight } from 'lucide-react-native';
import type { Question } from '@/shared/types';
import type { ExamNavMode } from '@/features/examinations/stores/examStore';
import { Row } from '@/shared/components/ui/primitives';
import { useThemeTokens } from '@/shared/contexts/ThemeContext';
import { resolveMeasuredJumpTarget } from '@/features/examinations/utils/measuredQuestionJump';
import { clampQuestionIndex, createScrollToIndexFailedHandler } from '@/features/examinations/utils/questionNavigation';
import {
  logDiagnostic,
  logJump,
  logMountedQuestionCount,
  logScrollError,
} from '@/features/examinations/utils/examDiagnostics';

type MeasuredQuestionPosition = { y: number; height: number };
type JumpDebug = {
  questionNumber: number;
  mode: 'scroll' | 'one';
  refReady: boolean;
  measured: boolean;
  targetY: number | null;
  before: number;
  after: number | null;
};

export interface ExamQuestionWorkspaceHandle {
  scrollToIndex: (index: number, animated?: boolean) => void;
  scrollToOffset: (offset: number, animated?: boolean) => void;
}

export interface ExamQuestionWorkspaceProps {
  questions: Question[];
  currentIndex: number;
  navMode: ExamNavMode;
  disabled?: boolean;
  renderQuestion: (question: Question, index: number) => React.ReactElement;
  onCurrentIndexChange: (index: number) => void;
  onVisibleIndexChange?: (index: number) => void;
  testID?: string;
  onTutorialScrollEnd?: () => void;
  nextTutorialRef?: React.Ref<View>;
  onNextTutorialPress?: (action: () => void) => void;
}

const QuestionFrame = memo(function QuestionFrame({
  question,
  index,
  renderQuestion,
  highlighted,
  accent,
  onLayout,
}: {
  question: Question;
  index: number;
  renderQuestion: (question: Question, index: number) => React.ReactElement;
  highlighted: boolean;
  accent: string;
  onLayout?: (event: LayoutChangeEvent) => void;
}) {
  return (
    <View style={styles.item} onLayout={onLayout}>
      {renderQuestion(question, index)}
      {highlighted ? <View pointerEvents="none" style={[styles.jumpHighlight, { borderColor: accent }]} /> : null}
    </View>
  );
});

export const ExamQuestionWorkspace = forwardRef<ExamQuestionWorkspaceHandle, ExamQuestionWorkspaceProps>(
  function ExamQuestionWorkspace({
    questions,
    currentIndex,
    navMode,
    disabled = false,
    renderQuestion,
    onCurrentIndexChange,
    onVisibleIndexChange,
    testID,
    onTutorialScrollEnd,
    nextTutorialRef,
    onNextTutorialPress,
  }, forwardedRef) {
    const { theme } = useThemeTokens();
    const listRef = useRef<FlatList<Question>>(null);
    const scrollRef = useRef<ScrollView>(null);
    const positionsRef = useRef(new Map<number, MeasuredQuestionPosition>());
    const scrollOffsetRef = useRef(0);
    const contentHeightRef = useRef(0);
    const viewportHeightRef = useRef(0);
    const pendingTargetRef = useRef<number | null>(null);
    const programmaticTargetRef = useRef<number | null>(null);
    const retryRef = useRef(0);
    const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const retryTimerIdRef = useRef<number | null>(null);
    const jumpInProgressRef = useRef(false);
    const debugTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const debugSnapshotTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const debugSnapshotReadyRef = useRef(false);
    const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const [layoutsReadyCount, setLayoutsReadyCount] = useState(0);
    const [highlightedIndex, setHighlightedIndex] = useState<number | null>(null);
    const [jumpDebug, setJumpDebug] = useState<JumpDebug | null>(null);
    const singleMode = navMode === 'one_at_a_time';
    const safeIndex = Math.min(Math.max(0, currentIndex), Math.max(0, questions.length - 1));
    const questionOrderKey = questions.map((question) => question.id).join('|');

    useEffect(() => {
      logMountedQuestionCount(
        singleMode ? (questions[safeIndex] ? 1 : 0) : questions.length,
        singleMode ? 'one_at_a_time' : 'scroll',
      );
    }, [questions.length, safeIndex, singleMode]);

    const showDebug = useCallback((info: Omit<JumpDebug, 'after'>) => {
      if (!__DEV__) return;
      if (debugTimerRef.current) clearTimeout(debugTimerRef.current);
      if (debugSnapshotTimerRef.current) clearTimeout(debugSnapshotTimerRef.current);
      debugSnapshotReadyRef.current = false;
      setJumpDebug({ ...info, after: null });
      debugSnapshotTimerRef.current = setTimeout(() => {
        setJumpDebug((state) => state ? { ...state, after: scrollOffsetRef.current } : state);
        debugSnapshotReadyRef.current = true;
        debugSnapshotTimerRef.current = null;
      }, 500);
      debugTimerRef.current = setTimeout(() => {
        setJumpDebug(null);
        debugTimerRef.current = null;
      }, 6000);
    }, []);

    const finishHighlight = useCallback((index: number) => {
      setHighlightedIndex(index);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = setTimeout(() => {
        setHighlightedIndex((value) => value === index ? null : value);
        highlightTimerRef.current = null;
      }, 1100);
    }, []);

    const performMeasuredJump = useCallback((index: number) => {
      const startedAt = Date.now();
      const clamped = clampQuestionIndex(index, questions.length);
      if (clamped === null) {
        if (__DEV__) console.info('[JUMP-DEBUG] rejected target', { index, total: questions.length, at: startedAt });
        logJump({ targetIndex: index, questionNumber: index + 1, mode: 'scroll', status: 'dropped', reason: 'clamped-null' });
        return false;
      }
      const target = resolveMeasuredJumpTarget(questions, clamped, positionsRef.current);
      if (__DEV__) console.info('[JUMP-DEBUG] resolve target', {
        index: clamped,
        total: questions.length,
        status: target?.status ?? 'missing',
        layoutReadyCount: positionsRef.current.size,
        targetLayout: target ? { ...positionsRef.current.get(target.questionNumber), targetY: target.status === 'ready' ? target.targetY : null } : null,
        contentHeight: contentHeightRef.current,
        viewportHeight: viewportHeightRef.current,
        scrollRefReady: Boolean(scrollRef.current),
        elapsedMs: Date.now() - startedAt,
      });
      if (!target || target.status !== 'ready' || !scrollRef.current) {
        logJump({ targetIndex: clamped, questionNumber: target?.questionNumber ?? clamped + 1, mode: 'scroll', status: 'pending-layout', reason: target ? 'scrollRef-missing' : 'layout-not-ready' });
        return false;
      }
      const number = target.questionNumber;
      const targetOffset = target.targetY;

      // Cancel any older in-flight jump before starting this one.
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
        retryTimerIdRef.current = null;
      }
      jumpInProgressRef.current = true;

      programmaticTargetRef.current = clamped;
      pendingTargetRef.current = null;
      retryRef.current = 0;
      showDebug({ questionNumber: number, mode: 'scroll', refReady: true, measured: true, targetY: targetOffset, before: scrollOffsetRef.current });

      const myTimerId = Date.now();
      retryTimerIdRef.current = myTimerId;

      try {
        scrollRef.current.scrollTo({ y: targetOffset, animated: false });
      } catch {
        if (__DEV__) console.error('[JUMP-DEBUG] scrollTo threw', { index: clamped, total: questions.length, targetOffset, elapsedMs: Date.now() - startedAt });
        logScrollError({ index: clamped, total: questions.length, error: 'scrollTo-threw', targetOffset });
        programmaticTargetRef.current = null;
        jumpInProgressRef.current = false;
        retryTimerIdRef.current = null;
        return false;
      }
      if (__DEV__) console.info('[JUMP-DEBUG] scrollTo issued', { index: clamped, total: questions.length, targetOffset, elapsedMs: Date.now() - startedAt });
      logJump({ targetIndex: clamped, questionNumber: number, mode: 'scroll', status: 'executed' });
      finishHighlight(clamped);

      const verify = (attempt: number) => {
        retryTimerRef.current = setTimeout(() => {
          retryTimerRef.current = null;
          // Only null the ref if this timer still owns it (a newer jump may have replaced it).
          if (retryTimerIdRef.current !== myTimerId) return;
          retryTimerIdRef.current = null;
          if (programmaticTargetRef.current !== clamped) return;
          const maxOffset = Math.max(0, contentHeightRef.current - viewportHeightRef.current);
          const expectedOffset = Math.min(targetOffset, maxOffset);
          const actual = scrollOffsetRef.current;
          if (__DEV__) console.info('[JUMP-DEBUG] verify', { index: clamped, total: questions.length, attempt, expectedOffset, actualOffset: actual, contentHeight: contentHeightRef.current, viewportHeight: viewportHeightRef.current, elapsedMs: Date.now() - startedAt });
          setJumpDebug((state) => state?.questionNumber === number ? { ...state, after: actual } : state);
          if (Math.abs(actual - expectedOffset) <= 8) {
            programmaticTargetRef.current = null;
            jumpInProgressRef.current = false;
            onVisibleIndexChange?.(clamped);
            return;
          }
          if (attempt >= 3) {
            if (__DEV__) {
              console.warn(`[ExamQuestionWorkspace] JUMP-DEBUG - scroll mismatch for question ${number}: expected ${expectedOffset}, got ${actual}`);
            }
            programmaticTargetRef.current = null;
            jumpInProgressRef.current = false;
            return;
          }
          retryRef.current = attempt + 1;
          try {
            scrollRef.current?.scrollTo({ y: targetOffset, animated: false });
          } catch {
            programmaticTargetRef.current = null;
            jumpInProgressRef.current = false;
            retryTimerIdRef.current = null;
            return;
          }
          verify(attempt + 1);
        }, 120);
      };
      verify(0);
      return true;
    }, [finishHighlight, onVisibleIndexChange, questions, showDebug]);

    const recordScrollLayout = useCallback((question: Question, index: number, event: LayoutChangeEvent) => {
      const y = event.nativeEvent.layout.y;
      const height = event.nativeEvent.layout.height;
      const number = question.number ?? index + 1;
      positionsRef.current.set(number, { y, height });
      if (__DEV__) console.info('[JUMP-DEBUG] question layout', { index, questionNumber: number, total: questions.length, y, height, layoutReadyCount: positionsRef.current.size, contentHeight: contentHeightRef.current, viewportHeight: viewportHeightRef.current, at: Date.now() });
      setLayoutsReadyCount(positionsRef.current.size);
      if (pendingTargetRef.current === index) {
        logJump({ targetIndex: index, questionNumber: number, mode: 'scroll', status: 'executed', reason: 'pending-layout-resolved' });
        performMeasuredJump(index);
      }
    }, [performMeasuredJump, questions.length]);

    const handleScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const offset = event.nativeEvent.contentOffset.y;
      scrollOffsetRef.current = offset;
      if (!debugSnapshotReadyRef.current) {
        setJumpDebug((state) => state ? { ...state, after: offset } : state);
      }
      if (singleMode || programmaticTargetRef.current !== null || !questions.length) return;
      let visibleIndex = 0;
      for (let index = 0; index < questions.length; index += 1) {
        const question = questions[index];
        const position = positionsRef.current.get(question.number ?? index + 1);
        if (position && position.y <= offset + 8) visibleIndex = index;
        else if (position && position.y > offset + 8) break;
      }
      onVisibleIndexChange?.(visibleIndex);
    }, [onVisibleIndexChange, questions, singleMode]);

    useEffect(() => {
      positionsRef.current.clear();
      setLayoutsReadyCount(0);
      pendingTargetRef.current = null;
      programmaticTargetRef.current = null;
      scrollOffsetRef.current = 0;
    }, [questionOrderKey]);

    useEffect(() => () => {
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
      if (debugTimerRef.current) clearTimeout(debugTimerRef.current);
      if (debugSnapshotTimerRef.current) clearTimeout(debugSnapshotTimerRef.current);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    }, []);

    useImperativeHandle(forwardedRef, () => ({
      scrollToIndex: (index, animated = false) => {
        const target = clampQuestionIndex(index, questions.length);
        logDiagnostic('EXAM-JUMP-LAYOUT', {
          index,
          targetIndex: target,
          mode: singleMode ? 'one_at_a_time' : 'scroll',
          viewportHeight: viewportHeightRef.current,
          contentHeight: contentHeightRef.current,
          scrollOffset: scrollOffsetRef.current,
          measuredQuestionCount: positionsRef.current.size,
          at: Date.now(),
        });
        if (__DEV__) console.info('[JUMP-DEBUG] workspace request', { index, clampedIndex: target, total: questions.length, mode: singleMode ? 'one_at_a_time' : 'scroll', layoutReadyCount: positionsRef.current.size, contentHeight: contentHeightRef.current, viewportHeight: viewportHeightRef.current, scrollRefReady: Boolean(scrollRef.current), at: Date.now() });
        if (target === null) {
          logJump({ targetIndex: index, questionNumber: index + 1, mode: singleMode ? 'one_at_a_time' : 'scroll', status: 'dropped', reason: 'clamped-null' });
          return;
        }
        if (singleMode) {
          showDebug({ questionNumber: (questions[target]?.number ?? target + 1), mode: 'one', refReady: Boolean(listRef.current), measured: false, targetY: null, before: scrollOffsetRef.current });
          logJump({ targetIndex: target, questionNumber: questions[target]?.number ?? target + 1, mode: 'one_at_a_time', status: 'executed' });
          finishHighlight(target);
          return;
        }
        try {
          const question = questions[target];
          const measuredTarget = resolveMeasuredJumpTarget(questions, target, positionsRef.current);
          if (!question || !measuredTarget) {
            logJump({ targetIndex: target, questionNumber: target + 1, mode: 'scroll', status: 'dropped', reason: 'missing-question-or-target' });
            return;
          }
          showDebug({ questionNumber: measuredTarget.questionNumber, mode: 'scroll', refReady: Boolean(scrollRef.current), measured: measuredTarget.status === 'ready', targetY: measuredTarget.status === 'ready' ? measuredTarget.targetY : null, before: scrollOffsetRef.current });
          if (measuredTarget.status === 'pending') {
            // A newer jump may supersede this pending target before layout arrives.
            if (pendingTargetRef.current !== null && pendingTargetRef.current !== target) {
              logJump({ targetIndex: pendingTargetRef.current, questionNumber: questions[pendingTargetRef.current]?.number ?? pendingTargetRef.current + 1, mode: 'scroll', status: 'superseded', reason: 'newer-jump-target' });
            }
            pendingTargetRef.current = target;
            logJump({ targetIndex: target, questionNumber: measuredTarget.questionNumber, mode: 'scroll', status: 'pending-layout', reason: 'layout-not-ready' });
            return;
          }
          performMeasuredJump(target);
        } catch {
          // A jump failure must not escape to the exam screen.
        }
      },
      scrollToOffset: (offset, animated = true) => {
        if (singleMode || !Number.isFinite(offset)) return;
        try {
          scrollRef.current?.scrollTo({ y: Math.max(0, offset), animated });
        } catch {
          // A scroll failure must not escape to the exam screen.
        }
      },
    }), [finishHighlight, performMeasuredJump, questions, showDebug, singleMode]);

    const handleFlatListScrollToIndexFailed = useCallback(
      (info: { index: number; averageItemLength: number }) => {
        createScrollToIndexFailedHandler(listRef.current, questions.length)(info);
      },
      [questions.length],
    );

    const onViewableItemsChanged = useCallback(({ viewableItems }: { viewableItems: ViewToken[] }) => {
      if (singleMode) return;
      const first = viewableItems.find((item) => item.isViewable && typeof item.index === 'number');
      if (typeof first?.index === 'number') onVisibleIndexChange?.(first.index);
    }, [onVisibleIndexChange, singleMode]);

    // TEMPORARY DEBUG-ONLY list measurements; values do not affect layout or scrolling.
    const handleViewportLayout = useCallback((event: LayoutChangeEvent) => {
      viewportHeightRef.current = event.nativeEvent.layout.height;
      logDiagnostic('EXAM-LIST-CONTAINER-LAYOUT', {
        mode: singleMode ? 'one_at_a_time' : 'scroll',
        height: viewportHeightRef.current,
        contentHeight: contentHeightRef.current,
        measuredQuestionCount: positionsRef.current.size,
        at: Date.now(),
      });
    }, [singleMode]);

    const handleWorkspaceLayout = useCallback((event: LayoutChangeEvent) => {
      logDiagnostic('EXAM-WORKSPACE-LAYOUT', {
        mode: singleMode ? 'one_at_a_time' : 'scroll',
        width: event.nativeEvent.layout.width,
        height: event.nativeEvent.layout.height,
        at: Date.now(),
      });
    }, [singleMode]);

    const renderFlatItem = useCallback(({ item }: { item: Question }) => {
      const index = questions.indexOf(item);
      return (
        <View style={styles.item}>
          {renderQuestion(item, index)}
          {highlightedIndex === index ? <View pointerEvents="none" style={[styles.jumpHighlight, { borderColor: theme.accent }]} /> : null}
        </View>
      );
    }, [highlightedIndex, questions, renderQuestion, theme.accent]);

    return (
      <View testID={testID} onLayout={handleWorkspaceLayout} style={styles.root}>
        {singleMode ? (
          <FlatList
            ref={listRef}
            data={questions[safeIndex] ? [questions[safeIndex]] : []}
            extraData={currentIndex}
            keyExtractor={(item) => item.id}
            renderItem={({ item }) => (
              <View style={styles.item}>
                {renderQuestion(item, safeIndex)}
                {highlightedIndex === safeIndex ? <View pointerEvents="none" style={[styles.jumpHighlight, { borderColor: theme.accent }]} /> : null}
              </View>
            )}
            contentContainerStyle={styles.content}
            showsVerticalScrollIndicator={false}
            scrollEnabled={false}
            onScrollToIndexFailed={handleFlatListScrollToIndexFailed}
          />
        ) : (
          <ScrollView
            ref={scrollRef}
            contentContainerStyle={styles.content}
            showsVerticalScrollIndicator={false}
            onScroll={handleScroll}
            scrollEventThrottle={16}
            onLayout={handleViewportLayout}
            onContentSizeChange={(_width, height) => {
              contentHeightRef.current = height;
              logDiagnostic('EXAM-LIST-CONTENT-LAYOUT', {
                mode: 'scroll',
                contentHeight: height,
                viewportHeight: viewportHeightRef.current,
                measuredQuestionCount: positionsRef.current.size,
                at: Date.now(),
              });
            }}
            onMomentumScrollEnd={onTutorialScrollEnd}
            onScrollEndDrag={onTutorialScrollEnd}
          >
            {questions.map((question, index) => (
              <QuestionFrame
                key={question.id}
                question={question}
                index={index}
                renderQuestion={renderQuestion}
                highlighted={highlightedIndex === index}
                accent={theme.accent}
                onLayout={(event) => recordScrollLayout(question, index, event)}
              />
            ))}
          </ScrollView>
        )}
        {singleMode && questions.length > 0 ? (
          <Row style={styles.navigation}>
            <Pressable onPress={() => onCurrentIndexChange(Math.max(0, safeIndex - 1))} disabled={safeIndex <= 0 || disabled} accessibilityRole="button" accessibilityLabel="Previous question" style={[styles.navButton, { backgroundColor: theme.surfaceAlt, borderColor: theme.border }, (safeIndex <= 0 || disabled) && styles.disabled]}>
              <ChevronLeft size={18} color={theme.accentText} strokeWidth={2.2} />
              <Text numberOfLines={1} style={[styles.navText, { color: theme.accentText }]}>Previous</Text>
            </Pressable>
            <Text numberOfLines={1} style={[styles.index, { color: theme.textSecondary }]}>{`Q. ${safeIndex + 1} of ${questions.length}`}</Text>
            <Pressable ref={nextTutorialRef} onPress={() => {
              const action = () => onCurrentIndexChange(Math.min(questions.length - 1, safeIndex + 1));
              onNextTutorialPress ? onNextTutorialPress(action) : action();
            }} disabled={safeIndex >= questions.length - 1 || disabled} accessibilityRole="button" accessibilityLabel="Next question" testID={nextTutorialRef ? 'tutorial-next-question' : undefined} style={[styles.navButton, { backgroundColor: theme.surfaceAlt, borderColor: theme.border }, (safeIndex >= questions.length - 1 || disabled) && styles.disabled]}>
              <Text numberOfLines={1} style={[styles.navText, { color: theme.accentText }]}>Next</Text>
              <ChevronRight size={18} color={theme.accentText} strokeWidth={2.2} />
            </Pressable>
          </Row>
        ) : null}
        {jumpDebug ? (
          <View pointerEvents="none" style={styles.debugBanner}>
            <Text style={styles.debugText}>{`JUMP-DEBUG - jump ${jumpDebug.questionNumber} | mode=${jumpDebug.mode} | refReady=${jumpDebug.refReady} | measured=${jumpDebug.measured} | targetY=${jumpDebug.targetY ?? 'pending'} | scrollOffsetBefore=${Math.round(jumpDebug.before)} | scrollOffsetAfter(500ms)=${jumpDebug.after === null ? 'pending' : Math.round(jumpDebug.after)} | layouts=${layoutsReadyCount}/${questions.length}`}</Text>
          </View>
        ) : null}
      </View>
    );
  },
);

const viewabilityConfig = { itemVisiblePercentThreshold: 20 };

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 24 },
  item: { marginBottom: 12, position: 'relative' },
  jumpHighlight: { ...StyleSheet.absoluteFillObject, borderWidth: 2, borderRadius: 18 },
  navigation: { paddingHorizontal: 16, paddingBottom: 8, alignItems: 'center', justifyContent: 'space-between' },
  navButton: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', minHeight: 42, paddingHorizontal: 12, borderRadius: 10, borderWidth: 1, gap: 4 },
  navText: { fontSize: 13, fontWeight: '600' },
  index: { fontSize: 12, fontWeight: '500' },
  disabled: { opacity: 0.45 },
  debugBanner: { position: 'absolute', left: 8, right: 8, bottom: 4, paddingHorizontal: 8, paddingVertical: 6, borderRadius: 8, backgroundColor: 'rgba(15, 18, 28, 0.92)', zIndex: 1000 },
  debugText: { color: '#FFFFFF', fontSize: 10, fontWeight: '600' },
});
