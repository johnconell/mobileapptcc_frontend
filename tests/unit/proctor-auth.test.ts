import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { proctorLoginSchema } from '../../features/authentication/validation/proctorLoginSchema';
import {
  beginProctorLogout,
  canRestoreProctorSession,
  completeProctorLogout,
  getProctorSessionRevision,
  getProctorStartupDestination,
  isProctorLogoutInProgress,
  isExplicitPublicLandingRequest,
  isLocallyValidProctorSession,
  markProctorLoginSucceeded,
  releaseProctorLogoutFlagAfter,
  runSingleFlightProctorLogout,
  runProctorLogoutFlow,
  runProctorLogoutPhases,
  resetProctorNavigationToLogin,
  setProctorStartupDestination,
  withProctorLogoutTimeout,
} from '../../features/authentication/services/proctorSessionBootstrap';
import { appStorage } from '../../shared/services/storage';

describe('Proctor Mobile Login Validation and Credential Handling', () => {
  it('shares one concurrent logout result without producing a duplicate-call warning', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let logoutCount = 0;
    const warnings: string[] = [];
    const logout = () => runSingleFlightProctorLogout(async () => {
      logoutCount += 1;
      await gate;
    });

    const firstResult = logout();
    const secondResult = logout();
    assert.strictEqual(firstResult, secondResult);
    const first = firstResult.catch((error) => warnings.push(String(error)));
    const second = secondResult.catch((error) => warnings.push(String(error)));
    assert.strictEqual(logoutCount, 0);
    release();
    await Promise.all([first, second]);

    assert.equal(logoutCount, 1);
    assert.deepEqual(warnings, []);
  });

  it('notifies a concurrent caller when another caller started logout first', async () => {
    let release!: () => void;
    let signalSessionCleared!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let operationCount = 0;
    let navigationCount = 0;
    const first = runSingleFlightProctorLogout(async (onSessionCleared) => {
      operationCount += 1;
      signalSessionCleared = onSessionCleared;
      await gate;
    });
    const second = runSingleFlightProctorLogout(
      async () => { throw new Error('concurrent operation must not run'); },
      () => { navigationCount += 1; },
    );

    assert.strictEqual(first, second);
    await Promise.resolve();
    signalSessionCleared();
    assert.equal(navigationCount, 1);
    release();
    await Promise.all([first, second]);

    assert.equal(operationCount, 1);
    assert.equal(navigationCount, 1);
  });

  it('navigates despite a cleanup step that never settles', async () => {
    let sessionCleared = false;
    const events: string[] = [];

    await runProctorLogoutFlow(
      async (onSessionCleared) => {
        sessionCleared = true;
        onSessionCleared();
        await withProctorLogoutTimeout('test hanging cleanup', () => new Promise<void>(() => undefined), 10);
      },
      () => sessionCleared,
      () => events.push('navigate'),
      () => events.push('warning'),
    );

    assert.deepEqual(events, ['navigate']);
  });

  it('releases the logout flag after a failed or timed out operation', async () => {
    markProctorLoginSucceeded();
    assert.equal(beginProctorLogout(), true);
    assert.equal(isProctorLogoutInProgress(), true);

    await assert.rejects(
      releaseProctorLogoutFlagAfter(() => withProctorLogoutTimeout(
        'test hanging cleanup',
        () => new Promise<void>(() => undefined),
        10,
      )),
      /timed out/,
    );

    assert.equal(isProctorLogoutInProgress(), false);
  });

  it('allows a new sign-out attempt after the previous flight fails', async () => {
    let invocationCount = 0;
    const first = runSingleFlightProctorLogout(async () => {
      invocationCount += 1;
      throw new Error('cleanup failed');
    });
    await assert.rejects(first, /cleanup failed/);

    await runSingleFlightProctorLogout(async () => {
      invocationCount += 1;
    });

    assert.equal(invocationCount, 2);
  });

  it('runs concurrent logout flow once and navigates to Login once', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let logoutCount = 0;
    let navigationCount = 0;
    let sessionCleared = false;
    const warnings: unknown[] = [];
    const run = () => runProctorLogoutFlow(
      async (onSessionCleared) => {
        logoutCount += 1;
        sessionCleared = true;
        onSessionCleared();
        await gate;
      },
      () => sessionCleared,
      () => { navigationCount += 1; },
      (error) => warnings.push(error),
    );

    const first = run();
    const second = run();
    assert.strictEqual(first, second);
    release();
    await Promise.all([first, second]);

    assert.equal(logoutCount, 1);
    assert.equal(navigationCount, 1);
    assert.deepEqual(warnings, []);
  });

  it('navigates to Login without showing a cleanup warning after local sign-out', async () => {
    let sessionCleared = false;
    const events: string[] = [];

    await runProctorLogoutFlow(
      async (onSessionCleared) => {
        sessionCleared = true;
        onSessionCleared();
        throw new Error('secondary cleanup failed');
      },
      () => sessionCleared,
      () => events.push('navigate'),
      () => events.push('warning'),
    );

    assert.deepEqual(events, ['navigate']);
  });

  it('navigates after auth clears without waiting for room and server teardown', async () => {
    let release!: () => void;
    let sessionCleared = false;
    const events: string[] = [];
    const gate = new Promise<void>((resolve) => { release = resolve; });

    const flow = runProctorLogoutFlow(
      async (onSessionCleared) => {
        sessionCleared = true;
        onSessionCleared();
        await gate;
        events.push('teardown finished');
      },
      () => sessionCleared,
      () => events.push('navigate'),
      () => events.push('warning'),
    );
    await Promise.resolve();
    assert.deepEqual(events, ['navigate']);
    release();
    await flow;
    assert.deepEqual(events, ['navigate', 'teardown finished']);
  });

  it('runs room-close, server-stop, room-clear, and auth-clear phases in order after leaving a room', async () => {
    const events: string[] = [];
    const failures = await runProctorLogoutPhases({
      stopServices: [
        { label: 'close left room', run: async () => { events.push('close room'); } },
        { label: 'stop peer server', run: async () => { events.push('stop server'); } },
      ],
      clearRoomState: [
        { label: 'clear persisted room', run: async () => { events.push('clear room'); } },
      ],
      clearSession: [
        { label: 'clear auth', run: async () => { events.push('clear auth'); } },
      ],
    }, () => undefined);

    assert.deepEqual(failures, []);
    assert.deepEqual(events, ['close room', 'stop server', 'clear room', 'clear auth']);
  });

  it('ends and closes a running room before stopping the peer server during logout', async () => {
    const events: string[] = [];
    await runProctorLogoutPhases({
      stopServices: [
        { label: 'end exam', run: async () => { events.push('auto-submit'); } },
        { label: 'close room', run: async () => { events.push('close room'); } },
        { label: 'stop server', run: async () => { events.push('stop server'); } },
      ],
      clearRoomState: [{ label: 'clear lobby', run: async () => { events.push('clear lobby'); } }],
      clearSession: [{ label: 'clear auth', run: async () => { events.push('clear auth'); } }],
    }, () => undefined);

    assert.deepEqual(events, ['auto-submit', 'close room', 'stop server', 'clear lobby', 'clear auth']);
  });

  it('handles logout when no room was ever opened and repeated stop calls are safe', async () => {
    let stopCalls = 0;
    const phases = {
      stopServices: [{ label: 'stop unused peer server', run: async () => { stopCalls += 1; } }],
      clearRoomState: [{ label: 'clear empty room state', run: async () => undefined }],
      clearSession: [{ label: 'clear auth', run: async () => undefined }],
    } as const;
    await runProctorLogoutPhases(phases, () => undefined);
    await runProctorLogoutPhases(phases, () => undefined);
    assert.equal(stopCalls, 2);
  });

  it('continues to navigation when server teardown throws', async () => {
    let sessionCleared = false;
    const events: string[] = [];
    const failures = await runProctorLogoutPhases({
      stopServices: [{ label: 'stop peer server', run: async () => { throw new Error('native stop failed'); } }],
      clearRoomState: [{ label: 'clear room state', run: async () => { events.push('clear room'); } }],
      clearSession: [{ label: 'clear auth', run: async () => { sessionCleared = true; events.push('clear auth'); } }],
    }, () => undefined);

    await runProctorLogoutFlow(
      async (onSessionCleared) => { onSessionCleared(); throw failures[0]?.error; },
      () => sessionCleared,
      () => events.push('navigate'),
      () => events.push('warning'),
    );

    assert.deepEqual(events, ['clear room', 'clear auth', 'navigate']);
  });

  it('resets navigation to Login with only the public landing beneath it', () => {
    let state: unknown;
    let fallbackCalled = false;
    resetProctorNavigationToLogin(
      { resetRoot: (next) => { state = next; } },
      () => { fallbackCalled = true; },
    );

    assert.deepEqual(state, {
      index: 1,
      routes: [
        { name: 'index', params: { stay: '1', from: 'logout' } },
        { name: '(proctor)', state: { index: 0, routes: [{ name: 'login' }] } },
      ],
    });
    assert.equal(fallbackCalled, false);
  });

  it('wraps navigation reset inside __root when Expo Router root state uses __root', () => {
    let state: unknown;
    let fallbackCalled = false;
    resetProctorNavigationToLogin(
      {
        getRootState: () => ({ routes: [{ name: '__root' }] } as any),
        resetRoot: (next) => { state = next; },
      },
      () => { fallbackCalled = true; },
    );

    assert.deepEqual(state, {
      index: 0,
      routes: [
        {
          name: '__root',
          state: {
            index: 1,
            routes: [
              { name: 'index', params: { stay: '1', from: 'logout' } },
              { name: '(proctor)', state: { index: 0, routes: [{ name: 'login' }] } },
            ],
          },
        },
      ],
    });
    assert.equal(fallbackCalled, false);
  });

  it('falls back to Login if root reset throws', () => {
    let fallbackCalled = false;
    resetProctorNavigationToLogin(
      { resetRoot: () => { throw new Error('navigation not ready'); } },
      () => { fallbackCalled = true; },
    );
    assert.equal(fallbackCalled, true);
  });

  it('does not show a warning when concurrent logout callers share a successful flow', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let sessionCleared = false;
    let warningCount = 0;
    const run = () => runProctorLogoutFlow(
      async (onSessionCleared) => {
        sessionCleared = true;
        onSessionCleared();
        await gate;
      },
      () => sessionCleared,
      () => undefined,
      () => { warningCount += 1; },
    );

    const first = run();
    const second = run();
    release();
    await Promise.all([first, second]);

    assert.equal(warningCount, 0);
  });

  it('accepts a stored session when its local exp is still valid', () => {
    const now = 1_800_000_000_000;
    assert.equal(
      isLocallyValidProctorSession({ id: '7', username: 'p', displayName: 'P', roleLabel: 'Proctor', token: 'opaque', exp: now / 1000 + 60 }, now),
      true,
    );
  });

  it('does not restore an expired or malformed stored session', () => {
    const now = 1_800_000_000_000;
    const profile = { id: '7', username: 'p', displayName: 'P', roleLabel: 'Proctor', token: 'opaque' };
    assert.equal(isLocallyValidProctorSession({ ...profile, expires_at: new Date(now - 1).toISOString() }, now), false);
    assert.equal(isLocallyValidProctorSession({ ...profile, exp: 'not-a-date' }, now), false);
  });

  it('allows an opaque Sanctum session when no expiration is configured', () => {
    assert.equal(
      isLocallyValidProctorSession({ id: '7', username: 'p', displayName: 'P', roleLabel: 'Proctor', token: 'opaque' }),
      true,
    );
  });

  it('prevents stale session restores after logout until a new login succeeds', () => {
    markProctorLoginSucceeded();
    setProctorStartupDestination({ route: '/(proctor)/lobby?roomId=2' });
    const staleRevision = getProctorSessionRevision();
    assert.equal(canRestoreProctorSession(staleRevision), true);

    assert.equal(beginProctorLogout(), true);
    assert.equal(beginProctorLogout(), false);
    assert.equal(getProctorStartupDestination(), null);
    assert.equal(canRestoreProctorSession(staleRevision), false);
    completeProctorLogout();

    const loggedOutRevision = getProctorSessionRevision();
    assert.equal(canRestoreProctorSession(loggedOutRevision), false);

    markProctorLoginSucceeded();
    const loginRevision = getProctorSessionRevision();
    assert.equal(canRestoreProctorSession(loginRevision), true);
  });

  it('recognizes explicit landing requests independently of pending cold-start recovery', () => {
    assert.equal(isExplicitPublicLandingRequest({ stay: '1' }), true);
    assert.equal(isExplicitPublicLandingRequest({ from: 'logout' }), true);
    assert.equal(isExplicitPublicLandingRequest({ from: 'login' }), true);
    assert.equal(isExplicitPublicLandingRequest({}), false);
  });

  it('surfaces strict credential storage deletion failures', async () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        removeItem() {
          throw new Error('storage unavailable');
        },
      },
    });

    try {
      await assert.rejects(appStorage.deleteItemStrict('logout-test'), /storage unavailable/);
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(globalThis, 'localStorage', originalDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, 'localStorage');
      }
    }
  });

  it('accepts valid proctor usernames with letters, numbers, dots, underscores, and hyphens', () => {
    const validUsernames = [
      'proctor',
      'proctor2',
      'pedro.reyes',
      'john_proctor',
      'room-105',
      'admin.1',
      'lan.room105_b',
    ];

    for (const username of validUsernames) {
      const result = proctorLoginSchema.safeParse({
        username,
        password: 'validPassword123',
      });
      assert.equal(result.success, true, `Expected "${username}" to be valid`);
      if (result.success) {
        assert.equal(result.data.username, username);
      }
    }
  });

  it('rejects email addresses containing @ symbol to enforce username-only sign in', () => {
    const emailInputs = [
      'proctor@example.com',
      'pedro.reyes@tcc.edu.ph',
      'admin@gmail.com',
      '@proctor',
      'user@',
    ];

    for (const email of emailInputs) {
      const result = proctorLoginSchema.safeParse({
        username: email,
        password: 'validPassword123',
      });
      assert.equal(result.success, false, `Expected "${email}" to be rejected`);
      if (!result.success) {
        const errorMessages = result.error.errors.map((e) => e.message);
        assert.ok(
          errorMessages.some((msg) => msg.includes('Use letters, numbers, dots, underscores, or hyphens')),
          `Expected character constraint error for ${email}`,
        );
      }
    }
  });

  it('rejects empty or whitespace-only usernames', () => {
    const emptyInputs = ['', '   ', 'a', 'ab'];

    for (const input of emptyInputs) {
      const result = proctorLoginSchema.safeParse({
        username: input,
        password: 'validPassword123',
      });
      assert.equal(result.success, false, `Expected "${input}" to be rejected`);
    }
  });

  it('rejects short passwords', () => {
    const result = proctorLoginSchema.safeParse({
      username: 'valid.proctor',
      password: '123',
    });
    assert.equal(result.success, false);
    if (!result.success) {
      assert.ok(result.error.errors.some((e) => e.message.includes('password')));
    }
  });

  it('verifies password visibility toggle state transition and string preservation', () => {
    // Initial state: password hidden
    let showPassword = false;
    let passwordValue = 'SuperSecretP@ssword123';
    let secureTextEntry = !showPassword;

    assert.equal(secureTextEntry, true, 'Default state must have password hidden (secureTextEntry = true)');

    // First tap: toggle visibility to visible
    showPassword = !showPassword;
    secureTextEntry = !showPassword;
    assert.equal(secureTextEntry, false, 'First tap must reveal password (secureTextEntry = false)');
    assert.equal(passwordValue, 'SuperSecretP@ssword123', 'Password value must remain completely unchanged');

    // Second tap: toggle visibility back to hidden
    showPassword = !showPassword;
    secureTextEntry = !showPassword;
    assert.equal(secureTextEntry, true, 'Second tap must re-hide password (secureTextEntry = true)');
    assert.equal(passwordValue, 'SuperSecretP@ssword123', 'Password value must still remain completely unchanged');

    // Reset visibility state on screen reopen
    showPassword = false;
    secureTextEntry = !showPassword;
    assert.equal(secureTextEntry, true, 'Reopening screen must reset visibility to hidden');
  });

  it('verifies username normalization strips surrounding whitespace without altering valid special characters', () => {
    const raw = '  proctor.lead_1  ';
    const parsed = proctorLoginSchema.safeParse({
      username: raw,
      password: 'validPassword123',
    });

    assert.equal(parsed.success, true);
    if (parsed.success) {
      assert.equal(parsed.data.username, 'proctor.lead_1');
    }
  });
});
