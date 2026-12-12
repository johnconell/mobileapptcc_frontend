import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createProctorLossKioskReleaser,
  releaseExamSessionRestrictions,
  releaseForExamEnd,
  releaseKioskForNetworkRecovery,
  restoreKioskAfterNetworkRecovery,
  shouldReleaseKioskForConnectionLoss,
} from './examSessionRestrictions';
import { isPeerTransportFailure } from './peerExamClient';

test('proctor disconnect unpins every separately running student client (two and three students)', async () => {
  for (const studentCount of [2, 3]) {
    const students = Array.from({ length: studentCount }, () => {
      let pinned = true;
      let stopCalls = 0;
      return {
        get pinned() {
          return pinned;
        },
        get stopCalls() {
          return stopCalls;
        },
        release: createProctorLossKioskReleaser({
          isPinned: async () => pinned,
          stopLock: async () => {
            stopCalls += 1;
            pinned = false;
          },
          wait: async () => undefined,
          log: () => undefined,
        }),
      };
    });

    const results = await Promise.all(
      students.map((student) => student.release('peer_transport_failure')),
    );
    assert.deepEqual(results, Array(studentCount).fill(true));
    assert.ok(students.every((student) => !student.pinned && student.stopCalls === 1));
  }
});

test('clean peer close and silent request timeout both dispatch kiosk release', async () => {
  const errors = [
    new TypeError('Network request failed'),
    Object.assign(new Error('The peer request timed out.'), { name: 'AbortError' }),
  ];

  for (const error of errors) {
    let pinned = true;
    let releases = 0;
    const release = createProctorLossKioskReleaser({
      isPinned: async () => pinned,
      stopLock: async () => {
        releases += 1;
        pinned = false;
      },
      wait: async () => undefined,
      log: () => undefined,
    });

    if (isPeerTransportFailure(error)) await release('peer_transport_failure');
    assert.equal(pinned, false);
    assert.equal(releases, 1);
  }
});

test('a disconnect while reconnect UI is active still releases kiosk without wifi-lock state', () => {
  assert.equal(shouldReleaseKioskForConnectionLoss({
    platform: 'android',
    connectionInterrupted: true,
  }), true);
});

test('concurrent proctor-loss signals share one verified unpin attempt', async () => {
  let pinned = true;
  let releases = 0;
  let finishStop!: () => void;
  const release = createProctorLossKioskReleaser({
    isPinned: async () => pinned,
    stopLock: async () => {
      releases += 1;
      await new Promise<void>((resolve) => {
        finishStop = () => {
          pinned = false;
          resolve();
        };
      });
    },
    wait: async () => undefined,
    log: () => undefined,
  });

  const first = release('peer_transport_failure');
  const second = release('network_offline');
  await Promise.resolve();
  assert.equal(releases, 1);
  finishStop();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(pinned, false);
});

test('proctor-loss release retries while lock-task state remains pinned', async () => {
  let releases = 0;
  const logged: string[] = [];
  const release = createProctorLossKioskReleaser({
    isPinned: async () => releases < 2,
    stopLock: async () => {
      releases += 1;
    },
    wait: async () => undefined,
    log: (event) => logged.push(event),
  });

  assert.equal(await release('peer_inactive'), true);
  assert.equal(releases, 2);
  assert.deepEqual(logged, ['retry', 'released']);
});

test('exam restrictions are released once for an explicit lobby exit', async () => {
  let calls = 0;
  await releaseExamSessionRestrictions('lobby_exit', async () => {
    calls += 1;
  }, async () => false);
  assert.equal(calls, 1);
});

test('exam restrictions are released only after submission confirmation', async () => {
  const events: string[] = ['submission_saved'];
  await releaseExamSessionRestrictions('submission_confirmed', async () => {
    events.push('restrictions_released');
  }, async () => false);
  events.push('success_screen');
  assert.deepEqual(events, [
    'submission_saved',
    'restrictions_released',
    'success_screen',
  ]);
});

test('a delayed Android unpin is retried and verified', async () => {
  let releases = 0;
  let reads = 0;
  await releaseExamSessionRestrictions(
    'session_ended',
    async () => {
      releases += 1;
    },
    async () => {
      reads += 1;
      return reads === 1;
    },
  );
  assert.equal(releases, 2);
});

test('submit, timeout, proctor end, force-submit, kick, and reconnect end use the verified unpin path', async () => {
  const releasedReasons: string[] = [];
  for (const path of [
    'submit',
    'timeout',
    'proctor_end',
    'force_submit',
    'kick',
    'reconnect_ended',
  ] as const) {
    await releaseForExamEnd(path, async (reason) => {
      releasedReasons.push(reason);
    });
  }

  assert.deepEqual(releasedReasons, [
    'submission_confirmed',
    'submission_confirmed',
    'submission_confirmed',
    'submission_confirmed',
    'exam_exit',
    'exam_exit',
  ]);
});

test('network recovery releases and verifies Android Lock Task without ending the exam', async () => {
  let locked = true;
  let releases = 0;
  const released = await releaseKioskForNetworkRecovery(
    'android',
    async () => {
      releases += 1;
      locked = false;
    },
    async () => locked,
  );
  assert.equal(released, true);
  assert.equal(releases, 1);
});

test('unsupported iOS recovery does not claim that Guided Access was released', async () => {
  const released = await releaseKioskForNetworkRecovery(
    'ios',
    async () => undefined,
    async () => false,
    () => 'enabled',
    async () => false,
  );
  assert.equal(released, false);
});

test('network recovery restores and verifies Android Lock Task', async () => {
  let locked = false;
  let starts = 0;
  const restored = await restoreKioskAfterNetworkRecovery(
    'android',
    async () => {
      starts += 1;
      locked = true;
    },
    async () => locked,
  );
  assert.equal(restored, true);
  assert.equal(starts, 1);
});

test('unsupported iOS recovery does not claim Guided Access was restored', async () => {
  const restored = await restoreKioskAfterNetworkRecovery(
    'ios',
    async () => undefined,
    async () => false,
    () => 'disabled',
    async () => false,
  );
  assert.equal(restored, false);
});

test('never releases Android Lock Task on sleep/inactive/background or non-interactive display', async () => {
  const { shouldAllowAndroidProctorLossUnpin } = await import('./examSessionRestrictions');

  assert.equal(shouldAllowAndroidProctorLossUnpin('background', true), false);
  assert.equal(shouldAllowAndroidProctorLossUnpin('inactive', true), false);
  assert.equal(shouldAllowAndroidProctorLossUnpin('active', false), false);
  assert.equal(shouldAllowAndroidProctorLossUnpin('background', false), false);
  assert.equal(shouldAllowAndroidProctorLossUnpin('active', true), true);
  assert.equal(shouldAllowAndroidProctorLossUnpin('active', null), true);
});

test('withExamSecurity config plugin enforces manifest hardening, native kiosk module, and focus loss detection', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const root = path.resolve(__dirname, '../../..');
  const pluginSrc = fs.readFileSync(path.join(root, 'plugins/withExamSecurity.js'), 'utf8');

  // 1. AndroidManifest hardening
  assert.match(pluginSrc, /android:resizeableActivity'\]\s*=\s*'false'/);
  assert.match(pluginSrc, /android:supportsPictureInPicture'\]\s*=\s*'false'/);
  assert.match(pluginSrc, /android:launchMode'\]\s*=\s*'singleTask'/);
  assert.match(pluginSrc, /android\.permission\.HIDE_OVERLAY_WINDOWS/);
  assert.match(pluginSrc, /android\.permission\.WAKE_LOCK/);

  // 2. Native ExamKioskModule + MainActivity hooks
  assert.match(pluginSrc, /activity\.startLockTask\(\)/);
  assert.match(pluginSrc, /window\.setHideOverlayWindows\(enable\)/);
  assert.match(pluginSrc, /window\.decorView\.filterTouchesWhenObscured\s*=\s*enable/);
  assert.match(pluginSrc, /am\.lockTaskModeState\s*!=\s*android\.app\.ActivityManager\.LOCK_TASK_MODE_NONE/);
  assert.match(pluginSrc, /BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE/);
  assert.match(pluginSrc, /override fun onWindowFocusChanged\(hasFocus: Boolean\)/);
  assert.match(pluginSrc, /onWindowFocusLost/);
  assert.match(pluginSrc, /onWindowFocusGained/);

  // 3. Always-on window flags & power-button screen-off wake-up receiver
  assert.match(pluginSrc, /WindowManager\.LayoutParams\.FLAG_KEEP_SCREEN_ON/);
  assert.match(pluginSrc, /activity\.setShowWhenLocked\(true\)/);
  assert.match(pluginSrc, /activity\.setTurnScreenOn\(true\)/);
  assert.match(pluginSrc, /activity\.setShowWhenLocked\(false\)/);
  assert.match(pluginSrc, /activity\.setTurnScreenOn\(false\)/);
  assert.match(pluginSrc, /FLAG_SHOW_WHEN_LOCKED/);
  assert.match(pluginSrc, /FLAG_TURN_SCREEN_ON/);
  assert.match(pluginSrc, /Intent\.ACTION_SCREEN_OFF/);
  assert.match(pluginSrc, /PowerManager\.SCREEN_BRIGHT_WAKE_LOCK\s+or\s+PowerManager\.ACQUIRE_CAUSES_WAKEUP/);
  assert.match(pluginSrc, /SCREEN_WAKE_LOCK_TIMEOUT_MS\s*=\s*1500L/);
  assert.match(pluginSrc, /onScreenOffAttempt/);
  assert.match(pluginSrc, /applyAlwaysOnScreenFlags\(activity,\s*false\)/);
  assert.match(pluginSrc, /releaseScreenWakeLock\(\)/);
});

test('useExamLock polls every 1000ms, ignores sleep for unpinning, and re-pins on active resume', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const root = path.resolve(__dirname, '../../..');
  const lockSrc = fs.readFileSync(path.join(root, 'features/examinations/hooks/useExamLock.ts'), 'utf8');
  const layoutSrc = fs.readFileSync(path.join(root, 'app/_layout.tsx'), 'utf8');

  assert.match(lockSrc, /PIN_POLL_INTERVAL_MS\s*=\s*1000/);
  assert.match(lockSrc, /setInterval\(/);
  assert.match(lockSrc, /autoRepinOnUnpinned/);
  assert.match(lockSrc, /setIsKioskActive\(false\)/);
  assert.match(lockSrc, /activity_resumed/);
  // ProctorKioskLossMonitor must ignore non-active AppState transitions
  assert.match(layoutSrc, /if\s*\(state\s*!==\s*'active'\s*\|\|\s*isExpectedBackground\(\)\)\s*return;/);
});
