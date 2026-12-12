import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveProctorBeforeRemoveAction, resolveProctorExitAction } from './proctorExitAction';

test('leaving an open room before start asks for leave confirmation and preserves the room', () => {
  assert.equal(resolveProctorExitAction('lobby_open'), 'leave');
});

test('back during an examination asks to end the exam', () => {
  assert.equal(resolveProctorExitAction('in_progress'), 'end_exam');
});

test('ended or unavailable rooms can navigate directly', () => {
  assert.equal(resolveProctorExitAction('ended'), 'navigate');
  assert.equal(resolveProctorExitAction(undefined, true), 'navigate');
});

test('logout can reset away from an active exam after the proctor session is cleared', () => {
  assert.equal(resolveProctorBeforeRemoveAction('in_progress', false, false, false), null);
});

test('back navigation during an active exam stays guarded while the proctor is signed in', () => {
  assert.equal(resolveProctorBeforeRemoveAction('in_progress', false, true, false), 'end_exam');
});

test('confirmed logout bypasses the active-exam removal guard before auth cleanup', () => {
  assert.equal(resolveProctorBeforeRemoveAction('in_progress', false, true, true), null);
});
