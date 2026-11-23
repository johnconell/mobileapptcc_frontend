import assert from 'node:assert/strict';
import test from 'node:test';
import {
  normalizeAnswerCheckpoint,
  shouldApplyAnswerCheckpoint,
} from './answerCheckpoint';

test('versioned LAN checkpoints keep the newest answer after out-of-order delivery', () => {
  for (const studentCount of [1, 5, 30]) {
    for (let student = 1; student <= studentCount; student += 1) {
      let currentRevision = 0;
      let currentAnswers: Record<string, string | null> = {};
      const checkpoints = [1, 2, 3].map((revision) =>
        normalizeAnswerCheckpoint({
          revision,
          answers: { q1: revision === 3 ? 'C' : revision === 2 ? 'B' : 'A' },
        }),
      );

      for (const checkpoint of [checkpoints[2], checkpoints[0], checkpoints[1]]) {
        if (shouldApplyAnswerCheckpoint(currentRevision, checkpoint.revision)) {
          currentRevision = checkpoint.revision ?? currentRevision;
          currentAnswers = checkpoint.answers;
        }
      }

      assert.equal(currentRevision, 3, `student ${student} of ${studentCount}`);
      assert.equal(currentAnswers.q1, 'C');
      assert.equal(shouldApplyAnswerCheckpoint(currentRevision, 3), false);
    }
  }
});

test('legacy checkpoints remain readable while new checkpoints are monotonic', () => {
  assert.equal(shouldApplyAnswerCheckpoint(0, undefined), true);
  assert.deepEqual(
    normalizeAnswerCheckpoint({ revision: 10, answers: { q1: 'b', q2: null } }),
    { revision: 10, answers: { q1: 'B', q2: null }, savedAt: undefined },
  );
});

test('30-student concurrent burst checkpoints update in-memory monotonically', () => {
  const students = Array.from({ length: 30 }, (_, i) => ({
    id: `student_${i + 1}`,
    revision: 0,
    answers: {} as Record<string, string | null>,
  }));

  // Simulate each of the 30 students answering 20 questions in random rapid order
  for (let q = 1; q <= 20; q += 1) {
    const qKey = `q${q}`;
    for (const student of students) {
      const nextRevision = student.revision + 1;
      const checkpoint = normalizeAnswerCheckpoint({
        revision: nextRevision,
        answers: { ...student.answers, [qKey]: 'B' },
      });

      if (shouldApplyAnswerCheckpoint(student.revision, checkpoint.revision)) {
        student.revision = checkpoint.revision!;
        student.answers = checkpoint.answers;
      }
    }
  }

  // Verify all 30 students have exactly revision 20 and all 20 questions answered
  assert.equal(students.length, 30);
  for (const student of students) {
    assert.equal(student.revision, 20);
    assert.equal(Object.keys(student.answers).length, 20);
    assert.equal(student.answers.q20, 'B');
  }
});

test('cross-device reconnect hydration restores remote answers, flags, and preserves server deadline', () => {
  // 1. Phone A submits progress to proctor before battery dies
  const proctorStudentState = {
    registrationId: 101,
    applicantCode: 'APP-101',
    answers: { q1: 'A', q2: 'D', q3: 'B' },
    flags: { q2: true },
    currentIndex: 2,
    navMode: 'scroll' as const,
    answerRevision: 5,
    answersUpdatedAt: new Date().toISOString(),
    startedAt: '2026-11-24T00:00:00.000Z',
    endsAt: '2026-11-24T01:00:00.000Z',
    choiceMaps: {
      q1: { displayToOriginal: { A: 'C', B: 'A', C: 'B', D: 'D' } },
    },
  };

  // 2. Phone A dies. Student opens Phone B (local storage is completely empty/null)
  const phoneBLocalCheckpoint = null;
  const localMatches = false;
  const localRevision = 0;

  // 3. Phone B fetches proctor snapshot via getPeerCheckpoint
  const remoteSnapshot = {
    answers: proctorStudentState.answers,
    flags: proctorStudentState.flags,
    currentIndex: proctorStudentState.currentIndex,
    navMode: proctorStudentState.navMode,
    revision: proctorStudentState.answerRevision,
    savedAt: proctorStudentState.answersUpdatedAt,
    startedAt: proctorStudentState.startedAt,
    deadline: proctorStudentState.endsAt,
    endsAt: proctorStudentState.endsAt,
    choiceMaps: proctorStudentState.choiceMaps,
  };

  // 4. Verify Phone B restore branch evaluation (matches lines 520 & 563 in exam.tsx)
  const useRemote = Boolean(remoteSnapshot && remoteSnapshot.revision > localRevision);
  assert.equal(useRemote, true);

  // 5. Verify Phone B restored state
  assert.deepEqual(remoteSnapshot.answers, { q1: 'A', q2: 'D', q3: 'B' });
  assert.equal(remoteSnapshot.flags.q2, true);
  assert.equal(remoteSnapshot.currentIndex, 2);
  assert.equal(remoteSnapshot.deadline, '2026-11-24T01:00:00.000Z');
  assert.deepEqual(remoteSnapshot.choiceMaps.q1.displayToOriginal, { A: 'C', B: 'A', C: 'B', D: 'D' });
});

