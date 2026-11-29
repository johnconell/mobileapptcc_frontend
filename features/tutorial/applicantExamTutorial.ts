import type { PracticeTutorialStep } from '@/features/practice/tutorialEngine';

/** Live applicant walkthrough uses the shared coach mark but has no practice-store state. */
export const APPLICANT_EXAM_TUTORIAL_STEPS: readonly PracticeTutorialStep[] = [
  {
    target: 'live-tutorial-agree',
    title: 'Review and agree',
    body: 'Read the examination rules, then tick the agreement box.',
    action: true,
  },
  {
    target: 'live-tutorial-continue',
    title: 'Continue to the examination',
    body: 'Click Agree & Continue to enter the examination lobby.',
    action: true,
    advanceOnRouteChange: true,
  },
  {
    target: 'live-tutorial-view-mode',
    title: 'Use one question at a time',
    body: 'Click this control to switch to One-by-one view so we can show you Next.',
    action: true,
  },
  {
    target: 'live-tutorial-next',
    title: 'Move to the next question',
    body: 'Click Next to move forward. Your selected answer is saved as you go.',
    action: true,
  },
  {
    target: 'live-tutorial-open-questions',
    title: 'Open the question list',
    body: 'Open Questions to see your progress and jump to any question.',
    action: true,
  },
  {
    target: 'live-tutorial-question-number',
    title: 'Jump to a question',
    body: 'Tap any number to go directly to that question. Your saved answers stay in place.',
    action: true,
    source: 'modal',
  },
  {
    target: 'live-tutorial-submit',
    title: "You're ready!",
    body: 'You can submit even with unanswered questions. Review first if you want, then confirm submission. Good luck!',
    action: true,
    final: true,
  },
];

export const APPLICANT_EXAM_TUTORIAL_ROUTES = [
  '/confirmation',
  '/confirmation',
  '/exam',
  '/exam',
  '/exam',
  '/exam',
  '/exam',
] as const;
