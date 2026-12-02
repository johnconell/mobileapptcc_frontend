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

