import assert from 'node:assert/strict';
import test from 'node:test';
import { ExamPreloader } from './examPreloader';
import { ExamProgressStore } from './examProgressStore';
import { ExamLifecycle } from './examLifecycle';
import { useExamStore } from '@/features/examinations/stores/examStore';
import {
  preflightStudentExamEntry,
  prepareStudentExamEntry,
} from './prepareStudentExamEntry';

test('preflight verifies cached questions and saved order without starting the official timer', async () => {
  const sessionId = 'preflight-session';
  const startedAt = new Date(Date.now() + 10_000).toISOString();
  const questions = [
    {
      id: 'q1',
      number: 1,
      subjectId: 'subject-1',
      type: 'multiple_choice' as const,
      question: 'Question 1',
      choices: { A: 'A1', B: 'B1', C: 'C1', D: 'D1' },
      correctAnswer: 'A' as const,
      explanation: '',
    },
    {
      id: 'q2',
      number: 2,
      subjectId: 'subject-1',
      type: 'multiple_choice' as const,
      question: 'Question 2',
      choices: { A: 'A2', B: 'B2', C: 'C2', D: 'D2' },
      correctAnswer: 'A' as const,
      explanation: '',
    },
  ];
  const originalPackageReader = ExamPreloader.getVerifiedPreloadedPackage;
  const originalCheckpointReader = ExamProgressStore.load;
  let packageReadCount = 0;

  try {
    useExamStore.getState().reset();
    useExamStore.getState().setSessionId(sessionId);
    ExamPreloader.getVerifiedPreloadedPackage = async (expectedSessionId) => {
      packageReadCount += 1;
      assert.equal(expectedSessionId, sessionId);
      return {
        sessionId,
        questions,
        durationMinutes: 60,
        examinationSettings: null,
      };
    };
    ExamProgressStore.load = async () => ({
      sessionId,
      studentId: 'student-1',
      answers: {},
      flags: {},
      remainingSeconds: 3600,
      startedAt: null,
      questionOrder: ['q2', 'q1'],
      choiceMaps: {},
      savedAt: new Date().toISOString(),
    });

    const preflight = await preflightStudentExamEntry(startedAt);

    assert.ok(preflight?.plan);
    assert.deepEqual(preflight.plan.questions.map((question) => question.id), ['q2', 'q1']);
    assert.equal(useExamStore.getState().questions.length, 0);
    assert.equal(useExamStore.getState().startedAt, null);
    assert.equal(packageReadCount, 1);

    const committed = await prepareStudentExamEntry({
      startedAt,
      preflight,
    });

    assert.equal(committed, true);
    assert.deepEqual(useExamStore.getState().questions.map((question) => question.id), ['q2', 'q1']);
    assert.equal(useExamStore.getState().startedAt, startedAt);
    assert.equal(packageReadCount, 1);

    await prepareStudentExamEntry({ startedAt, preflight });
    assert.equal(useExamStore.getState().startedAt, startedAt);
    assert.equal(packageReadCount, 1);
  } finally {
    ExamPreloader.getVerifiedPreloadedPackage = originalPackageReader;
    ExamProgressStore.load = originalCheckpointReader;
    useExamStore.getState().reset();
    await ExamLifecycle.clear();
    ExamLifecycle.resetForTests();
  }
});
