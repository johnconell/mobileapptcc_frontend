import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import type { LayoutChangeEvent, ViewToken } from 'react-native';
import { ChevronLeft, ChevronRight } from 'lucide-react-native';
import type { Question } from '@/shared/types';
import type { ExamNavMode } from '@/features/examinations/stores/examStore';
import { Row } from '@/shared/components/ui/primitives';
import { useThemeTokens } from '@/shared/contexts/ThemeContext';
import { measuredQuestionScrollOffset } from '@/features/examinations/utils/questionNavigation';

type MeasuredQuestionPosition = { y: number; height: number };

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
    const measuredPositionsRef = useRef(new Map<number, MeasuredQuestionPosition>());
    const programmaticTargetRef = useRef<number | null>(null);
    const retryCountRef = useRef(0);
    const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const releaseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const [highlightedIndex, setHighlightedIndex] = useState<number | null>(null);
    const questionOrderRef = useRef(questions);
    if (questionOrderRef.current !== questions) {
      questionOrderRef.current = questions;
      measuredPositionsRef.current.clear();
      programmaticTargetRef.current = null;
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
      if (releaseTimerRef.current) clearTimeout(releaseTimerRef.current);
      releaseTimerRef.current = null;
    }
    const singleMode = navMode === 'one_at_a_time';
    const safeIndex = Math.min(Math.max(0, currentIndex), Math.max(0, questions.length - 1));
    const data = singleMode ? (questions[safeIndex] ? [questions[safeIndex]] : []) : questions;

    const brieflyHighlight = useCallback((index: number) => {
      setHighlightedIndex(index);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = setTimeout(() => {
        setHighlightedIndex((current) => current === index ? null : current);
        highlightTimerRef.current = null;
      }, 1100);
    }, []);

    const scrollToMeasuredPosition = useCallback((index: number): boolean => {
      const position = measuredPositionsRef.current.get(index);
      if (!position || singleMode) return false;
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
      listRef.current?.scrollToOffset({
        offset: measuredQuestionScrollOffset(position.y),
        animated: false,
      });
      brieflyHighlight(index);
      return true;
    }, [brieflyHighlight, singleMode]);

    const recordQuestionLayout = useCallback((index: number, event: LayoutChangeEvent) => {
      const { y, height } = event.nativeEvent.layout;
      measuredPositionsRef.current.set(index, { y, height });
      if (programmaticTargetRef.current === index) scrollToMeasuredPosition(index);
    }, [scrollToMeasuredPosition]);

    const clearProgrammaticJump = useCallback((index?: number) => {
      if (index !== undefined && programmaticTargetRef.current !== index) return;
      programmaticTargetRef.current = null;
      if (releaseTimerRef.current) clearTimeout(releaseTimerRef.current);
      releaseTimerRef.current = null;
    }, []);

    useEffect(() => () => {
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
      if (releaseTimerRef.current) clearTimeout(releaseTimerRef.current);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    }, []);

    useImperativeHandle(forwardedRef, () => ({
      scrollToIndex: (index, _animated = true) => {
        if (!questions.length) return;
        const safeTarget = Math.min(Math.max(0, index), Math.max(0, questions.length - 1));
        if (singleMode) {
          brieflyHighlight(safeTarget);
          return;
        }
        if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
        setHighlightedIndex(null);
        programmaticTargetRef.current = safeTarget;
        retryCountRef.current = 0;
        if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
        if (releaseTimerRef.current) clearTimeout(releaseTimerRef.current);
        releaseTimerRef.current = setTimeout(() => clearProgrammaticJump(safeTarget), 2500);
        if (!scrollToMeasuredPosition(safeTarget)) {
          listRef.current?.scrollToIndex({ index: safeTarget, animated: false, viewPosition: 0 });
        }
      },
      scrollToOffset: (offset, animated = true) => {
        if (singleMode) return;
        listRef.current?.scrollToOffset({ offset, animated });
      },
    }), [brieflyHighlight, clearProgrammaticJump, questions.length, scrollToMeasuredPosition, singleMode]);

    const onViewableItemsChanged = useCallback(({ viewableItems }: { viewableItems: ViewToken[] }) => {
      if (singleMode) return;
      const target = programmaticTargetRef.current;
      if (target !== null) {
        if (viewableItems.some((item) => item.isViewable && item.index === target)) {
          clearProgrammaticJump(target);
          onVisibleIndexChange?.(target);
        }
        return;
      }
      const first = viewableItems.find((item) => item.isViewable && typeof item.index === 'number');
      if (typeof first?.index === 'number') onVisibleIndexChange?.(first.index);
    }, [clearProgrammaticJump, singleMode, onVisibleIndexChange]);

    const renderItem = useCallback(({ item }: { item: Question }) => {
      const index = singleMode ? safeIndex : questions.indexOf(item);
      return (
        <View
          style={styles.item}
          onLayout={singleMode ? undefined : (event) => recordQuestionLayout(index, event)}
        >
          {renderQuestion(item, index)}
          {highlightedIndex === index ? (
            <View pointerEvents="none" style={[styles.jumpHighlight, { borderColor: theme.accent }]} />
          ) : null}
        </View>
      );
    }, [singleMode, safeIndex, questions, renderQuestion, recordQuestionLayout, highlightedIndex, theme.accent]);

    const handleScrollToIndexFailed = useCallback((info: { index: number; averageItemLength: number }) => {
      if (programmaticTargetRef.current !== info.index) return;
      if (scrollToMeasuredPosition(info.index)) return;
      retryCountRef.current += 1;
      if (retryCountRef.current > 5) {
        if (__DEV__) console.warn(`[ExamQuestionWorkspace] Could not measure jump target ${info.index + 1} after 5 retries.`);
        return;
      }

      // This estimate only brings the virtualized list near the target. The row's
      // onLayout callback immediately replaces it with the measured position.
      listRef.current?.scrollToOffset({
        offset: Math.max(0, info.averageItemLength * info.index - 8),
        animated: false,
      });
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
      retryTimerRef.current = setTimeout(() => {
        retryTimerRef.current = null;
        if (scrollToMeasuredPosition(info.index)) return;
        if (programmaticTargetRef.current === info.index) {
          listRef.current?.scrollToIndex({ index: info.index, animated: false, viewPosition: 0 });
        }
      }, 100);
    }, [scrollToMeasuredPosition]);

    return (
      <View testID={testID} style={styles.root}>
        <FlatList
          ref={listRef}
          data={data}
          extraData={currentIndex}
          keyExtractor={(item) => item.id}
          renderItem={renderItem}
          contentContainerStyle={styles.content}
          showsVerticalScrollIndicator={false}
          scrollEnabled={!singleMode}
          removeClippedSubviews
          initialNumToRender={4}
          maxToRenderPerBatch={4}
          windowSize={7}
          onViewableItemsChanged={onViewableItemsChanged}
          viewabilityConfig={viewabilityConfig}
          onScrollToIndexFailed={handleScrollToIndexFailed}
          onMomentumScrollEnd={onTutorialScrollEnd}
          onScrollEndDrag={onTutorialScrollEnd}
        />
        {singleMode && questions.length > 0 ? (
          <Row style={styles.navigation}>
            <Pressable
              onPress={() => onCurrentIndexChange(Math.max(0, safeIndex - 1))}
              disabled={safeIndex <= 0 || disabled}
              accessibilityRole="button"
              accessibilityLabel="Previous question"
              style={[styles.navButton, { backgroundColor: theme.surfaceAlt, borderColor: theme.border }, (safeIndex <= 0 || disabled) && styles.disabled]}
            >
              <ChevronLeft size={18} color={theme.accentText} strokeWidth={2.2} />
              <Text numberOfLines={1} style={[styles.navText, { color: theme.accentText }]}>Previous</Text>
            </Pressable>
            <Text numberOfLines={1} style={[styles.index, { color: theme.textSecondary }]}>{`Q. ${safeIndex + 1} of ${questions.length}`}</Text>
            <Pressable
              ref={nextTutorialRef}
              onPress={() => {
                const action = () => onCurrentIndexChange(Math.min(questions.length - 1, safeIndex + 1));
                onNextTutorialPress ? onNextTutorialPress(action) : action();
              }}
              disabled={safeIndex >= questions.length - 1 || disabled}
              accessibilityRole="button"
              accessibilityLabel="Next question"
              testID={nextTutorialRef ? 'tutorial-next-question' : undefined}
              style={[styles.navButton, { backgroundColor: theme.surfaceAlt, borderColor: theme.border }, (safeIndex >= questions.length - 1 || disabled) && styles.disabled]}
            >
              <Text numberOfLines={1} style={[styles.navText, { color: theme.accentText }]}>Next</Text>
              <ChevronRight size={18} color={theme.accentText} strokeWidth={2.2} />
            </Pressable>
          </Row>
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
});
