import { AppState, Platform } from 'react-native';
import {
  expectProgrammaticUnpin,
  clearExpectedUnpin,
  isExamLocked,
  isScreenInteractive,
  readLockTaskPinnedState,
  startExamLock,
  stopExamLock,
} from './ExamSecurityService';
import type { ExpectedUnpinReason } from './ExamSecurityService';
import {
  readGuidedAccessStatus,
  requestAutonomousSingleAppMode,
  type GuidedAccessStatus,
} from './guidedAccess';

export async function releaseGuidedAccessForExam(
  request: (enabled: boolean) => Promise<boolean> = requestAutonomousSingleAppMode,
  readStatus: () => GuidedAccessStatus = readGuidedAccessStatus,
): Promise<void> {
  if (readStatus() !== 'enabled') return;

  const released = await request(false);
  const status = readStatus();
  if (status === 'disabled') return;
  if (status === 'enabled') {
    throw new Error(
      released
        ? 'Guided Access is still active. End it using the iOS accessibility shortcut before leaving the examination.'
        : 'This iOS device could not end Guided Access automatically. Use the iOS accessibility shortcut to exit Guided Access.',
    );
  }
  throw new Error('Guided Access could not be verified as disabled. Ask the proctor for assistance.');
}

export type ExamRestrictionReleaseReason =
  | 'lobby_exit'
  | 'exam_exit'
  | 'submission_confirmed'
  | 'session_ended';

export type ExamEndPath =
  | 'submit'
  | 'timeout'
  | 'proctor_end'
  | 'force_submit'
  | 'kick'
  | 'reconnect_ended'
  | 'max_notice_closed'
  | 'startup_cleanup';

export type ProctorLossSignal =
  | 'connection_interrupted'
  | 'peer_transport_failure'
  | 'peer_inactive'
  | 'network_offline'
  | 'network_changed'
  | 'proctor_backgrounded';

export function shouldReleaseKioskForConnectionLoss(input: {
  platform: string;
  connectionInterrupted: boolean;
}): boolean {
  return (
    (input.platform === 'android' || input.platform === 'ios') &&
    input.connectionInterrupted
  );
}

type ProctorLossReleaseDependencies = {
  isPinned: () => Promise<boolean>;
  stopLock: () => Promise<void>;
  wait: (milliseconds: number) => Promise<void>;
  log: (
    event: 'retry' | 'released' | 'failed',
    attempt: number,
    error?: unknown,
    signal?: ProctorLossSignal,
  ) => void;
};

export function createProctorLossKioskReleaser(
  dependencies: ProctorLossReleaseDependencies,
): (signal: ProctorLossSignal) => Promise<boolean> {
  let inFlight: Promise<boolean> | null = null;

  return (signal) => {
    if (inFlight) return inFlight;

    const operation = (async () => {
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          if (!(await dependencies.isPinned())) {
            return true;
          }
        } catch (error) {
          dependencies.log('retry', attempt, error, signal);
        }

        try {
          await dependencies.stopLock();
        } catch (error) {
          dependencies.log('retry', attempt, error, signal);
        }

        try {
          const stillPinned = await dependencies.isPinned();
          if (!stillPinned) {
            dependencies.log('released', attempt, undefined, signal);
            return true;
          }
          dependencies.log('retry', attempt, undefined, signal);
        } catch (error) {
          dependencies.log('retry', attempt, error, signal);
        }

        if (attempt < 3) await dependencies.wait(attempt * 150);
      }

      dependencies.log('failed', 3, undefined, signal);
      return false;
    })();

    inFlight = operation.finally(() => {
      inFlight = null;
    });
    return inFlight;
  };
}

const releaseAndroidKioskForProctorLoss = createProctorLossKioskReleaser({
  isPinned: readLockTaskPinnedState,
  stopLock: () => stopExamLock('proctor_disconnect'),
  wait: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
  log: (event, attempt, error, signal) => {
    if (event === 'failed') clearExpectedUnpin();
    const details = {
      event,
      attempt,
      signal,
      errorName: error instanceof Error ? error.name : undefined,
      errorMessage: error instanceof Error ? error.message : undefined,
    };
    if (event === 'failed' || (event === 'retry' && attempt === 3)) {
      console.warn('[EXAM RECOVERY] Proctor-loss kiosk release', details);
    } else {
      console.info('[EXAM RECOVERY] Proctor-loss kiosk release', details);
    }
  },
});

let releaseIosKioskInFlight: Promise<boolean> | null = null;

/**
 * Never release Android Lock Task while the app is inactive/background or the
 * screen is off (power button / sleep). Genuine proctor loss is re-evaluated
 * once the display is interactive and AppState returns to 'active'.
 */
export function shouldAllowAndroidProctorLossUnpin(
  appState: string,
  screenInteractive: boolean | null,
): boolean {
  if (appState !== 'active') return false;
  if (screenInteractive === false) return false;
  return true;
}

export function releaseKioskForProctorLoss(
  signal: ProctorLossSignal,
): Promise<boolean> {
  if (Platform.OS === 'android') {
    return (async () => {
      const interactive = await isScreenInteractive().catch(() => null);
      if (!shouldAllowAndroidProctorLossUnpin(AppState.currentState, interactive)) {
        return false;
      }
      return releaseAndroidKioskForProctorLoss(signal);
    })().catch((error) => {
      clearExpectedUnpin();
      console.error('[EXAM RECOVERY] Proctor-loss kiosk release failed:', {
        signal,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      return false;
    });
  }
  if (Platform.OS !== 'ios') return Promise.resolve(true);
  if (releaseIosKioskInFlight) return releaseIosKioskInFlight;

  expectProgrammaticUnpin('proctor_disconnect');
  const operation = releaseKioskForNetworkRecovery('ios')
    .then((released) => {
      if (!released) clearExpectedUnpin();
      console.info('[EXAM RECOVERY] Proctor-loss kiosk release', {
        signal,
        event: released ? 'released' : 'failed',
      });
      return released;
    })
    .catch((error) => {
      clearExpectedUnpin();
      console.error('[EXAM RECOVERY] Proctor-loss kiosk release failed:', {
        signal,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      return false;
    })
    .finally(() => {
      releaseIosKioskInFlight = null;
    });
  releaseIosKioskInFlight = operation;
  return operation;
}

/**
 * Releases only app-owned examination restrictions. Android may still show an
 * OS unlock screen when the device owner enabled "lock device on unpin"; the
 * app never invokes a device-lock or keyguard API.
 */
export async function releaseExamSessionRestrictions(
  reason: ExamRestrictionReleaseReason,
  releaseLock?: () => Promise<void>,
  readLockState: () => Promise<boolean> = isExamLocked,
  expectedUnpinReason?: ExpectedUnpinReason,
): Promise<void> {
  if (Platform.OS === 'ios') {
    await releaseGuidedAccessForExam();
    return;
  }

  const reasonForUnpin = expectedUnpinReason ?? (
    reason === 'exam_exit' ? 'proctor_kicked'
      : reason === 'session_ended' ? 'proctor_ended'
        : 'student_submitted'
  );
  const release = releaseLock ?? (() => stopExamLock(reasonForUnpin));
  await release();
  if (!(await readLockState())) return;

  // Some Android builds report the state change one activity frame later.
  await new Promise((resolve) => setTimeout(resolve, 100));
  await release();
  if (await readLockState()) {
    throw new Error(
      'Android screen pinning is still active. Use the system unpin gesture before joining another examination.',
    );
  }
}

/**
 * Temporarily releases exam kiosk restrictions only for a verified proctor
 * network outage. iOS permits this automatically only on supported managed
 * devices; BYOD recovery remains an explicit system-level action.
 */
export async function releaseKioskForNetworkRecovery(
  platform: 'android' | 'ios' | 'other' =
    Platform.OS === 'android' ? 'android' : Platform.OS === 'ios' ? 'ios' : 'other',
  releaseLock?: () => Promise<void>,
  readLockState: () => Promise<boolean> = isExamLocked,
  readGuidedStatus: () => GuidedAccessStatus = readGuidedAccessStatus,
  requestGuidedAccess: (enabled: boolean) => Promise<boolean> = requestAutonomousSingleAppMode,
): Promise<boolean> {
  if (platform === 'ios') {
    if (readGuidedStatus() !== 'enabled') return readGuidedStatus() === 'disabled';
    if (!(await requestGuidedAccess(false))) return false;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (readGuidedStatus() === 'disabled') return true;
    }
    return false;
  }
  if (platform !== 'android') return true;
  if (
    !releaseLock &&
    readLockState === isExamLocked
  ) {
    return releaseKioskForProctorLoss('network_changed');
  }

  await (releaseLock ?? (() => stopExamLock('wifi_recovery')))();
  if (!(await readLockState())) return true;
  await new Promise((resolve) => setTimeout(resolve, 100));
  await (releaseLock ?? (() => stopExamLock('wifi_recovery')))();
  return !(await readLockState());
}

export async function restoreKioskAfterNetworkRecovery(
  platform: 'android' | 'ios' | 'other' =
    Platform.OS === 'android' ? 'android' : Platform.OS === 'ios' ? 'ios' : 'other',
  startLock: () => Promise<void> = startExamLock,
  readLockState: () => Promise<boolean> = isExamLocked,
  readGuidedStatus: () => GuidedAccessStatus = readGuidedAccessStatus,
  requestGuidedAccess: (enabled: boolean) => Promise<boolean> = requestAutonomousSingleAppMode,
): Promise<boolean> {
  if (platform === 'ios') {
    if (readGuidedStatus() === 'enabled') return true;
    if (!(await requestGuidedAccess(true))) return false;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (readGuidedStatus() === 'enabled') return true;
    }
    return false;
  }
  if (platform !== 'android') return true;
  if (await readLockState()) return true;

  await startLock();
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (await readLockState()) return true;
  }
  return false;
}

/** Route every legitimate exam ending through the same verified unpin path. */
export async function releaseForExamEnd(
  path: ExamEndPath,
  release: (reason: ExamRestrictionReleaseReason) => Promise<void> = releaseExamSessionRestrictions,
): Promise<void> {
  const reason: ExamRestrictionReleaseReason =
    path === 'kick' || path === 'reconnect_ended'
      ? 'exam_exit'
      : path === 'startup_cleanup'
        ? 'session_ended'
        : 'submission_confirmed';
  const expectedReason: ExpectedUnpinReason =
    path === 'timeout' ? 'timer_ended'
      : path === 'proctor_end' || path === 'reconnect_ended' || path === 'startup_cleanup' ? 'proctor_ended'
        : path === 'kick' ? 'proctor_kicked'
          : path === 'max_notice_closed' ? 'max_notice_closed'
            : path === 'force_submit' ? 'auto_submit'
              : 'student_submitted';
  if (release === releaseExamSessionRestrictions) {
    await releaseExamSessionRestrictions(reason, undefined, undefined, expectedReason);
  } else {
    await release(reason);
  }
}
