import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  EXAM_KEEP_AWAKE_TAG,
  ExamKeepAwakeService,
  shouldKeepAwakeForSegments,
} from '@/features/examinations/services/examKeepAwake';
import { SecurityRepository } from '@/features/examinations/repositories/SecurityRepository';
import { PeerExamClient } from '@/features/examinations/services/peerExamClient';
import { observePinState, initialPinMonitorState } from '@/features/examinations/services/unpinnedViolation';
import { appStorage } from '@/shared/services/storage';
import { STORAGE_KEYS } from '@/shared/constants';

test.beforeEach(async () => {
  ExamKeepAwakeService.__setAdapterForTest(null);
  await appStorage.deleteItem('tcc.security.incidents.enc');
  await appStorage.deleteItem('tcc.exam.guidedAccessIncidents');
  await appStorage.deleteItem('tcc.security.violation-counts.v2');
  await appStorage.setItem(STORAGE_KEYS.participationToken, 'participation-token');
});

test('shouldKeepAwakeForSegments enables for student lobby, exam, submitting, practice, and proctor lobby', () => {
  assert.equal(shouldKeepAwakeForSegments(['(student)', 'lobby']), true);
  assert.equal(shouldKeepAwakeForSegments(['(student)', 'exam']), true);
  assert.equal(shouldKeepAwakeForSegments(['(student)', 'submitting']), true);
  assert.equal(shouldKeepAwakeForSegments(['practice', 'exam']), true);
  assert.equal(shouldKeepAwakeForSegments(['practice', 'tutorial']), true);
  assert.equal(shouldKeepAwakeForSegments(['(proctor)', 'lobby']), true);
});

test('shouldKeepAwakeForSegments releases on completed, scan, landing, login, and proctor exit routes', () => {
  assert.equal(shouldKeepAwakeForSegments(['(student)', 'completed']), false);
  assert.equal(shouldKeepAwakeForSegments(['(student)', 'scan']), false);
  assert.equal(shouldKeepAwakeForSegments(['(student)', 'index']), false);
  assert.equal(shouldKeepAwakeForSegments(['(proctor)', 'index']), false);
  assert.equal(shouldKeepAwakeForSegments(['(auth)', 'login']), false);
  assert.equal(shouldKeepAwakeForSegments([]), false);
});

test('ExamKeepAwakeService activates once idempotently across lobby->practice->exam and releases on submit/terminate/leave', async () => {
  const activatedTags: string[] = [];
  const deactivatedTags: string[] = [];

  ExamKeepAwakeService.__setAdapterForTest({
    activate: async (tag) => {
      activatedTags.push(tag);
    },
    deactivate: async (tag) => {
      deactivatedTags.push(tag);
    },
  });

  // Enter student lobby
  await ExamKeepAwakeService.activate();
  // Repeated calls (e.g. practice/exam transitions) are idempotent
  await ExamKeepAwakeService.activate();
  assert.equal(ExamKeepAwakeService.isActive(), true);
  assert.deepEqual(activatedTags, [EXAM_KEEP_AWAKE_TAG]);
  assert.deepEqual(deactivatedTags, []);

  // App returns to foreground (AppState === 'active'): cycles the same tag so
  // the native FLAG_KEEP_SCREEN_ON is re-applied (expo-keep-awake skips a
  // repeated activate for an already-registered tag).
  await ExamKeepAwakeService.reactivateIfActive();
  assert.deepEqual(activatedTags, [EXAM_KEEP_AWAKE_TAG, EXAM_KEEP_AWAKE_TAG]);
  assert.deepEqual(deactivatedTags, [EXAM_KEEP_AWAKE_TAG]);
  assert.equal(ExamKeepAwakeService.isActive(), true);

  // Submit / auto-submit / terminate / leave / logout releases the single tag
  await ExamKeepAwakeService.release();
  assert.equal(ExamKeepAwakeService.isActive(), false);
  assert.deepEqual(deactivatedTags, [EXAM_KEEP_AWAKE_TAG, EXAM_KEEP_AWAKE_TAG]);

  // Repeated release is idempotent and does not call deactivate again
  await ExamKeepAwakeService.release();
  assert.deepEqual(deactivatedTags, [EXAM_KEEP_AWAKE_TAG, EXAM_KEEP_AWAKE_TAG]);

  // Foreground resume after release does NOT re-activate
  await ExamKeepAwakeService.reactivateIfActive();
  assert.deepEqual(activatedTags, [EXAM_KEEP_AWAKE_TAG, EXAM_KEEP_AWAKE_TAG]);
});

test('ExamKeepAwakeService catches activation errors and never throws', async (context) => {
  const warnings: unknown[][] = [];
  context.mock.method(console, 'warn', (...args: unknown[]) => {
    warnings.push(args);
  });

  ExamKeepAwakeService.__setAdapterForTest({
    activate: async () => {
      throw new Error('OEM wake lock denied');
    },
    deactivate: async () => undefined,
  });

  const ok = await ExamKeepAwakeService.activate();
  assert.equal(ok, false);
  assert.equal(warnings.length, 1);
});

test('ExamKeepAwakeService immediately deactivates if released while activation is in flight', async () => {
  let resolveActivate: (() => void) | null = null;
  const deactivatedTags: string[] = [];

  ExamKeepAwakeService.__setAdapterForTest({
    activate: () =>
      new Promise<void>((resolve) => {
        resolveActivate = resolve;
      }),
    deactivate: async (tag) => {
      deactivatedTags.push(tag);
    },
  });

  const activatePromise = ExamKeepAwakeService.activate();
  await ExamKeepAwakeService.release();
  (resolveActivate as (() => void) | null)?.();
  const ok = await activatePromise;

  assert.equal(ok, false);
  assert.equal(ExamKeepAwakeService.isActive(), false);
  assert.equal(deactivatedTags.includes(EXAM_KEEP_AWAKE_TAG), true);
});

test('simulated screen-off and screen-on while pinned record non-violation events without incrementing violation count', async (context) => {
  const deliveries: Array<Record<string, unknown>> = [];
  context.mock.method(PeerExamClient, 'isActive', async () => true);
  context.mock.method(
    PeerExamClient,
    'request',
    async <T>(_path: string, options?: { body?: unknown }): Promise<T> => {
      deliveries.push(options?.body as Record<string, unknown>);
      return { acknowledged: true, violation_count: 0 } as T;
    },
  );

  // Pin monitor stays pinned across screen-off -> screen-on: no unpin violation
  const pinState = initialPinMonitorState(true);
  const afterWake = observePinState(pinState, { active: true, isEndingExam: false, isPinned: true });
  assert.equal(afterWake.unpinned, false);

  // Non-violation SCREEN_OFF and SCREEN_ON events include isPinned and phase
  const offResult = await SecurityRepository.recordViolation({
    sessionId: 'screen-off-session',
    studentId: 'student-1',
    studentName: 'Test Student',
    type: 'SCREEN_OFF',
    message: 'Non-violation screen_off event (isPinned=true, phase=EXAM).',
  });
  const onResult = await SecurityRepository.recordViolation({
    sessionId: 'screen-off-session',
    studentId: 'student-1',
    studentName: 'Test Student',
    type: 'SCREEN_ON',
    message: 'Non-violation screen_on event (isPinned=true, phase=EXAM).',
  });
  await SecurityRepository.flushPending();

  assert.equal(offResult.violationCount, 0);
  assert.equal(onResult.violationCount, 0);
  assert.equal(deliveries.length, 2);
  assert.equal(deliveries[0]?.type, 'SCREEN_OFF');
  assert.equal(deliveries[1]?.type, 'SCREEN_ON');

  const countedViolations = await SecurityRepository.getViolations('screen-off-session');
  assert.equal(countedViolations.length, 0, 'SCREEN_OFF and SCREEN_ON must never be counted as violations');
});

test('ExamKeepAwakeService aborts reactivation if released while cycling the tag', async () => {
  let resolveDeactivate: (() => void) | null = null;
  let activateCalls = 0;

  ExamKeepAwakeService.__setAdapterForTest({
    activate: async () => {
      activateCalls += 1;
    },
    deactivate: () =>
      new Promise<void>((resolve) => {
        if (!resolveDeactivate) {
          resolveDeactivate = resolve;
        } else {
          resolve();
        }
      }),
  });

  await ExamKeepAwakeService.activate();
  assert.equal(activateCalls, 1);

  const reactivatePromise = ExamKeepAwakeService.reactivateIfActive();
  await ExamKeepAwakeService.release();
  (resolveDeactivate as (() => void) | null)?.();
  const ok = await reactivatePromise;

  assert.equal(ok, false);
  assert.equal(ExamKeepAwakeService.isActive(), false);
  assert.equal(activateCalls, 1, 'must not re-activate after release');
});
