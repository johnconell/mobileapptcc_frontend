import React, {
  createContext,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Animated,
  InteractionManager,
  Modal,
  Platform,
  Pressable,
  SectionList,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { Flag, SkipForward, X } from 'lucide-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useThemeTokens } from '@/shared/contexts/ThemeContext';
import type { ExamAnswer, Question } from '@/shared/types';
import {
  findNextUnansweredQuestionIndex,
  isQuestionAnswered,
  runSafeJumpCallback,
  scheduleAfterModalDismiss,
} from '@/features/examinations/utils/questionNavigation';
import { logDiagnostic, logJump, logScrollError } from '@/features/examinations/utils/examDiagnostics';

export interface QuestionNavigatorSheetProps {
  visible: boolean;
  onClose: () => void;
  questions: Question[];
  answers: Record<string, ExamAnswer>;
  flags: Record<string, boolean>;
  currentIndex: number;
  mode: 'scroll' | 'one_at_a_time';
  onJumpToQuestion: (questionNumber: number) => void;
  tutorialQuestionNumber?: number;
  tutorialQuestionRef?: React.Ref<View>;
  tutorialOverlay?: React.ReactNode;
  tutorialOnScroll?: () => void;
  closeOnNextUnanswered?: boolean;
}

type Filter = 'all' | 'answered' | 'notSure' | 'unanswered';

type CategoryItem = { question: Question; index: number; number: number };

type CategorySection = {
  title: string;
  data: CategoryItem[][];
  questions: CategoryItem[];
  answeredCount: number;
};

export const NavigatorTutorialLayoutContext = createContext<{ sheetTop: number | null }>({ sheetTop: null });

function categoryKeyOf(question: Question): string {
  return (question.category || question.subjectId || 'General').trim() || 'General';
}

interface TileProps {
  item: CategoryItem;
  answered: boolean;
  flagged: boolean;
  current: boolean;
  matchesFilter: boolean;
  target: boolean;
  width: number;
  isDark: boolean;
  sheetBackground: string;
  tutorialQuestionNumber?: number;
  tutorialQuestionRef?: React.Ref<View>;
  onPress: (questionNumber: number) => void;
}

const NavigatorTile = memo(({
  item,
  answered,
  flagged,
  current,
  matchesFilter,
  target,
  width,
  isDark,
  sheetBackground,
  tutorialQuestionNumber,
  tutorialQuestionRef,
  onPress,
}: TileProps) => {
  const isNotSure = flagged && !answered;
  let backgroundColor: string;
  let borderColor: string;
  let textColor: string;

  if (answered) {
    backgroundColor = isDark ? '#6268BB' : '#3B3F9E';
    borderColor = backgroundColor;
    textColor = '#FFFFFF';
  } else if (isNotSure) {
    backgroundColor = isDark ? '#3A301E' : '#FFF3D3';
    borderColor = isDark ? '#E2BA70' : '#E0A21A';
    textColor = isDark ? '#F4D98A' : '#6B4A00';
  } else {
    backgroundColor = isDark ? '#252A35' : '#E9ECF4';
    borderColor = isDark ? '#4A5063' : '#D5DAE8';
    textColor = isDark ? '#F4F6FB' : '#1A1D2E';
  }

  const ringColor = isDark ? '#59B8F1' : '#0A7FC2';
  const status = answered ? 'answered' : (isNotSure ? 'not sure' : 'unanswered');

  return (
    <Pressable
      ref={item.number === tutorialQuestionNumber ? tutorialQuestionRef : undefined}
      testID={item.number === tutorialQuestionNumber ? 'tutorial-question-5' : undefined}
      onPress={() => {
        if (__DEV__) {
          console.info('[QuestionNavigatorSheet] jump tile pressed', {
            questionNumber: item.number,
            displayedOrderIndex: item.index,
          });
        }
        onPress(item.number);
      }}
      accessibilityRole="button"
      accessibilityLabel={`Question ${item.number}, ${status}`}
      accessibilityState={{ selected: current }}
      style={{ width }}
    >
      <View
        style={[
          styles.tile,
          {
            backgroundColor: backgroundColor ?? (isDark ? '#252A35' : '#E9ECF4'),
            borderColor: borderColor ?? (isDark ? '#4A5063' : '#D5DAE8'),
            opacity: matchesFilter ? 1 : 0.2,
          },
        ]}
      >
        {current && (
          <>
            <View
              pointerEvents="none"
              style={[
                styles.currentGap,
                { borderColor: sheetBackground ?? (isDark ? '#222730' : '#F3F5FA') },
              ]}
            />
            <View
              pointerEvents="none"
              style={[styles.currentRing, { borderColor: ringColor }]}
            />
          </>
        )}
        {flagged && (
          <View pointerEvents="none" style={styles.flagIcon}>
            <Flag
              size={11}
              strokeWidth={2.2}
              color={textColor ?? (answered ? '#FFFFFF' : (isDark ? '#F4D98A' : '#6B4A00'))}
              fill={answered ? (textColor ?? '#FFFFFF') : 'transparent'}
            />
          </View>
        )}
        {target && (
          <View pointerEvents="none" style={[styles.targetDot, { backgroundColor: ringColor }]} />
        )}
        <Text
          numberOfLines={1}
          style={[styles.tileText, { color: textColor ?? (isDark ? '#F4F6FB' : '#1A1D2E') }]}
        >
          {item.number}
        </Text>
      </View>
    </Pressable>
  );
});

NavigatorTile.displayName = 'NavigatorTile';

function QuestionNavigatorSheetComponent({
  visible,
  onClose,
  questions,
  answers,
  flags,
  currentIndex,
  mode,
  onJumpToQuestion,
  tutorialQuestionNumber,
  tutorialQuestionRef,
  tutorialOverlay,
  tutorialOnScroll,
  closeOnNextUnanswered = true,
}: QuestionNavigatorSheetProps) {
  const { theme, isDark } = useThemeTokens();
  const insets = useSafeAreaInsets();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const sectionListRef = useRef<SectionList<CategoryItem[], CategorySection>>(null);
  const sheetTranslateY = useRef(new Animated.Value(windowHeight)).current;
  const [filter, setFilter] = useState<Filter>('all');
  const [targetIndex, setTargetIndex] = useState<number | null>(null);
  const [statusMessage, setStatusMessage] = useState('Tap any number to jump to it.');
  const [contentWidth, setContentWidth] = useState(windowWidth - 28);
  const [tutorialSheetTop, setTutorialSheetTop] = useState<number | null>(null);
  const closeInFlightRef = useRef(false);
  const closeCompletedRef = useRef(false);
  const pendingCloseActionRef = useRef<{
    callback: () => void;
    targetIndex: number;
  } | null>(null);
  const pendingIosDismissActionRef = useRef<{
    callback: () => void;
    targetIndex: number;
  } | null>(null);
  const dismissTimerCleanupRef = useRef<(() => void) | null>(null);
  const sectionRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      dismissTimerCleanupRef.current?.();
      dismissTimerCleanupRef.current = null;
      if (sectionRetryTimerRef.current) {
        clearTimeout(sectionRetryTimerRef.current);
        sectionRetryTimerRef.current = null;
      }
    };
  }, []);

  const sheetBackground = isDark ? '#222730' : '#F3F5FA';
  const resolvedNavigatorColors = useMemo(() => ({
    tileUnanswered: isDark ? '#252A35' : '#E9ECF4',
    filterButton: isDark ? '#252A35' : '#FFFFFF',
    primaryButton: isDark ? '#6268BB' : '#3B3F9E',
  }), [isDark]);
  const tileWidth = useMemo(() => {
    return Math.max(0, (contentWidth - 32) / 5);
  }, [contentWidth]);

  const loggedThemeColorsRef = useRef(new Set<boolean>());
  useEffect(() => {
    if (!__DEV__ || loggedThemeColorsRef.current.has(isDark)) return;
    loggedThemeColorsRef.current.add(isDark);
    console.info('[QuestionNavigatorSheet resolved colors]', {
      mode: isDark ? 'dark' : 'light',
      ...resolvedNavigatorColors,
    });
  }, [isDark, resolvedNavigatorColors]);

  const categoriesData = useMemo<CategorySection[]>(() => {
    const map = new Map<string, CategoryItem[]>();
    questions.forEach((question, index) => {
      const name = categoryKeyOf(question);
      const items = map.get(name) ?? [];
      items.push({ question, index, number: index + 1 });
      map.set(name, items);
    });

    return Array.from(map.entries()).map(([title, items]) => {
      const rows: CategoryItem[][] = [];
      for (let i = 0; i < items.length; i += 5) {
        rows.push(items.slice(i, i + 5));
      }
      const answeredCount = items.filter(({ question }) =>
        isQuestionAnswered(answers[question.id]),
      ).length;
      return { title, data: rows, questions: items, answeredCount };
    });
  }, [questions, answers]);

  const counts = useMemo(() => {
    let answered = 0;
    let notSure = 0;
    for (const question of questions) {
      const isAnswered = isQuestionAnswered(answers[question.id]);
      if (isAnswered) answered += 1;
      else if (Boolean(flags[question.id])) notSure += 1;
    }
    return {
      all: questions.length,
      answered,
      notSure,
      unanswered: questions.length - answered - notSure,
    };
  }, [questions, answers, flags]);

  const matchesFilter = useCallback((index: number) => {
    const question = questions[index];
    if (!question) return true;
    const answered = isQuestionAnswered(answers[question.id]);
    const flagged = Boolean(flags[question.id]);
    if (filter === 'answered') return answered;
    if (filter === 'notSure') return flagged && !answered;
    if (filter === 'unanswered') return !answered && !flagged;
    return true;
  }, [answers, flags, filter, questions]);

  useEffect(() => {
    if (visible) {
      closeCompletedRef.current = false;
      closeInFlightRef.current = false;
      pendingCloseActionRef.current = null;
      sheetTranslateY.setValue(windowHeight);
      Animated.timing(sheetTranslateY, {
        toValue: 0,
        duration: 220,
        useNativeDriver: true,
      }).start();
    }
  }, [visible, sheetTranslateY, windowHeight]);

  const closeWithAnimation = useCallback((afterClose?: () => void, targetIndex?: number) => {
    const nextAction = afterClose && targetIndex !== undefined
      ? { callback: afterClose, targetIndex }
      : null;

    if (closeCompletedRef.current) {
      if (nextAction) {
        logJump({
          targetIndex: nextAction.targetIndex,
          questionNumber: nextAction.targetIndex + 1,
          mode,
          status: 'dropped',
          reason: 'sheet-close-already-completed',
        });
      }
      return;
    }

    // Keep one close animation and one pending jump. Rapid taps replace the
    // pending destination instead of scheduling competing scroll callbacks.
    if (closeInFlightRef.current) {
      const previousAction = pendingCloseActionRef.current;
      if (previousAction && nextAction) {
        logJump({
          targetIndex: previousAction.targetIndex,
          questionNumber: previousAction.targetIndex + 1,
          mode,
          status: 'superseded',
          reason: 'newer-tap-before-sheet-close',
        });
      }
      pendingCloseActionRef.current = nextAction;
      return;
    }

    const closeStartedAt = Date.now();
    closeInFlightRef.current = true;
    pendingCloseActionRef.current = nextAction;
    logDiagnostic('EXAM-JUMP-CLOSE', {
      stage: 'started',
      visible,
      durationMs: 180,
      hasJumpCallback: Boolean(afterClose),
    });
    if (__DEV__) console.info('[JUMP-DEBUG] sheet close started', { visible, durationMs: 180, hasJumpCallback: Boolean(afterClose), at: closeStartedAt });
    Animated.timing(sheetTranslateY, {
      toValue: windowHeight,
      duration: 180,
      useNativeDriver: true,
    }).start(({ finished }) => {
      closeInFlightRef.current = false;
      closeCompletedRef.current = true;
      logDiagnostic('EXAM-JUMP-CLOSE', {
        stage: 'animation-completed',
        finished,
        elapsedMs: Date.now() - closeStartedAt,
        hasJumpCallback: Boolean(afterClose),
      });
      if (__DEV__) console.info('[JUMP-DEBUG] sheet close completed', { finished, elapsedMs: Date.now() - closeStartedAt, hasJumpCallback: Boolean(afterClose), at: Date.now() });
      // Always run onClose so the sheet is dismissed even if the animation was
      // cancelled (finished === false) by a newer tap. The jump callback still
      // runs exactly once for the LAST tapped question.
      onClose();
      const pendingAction = pendingCloseActionRef.current;
      pendingCloseActionRef.current = null;
      if (pendingAction) {
        const executeAction = () => {
          logDiagnostic('EXAM-JUMP-CLOSE', {
            stage: 'after-interactions',
            elapsedMs: Date.now() - closeStartedAt,
          });
          if (__DEV__) console.info('[JUMP-DEBUG] post-close interaction callback', { elapsedMs: Date.now() - closeStartedAt, at: Date.now() });
          runSafeJumpCallback(pendingAction.callback, (errorMessage) => {
            logScrollError({
              index: pendingAction.targetIndex,
              total: questions.length,
              error: `jump-callback-failed: ${errorMessage}`,
            });
          });
        };

        if (Platform.OS === 'ios') {
          pendingIosDismissActionRef.current = {
            callback: () => InteractionManager.runAfterInteractions(executeAction),
            targetIndex: pendingAction.targetIndex,
          };
        } else {
          dismissTimerCleanupRef.current?.();
          InteractionManager.runAfterInteractions(() => {
            dismissTimerCleanupRef.current = scheduleAfterModalDismiss(executeAction);
          });
        }
      }
    });
  }, [mode, onClose, questions.length, sheetTranslateY, visible, windowHeight]);

  useEffect(() => {
    if (!visible) return;
    setTargetIndex(null);
    setStatusMessage('Tap any number to jump to it.');
  }, [visible]);

  useEffect(() => {
    if (!visible || currentIndex < 0) return;
    let sectionIndex = -1;
    let itemIndex = -1;
    for (let s = 0; s < categoriesData.length; s += 1) {
      const rowIndex = categoriesData[s].questions.findIndex((item) => item.index === currentIndex);
      if (rowIndex >= 0) {
        sectionIndex = s;
        itemIndex = Math.floor(rowIndex / 5);
        break;
      }
    }
    if (sectionIndex >= 0) {
      const timer = setTimeout(() => {
        try {
          sectionListRef.current?.scrollToLocation({
            sectionIndex,
            itemIndex,
            viewPosition: 0.08,
            animated: false,
          });
        } catch (error) {
          logScrollError({
            index: currentIndex,
            total: questions.length,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }, 80);
      return () => clearTimeout(timer);
    }
  }, [visible, currentIndex, categoriesData, questions.length]);

  const handleSelectQuestion = useCallback((questionNumber: number) => {
    if (__DEV__) console.info('[QuestionNavigatorSheet] jump tile pressed', {
      questionNumber,
      displayedOrderIndex: questions.findIndex((q) => q.number === questionNumber),
    });
    logJump({ targetIndex: questionNumber - 1, questionNumber, mode, status: 'tap', reason: 'sheet-tile-pressed' });
    closeWithAnimation(() => onJumpToQuestion(questionNumber), questionNumber - 1);
  }, [closeWithAnimation, mode, onJumpToQuestion, questions]);

  const handleNextUnanswered = useCallback(() => {
    const index = findNextUnansweredQuestionIndex(
      questions,
      currentIndex,
      (question) => isQuestionAnswered(answers[question.id]),
    );
    if (index === null) {
      setTargetIndex(null);
      setStatusMessage('All questions are answered.');
      return;
    }

    const question = questions[index];
    setTargetIndex(index);
    setStatusMessage(`Question ${index + 1} · ${categoryKeyOf(question)}`);
    logJump({
      targetIndex: index,
      questionNumber: index + 1,
      mode,
      status: 'tap',
      reason: 'next-unanswered-pressed',
    });

    if (closeOnNextUnanswered) {
      closeWithAnimation(() => onJumpToQuestion(index + 1), index);
      return;
    }

    let sectionIndex = -1;
    let itemIndex = -1;
    for (let s = 0; s < categoriesData.length; s += 1) {
      const rowIndex = categoriesData[s].questions.findIndex((item) => item.index === index);
      if (rowIndex >= 0) {
        sectionIndex = s;
        itemIndex = Math.floor(rowIndex / 5);
        break;
      }
    }
    if (sectionIndex >= 0) {
      sectionListRef.current?.scrollToLocation({
        sectionIndex,
        itemIndex,
        viewPosition: 0.18,
        animated: true,
      });
    }
  }, [answers, categoriesData, closeOnNextUnanswered, closeWithAnimation, currentIndex, mode, onJumpToQuestion, questions]);

  const filterButtons: Array<{ key: Filter; label: string; count: number; swatch?: 'answered' | 'notSure' | 'unanswered' }> = [
    { key: 'all', label: 'All', count: counts.all },
    { key: 'answered', label: 'Answered', count: counts.answered, swatch: 'answered' },
    { key: 'notSure', label: 'Not sure', count: counts.notSure, swatch: 'notSure' },
    { key: 'unanswered', label: 'Unanswered', count: counts.unanswered, swatch: 'unanswered' },
  ];

  const getFilterSwatch = (kind?: 'answered' | 'notSure' | 'unanswered') => {
    if (kind === 'answered') {
      return { backgroundColor: isDark ? '#6268BB' : '#3B3F9E', borderColor: isDark ? '#6268BB' : '#3B3F9E' };
    }
    if (kind === 'notSure') {
      return {
        backgroundColor: isDark ? '#3A301E' : '#FFF3D3',
        borderColor: isDark ? '#E2BA70' : '#E0A21A',
      };
    }
    return {
      backgroundColor: isDark ? '#252A35' : '#E9ECF4',
      borderColor: isDark ? '#4A5063' : '#D5DAE8',
    };
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="none"
      statusBarTranslucent
      navigationBarTranslucent
      onDismiss={() => {
        const pending = pendingIosDismissActionRef.current;
        pendingIosDismissActionRef.current = null;
        if (pending) {
          runSafeJumpCallback(pending.callback, (errorMessage) => {
            logScrollError({
              index: pending.targetIndex,
              total: questions.length,
              error: `ios-dismiss-callback-failed: ${errorMessage}`,
            });
          });
        }
      }}
      onRequestClose={() => closeWithAnimation()}
    >
      <View style={[styles.overlay, { backgroundColor: isDark ? 'rgba(0,0,0,0.70)' : 'rgba(26,29,46,0.50)' }]}>
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={() => closeWithAnimation()}
          accessibilityRole="button"
          accessibilityLabel="Close jump to question sheet"
        />

        <Animated.View
          onLayout={tutorialOverlay ? (event) => {
            const nextTop = event.nativeEvent.layout.y;
            setTutorialSheetTop((current) => current === nextTop ? current : nextTop);
          } : undefined}
          style={[
            styles.sheet,
            {
              backgroundColor: sheetBackground,
              maxHeight: Math.min(windowHeight * 0.88, 760),
              paddingBottom: 10 + insets.bottom,
              transform: [{ translateY: sheetTranslateY }],
            },
          ]}
        >
          <View style={[styles.fixedHeader, { borderBottomColor: isDark ? 'rgba(255,255,255,0.08)' : '#E1E4F0' }]}>
            <View style={[styles.dragHandle, { backgroundColor: isDark ? '#4A5063' : '#C5CAE0' }]} />
            <View style={styles.titleRow}>
              <View style={styles.titleProgress}>
                <Text style={[styles.sheetTitle, { color: theme.text }]}>Jump to Question</Text>
                <View style={styles.progressRow}>
                  <View style={[styles.progressTrack, { backgroundColor: isDark ? '#343A48' : '#DADEEE' }]}>
                    <View
                      style={[
                        styles.progressFill,
                        {
                          backgroundColor: isDark ? '#8F94E8' : '#3B3F9E',
                          width: `${counts.all ? (counts.answered / counts.all) * 100 : 0}%`,
                        },
                      ]}
                    />
                  </View>
                  <Text numberOfLines={1} style={[styles.progressText, { color: theme.textSecondary }]}>
                    {counts.answered} of {counts.all} answered
                  </Text>
                </View>
              </View>
              <Pressable
                onPress={() => closeWithAnimation()}
                accessibilityRole="button"
                accessibilityLabel="Close sheet"
                style={styles.closePressable}
              >
                <View
                  style={[
                    styles.closeBtn,
                    {
                      backgroundColor: isDark ? '#2A2F3A' : '#EDEFF7',
                      borderColor: isDark ? '#4A5063' : '#D5DAE8',
                    },
                  ]}
                >
                  <X size={18} color={theme.text ?? (isDark ? '#FFFFFF' : '#1A1D2E')} strokeWidth={2.2} />
                </View>
              </Pressable>
            </View>

            <View
              style={styles.filterRow}
              onLayout={(event) => setContentWidth(event.nativeEvent.layout.width)}
            >
              {filterButtons.map((button) => {
                const selected = filter === button.key;
                const swatch = getFilterSwatch(button.swatch);
                return (
                  <Pressable
                    key={button.key}
                    onPress={() => setFilter(button.key)}
                    accessibilityRole="button"
                    accessibilityLabel={`${button.label}, ${button.count}`}
                    accessibilityState={{ selected }}
                    style={styles.filterPressable}
                  >
                    <View
                      style={[
                        styles.filterButton,
                        {
                          backgroundColor: selected
                            ? (isDark ? '#343858' : '#E3E5F7')
                            : (resolvedNavigatorColors.filterButton ?? (isDark ? '#252A35' : '#FFFFFF')),
                          borderColor: selected
                            ? (isDark ? '#A5AAFF' : '#3B3F9E')
                            : (isDark ? '#4A5063' : '#D5DAE8'),
                        },
                      ]}
                    >
                      <View style={styles.filterCountRow}>
                        {button.swatch && (
                          <View style={[styles.filterSwatch, swatch]} />
                        )}
                        <Text style={[styles.filterCount, { color: theme.text ?? (isDark ? '#FFFFFF' : '#1A1D2E') }]}>{button.count}</Text>
                      </View>
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.filterLabel,
                          {
                            color: selected
                              ? (isDark ? '#D8DAFF' : '#2A2E80')
                              : (theme.textSecondary ?? (isDark ? '#E1E4EC' : '#5A5F78')),
                          },
                        ]}
                      >
                        {button.label}
                      </Text>
                    </View>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <SectionList
            ref={sectionListRef}
            style={styles.scrollArea}
            contentContainerStyle={styles.scrollContent}
            sections={categoriesData}
            keyExtractor={(row) => String(row[0]?.number ?? 'empty')}
            initialNumToRender={20}
            removeClippedSubviews={false}
            stickySectionHeadersEnabled
            showsVerticalScrollIndicator
            scrollEventThrottle={16}
            nestedScrollEnabled
            onScrollToIndexFailed={(info) => {
              if (sectionRetryTimerRef.current) clearTimeout(sectionRetryTimerRef.current);
              sectionRetryTimerRef.current = setTimeout(() => {
                sectionRetryTimerRef.current = null;
                try {
                  sectionListRef.current?.scrollToLocation({
                    sectionIndex: 0,
                    itemIndex: Math.max(0, info.index),
                    viewPosition: 0.08,
                    animated: false,
                  });
                } catch (error) {
                  logScrollError({
                    index: info.index,
                    total: questions.length,
                    error: error instanceof Error ? error.message : String(error),
                  });
                }
              }, 80);
            }}
            onScrollEndDrag={tutorialOnScroll}
            onMomentumScrollEnd={tutorialOnScroll}
            renderSectionHeader={({ section }) => {
              const categoryProgress = section.answeredCount / section.questions.length;
              return (
                <View style={[styles.sectionHeader, { backgroundColor: sheetBackground }]}>
                  <Text style={[styles.sectionTitle, { color: theme.text }]}>{section.title}</Text>
                  <Text style={[styles.sectionCount, { color: theme.textSecondary }]}>
                    ({section.answeredCount}/{section.questions.length})
                  </Text>
                  <View style={[styles.categoryTrack, { backgroundColor: isDark ? '#343A48' : '#DADEEE' }]}>
                    <View
                      style={[
                        styles.categoryFill,
                        {
                          backgroundColor: isDark ? '#8F94E8' : '#3B3F9E',
                          width: `${categoryProgress * 100}%`,
                        },
                      ]}
                    />
                  </View>
                </View>
              );
            }}
            renderItem={({ item: row, section }) => (
              <View style={styles.gridRow}>
                {row.map((item) => {
                  const question = item.question;
                  const answered = isQuestionAnswered(answers[question.id]);
                  const flagged = Boolean(flags[question.id]);
                  return (
                    <NavigatorTile
                      key={question.id}
                      item={item}
                      answered={answered}
                      flagged={flagged}
                      current={item.index === currentIndex}
                      matchesFilter={matchesFilter(item.index)}
                      target={item.index === targetIndex}
                      width={tileWidth}
                      isDark={isDark}
                      sheetBackground={sheetBackground}
                      tutorialQuestionNumber={tutorialQuestionNumber}
                      tutorialQuestionRef={tutorialQuestionRef}
                      onPress={handleSelectQuestion}
                    />
                  );
                })}
                {Array.from({ length: 5 - row.length }).map((_, placeholderIndex) => (
                  <View key={`placeholder-${placeholderIndex}`} style={{ width: tileWidth, height: 44 }} />
                ))}
              </View>
            )}
          />

          <View style={[styles.fixedFooter, { borderTopColor: isDark ? 'rgba(255,255,255,0.08)' : '#E1E4F0' }]}>
            <Pressable
              onPress={handleNextUnanswered}
              accessibilityRole="button"
              accessibilityLabel="Go to next unanswered"
              style={styles.nextPressable}
            >
              <View
                style={[
                  styles.nextButton,
                  { backgroundColor: resolvedNavigatorColors.primaryButton ?? (isDark ? '#6268BB' : '#3B3F9E') },
                ]}
              >
                <SkipForward size={17} color="#FFFFFF" strokeWidth={2.2} />
                <Text style={styles.nextButtonText}>Go to next unanswered</Text>
              </View>
            </Pressable>
            <Text
              numberOfLines={1}
              style={[styles.statusMessage, { color: isDark ? '#C9CCFF' : '#2F3390' }]}
            >
              {statusMessage}
            </Text>
          </View>
        </Animated.View>
        {tutorialOverlay ? (
          <NavigatorTutorialLayoutContext.Provider value={{ sheetTop: tutorialSheetTop }}>
            {tutorialOverlay}
          </NavigatorTutorialLayoutContext.Provider>
        ) : null}
      </View>
    </Modal>
  );
}

export const QuestionNavigatorSheet = memo(QuestionNavigatorSheetComponent);

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  sheet: {
    height: '88%',
    maxHeight: 760,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    flexDirection: 'column',
  },
  fixedHeader: {
    flexShrink: 0,
    paddingHorizontal: 14,
    paddingTop: 8,
    paddingBottom: 10,
  },
  dragHandle: {
    width: 38,
    height: 4,
    borderRadius: 2,
    alignSelf: 'center',
    marginBottom: 10,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  titleProgress: {
    flex: 1,
    minWidth: 0,
  },
  sheetTitle: {
    fontSize: 19,
    fontWeight: '500',
  },
  progressRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 5,
  },
  progressTrack: {
    flex: 1,
    height: 6,
    borderRadius: 3,
    overflow: 'hidden',
  },
  progressFill: {
    height: 6,
    borderRadius: 3,
  },
  progressText: {
    fontSize: 12.5,
  },
  closeBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  closePressable: {
    width: 38,
    height: 38,
    marginLeft: 10,
  },
  filterRow: {
    flexDirection: 'row',
    gap: 6,
    marginTop: 12,
  },
  filterButton: {
    width: '100%',
    height: 54,
    minWidth: 0,
    borderWidth: 1.5,
    borderRadius: 14,
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
    paddingHorizontal: 2,
  },
  filterPressable: {
    flex: 1,
    minWidth: 0,
  },
  filterCountRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
  filterSwatch: {
    width: 14,
    height: 14,
    borderRadius: 4,
    borderWidth: 1,
    marginRight: 5,
  },
  filterCount: {
    fontSize: 17,
    fontWeight: '500',
    lineHeight: 17,
  },
  filterLabel: {
    fontSize: 11.5,
    lineHeight: 13,
  },
  scrollArea: {
    flex: 1,
  },
  scrollContent: {
    paddingHorizontal: 14,
    paddingBottom: 14,
  },
  sectionHeader: {
    height: 38,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 2,
  },
  sectionTitle: {
    fontSize: 15,
    fontWeight: '500',
  },
  sectionCount: {
    fontSize: 13,
  },
  categoryTrack: {
    flex: 1,
    height: 4,
    borderRadius: 2,
    overflow: 'hidden',
  },
  categoryFill: {
    height: 4,
    borderRadius: 2,
  },
  gridRow: {
    flexDirection: 'row',
    flexWrap: 'nowrap',
    justifyContent: 'space-between',
    gap: 8,
    marginBottom: 8,
  },
  tile: {
    height: 44,
    minHeight: 44,
    borderRadius: 12,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  tileText: {
    fontSize: 16,
    fontWeight: '500',
    textAlign: 'center',
  },
  currentGap: {
    position: 'absolute',
    top: -4,
    left: -4,
    right: -4,
    bottom: -4,
    borderRadius: 14,
    borderWidth: 2,
  },
  currentRing: {
    position: 'absolute',
    top: -6,
    left: -6,
    right: -6,
    bottom: -6,
    borderRadius: 16,
    borderWidth: 2.5,
  },
  flagIcon: {
    position: 'absolute',
    top: 3,
    right: 4,
  },
  targetDot: {
    position: 'absolute',
    bottom: 3,
    width: 5,
    height: 5,
    borderRadius: 2.5,
  },
  fixedFooter: {
    flexShrink: 0,
    paddingHorizontal: 14,
    paddingTop: 10,
  },
  nextButton: {
    width: '100%',
    height: 46,
    borderRadius: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  nextPressable: {
    width: '100%',
  },
  nextButtonText: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '500',
  },
  statusMessage: {
    marginTop: 7,
    minHeight: 16,
    textAlign: 'center',
    fontSize: 12.5,
  },
});
