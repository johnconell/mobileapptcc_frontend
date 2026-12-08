import { isConfirmPhrase } from '@/features/examinations/services/submitGate';

export type ConfirmationPhraseAction =
  | { type: 'changed'; value: string }
  | { type: 'opened' }
  | { type: 'closed' };

export function confirmationPhraseReducer(
  currentPhrase: string,
  action: ConfirmationPhraseAction,
): string {
  switch (action.type) {
    case 'changed':
      return action.value;
    case 'opened':
    case 'closed':
      return '';
  }
}

export function canSubmitExam(phrase: string, isSubmitting: boolean): boolean {
  return !isSubmitting && isConfirmPhrase(phrase);
}

export function getUnansweredSummary(count: number) {
  if (count <= 0) {
    return {
      allAnswered: true,
      fullText: 'All questions answered',
      compactText: 'All questions answered',
    };
  }

  return {
    allAnswered: false,
    fullText: `${count} ${count === 1 ? 'question' : 'questions'} unanswered`,
    compactText: `${count} unanswered`,
  };
}

export function formatAnsweredProgress(answeredCount: number, totalQuestions: number): string {
  return `${answeredCount} of ${totalQuestions} answered`;
}

export function formatMarkedNotSure(count: number): string | null {
  if (count <= 0) return null;
  return `${count} marked not sure`;
}
