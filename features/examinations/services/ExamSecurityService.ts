import Constants from 'expo-constants';
import * as ScreenCapture from 'expo-screen-capture';
import * as ScreenOrientation from 'expo-screen-orientation';
import { BackHandler, Dimensions, NativeEventEmitter, NativeModules, Platform } from 'react-native';
import type { ExamSecurityCapabilities } from '@/shared/types';
import { logDiagnostic, logPinningState } from '@/features/examinations/utils/examDiagnostics';
import { appStorage } from '@/shared/services/storage';
import {
  WIFI_RECOVERY_RETURN_LIMIT_MS,
  WIFI_RECOVERY_STARTED_AT_KEY,
  wifiRecoveryExceededReturnLimit,
} from './wifiRecoveryPolicy';
import { markExpectedBackground } from './expectedBackground';
export { WIFI_RECOVERY_RETURN_LIMIT_MS, WIFI_RECOVERY_STARTED_AT_KEY } from './wifiRecoveryPolicy';

const EXAM_MODE_KEY = 'tcc-exam-kiosk';

export type ExamSecurityListener = {
  remove: () => void;
};

export type ExpectedUnpinReason =
  | 'student_submitted'
  | 'timer_ended'
  | 'auto_submit'
  | 'proctor_ended'
  | 'proctor_kicked'
  | 'proctor_disconnect'
  | 'wifi_recovery'
  | 'max_notice_closed';

type NativeKioskBridge = {
  pin?: () => Promise<void>;
  unpin?: () => Promise<void>;
  isPinned?: () => Promise<boolean>;
  startLockTask?: () => Promise<void>;
  stopLockTask?: () => Promise<void>;
  setImmersiveMode?: (enabled: boolean) => Promise<void>;
  blockMultiWindow?: (enabled: boolean) => Promise<void>;
  isLocked?: () => Promise<boolean>;
  getLockTaskModeState?: () => Promise<number>;
  startExamHostService?: () => Promise<void>;
  stopExamHostService?: () => Promise<void>;
  startStudentExamService?: () => Promise<void>;
  getExamHostServiceStatus?: () => Promise<{
    running?: boolean;
    partialWakeLockHeld?: boolean;
    wifiLockHeld?: boolean;
  }>;
  isIgnoringBatteryOptimizations?: () => Promise<boolean>;
  requestBatteryOptimizationExemption?: () => Promise<boolean>;
  moveTaskToBackground?: () => Promise<boolean>;
  openWifiSettings?: () => Promise<boolean>;
  getPreferredLanIp?: () => Promise<string | null>;
  startLockTaskMonitoring?: () => Promise<void>;
  stopLockTaskMonitoring?: () => Promise<void>;
  isInteractive?: () => Promise<boolean>;
};

const EXPECTED_UNPIN_TTL_MS = 2000;
let expectedUnpinReason: { reason: ExpectedUnpinReason; expiresAt: number } | null = null;
let wifiRecoveryReturnCheck: Promise<{ found: boolean; exceededLimit: boolean }> | null = null;
let examImmersiveEnabled = false;
let examKeyboardVisible = false;
let submitInputFocused = false;
let immersiveReapplyPending = false;

function reapplyImmersiveModeWhenSafe(): void {
  // TEMPORARY DEBUG-ONLY immersive state tracing; no decision depends on logs.
  const canReapply =
    immersiveReapplyPending &&
    examImmersiveEnabled &&
    !examKeyboardVisible &&
    !submitInputFocused;
  logDiagnostic('EXAM-IMMERSIVE-REAPPLY-CHECK', {
    pending: immersiveReapplyPending,
    enabled: examImmersiveEnabled,
    keyboardVisible: examKeyboardVisible,
    inputFocused: submitInputFocused,
    canReapply,
  });
  if (!canReapply) return;
  immersiveReapplyPending = false;
  logDiagnostic('EXAM-IMMERSIVE-SET', { enabled: true, cause: 'keyboard-hidden' });
  void getNativeBridge()?.setImmersiveMode?.(true).catch((error) => {
    logDiagnostic('EXAM-IMMERSIVE-ERROR', {
      cause: 'keyboard-hidden',
      error: error instanceof Error ? error.message : String(error),
    });
    // The native kiosk bridge is unavailable in Expo Go.
  });
}

/** Keep immersive bars hidden around the submit keyboard without changing pinning state. */
export function setExamKeyboardInteractionState(state: {
  keyboardVisible?: boolean;
  inputFocused?: boolean;
}): void {
  const wasKeyboardVisible = examKeyboardVisible;
  if (state.keyboardVisible !== undefined) examKeyboardVisible = state.keyboardVisible;
  if (state.inputFocused !== undefined) submitInputFocused = state.inputFocused;
  if (wasKeyboardVisible && !examKeyboardVisible) immersiveReapplyPending = true;
  logDiagnostic('EXAM-IMMERSIVE-KEYBOARD-STATE', {
    incoming: state,
    wasKeyboardVisible,
    keyboardVisible: examKeyboardVisible,
    inputFocused: submitInputFocused,
    reapplyPending: immersiveReapplyPending,
  });
  reapplyImmersiveModeWhenSafe();
}

const PROCTOR_DISCONNECT_UNPIN_TTL_MS = 15_000;

export function expectProgrammaticUnpin(reason: ExpectedUnpinReason): void {
  expectedUnpinReason = {
    reason,
    expiresAt: Date.now() + (reason === 'proctor_disconnect'
      ? PROCTOR_DISCONNECT_UNPIN_TTL_MS
      : EXPECTED_UNPIN_TTL_MS),
  };
}

export function isExpectedUnpinActive(): boolean {
  return Boolean(expectedUnpinReason && expectedUnpinReason.expiresAt >= Date.now());
}

export function clearExpectedUnpin(): void {
  expectedUnpinReason = null;
}

export function consumeExpectedUnpin(): ExpectedUnpinReason | null {
  const pending = expectedUnpinReason;
  expectedUnpinReason = null;
  return pending && pending.expiresAt >= Date.now() ? pending.reason : null;
}

export async function consumeWifiRecoveryReturn(): Promise<{ found: boolean; exceededLimit: boolean }> {
  if (wifiRecoveryReturnCheck) return wifiRecoveryReturnCheck;
  wifiRecoveryReturnCheck = (async () => {
    const startedAtRaw = await appStorage.getItem(WIFI_RECOVERY_STARTED_AT_KEY).catch(() => null);
    if (!startedAtRaw) return { found: false, exceededLimit: false };
    await appStorage.deleteItem(WIFI_RECOVERY_STARTED_AT_KEY).catch(() => undefined);
    const startedAt = Number(startedAtRaw);
    return {
      found: true,
      exceededLimit: wifiRecoveryExceededReturnLimit(startedAt, Date.now()),
    };
  })().finally(() => {
    wifiRecoveryReturnCheck = null;
  });
  return wifiRecoveryReturnCheck;
}

let activePinListenerCount = 0;

export function addPinStateListener(
  listener: (event: { pinned: boolean; initial?: boolean; interactive?: boolean; cause?: string }) => void,
): { remove: () => void } | null {
  if (Platform.OS !== 'android') return null;
  const bridge = getNativeBridge();
  if (!bridge?.startLockTaskMonitoring) return null;
  const emitter = new NativeEventEmitter(NativeModules.ExamKioskModule);
  const expectedSubscription = emitter.addListener('onExpectedUnpin', (event: { reason?: string }) => {
    const reason = event?.reason;
    if (isExpectedUnpinReason(reason)) expectProgrammaticUnpin(reason);
  });
  const subscription = emitter.addListener(
    'onLockTaskModeChanged',
    (event: { pinned: boolean; initial?: boolean }) => {
      logPinningState(
        event.pinned,
        event.initial ? 'native-lock-task-initial-state' : 'native-lock-task-mode-changed',
        Boolean(event.initial),
      );
      listener(event);
    },
  );
  const focusLostSubscription = emitter.addListener('onWindowFocusLost', () => {
    logDiagnostic('EXAM-KIOSK-FOCUS', { focused: false, cause: 'native-window-focus-lost' });
  });
  const focusGainedSubscription = emitter.addListener('onWindowFocusGained', () => {
    logDiagnostic('EXAM-KIOSK-FOCUS', { focused: true, cause: 'native-window-focus-gained' });
    void ExamSecurityService.restoreExamModeAfterResume();
  });
  const screenOffAttemptSubscription = emitter.addListener(
    'onScreenOffAttempt',
    (event: { timestamp?: number } | undefined) => {
      logDiagnostic('EXAM-KIOSK-SCREEN-OFF-ATTEMPT', {
        timestamp: event?.timestamp ?? Date.now(),
      });
    },
  );
  const stateCheckSubscription = emitter.addListener(
    'onLockTaskStateCheck',
    (event: { pinned: boolean; state?: number; cause?: string; interactive?: boolean }) => {
      logPinningState(event.pinned, `native-${event.cause ?? 'state-check'}`);
      listener({ pinned: event.pinned, interactive: event.interactive, cause: event.cause });
    },
  );
  activePinListenerCount += 1;
  if (activePinListenerCount === 1) {
    void bridge.startLockTaskMonitoring().catch(() => undefined);
  }
  let removed = false;
  return {
    remove: () => {
      if (removed) return;
      removed = true;
      subscription.remove();
      expectedSubscription.remove();
      focusLostSubscription.remove();
      focusGainedSubscription.remove();
      screenOffAttemptSubscription.remove();
      stateCheckSubscription.remove();
      activePinListenerCount = Math.max(0, activePinListenerCount - 1);
      if (activePinListenerCount === 0) {
        void bridge.stopLockTaskMonitoring?.().catch(() => undefined);
      }
    },
  };
}

export function addScreenOffAttemptListener(
  listener: (event: { timestamp?: number }) => void,
): { remove: () => void } | null {
  if (Platform.OS !== 'android') return null;
  const bridge = getNativeBridge();
  if (!bridge) return null;
  const emitter = new NativeEventEmitter(NativeModules.ExamKioskModule);
  const sub = emitter.addListener(
    'onScreenOffAttempt',
    (event: { timestamp?: number } | undefined) => {
      listener({ timestamp: event?.timestamp ?? Date.now() });
    },
  );
  return { remove: () => sub.remove() };
}

function isExpectedUnpinReason(reason: unknown): reason is ExpectedUnpinReason {
  return reason === 'student_submitted' ||
    reason === 'timer_ended' ||
    reason === 'auto_submit' ||
    reason === 'proctor_ended' ||
    reason === 'proctor_kicked' ||
    reason === 'proctor_disconnect' ||
    reason === 'wifi_recovery' ||
    reason === 'max_notice_closed';
}

const LOCK_TASK_TIMEOUT_MS = 5000;

async function runLockTaskWithTimeout(
  operation: (() => Promise<void>) | undefined,
): Promise<void> {
  if (!operation) return;

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      operation(),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error('Android screen pinning request timed out.')),
          LOCK_TASK_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

/**
 * Optional native module bridge for Android Device Owner / Lock Task Mode.
 * Split-screen is already blocked by plugins/withExamSecurity.js
 * (resizeableActivity=false) in development/production builds.
 *
 * ExamKioskModule is active in dev/production builds (not Expo Go).
 * On BYOD devices this enables standard Android Screen Pinning via startLockTask().
 */
function getNativeBridge(): NativeKioskBridge | null {
  const mod = NativeModules.ExamKioskModule as NativeKioskBridge | undefined;
  return mod ?? null;
}

// ─── Standalone helpers used by useExamLock ──────────────────────────────────

/**
 * Starts Android Screen Pinning (Lock Task Mode) for the current activity.
 * On a BYOD device the system may show a one-time confirmation dialog on the
 * very first call if Screen Pinning has not been used before.
 * On iOS this is a no-op — AppState monitoring handles violation detection.
 */
export async function pin(): Promise<void> {
  if (Platform.OS !== 'android') return;
  const bridge = getNativeBridge();
  await runLockTaskWithTimeout(
    (bridge?.pin ?? bridge?.startLockTask)?.bind(bridge),
  );
}

export async function startExamLock(): Promise<void> {
  return pin();
}

/**
 * Stops Android Screen Pinning. Call when the exam ends, is submitted,
 * or a proctor force-ends the session.
 */
export async function unpin(reason: ExpectedUnpinReason = 'student_submitted'): Promise<void> {
  if (Platform.OS !== 'android') return;
  expectProgrammaticUnpin(reason);
  const bridge = getNativeBridge();
  await runLockTaskWithTimeout(
    (bridge?.unpin ?? bridge?.stopLockTask)?.bind(bridge),
  );
}

export async function stopExamLock(reason: ExpectedUnpinReason = 'student_submitted'): Promise<void> {
  return unpin(reason);
}

/**
 * Save-first recovery action for a lost exam connection. Android cannot open
 * Wi-Fi settings while the activity remains pinned, so the native bridge
 * releases only this app's Lock Task state before launching system Wi-Fi.
 */
export async function openWifiSettings(): Promise<boolean> {
  if (Platform.OS !== 'android') return false;
  try {
    markExpectedBackground('wifi_settings');
    expectProgrammaticUnpin('wifi_recovery');
    return (await getNativeBridge()?.openWifiSettings?.()) === true;
  } catch {
    return false;
  }
}

/**
 * Queries whether the app is currently in Lock Task Mode (screen-pinned).
 * Returns false on iOS or when the native module is unavailable.
 */
export async function isPinned(): Promise<boolean> {
  if (Platform.OS !== 'android') return false;
  try {
    return await readLockTaskPinnedState();
  } catch {
    return false;
  }
}

export async function readLockTaskPinnedState(): Promise<boolean> {
  if (Platform.OS !== 'android') return false;
  const bridge = getNativeBridge();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    if (bridge?.getLockTaskModeState) {
      const state = await Promise.race([
        bridge.getLockTaskModeState(),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Lock state query timed out.')), LOCK_TASK_TIMEOUT_MS);
        }),
      ]);
      if (state !== 0 && state !== 1 && state !== 2) {
        throw new Error(`Unknown Android lock-task state: ${state}`);
      }
      return state === 1 || state === 2;
    }

    const readLockState = (bridge?.isPinned ?? bridge?.isLocked)?.bind(bridge);
    if (!readLockState) throw new Error('Android lock-task state is unavailable.');
    return await Promise.race([
      readLockState(),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Lock state query timed out.')), LOCK_TASK_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export async function isExamLocked(): Promise<boolean> {
  return isPinned();
}

/**
 * Android only: whether the display is on (PowerManager.isInteractive).
 * Returns null when unknown (iOS, Expo Go, or a native build without the
 * method) so callers can keep their previous behaviour.
 */
export async function isScreenInteractive(): Promise<boolean | null> {
  if (Platform.OS !== 'android') return null;
  const read = getNativeBridge()?.isInteractive;
  if (typeof read !== 'function') return null;
  try {
    return (await read()) === true;
  } catch {
    return null;
  }
}

export async function readRawLockTaskModeState(): Promise<{ raw: string; pinned: boolean }> {
  if (Platform.OS !== 'android') return { raw: 'non-android', pinned: false };
  const bridge = getNativeBridge();
  try {
    if (typeof bridge?.getLockTaskModeState === 'function') {
      const state = await bridge.getLockTaskModeState();
      return { raw: String(state), pinned: state === 1 || state === 2 };
    }
    const readLockState = (bridge?.isPinned ?? bridge?.isLocked)?.bind(bridge);
    if (readLockState) {
      const pinned = Boolean(await readLockState());
      return { raw: pinned ? 'pinned(bool)' : '0(bool)', pinned };
    }
    return { raw: 'no-bridge', pinned: false };
  } catch {
    return { raw: 'err', pinned: false };
  }
}

/** Android-only interface scan used when the OS primary route is cellular. */
export async function getPreferredAndroidLanIp(): Promise<string | null> {
  if (Platform.OS !== 'android') return null;
  try {
    return (await getNativeBridge()?.getPreferredLanIp?.()) ?? null;
  } catch {
    return null;
  }
}

/**
 * ExamSecurityService — Secure Examination / Kiosk Mode.
 *
 * Build-time (plugins/withExamSecurity.js):
 *   - Android: resizeableActivity=false, supportsPictureInPicture=false
 * Runtime (this service + expo-screen-capture):
 *   - FLAG_SECURE (blocks screenshots and screen recordings on Android)
 *   - AppState monitoring (tab switch / home button → violation)
 *   - Hardware back lock
 * System-level kiosk (Recent Apps / status bar) still needs Device Owner.
 */
export const ExamSecurityService = {
  /** Preserve the Android task in Recents when Back is pressed at proctor root. */
  async moveTaskToBackground(): Promise<boolean> {
    if (Platform.OS !== 'android') return false;
    try {
      return (await getNativeBridge()?.moveTaskToBackground?.()) === true;
    } catch {
      return false;
    }
  },

  hasExamHostForegroundService(): boolean {
    return Platform.OS === 'android' && Boolean(getNativeBridge()?.startExamHostService);
  },

  /** Keep the proctor-hosted LAN server in a foreground service on Android. */
  async startExamHostKeepAlive(): Promise<void> {
    if (Platform.OS !== 'android') return;
    try {
      const bridge = getNativeBridge();
      await bridge?.startExamHostService?.();
      if (__DEV__ && bridge?.getExamHostServiceStatus) {
        void (async () => {
          const deadline = Date.now() + 3000;
          let status = await bridge.getExamHostServiceStatus?.();
          while (!status?.running && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 250));
            status = await bridge.getExamHostServiceStatus?.();
          }
          console.info('[EXAM HOST] foreground service status', status);
        })().catch((error) => {
          console.warn('[EXAM HOST] Could not verify foreground service:', error);
        });
      }
    } catch (err) {
      console.warn('[EXAM HOST] Foreground service could not start:', err);
    }
  },

  async getExamHostServiceStatus(): Promise<{
    running: boolean;
    partialWakeLockHeld: boolean;
    wifiLockHeld: boolean;
  }> {
    if (Platform.OS !== 'android') {
      return { running: false, partialWakeLockHeld: false, wifiLockHeld: false };
    }
    try {
      const status = await getNativeBridge()?.getExamHostServiceStatus?.();
      return {
        running: status?.running === true,
        partialWakeLockHeld: status?.partialWakeLockHeld === true,
        wifiLockHeld: status?.wifiLockHeld === true,
      };
    } catch {
      return { running: false, partialWakeLockHeld: false, wifiLockHeld: false };
    }
  },

  async stopExamHostKeepAlive(): Promise<void> {
    if (Platform.OS !== 'android') return;
    try {
      await getNativeBridge()?.stopExamHostService?.();
    } catch {
      // A service that did not start needs no cleanup.
    }
  },

  async startStudentExamKeepAlive(): Promise<void> {
    if (Platform.OS !== 'android') return;
    try {
      await getNativeBridge()?.startStudentExamService?.();
    } catch (err) {
      console.warn('[STUDENT EXAM] Foreground service could not start:', err);
    }
  },

  async stopStudentExamKeepAlive(): Promise<void> {
    if (Platform.OS !== 'android') return;
    try {
      await getNativeBridge()?.stopExamHostService?.();
    } catch {
      // A service that did not start needs no cleanup.
    }
  },

  async isIgnoringBatteryOptimizations(): Promise<boolean> {
    if (Platform.OS !== 'android') return true;
    try {
      return (await getNativeBridge()?.isIgnoringBatteryOptimizations?.()) ?? false;
    } catch {
      return false;
    }
  },

  async requestBatteryOptimizationExemption(): Promise<boolean> {
    if (Platform.OS !== 'android') return false;
    try {
      markExpectedBackground('battery_optimization');
      return (await getNativeBridge()?.requestBatteryOptimizationExemption?.()) ?? false;
    } catch {
      return false;
    }
  },

  async getCapabilities(): Promise<ExamSecurityCapabilities> {
    const captureAvailable = await ScreenCapture.isAvailableAsync().catch(() => false);
    const native = getNativeBridge();
    // The withExamSecurity config plugin sets resizeableActivity=false on Android
    // builds. Expo Go cannot honour that, so report false there.
    const buildBlocksSplitScreen =
      Platform.OS === 'android' && Constants.appOwnership !== 'expo';

    return {
      keepAwake: true,
      portraitLock: true,
      preventScreenCapture: captureAvailable,
      appSwitcherProtection: captureAvailable,
      navigationLock: true,
      backButtonLock: true,
      kioskNativeLockTask: Boolean(native?.pin || native?.startLockTask),
      immersiveSystemUi: Boolean(native?.setImmersiveMode),
      multiWindowBlock: buildBlocksSplitScreen || Boolean(native?.blockMultiWindow),
    };
  },

  /** Alias used by kiosk hooks */
  async enableSecureExamMode(): Promise<ExamSecurityCapabilities> {
    return this.enableExamMode();
  },

  async disableSecureExamMode(): Promise<void> {
    return this.disableExamMode();
  },

  /**
   * Enable Secure Exam Mode (Expo maximum + native bridge when present).
   */
  async enableExamMode(): Promise<ExamSecurityCapabilities> {
    const capabilities = await this.getCapabilities();
    const native = getNativeBridge();
    examImmersiveEnabled = true;

    try {
      await ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.PORTRAIT_UP);
    } catch {
      try {
        await ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.PORTRAIT);
      } catch {
        // ignore
      }
    }

    // FLAG_SECURE on Android: black screen for screenshots AND screen recordings.
    // Must run in a development/production build — Expo Go ignores this flag.
    if (capabilities.preventScreenCapture) {
      try {
        await ScreenCapture.preventScreenCaptureAsync(EXAM_MODE_KEY);
      } catch {
        // ignore
      }
    }

    // iOS: blur in app switcher. Android: FLAG_SECURE via preventScreenCaptureAsync.
    if (Platform.OS === 'ios' && capabilities.appSwitcherProtection) {
      try {
        await ScreenCapture.enableAppSwitcherProtectionAsync(0.85);
        await ScreenCapture.enableAppSwitcherProtectionAsync(1.0);
      } catch {
        // ignore
      }
    }

    // Apply visual/native protections here. Lock Task has a separate owner
    // (useExamLock) so transient AppState/network changes cannot start and stop
    // screen pinning twice.
    try {
      if (examKeyboardVisible || submitInputFocused) {
        immersiveReapplyPending = true;
      } else {
        logDiagnostic('EXAM-IMMERSIVE-SET', { enabled: true, cause: 'exam-mode-enabled' });
        await native?.setImmersiveMode?.(true);
      }
      await native?.blockMultiWindow?.(true);
    } catch {
      // Expo Go: native kiosk unavailable — AppState monitoring still applies
    }

    return capabilities;
  },

  /**
   * Re-applies window-level exam protections after the app becomes active
   * again (e.g. display turned back on after the power button). Android may
   * re-show system bars after the keyguard. FLAG_SECURE, overlay hiding and
   * the orientation lock live on the window and survive screen-off. Lock Task
   * keeps its own owner (useExamLock / unpin recovery) and is not touched here.
   */
  async restoreExamModeAfterResume(): Promise<void> {
    if (!examImmersiveEnabled) return;
    const native = getNativeBridge();
    try {
      if (examKeyboardVisible || submitInputFocused) {
        immersiveReapplyPending = true;
      } else {
        logDiagnostic('EXAM-IMMERSIVE-SET', { enabled: true, cause: 'app-resumed' });
        await native?.setImmersiveMode?.(true);
      }
      await native?.blockMultiWindow?.(true);
    } catch {
      // Native kiosk bridge unavailable (Expo Go).
    }
  },

  async disableExamMode(): Promise<void> {
    const native = getNativeBridge();
    examImmersiveEnabled = false;
    immersiveReapplyPending = false;

    try {
      logDiagnostic('EXAM-IMMERSIVE-SET', { enabled: false, cause: 'exam-mode-disabled' });
      await native?.setImmersiveMode?.(false);
      await native?.blockMultiWindow?.(false);
    } catch {
      // ignore
    }

    try {
      await ScreenCapture.allowScreenCaptureAsync(EXAM_MODE_KEY);
    } catch {
      // ignore
    }

    try {
      await ScreenCapture.disableAppSwitcherProtectionAsync();
    } catch {
      // ignore
    }

    try {
      await ScreenOrientation.unlockAsync();
    } catch {
      // ignore
    }
  },

  /**
   * Hard-consume Android hardware back presses while exam kiosk is active.
   * Returns a disposer.
   */
  lockBackButton(onAttempt?: () => void): ExamSecurityListener {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      onAttempt?.();
      return true; // block default back navigation
    });

    return {
      remove: () => subscription.remove(),
    };
  },

  /**
   * Soft multi-window detector: when the window shrinks well below the screen
   * (typical of split-screen), fire a violation. Hard-block is the config plugin.
   */
  addMultiWindowListener(onDetected: () => void): ExamSecurityListener {
    const screen = Dimensions.get('screen');
    let fired = false;

    const onChange = ({ window }: { window: { width: number; height: number } }) => {
      const ratio =
        (window.width * window.height) / Math.max(1, screen.width * screen.height);
      // Below ~70% of the physical screen usually means split-screen / freeform.
      if (ratio < 0.7 && !fired) {
        fired = true;
        onDetected();
        // Allow another detection if the student returns to full screen then splits again.
        setTimeout(() => {
          fired = false;
        }, 4000);
      }
    };

    const subscription = Dimensions.addEventListener('change', onChange);
    return {
      remove: () => subscription.remove(),
    };
  },
};
