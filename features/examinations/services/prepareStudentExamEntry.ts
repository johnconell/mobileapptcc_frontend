import { ExamPreloader, type VerifiedPreloadedExamPackage } from '@/features/examinations/services/examPreloader';
import { ExamProgressStore } from '@/features/examinations/services/examProgressStore';
import { ExamLifecycle } from '@/features/examinations/services/examLifecycle';
import { QuestionRepository } from '@/features/examinations/repositories/QuestionRepository';
import {
  buildStudentExamPaperFromQuestions,
  type ChoiceDisplayMap,
} from '@/features/synchronization/services/offlineExamRepository';
import { useExamStore } from '@/features/examinations/stores/examStore';
import { useStudentStore } from '@/features/applicants/stores/studentStore';
import { useLobbyStore } from '@/features/lobby/stores/lobbyStore';
import { appStorage } from '@/shared/services/storage';
import { STORAGE_KEYS } from '@/shared/constants';
import type { Question } from '@/shared/types';
import {
  recordStudentExamStartStage,
} from '@/features/examinations/services/studentExamStartTiming';

type EntryPlanSource = 'existing-store' | 'verified-cache' | 'repository-fallback';

export type PreparedStudentExamEntry = {
  sessionId: string;
  questions: Question[];
  choiceMaps: Record<string, ChoiceDisplayMap>;
  durationMinutes: number;
  source: EntryPlanSource;
};

export type StudentExamEntryPreflight = {
  sessionId: string;
  plan: PreparedStudentExamEntry | null;
  cacheChecked: boolean;
};

function resolveSessionId(): string | null {
  const examState = useExamStore.getState();
  const studentState = useStudentStore.getState();
  const lobbySnapshot = useLobbyStore.getState().snapshot;
  return (
    studentState.scannedSessionId ||
    examState.sessionId ||
    lobbySnapshot?.session?.id ||
    null
  );
}

function traceStart(event: string, fields: Record<string, unknown> = {}): void {
  console.log('[TRACE]', { ts: new Date().toISOString(), event, ...fields });
}

async function buildEntryPlan(input: {
  sessionId: string;
  canonicalQuestions: Question[];
  durationMinutes: number;
  examinationSettings?: VerifiedPreloadedExamPackage['examinationSettings'];
  source: EntryPlanSource;
}): Promise<PreparedStudentExamEntry> {
  const checkpointStartedAt = Date.now();
  let checkpoint: Awaited<ReturnType<typeof ExamProgressStore.load>>;
  try {
    checkpoint = await ExamProgressStore.load();
  } catch (error) {
    console.error('[COUNTDOWN] Could not read saved question order during preflight:', {
      errorName: error instanceof Error ? error.name : 'StorageError',
    });
    throw error;
  }
  const byId = new Map(input.canonicalQuestions.map((question) => [question.id, question]));
  const validSavedOrder = Boolean(
    checkpoint &&
      checkpoint.sessionId === input.sessionId &&
      Array.isArray(checkpoint.questionOrder) &&
      checkpoint.questionOrder.length === input.canonicalQuestions.length,
  );
  let questions = input.canonicalQuestions;
  let choiceMaps: Record<string, ChoiceDisplayMap> = {};

  if (validSavedOrder && checkpoint) {
    const ordered = checkpoint.questionOrder!
      .map((id) => byId.get(id))
      .filter((question): question is Question => Boolean(question));
    if (ordered.length === input.canonicalQuestions.length) {
      questions = ordered.map((question, index) => {
        const map = checkpoint.choiceMaps?.[question.id];
        if (!map) return { ...question, number: index + 1 };
        const keys = ['A', 'B', 'C', 'D'] as const;
        const choices = { A: '', B: '', C: '', D: '' } as Question['choices'];
        for (const display of keys) {
          const original = map[display] ?? display;
          choices[display] = question.choices[original] ?? '';
        }
        return { ...question, number: index + 1, choices };
      });
      choiceMaps = checkpoint.choiceMaps ?? {};
    } else {
      const verifiedStudent = useStudentStore.getState().verifiedStudent;
      const studentIdentifier = (
        verifiedStudent?.studentId ||
        verifiedStudent?.id ||
        String(verifiedStudent?.registration_id ?? '')
      ).trim();
      const assignedExamSet = verifiedStudent?.examSet?.trim() || undefined;
      const paper = buildStudentExamPaperFromQuestions(input.canonicalQuestions, {
        studentIdentifier,
        examSet: assignedExamSet,
        settings: input.examinationSettings ?? undefined,
      });
      questions = paper.questions;
      choiceMaps = paper.choiceMaps;
    }
  } else {
    const verifiedStudent = useStudentStore.getState().verifiedStudent;
    const studentIdentifier = (
      verifiedStudent?.studentId ||
      verifiedStudent?.id ||
      String(verifiedStudent?.registration_id ?? '')
    ).trim();
    const assignedExamSet = verifiedStudent?.examSet?.trim() || undefined;
    const paper = buildStudentExamPaperFromQuestions(input.canonicalQuestions, {
      studentIdentifier,
      examSet: assignedExamSet,
      settings: input.examinationSettings ?? undefined,
    });
    questions = paper.questions;
    choiceMaps = paper.choiceMaps;
  }

  traceStart('exam-entry-order-prepared', {
    sessionId: input.sessionId,
    source: input.source,
    questionCount: questions.length,
    restoredSavedOrder: validSavedOrder && questions !== input.canonicalQuestions,
    elapsedMs: Date.now() - checkpointStartedAt,
  });

  return {
    sessionId: input.sessionId,
    questions,
    choiceMaps,
    durationMinutes: input.durationMinutes,
    source: input.source,
  };
}

/**
 * Read-only work that can safely overlap the shared start countdown. It never
 * writes exam state or starts the official timer.
 */
export async function preflightStudentExamEntry(
  startAt: string,
  clockOffsetMs = 0,
): Promise<StudentExamEntryPreflight | null> {
  const startedAtMs = Date.now();
  recordStudentExamStartStage(startAt, 'preflightStartedAtMs', startedAtMs);
  const sessionId = resolveSessionId();
  traceStart('exam-entry-preflight-start', { sessionId, startAt });
  if (!sessionId) {
    recordStudentExamStartStage(startAt, 'preflightCompletedAtMs');
    traceStart('exam-entry-preflight-complete', {
      startAt,
      result: 'missing-session',
      elapsedMs: Date.now() - startedAtMs,
    });
    return null;
  }

  const currentExam = useExamStore.getState();
  if (currentExam.questions.length > 0 && currentExam.sessionId === sessionId) {
    const plan: PreparedStudentExamEntry = {
      sessionId,
      questions: currentExam.questions,
      choiceMaps: currentExam.choiceMaps,
      durationMinutes: currentExam.totalDurationSeconds / 60,
      source: 'existing-store',
    };
    recordStudentExamStartStage(startAt, 'preflightCompletedAtMs');
    traceStart('exam-entry-preflight-complete', {
      sessionId,
      startAt,
      result: 'already-prepared',
      elapsedMs: Date.now() - startedAtMs,
    });
    return { sessionId, plan, cacheChecked: false };
  }

  let packageData: VerifiedPreloadedExamPackage | null = null;
  try {
    packageData = await ExamPreloader.getVerifiedPreloadedPackage(sessionId, false);
  } catch (error) {
    console.warn('[COUNTDOWN] Cached exam package preflight failed:', {
      errorName: error instanceof Error ? error.name : 'StorageError',
    });
  }

  if (!packageData) {
    recordStudentExamStartStage(startAt, 'preflightCompletedAtMs');
    traceStart('exam-entry-preflight-complete', {
      sessionId,
      startAt,
      result: 'cache-unavailable',
      elapsedMs: Date.now() - startedAtMs,
    });
    return { sessionId, plan: null, cacheChecked: true };
  }

  const lobbySnapshot = useLobbyStore.getState().snapshot;
  const plan = await buildEntryPlan({
    sessionId,
    canonicalQuestions: packageData.questions,
    durationMinutes:
      packageData.durationMinutes ||
      lobbySnapshot?.session?.durationMinutes ||
      90,
    examinationSettings: packageData.examinationSettings,
    source: 'verified-cache',
  });
  recordStudentExamStartStage(startAt, 'preflightCompletedAtMs');
  traceStart('exam-entry-preflight-complete', {
    sessionId,
    startAt,
    result: 'ready',
    elapsedMs: Date.now() - startedAtMs,
    remainingCountdownMs: Math.max(0, Date.parse(startAt) - (Date.now() + clockOffsetMs)),
    questionCount: plan.questions.length,
  });
  return { sessionId, plan, cacheChecked: true };
}

/**
 * Commits a preflighted paper only after the authoritative start time. If cache
 * preflight was unavailable, preserves the existing repository fallback.
 */
export async function prepareStudentExamEntry(options?: {
  startedAt?: string | null;
  clockOffsetMs?: number;
  preflight?: StudentExamEntryPreflight | null;
}): Promise<boolean> {
  const startedAtMs = Date.now();
  const startAt = options?.startedAt ?? null;
  recordStudentExamStartStage(startAt, 'preparationStartedAtMs', startedAtMs);
  const examState = useExamStore.getState();
  const sessionId = resolveSessionId();
  if (!sessionId) return false;

  if (examState.questions.length > 0 && examState.sessionId === sessionId) {
    await ExamLifecycle.apply('ACTIVE', { sessionId }).catch(() => undefined);
    recordStudentExamStartStage(startAt, 'preparationCompletedAtMs');
    traceStart('exam-entry-preparation-complete', {
      sessionId,
      startAt,
      source: 'existing-store',
      elapsedMs: Date.now() - startedAtMs,
      timerStarted: Boolean(useExamStore.getState().startedAt),
    });
    return true;
  }

  const preflight = options?.preflight?.sessionId === sessionId
    ? options.preflight
    : null;
  let plan = preflight?.plan ?? null;
  let packageData: VerifiedPreloadedExamPackage | null = null;

  if (!plan && !preflight?.cacheChecked) {
    try {
      packageData = await ExamPreloader.getVerifiedPreloadedPackage(sessionId);
    } catch (error) {
      console.warn('[COUNTDOWN] Cached exam package read failed at handoff:', {
        errorName: error instanceof Error ? error.name : 'StorageError',
      });
    }
  }

  if (!plan) {
    let canonicalQuestions = packageData?.questions ?? null;
    let source: EntryPlanSource = packageData ? 'verified-cache' : 'repository-fallback';
    if (!canonicalQuestions?.length) {
      canonicalQuestions = await QuestionRepository.getQuestions(sessionId).catch((error) => {
        console.warn('[COUNTDOWN] Question repository fallback failed:', {
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
        return null;
      });
    }
    if (!canonicalQuestions?.length) return false;

    const lobbySnapshot = useLobbyStore.getState().snapshot;
    plan = await buildEntryPlan({
      sessionId,
      canonicalQuestions,
      durationMinutes:
        packageData?.durationMinutes ||
        lobbySnapshot?.session?.durationMinutes ||
        90,
      examinationSettings: packageData?.examinationSettings,
      source,
    });
  }

  const token = await appStorage.getItem(STORAGE_KEYS.participationToken).catch(() => null);
  const authoritativeStartedAt =
    options?.startedAt ||
    useLobbyStore.getState().snapshot?.session?.startAt ||
    useLobbyStore.getState().snapshot?.session?.startedAt ||
    new Date().toISOString();
  const authoritativeDeadline = useLobbyStore.getState().snapshot?.session?.endsAt || undefined;
  const clockOffsetMs = options?.clockOffsetMs ?? 0;

  examState.setQuestions(plan.questions, plan.choiceMaps);
  examState.setSessionId(plan.sessionId);
  examState.startExam({
    durationMinutes: plan.durationMinutes,
    attemptId: token ?? undefined,
    startedAt: authoritativeStartedAt,
    deadline: authoritativeDeadline,
    serverTime: new Date(Date.now() + clockOffsetMs).toISOString(),
  });
  await ExamLifecycle.apply('ACTIVE', { sessionId }).catch(() => undefined);
  recordStudentExamStartStage(startAt, 'preparationCompletedAtMs');
  traceStart('exam-entry-preparation-complete', {
    sessionId,
    startAt: authoritativeStartedAt,
    source: plan.source,
    elapsedMs: Date.now() - startedAtMs,
    questionCount: plan.questions.length,
    timerStartedAt: authoritativeStartedAt,
  });
  return true;
}
