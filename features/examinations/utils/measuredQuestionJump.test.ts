import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveMeasuredJumpTarget } from './measuredQuestionJump';

const layouts = (entries: Array<[number, number]>) => new Map(entries.map(([number, y]) => [number, { y, height: 100 }]));

test('jump queues a target until its layout arrives, then resolves exact content y', () => {
  const questions = [{ number: 1 }, { number: 2 }];
  assert.deepEqual(resolveMeasuredJumpTarget(questions, 1, layouts([])), {
    status: 'pending', index: 1, questionNumber: 2,
  });
  assert.deepEqual(resolveMeasuredJumpTarget(questions, 1, layouts([[2, 420]])), {
    status: 'ready', index: 1, questionNumber: 2, targetY: 412,
  });
});

test('repeated and current-question jumps resolve to the same measured position', () => {
  const questions = [{ number: 1 }, { number: 2 }, { number: 3 }];
  const positions = layouts([[2, 220]]);
  const first = resolveMeasuredJumpTarget(questions, 1, positions);
  const repeated = resolveMeasuredJumpTarget(questions, 1, positions);
  assert.deepEqual(repeated, first);
  assert.deepEqual(resolveMeasuredJumpTarget(questions, 1, positions), first);
});

test('first and last question positions are handled without estimates', () => {
  const questions = Array.from({ length: 100 }, (_, index) => ({ number: index + 1 }));
  const positions = layouts([[1, 8], [100, 12408]]);
  assert.deepEqual(resolveMeasuredJumpTarget(questions, 0, positions), {
    status: 'ready', index: 0, questionNumber: 1, targetY: 0,
  });
  assert.deepEqual(resolveMeasuredJumpTarget(questions, 99, positions), {
    status: 'ready', index: 99, questionNumber: 100, targetY: 12400,
  });
});

test('shuffled question order follows the ordered index and its own question number', () => {
  const questions = [{ number: 3 }, { number: 1 }, { number: 2 }];
  const positions = layouts([[1, 24], [2, 424], [3, 824]]);
  assert.deepEqual(resolveMeasuredJumpTarget(questions, 0, positions), {
    status: 'ready', index: 0, questionNumber: 3, targetY: 816,
  });
  assert.deepEqual(resolveMeasuredJumpTarget(questions, 2, positions), {
    status: 'ready', index: 2, questionNumber: 2, targetY: 416,
  });
});

test('invalid ordered indices are ignored', () => {
  assert.equal(resolveMeasuredJumpTarget([{ number: 1 }], -1, layouts([])), null);
  assert.equal(resolveMeasuredJumpTarget([{ number: 1 }], 1, layouts([])), null);
});
