import type { ExamAnswer } from '@/shared/types';

export type QuestionNavigatorFilter =
  | 'all'
  | 'answered'
  | 'not_sure'
  | 'unanswered'
  | 'review';

/** Converts the visible, 1-based question number to its position in this student's order. */
export function questionNumberToIndex(questionNumber: number, questionCount: number): number | null {
  if (!Number.isInteger(questionNumber) || questionNumber < 1 || questionNumber > questionCount) {
    return null;
  }
  return questionNumber - 1;
}

/** Clamps a 0-based question index to 0..questionCount-1, or returns null when the list is empty or non-finite. */
export function clampQuestionIndex(index: number, questionCount: number): number | null {
  if (!Number.isFinite(index) || !Number.isFinite(questionCount) || questionCount <= 0) {
    return null;
  }
  const maxIndex = Math.trunc(questionCount) - 1;
  if (maxIndex < 0) return null;
  return Math.min(Math.max(0, Math.trunc(index)), maxIndex);
}

/** Resolves a 1-based question number to a clamped 0-based index so jump failures never escape the handler. */
export function resolveClampedJumpIndex(questionNumber: number, questionCount: number): number | null {
  if (!Number.isFinite(questionNumber) || questionCount <= 0) return null;
  const exact = questionNumberToIndex(questionNumber, questionCount);
  if (exact !== null) return exact;
  return clampQuestionIndex(Math.trunc(questionNumber) - 1, questionCount);
}

/** Safely invokes scrollToIndex with a clamped index and try/catch guard. */
export function safeScrollToIndex(
  scroller: { scrollToIndex: (index: number, animated?: boolean) => void } | null | undefined,
  index: number,
  questionCount: number,
  animated = false,
): boolean {
  const clamped = clampQuestionIndex(index, questionCount);
  if (clamped === null || !scroller) return false;
  try {
    scroller.scrollToIndex(clamped, animated);
    return true;
  } catch {
    return false;
  }
}

export function createScrollToIndexFailedHandler(
  list: {
    scrollToOffset: (params: { offset: number; animated?: boolean }) => void;
    scrollToIndex: (params: { index: number; animated?: boolean; viewPosition?: number }) => void;
  } | null,
  questionCount: number,
  delayMs = 50,
  schedule: (cb: () => void, ms: number) => unknown = setTimeout,
) {
  return (info: { index: number; averageItemLength: number }) => {
    const clamped = clampQuestionIndex(info.index, questionCount);
    if (clamped === null || !list) return;
    const averageItemLength = Number.isFinite(info.averageItemLength) && info.averageItemLength > 0
      ? info.averageItemLength
      : 0;
    try {
      list.scrollToOffset({ offset: Math.max(0, averageItemLength * clamped), animated: true });
    } catch {
      return;
    }
    schedule(() => {
      try {
        list.scrollToIndex({ index: clamped, animated: false, viewPosition: 0 });
      } catch {
        // A failed retry must not escape to the exam screen.
      }
    }, delayMs);
  };
}

/** Aligns a measured row below the fixed exam header. */
export function measuredQuestionScrollOffset(y: number, headerOffset = 8): number {
  return Math.max(0, y - headerOffset);
}

export function measuredQuestionContentY(viewportY: number, scrollOffset: number): number {
  return Math.max(0, viewportY + scrollOffset);
}

export function findNextUnansweredQuestionIndex<T>(
  questions: T[],
  currentIndex: number,
  isAnswered: (question: T) => boolean,
): number | null {
  if (!questions.length) return null;
  for (let step = 1; step <= questions.length; step += 1) {
    const index = ((currentIndex + step) % questions.length + questions.length) % questions.length;
    if (!isAnswered(questions[index])) return index;
  }
  return null;
}

export function isQuestionAnswered(answer: ExamAnswer | undefined): boolean {
  return answer?.selectedAnswer !== null && answer?.selectedAnswer !== undefined;
}

export function questionMatchesFilter(
  filter: QuestionNavigatorFilter,
  answer: ExamAnswer | undefined,
  flagged: boolean,
): boolean {
  if (filter === 'answered') return isQuestionAnswered(answer);
  if (filter === 'not_sure') return flagged;
  if (filter === 'unanswered') return !isQuestionAnswered(answer);
  if (filter === 'review') return flagged || !isQuestionAnswered(answer);
  return true;
}

export const MODAL_DISMISS_DELAY_MS = 180;

/**
 * Waits for a frame plus the modal dismiss delay before running a post-dismiss
 * jump callback so Android has finished tearing down the Modal window.
 */
export function scheduleAfterModalDismiss(
  callback: () => void,
  delayMs = MODAL_DISMISS_DELAY_MS,
  scheduleFrame: (cb: () => void) => unknown = (cb) =>
    typeof requestAnimationFrame === 'function' ? requestAnimationFrame(cb) : setTimeout(cb, 0),
  scheduleTimeout: (cb: () => void, ms: number) => ReturnType<typeof setTimeout> = setTimeout,
): () => void {
  let cancelled = false;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  scheduleFrame(() => {
    if (cancelled) return;
    timerId = scheduleTimeout(() => {
      timerId = null;
      if (!cancelled) callback();
    }, delayMs);
  });
  return () => {
    cancelled = true;
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  };
}

/**
 * Executes a deferred jump callback inside try/catch so errors inside
 * InteractionManager or timer callbacks are logged instead of crashing the UI.
 */
export function runSafeJumpCallback(
  callback: () => void,
  onError: (errorMessage: string) => void,
): boolean {
  try {
    callback();
    return true;
  } catch (error) {
    onError(error instanceof Error ? error.message : String(error));
    return false;
  }
}


