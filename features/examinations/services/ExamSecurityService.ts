import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import Constants from 'expo-constants';
import * as ScreenCapture from 'expo-screen-capture';
import * as ScreenOrientation from 'expo-screen-orientation';
import { BackHandler, Dimensions, NativeEventEmitter, NativeModules, Platform } from 'react-native';
import type { ExamSecurityCapabilities } from '@/shared/types';
import { appStorage } from '@/shared/services/storage';
import {
  WIFI_RECOVERY_RETURN_LIMIT_MS,
  WIFI_RECOVERY_STARTED_AT_KEY,
  wifiRecoveryExceededReturnLimit,
} from './wifiRecoveryPolicy';
export { WIFI_RECOVERY_RETURN_LIMIT_MS, WIFI_RECOVERY_STARTED_AT_KEY } from './wifiRecoveryPolicy';

const EXAM_MODE_KEY = 'tcc-exam-kiosk';
const KEEP_AWAKE_TAG = 'tcc-exam-kiosk-awake';

export type ExamSecurityListener = {
  remove: () => void;
};

export type ExpectedUnpinReason =
  | 'student_submitted'
  | 'timer_ended'
  | 'auto_submit'
  | 'proctor_ended'
  | 'proctor_kicked'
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
};

export const PROCTOR_LOST_UNPIN_GRACE_MS = 150_000;
const EXPECTED_UNPIN_TTL_MS = 2000;
let expectedUnpinReason: { reason: ExpectedUnpinReason; expiresAt: number } | null = null;
let wifiRecoveryReturnCheck: Promise<{ found: boolean; exceededLimit: boolean }> | null = null;

export function expectProgrammaticUnpin(reason: ExpectedUnpinReason): void {
  expectedUnpinReason = { reason, expiresAt: Date.now() + EXPECTED_UNPIN_TTL_MS };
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

export function addPinStateListener(
  listener: (event: { pinned: boolean; initial?: boolean }) => void,
): { remove: () => void } | null {
  if (Platform.OS !== 'android') return null;
  const bridge = getNativeBridge();
  if (!bridge?.startLockTaskMonitoring) return null;
  const emitter = new NativeEventEmitter(NativeModules.ExamKioskModule);
  const expectedSubscription = emitter.addListener('onExpectedUnpin', (event: { reason?: string }) => {
    const reason = event?.reason;
    if (isExpectedUnpinReason(reason)) expectProgrammaticUnpin(reason);
  });
  const subscription = emitter.addListener('onLockTaskModeChanged', listener);
  void bridge.startLockTaskMonitoring().catch(() => undefined);
  return {
    remove: () => {
      subscription.remove();
      expectedSubscription.remove();
      void bridge.stopLockTaskMonitoring?.().catch(() => undefined);
    },
  };
}

function isExpectedUnpinReason(reason: unknown): reason is ExpectedUnpinReason {
  return reason === 'student_submitted' ||
    reason === 'timer_ended' ||
    reason === 'auto_submit' ||
    reason === 'proctor_ended' ||
    reason === 'proctor_kicked' ||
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
    const bridge = getNativeBridge();
    const readLockState = (bridge?.isPinned ?? bridge?.isLocked)?.bind(bridge);
    if (!readLockState) return false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        readLockState(),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Lock state query timed out.')), LOCK_TASK_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  } catch {
    return false;
  }
}

export async function isExamLocked(): Promise<boolean> {
  return isPinned();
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

    try {
      await activateKeepAwakeAsync(KEEP_AWAKE_TAG);
    } catch {
      // unsupported
    }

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
      await native?.setImmersiveMode?.(true);
      await native?.blockMultiWindow?.(true);
    } catch {
      // Expo Go: native kiosk unavailable — AppState monitoring still applies
    }

    return capabilities;
  },

  async disableExamMode(): Promise<void> {
    const native = getNativeBridge();

    try {
      await native?.setImmersiveMode?.(false);
      await native?.blockMultiWindow?.(false);
    } catch {
      // ignore
    }

    try {
      deactivateKeepAwake(KEEP_AWAKE_TAG);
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
