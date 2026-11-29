import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  isPracticeTutorialTargetAllowed,
  nextPracticeTutorialIndex,
  PRACTICE_TUTORIAL_ROUTES,
  PRACTICE_TUTORIAL_STEPS,
} from './tutorialEngine';
import {
  APPLICANT_EXAM_TUTORIAL_ROUTES,
  APPLICANT_EXAM_TUTORIAL_STEPS,
} from '../tutorial/applicantExamTutorial';

const read = (path: string) => readFileSync(join(process.cwd(), path), 'utf8');

test('practice tutorial engine keeps all thirteen targets in the required order', () => {
  assert.deepEqual(PRACTICE_TUTORIAL_STEPS.map((step) => step.target), [
    'tutorial-skip-scan',
    'tutorial-key-chip',
    'tutorial-agree',
    'tutorial-agree-continue',
    'tutorial-lobby-card',
    'tutorial-timer',
    'tutorial-view-toggle',
    'tutorial-first-choice',
    'tutorial-next-question',
    'tutorial-mark-not-sure',
    'tutorial-questions-button',
    'tutorial-question-5',
    'tutorial-submit',
  ]);
  assert.equal(PRACTICE_TUTORIAL_STEPS.length, 13);
  for (let index = 0; index < 12; index += 1) {
    assert.equal(nextPracticeTutorialIndex(index), index + 1);
  }
  assert.equal(nextPracticeTutorialIndex(12), 12);
});

test('tutorial steps map to the active Join, Key, Confirm, Lobby and Exam routes', () => {
  assert.deepEqual(PRACTICE_TUTORIAL_ROUTES, [
    '/practice/scan',
    '/practice/passkey',
    '/practice/confirmation',
    '/practice/confirmation',
    '/practice/lobby',
    ...Array.from({ length: 8 }, () => '/practice/exam'),
  ]);
});

test('action steps allow only their highlighted target and info steps allow no target press', () => {
  PRACTICE_TUTORIAL_STEPS.forEach((step, index) => {
    assert.equal(isPracticeTutorialTargetAllowed(index, step.target), step.action);
    assert.equal(isPracticeTutorialTargetAllowed(index, 'not-the-current-target'), false);
  });
});

test('real student routes do not mount the practice tutorial provider', () => {
  const realLayout = read('app/(student)/_layout.tsx');
  const realExam = read('app/(student)/exam.tsx');
  assert.equal(realLayout.includes('PracticeTutorialProvider'), false);
  assert.equal(realExam.includes('PracticeTutorialProvider'), false);
});

test('live tutorial is separate from practice state and targets the real applicant controls', () => {
  assert.equal(APPLICANT_EXAM_TUTORIAL_STEPS.length, APPLICANT_EXAM_TUTORIAL_ROUTES.length);
  assert.deepEqual(APPLICANT_EXAM_TUTORIAL_STEPS.map((step) => step.target), [
    'live-tutorial-agree',
    'live-tutorial-continue',
    'live-tutorial-view-mode',
    'live-tutorial-next',
    'live-tutorial-open-questions',
    'live-tutorial-question-number',
    'live-tutorial-submit',
  ]);
  assert.equal(APPLICANT_EXAM_TUTORIAL_ROUTES[0], '/confirmation');
  assert.equal(APPLICANT_EXAM_TUTORIAL_ROUTES[1], '/confirmation');
  assert.ok(APPLICANT_EXAM_TUTORIAL_ROUTES.slice(2).every((route) => route === '/exam'));

  const layout = read('app/(student)/_layout.tsx');
  const liveProvider = read('features/tutorial/components/ApplicantExamTutorialProvider.tsx');
  const confirmation = read('app/(student)/confirmation.tsx');
  const exam = read('app/(student)/exam.tsx');
  assert.ok(layout.includes('ApplicantExamTutorialProvider'));
  assert.equal(liveProvider.includes('@/features/practice/practiceStore'), false);
  assert.ok(confirmation.includes('live-tutorial-agree'));
  assert.ok(confirmation.includes('live-tutorial-continue'));
  assert.ok(exam.includes('live-tutorial-view-mode'));
  assert.ok(exam.includes('live-tutorial-next'));
  assert.ok(exam.includes('live-tutorial-open-questions'));
  assert.ok(exam.includes('live-tutorial-question-number'));
  assert.ok(exam.includes('live-tutorial-submit'));
});

test('practice Join, Key, Confirm and Lobby routes render the real student-flow components', () => {
  const routes = [
    ['app/practice/scan.tsx', '@/app/(student)/scan', 'JoinExaminationScreen'],
    ['app/practice/passkey.tsx', '@/app/(student)/passkey', 'StudentPasskeyScreen'],
    ['app/practice/confirmation.tsx', '@/app/(student)/confirmation', 'StudentConfirmationScreen'],
    ['app/practice/lobby.tsx', '@/app/(student)/lobby', 'PracticeWaitingRoom'],
  ] as const;
  for (const [route, source, component] of routes) {
    const contents = read(route);
    assert.ok(contents.includes(source), `${route} imports ${source}`);
    assert.ok(contents.includes(component), `${route} renders ${component}`);
    if (route !== 'app/practice/lobby.tsx') {
      assert.ok(contents.includes('practiceMode'), `${route} sets practiceMode`);
    }
  }
  const lobby = read('app/(student)/lobby.tsx');
  assert.ok(lobby.includes('export function LobbyRedesign'));
  assert.ok(lobby.includes('<LobbyRedesign'));
});
