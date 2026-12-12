export type StudentExamStartStage =
  | 'signalReceivedAtMs'
  | 'countdownObservedAtMs'
  | 'countdownEndedAtMs'
  | 'preflightStartedAtMs'
  | 'preflightCompletedAtMs'
  | 'preparationStartedAtMs'
  | 'preparationCompletedAtMs'
  | 'navigationAtMs'
  | 'examMountedAtMs'
  | 'pinRequestStartedAtMs'
  | 'pinRequestReturnedAtMs'
  | 'pinConfirmedAtMs';

export type StudentExamStartTiming = {
  startAt: string;
} & Partial<Record<StudentExamStartStage, number>>;

let activeTiming: StudentExamStartTiming | null = null;

export function recordStudentExamStartStage(
  startAt: string | null | undefined,
  stage: StudentExamStartStage,
  atMs = Date.now(),
): StudentExamStartTiming | null {
  if (!startAt) return null;
  if (activeTiming?.startAt !== startAt) activeTiming = { startAt };
  if (activeTiming[stage] == null) activeTiming[stage] = atMs;
  return { ...activeTiming };
}

export function getStudentExamStartTiming(
  startAt: string | null | undefined,
): StudentExamStartTiming | null {
  return startAt && activeTiming?.startAt === startAt ? { ...activeTiming } : null;
}

export function elapsedStudentExamStartMs(
  startAt: string | null | undefined,
  from: StudentExamStartStage,
  to?: StudentExamStartStage,
  nowMs = Date.now(),
): number | null {
  const timing = getStudentExamStartTiming(startAt);
  const fromMs = timing?.[from];
  if (fromMs == null) return null;
  const toMs = to ? timing?.[to] : nowMs;
  return toMs == null ? null : Math.max(0, toMs - fromMs);
}
