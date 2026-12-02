import { Platform } from 'react-native';
import { isExamLocked, startExamLock, stopExamLock } from './ExamSecurityService';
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
  | 'startup_cleanup';

/**
 * Releases only app-owned examination restrictions. Android may still show an
 * OS unlock screen when the device owner enabled "lock device on unpin"; the
 * app never invokes a device-lock or keyguard API.
 */
export async function releaseExamSessionRestrictions(
  _reason: ExamRestrictionReleaseReason,
  releaseLock: () => Promise<void> = stopExamLock,
  readLockState: () => Promise<boolean> = isExamLocked,
): Promise<void> {
  if (Platform.OS === 'ios') {
    await releaseGuidedAccessForExam();
    return;
  }

  await releaseLock();
  if (!(await readLockState())) return;

  // Some Android builds report the state change one activity frame later.
  await new Promise((resolve) => setTimeout(resolve, 100));
  await releaseLock();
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
  releaseLock: () => Promise<void> = stopExamLock,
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

  await releaseLock();
  if (!(await readLockState())) return true;
  await new Promise((resolve) => setTimeout(resolve, 100));
  await releaseLock();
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
  await release(reason);
}
