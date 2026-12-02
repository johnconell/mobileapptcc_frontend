export type MeasurableQuestion = { number?: number | null };
export type QuestionLayout = { y: number; height: number };

export type MeasuredJumpTarget =
  | { status: 'pending'; index: number; questionNumber: number }
  | { status: 'ready'; index: number; questionNumber: number; targetY: number };

/** Resolve an ordered question index to its measured content offset, or report that layout is pending. */
export function resolveMeasuredJumpTarget<T extends MeasurableQuestion>(
  questions: readonly T[],
  index: number,
  layouts: ReadonlyMap<number, QuestionLayout>,
  topInset = 8,
): MeasuredJumpTarget | null {
  if (!Number.isInteger(index) || index < 0 || index >= questions.length) return null;
  const questionNumber = questions[index].number ?? index + 1;
  const layout = layouts.get(questionNumber);
  if (!layout) return { status: 'pending', index, questionNumber };
  return {
    status: 'ready',
    index,
    questionNumber,
    targetY: Math.max(0, layout.y - topInset),
  };
}
