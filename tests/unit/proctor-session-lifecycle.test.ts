import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { AuthRepository } from '@/features/authentication/repositories/AuthRepository';
import {
  consumeProctorSessionExpiredMessage,
  isProctorLogoutInProgress,
  markProctorLoginSucceeded,
  runProctorLogoutFlow,
} from '@/features/authentication/services/proctorSessionBootstrap';
import { handleProctorSessionExpired } from '@/features/authentication/services/proctorSessionExpiry';
import { useProctorStore } from '@/features/proctors/stores/proctorStore';
import {
  getExamPackBannerState,
  getProctorDashboardSubtitle,
} from '@/features/proctors/utils/proctorStatusLabels';
import { ensureExamPackCached } from '@/features/synchronization/services/ensureExamPack';
import { OfflineStore } from '@/features/synchronization/services/offlineStore';
import { makeLocalFixtures, makeOfflinePackFromLocalState } from '@/features/local-testing/fixtures';
import { authStorageKeys } from '@/features/local-testing/localMode';
import { STORAGE_KEYS } from '@/shared/constants';
import {
  PROCTOR_SESSION_EXPIRED_MESSAGE,
  registerProctorUnauthorizedHandler,
} from '@/shared/services/api';
import { appStorage } from '@/shared/services/storage';
import type { ProctorProfile } from '@/shared/types';
import { hash } from 'bcryptjs';
import { ProctorAuthCache } from '@/features/authentication/services/proctorAuthCache';

function makeTestProfile(overrides: Partial<ProctorProfile & { expires_at?: string }> = {}): ProctorProfile & { token: string; expires_at?: string } {
  return {
    id: '901',
    username: 'proctor1',
    displayName: 'Proctor One',
    roleLabel: 'Proctor',
    token: 'test-sanctum-token',
    offlineSession: false,
    ...overrides,
  };
}

const originalFetch = globalThis.fetch;

afterEach(async () => {
  globalThis.fetch = originalFetch;
  registerProctorUnauthorizedHandler(null);
  consumeProctorSessionExpiredMessage();
  markProctorLoginSucceeded();
  useProctorStore.getState().reset();
  const authKeys = authStorageKeys();
  await Promise.allSettled([
    appStorage.deleteItem(authKeys.session),
    appStorage.deleteItem(authKeys.token),
    appStorage.deleteItem(STORAGE_KEYS.bundledProctorSession),
    OfflineStore.clearResults(),
  ]);
});

describe('Proctor Session Expiry and Logout Lifecycle', () => {
  it('expired token + download clears session once, sets sign-in message, and does not fall back to cache', async () => {
    const authKeys = authStorageKeys();
    const profile = makeTestProfile();
    await appStorage.setItem(authKeys.session, JSON.stringify(profile));
    await appStorage.setItem(authKeys.token, profile.token);
    await OfflineStore.bundleProctorSession(profile);
    useProctorStore.getState().setProfile(profile);

    const fixtures = makeLocalFixtures(new Date());
    const pack = makeOfflinePackFromLocalState(fixtures, 901);
    await OfflineStore.savePack(pack);

    let unauthorizedCalls = 0;
    let routedToSignIn = 0;
    registerProctorUnauthorizedHandler(async () => {
      unauthorizedCalls += 1;
      await handleProctorSessionExpired(() => {
        routedToSignIn += 1;
      });
    });

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ message: 'Unauthenticated.' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    const result = await ensureExamPackCached({
      force: true,
      includeAuth: true,
      allowCacheFallback: true,
    });

    assert.equal(result.ok, false);
    assert.equal(result.sessionExpired, true);
    assert.equal(result.fromCache, false);
    assert.equal(result.message, PROCTOR_SESSION_EXPIRED_MESSAGE);
    assert.equal(unauthorizedCalls, 1);
    assert.equal(routedToSignIn, 1);
    assert.equal(useProctorStore.getState().profile, null);
    assert.equal(await appStorage.getItem(authKeys.token), null);
    assert.equal(await appStorage.getItem(authKeys.session), null);
    assert.equal(await OfflineStore.getBundledProctorSession(), null);
    assert.equal(consumeProctorSessionExpiredMessage(), PROCTOR_SESSION_EXPIRED_MESSAGE);
    assert.ok((await OfflineStore.getPackMeta()).at);
    await appStorage.setItem(authKeys.session, JSON.stringify(profile));
    assert.equal(await OfflineStore.hasPack(), true);
  });

  it('logout with no network clears local session immediately, resets lock, and navigates without warning', async () => {
    const authKeys = authStorageKeys();
    const profile = makeTestProfile();
    await appStorage.setItem(authKeys.session, JSON.stringify(profile));
    await appStorage.setItem(authKeys.token, profile.token);
    await OfflineStore.bundleProctorSession(profile);
    useProctorStore.getState().setProfile(profile);

    globalThis.fetch = (async () => {
      throw new Error('Network request failed');
    }) as typeof fetch;

    let navigations = 0;
    let cleanupWarnings = 0;

    await runProctorLogoutFlow(
      (onSessionCleared) => AuthRepository.logout(onSessionCleared),
      () => useProctorStore.getState().profile === null,
      () => {
        navigations += 1;
      },
      () => {
        cleanupWarnings += 1;
      },
    );

    assert.equal(navigations, 1);
    assert.equal(cleanupWarnings, 0);
    assert.equal(isProctorLogoutInProgress(), false);
    assert.equal(useProctorStore.getState().profile, null);
    assert.equal(await appStorage.getItem(authKeys.token), null);
    assert.equal(await appStorage.getItem(authKeys.session), null);
    assert.equal(await OfflineStore.getBundledProctorSession(), null);
  });

  it('logout twice quickly runs single-flight, navigates once, and resets lock in finally', async () => {
    const authKeys = authStorageKeys();
    const profile = makeTestProfile();
    await appStorage.setItem(authKeys.session, JSON.stringify(profile));
    await appStorage.setItem(authKeys.token, profile.token);
    useProctorStore.getState().setProfile(profile);

    globalThis.fetch = (async () =>
      new Response(null, { status: 401 })) as typeof fetch;

    let navigations = 0;
    let cleanupWarnings = 0;
    const triggerLogout = () =>
      runProctorLogoutFlow(
        (onSessionCleared) => AuthRepository.logout(onSessionCleared),
        () => useProctorStore.getState().profile === null,
        () => {
          navigations += 1;
        },
        () => {
          cleanupWarnings += 1;
        },
      );

    await Promise.all([triggerLogout(), triggerLogout()]);

    assert.equal(navigations, 1);
    assert.equal(cleanupWarnings, 0);
    assert.equal(isProctorLogoutInProgress(), false);
    assert.equal(useProctorStore.getState().profile, null);
  });

  it('navigates immediately after local credentials clear even while logout teardown is pending', async () => {
    let clearSession: (() => void) | undefined;
    let finishLogout: (() => void) | undefined;
    let navigations = 0;
    const flow = runProctorLogoutFlow(
      (onSessionCleared) => new Promise<void>((resolve) => {
        clearSession = onSessionCleared;
        finishLogout = resolve;
      }),
      () => true,
      () => {
        navigations += 1;
      },
      () => assert.fail('Logout teardown should not show a warning.'),
    );

    clearSession?.();
    assert.equal(navigations, 1);
    finishLogout?.();
    await flow;
    assert.equal(navigations, 1);
  });

  it('preserves downloaded exam pack and saved/unsynced results after logout and session expiry', async () => {
    const authKeys = authStorageKeys();
    const profile = makeTestProfile();
    await appStorage.setItem(authKeys.session, JSON.stringify(profile));
    await appStorage.setItem(authKeys.token, profile.token);
    await OfflineStore.bundleProctorSession(profile);
    useProctorStore.getState().setProfile(profile);

    const fixtures = makeLocalFixtures(new Date());
    const pack = makeOfflinePackFromLocalState(fixtures, 901);
    await OfflineStore.savePack(pack);
    await OfflineStore.queueResult({
      local_id: 'res-test-1',
      examination_schedule_id: 1,
      applicant_code: 'APP-001',
      attendance_status: 'present',
      result_status: 'passed',
      score: 1,
      items_correct: 1,
      items_total: 1,
      answers: [
        { exam_question_id: 101, selected_answer: 'A', is_correct: true },
      ],
      submitted_at: new Date().toISOString(),
      synced: false,
    });

    globalThis.fetch = (async () => {
      throw new Error('Offline');
    }) as typeof fetch;

    await AuthRepository.logout();

    assert.equal(await appStorage.getItem(authKeys.token), null);
    assert.equal(await appStorage.getItem(authKeys.session), null);
    assert.equal(await OfflineStore.getBundledProctorSession(), null);
    assert.ok((await OfflineStore.getPackMeta()).at);
    assert.equal(await OfflineStore.hasPack(), true);

    await appStorage.setItem(authKeys.session, JSON.stringify(profile));
    assert.equal(await OfflineStore.hasPack(), true);
    const savedPack = await OfflineStore.getPack();
    assert.ok(savedPack);
    assert.equal(savedPack.schedules.length, pack.schedules.length);

    const savedResults = await OfflineStore.getResults();
    assert.equal(savedResults.length, 1);
    assert.equal(savedResults[0].applicant_code, 'APP-001');
    assert.equal(savedResults[0].synced, false);

    await appStorage.setItem(authKeys.session, JSON.stringify(profile));
    await appStorage.setItem(authKeys.token, profile.token);
    useProctorStore.getState().setProfile(profile);
    await handleProctorSessionExpired(() => undefined);
    assert.equal(await appStorage.getItem(authKeys.token), null);
    assert.equal(await OfflineStore.hasPack(), true);
    const resultsAfterExpiry = await OfflineStore.getResults();
    assert.equal(resultsAfterExpiry.length, 1);
    assert.equal(resultsAfterExpiry[0].synced, false);
  });

  it('allows a cached proctor to sign in and open the saved pack while offline', async () => {
    const authKeys = authStorageKeys();
    const fixtures = makeLocalFixtures(new Date());
    const pack = makeOfflinePackFromLocalState(fixtures, 901);
    await appStorage.setItem(authKeys.session, JSON.stringify(makeTestProfile()));
    await OfflineStore.savePack(pack);
    await ProctorAuthCache.saveFromPackProctors([
      {
        id: 901,
        name: 'Proctor One',
        email: 'proctor1',
        password_hash: await hash('offline-password', 4),
        status: 'active',
      },
    ]);
    globalThis.fetch = (async () => {
      throw new Error('Network request failed');
    }) as typeof fetch;

    try {
      const result = await AuthRepository.login('proctor1', 'offline-password');
      assert.equal(result.success, true);
      assert.equal(result.profile?.offlineSession, true);
      assert.match(result.profile?.token ?? '', /^offline-local-/);
      assert.equal(await OfflineStore.hasPack(), true);
    } finally {
      await ProctorAuthCache.clear();
      await OfflineStore.clearPackFiles();
    }
  });

  it('derives accurate dashboard subtitle and exam pack banner from connectivity and token validity', () => {
    const validProfile = makeTestProfile();
    const expiredProfile = makeTestProfile({ expires_at: '2020-01-01T00:00:00.000Z' });

    assert.equal(getProctorDashboardSubtitle(validProfile, true), 'Proctor Command Center · Online');
    assert.equal(getProctorDashboardSubtitle(validProfile, false), 'Proctor Command Center · Offline Mode');
    assert.equal(getProctorDashboardSubtitle(expiredProfile, true), 'Proctor Command Center · Sign In Required');

    const expiredBanner = getExamPackBannerState({
      downloadedToday: false,
      updateRequired: true,
      hasPack: true,
      internetAvailable: true,
      profile: expiredProfile,
    });
    assert.equal(expiredBanner.requiresSignIn, true);
    assert.equal(expiredBanner.actionLabel, 'Sign in to update');

    const expiredLatestBanner = getExamPackBannerState({
      downloadedToday: true,
      updateRequired: false,
      hasPack: true,
      internetAvailable: true,
      profile: expiredProfile,
    });
    assert.equal(expiredLatestBanner.requiresSignIn, true);
    assert.equal(expiredLatestBanner.actionLabel, 'Sign in to update');

    const offlineBanner = getExamPackBannerState({
      downloadedToday: false,
      updateRequired: true,
      hasPack: true,
      internetAvailable: false,
      profile: expiredProfile,
    });
    assert.equal(offlineBanner.requiresSignIn, false);
    assert.equal(offlineBanner.pillLabel, 'Offline Pack');
  });
});
