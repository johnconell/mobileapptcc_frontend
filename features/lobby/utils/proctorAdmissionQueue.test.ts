import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { LobbyStudent } from '@/shared/types';
import {
  classifyStudentLobbyTransition,
  dedupePendingRequests,
  getMoreWaitingLabel,
} from './proctorAdmissionQueue';

function makeStudent(overrides: Partial<LobbyStudent> = {}): LobbyStudent {
  return {
    id: '101',
    studentId: 'APP-101',
    fullName: 'ALEJANDRO, Catherine',
    email: 'catherine@example.com',
    programCode: 'BSIT',
    programName: 'Bachelor of Science in Information Technology',
    avatarInitials: 'CA',
    status: 'waiting',
    approvalStatus: 'pending',
    joinedAt: '2026-12-09T03:00:00.000Z',
    startedAt: null,
    lastActivityAt: '2026-12-09T03:00:00.000Z',
    violationCount: 0,
    terminationReason: null,
    isConnected: true,
    ...overrides,
  };
}

test('join: exactly one prompt (custom modal), no native Alert.alert in pushNotification or join flow', () => {
  const s1 = makeStudent();
  const t1 = classifyStudentLobbyTransition(undefined, s1);
  assert.equal(t1.type, 'join_request');

  // Same applicant id + device id deduplicates to a single request
  const deduped = dedupePendingRequests([
    { ...s1, deviceId: 'dev-1' },
    { ...s1, id: '101-dup', deviceId: 'dev-1' },
  ]);
  assert.equal(deduped.length, 1);

  const root = path.resolve(__dirname, '../../..');
  const lobbySource = fs.readFileSync(path.join(root, 'app/(proctor)/lobby.tsx'), 'utf8');
  const pushFnMatch = lobbySource.match(/const pushNotification = \([\s\S]*?\n  \};/);
  assert.ok(pushFnMatch, 'pushNotification should exist');
  assert.doesNotMatch(pushFnMatch[0], /Alert\.alert/);
  assert.doesNotMatch(lobbySource, /is requesting to join the examination lobby/);
});

test('two students join back to back: modal shows first and displays "1 more waiting"', () => {
  const s1 = makeStudent({ id: '101', studentId: 'APP-101', fullName: 'Student One' });
  const s2 = makeStudent({ id: '102', studentId: 'APP-102', fullName: 'Student Two' });
  const queue = dedupePendingRequests([s1, s2]);

  assert.equal(queue.length, 2);
  assert.equal(queue[0].id, '101');
  assert.equal(getMoreWaitingLabel(queue.length), '1 more waiting');
  assert.equal(getMoreWaitingLabel(1), null);
});

test('approved student reconnects: no modal, no alert, only a toast and status back to Connected', () => {
  const prev = makeStudent({
    id: '101',
    approvalStatus: 'approved',
    status: 'disconnected',
    isConnected: false,
  });
  const next = makeStudent({
    id: '101',
    approvalStatus: 'approved',
    status: 'taking_exam',
    isConnected: true,
  });

  const transition = classifyStudentLobbyTransition(prev, next);
  assert.deepEqual(transition, {
    type: 'reconnected_toast',
    message: 'ALEJANDRO, Catherine reconnected',
  });
});

test('declined student retries: new request appears once', () => {
  const declinedPrev = makeStudent({
    id: '101',
    approvalStatus: 'declined',
    status: 'declined',
    approvalRequestedAt: '2026-12-09T03:00:00.000Z',
  });
  const retryNext = makeStudent({
    id: '101',
    approvalStatus: 'pending',
    status: 'waiting',
    approvalRequestedAt: '2026-12-09T03:01:00.000Z',
  });

  const transition = classifyStudentLobbyTransition(declinedPrev, retryNext);
  assert.equal(transition.type, 'join_request');

  // Repeating poll with identical state does NOT re-trigger
  const repeat = classifyStudentLobbyTransition(retryNext, retryNext);
  assert.equal(repeat.type, 'none');
});
