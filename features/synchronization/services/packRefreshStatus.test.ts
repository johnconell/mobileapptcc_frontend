import assert from 'node:assert/strict';
import test from 'node:test';
import { resolvePackNoticeAfterRefresh, type PackNoticeState } from './packRefreshStatus';

const latestNotice: PackNoticeState = {
  updateRequired: false,
  message: 'Exam pack is up to date.',
  rescheduledSince: 0,
  rescheduledToday: 0,
  questionsChangedSince: 0,
  questionsChangedToday: 0,
  reason: null,
};

test('a pending or failed freshness check preserves the current exam-pack status', () => {
  const requiredNotice = {
    ...latestNotice,
    updateRequired: true,
    message: 'Updated roster available.',
    reason: 'reschedule' as const,
  };

  assert.deepEqual(
    resolvePackNoticeAfterRefresh(requiredNotice, true, {
      checked: false,
      ...latestNotice,
    }),
    requiredNotice,
  );
});

test('a successful freshness check updates the status, while an old local pack remains stale', () => {
  assert.equal(
    resolvePackNoticeAfterRefresh(latestNotice, true, {
      checked: true,
      ...latestNotice,
      updateRequired: true,
      reason: 'questions',
      message: 'Questions changed.',
    }).updateRequired,
    true,
  );

  assert.equal(
    resolvePackNoticeAfterRefresh(latestNotice, false, {
      checked: false,
      ...latestNotice,
    }).reason,
    'stale_day',
  );
});
