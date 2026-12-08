import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { evaluateProctorPackUpdate } from '@/features/synchronization/services/ensureExamPack';
import { OfflineStore } from '@/features/synchronization/services/offlineStore';
import { OfflineExamRepository } from '@/features/synchronization/services/offlineExamRepository';
import { appStorage } from '@/shared/services/storage';
import { authStorageKeys } from '@/features/local-testing/localMode';
import { makeLocalFixtures, makeOfflinePackFromLocalState } from '@/features/local-testing/fixtures';

describe('Proctor Pack Update Evaluation', () => {
  it('returns no_internet when isConnected is false', async () => {
    const decision = await evaluateProctorPackUpdate({
      isConnected: false,
      isInternetReachable: false,
    });

    assert.equal(decision.status, 'no_internet');
    assert.equal(decision.title, 'No Internet Access');
    assert.match(decision.message, /not connected to internet access/i);
  });

  it('returns no_internet when on local Wi-Fi without internet reachability', async () => {
    const decision = await evaluateProctorPackUpdate({
      isConnected: true,
      isInternetReachable: false,
    });

    assert.equal(decision.status, 'no_internet');
    assert.equal(decision.title, 'No Internet Access');
    assert.match(decision.message, /not connected to internet access/i);
  });

  it('returns already_latest when pack was downloaded today and no cloud updates are pending', async () => {
    // Authenticate as Proctor 1
    await appStorage.setItem(authStorageKeys().session, JSON.stringify({ id: 901, email: 'proctor1.local@tcc.test' }));

    const fixtures = makeLocalFixtures(new Date());
    const pack = makeOfflinePackFromLocalState(fixtures, 901);
    await OfflineStore.savePack(pack);

    // Mock checkPackUpdateStatus to report up to date
    const originalCheck = OfflineExamRepository.checkPackUpdateStatus;
    OfflineExamRepository.checkPackUpdateStatus = async () => ({
      checked: true,
      updateRequired: false,
      packRevision: 1,
      rescheduledSince: 0,
      rescheduledToday: 0,
      questionsChangedSince: 0,
      questionsChangedToday: 0,
      registrationCount: 15,
      reason: null,
      message: 'Exam pack is up to date.',
    });

    try {
      const decision = await evaluateProctorPackUpdate({
        isConnected: true,
        isInternetReachable: true,
      });

      assert.equal(decision.status, 'already_latest');
      assert.equal(decision.title, 'Exam Pack is Latest');
      assert.match(decision.message, /already up to date/i);
    } finally {
      OfflineExamRepository.checkPackUpdateStatus = originalCheck;
    }
  });

  it('returns should_download when pack update is required', async () => {
    await appStorage.setItem(authStorageKeys().session, JSON.stringify({ id: 901, email: 'proctor1.local@tcc.test' }));

    const fixtures = makeLocalFixtures(new Date());
    const pack = makeOfflinePackFromLocalState(fixtures, 901);
    await OfflineStore.savePack(pack);

    // Mock checkPackUpdateStatus to report reschedule update
    const originalCheck = OfflineExamRepository.checkPackUpdateStatus;
    OfflineExamRepository.checkPackUpdateStatus = async () => ({
      checked: true,
      updateRequired: true,
      packRevision: 2,
      rescheduledSince: 2,
      rescheduledToday: 2,
      questionsChangedSince: 0,
      questionsChangedToday: 0,
      registrationCount: 17,
      reason: 'reschedule',
      message: '2 student(s) were rescheduled.',
    });

    try {
      const decision = await evaluateProctorPackUpdate({
        isConnected: true,
        isInternetReachable: true,
      });

      assert.equal(decision.status, 'should_download');
      assert.equal(decision.reason, 'reschedule');
    } finally {
      OfflineExamRepository.checkPackUpdateStatus = originalCheck;
    }
  });
});
