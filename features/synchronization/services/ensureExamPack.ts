import { OfflineExamRepository } from '@/features/synchronization/services/offlineExamRepository';
import { OfflineStore } from '@/features/synchronization/services/offlineStore';
import { ProctorAuthCache } from '@/features/authentication/services/proctorAuthCache';
import { ApiError, PROCTOR_SESSION_EXPIRED_MESSAGE } from '@/shared/services/api';

export type PackProgress = { percent: number; label: string };

export type EnsurePackResult = {
  ok: boolean;
  message: string;
  fromCache: boolean;
  sessionExpired?: boolean;
  authAccountsCached?: number;
};

/**
 * Download / refresh the offline exam pack from the configured API.
 * Used after proctor login and before a student joins an offline exam.
 *
 * includeAuth: also cache proctor hashes inside the pack (not used on the login screen).
 * The signed-in proctor session is bundled with the pack so this phone can stay offline later.
 */
export async function ensureExamPackCached(options?: {
  force?: boolean;
  includeAuth?: boolean;
  allowCacheFallback?: boolean;
  onProgress?: (progress: PackProgress) => void;
}): Promise<EnsurePackResult> {
  const force = options?.force ?? true;
  const includeAuth = options?.includeAuth ?? false;
  const meta = await OfflineStore.getPackMeta();
  const hasAuth = await ProctorAuthCache.hasAccounts();

  if (!force && meta.ready && (!includeAuth || hasAuth)) {
    const { useProctorStore } = await import('@/features/proctors/stores/proctorStore');
    const live = useProctorStore.getState().profile;
    if (live?.token) {
      await OfflineStore.bundleProctorSession(live);
    }
    options?.onProgress?.({ percent: 100, label: 'Already on this phone' });
    return {
      ok: true,
      message: 'Exam cache already on this device.',
      fromCache: true,
    };
  }

  try {
    await OfflineExamRepository.downloadPackFromCloud(undefined, {
      includeAuth,
      onProgress: options?.onProgress,
    });
    const { useProctorStore } = await import('@/features/proctors/stores/proctorStore');
    const live = useProctorStore.getState().profile;
    if (live?.token) {
      await OfflineStore.bundleProctorSession(live);
      const proctorId = Number(live.id);
      if (
        Number.isInteger(proctorId) &&
        proctorId > 0 &&
        !live.token.startsWith('offline-local-') &&
        !live.offlineSession
      ) {
        void (async () => {
          try {
            const [{ syncProctorCloudResults }, { getPassingPercentage }, { emitResultsChanged }] =
              await Promise.all([
                import('@/features/results/services/proctorCloudResults'),
                import('@/features/examinations/utils/grading'),
                import('@/features/synchronization/services/offlineStore'),
              ]);
            const latestPack = await OfflineStore.getPack();
            const { snapshot, fromCache } = await syncProctorCloudResults({
              proctorId,
              pack: latestPack,
              passMark: getPassingPercentage(latestPack),
            });
            if (snapshot && !fromCache) {
              emitResultsChanged();
            }
          } catch {
            // Best-effort background warm; ResultsByDayScreen also refreshes on focus.
          }
        })();
      }
    }
    const authCount = includeAuth ? (await ProctorAuthCache.list()).length : undefined;
    return {
      ok: true,
      message: live?.token
        ? 'Exam pack updated. Your proctor session is saved on this phone for offline use.'
        : includeAuth
          ? `Exam cache updated. ${authCount ?? 0} proctor account(s) cached.`
          : 'Exam schedules and questions updated on this device.',
      fromCache: false,
      authAccountsCached: authCount,
    };
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      return {
        ok: false,
        sessionExpired: true,
        message: PROCTOR_SESSION_EXPIRED_MESSAGE,
        fromCache: false,
      };
    }

    if (
      error instanceof Error &&
      error.message.includes('This schedule is not in the current academic year')
    ) {
      return {
        ok: false,
        message: error.message,
        fromCache: false,
      };
    }

    if (meta.ready && options?.allowCacheFallback !== false) {
      return {
        ok: true,
        message:
          error instanceof Error
            ? `Using last saved cache (${error.message})`
            : 'Using last saved cache (server unreachable).',
        fromCache: true,
      };
    }
    return {
      ok: false,
      message:
        error instanceof Error
          ? error.message
          : 'Could not download exam data. Check connection and try again.',
      fromCache: false,
    };
  }
}

export type ProctorPackUpdateAction =
  | { status: 'no_internet'; title: string; message: string }
  | { status: 'already_latest'; title: string; message: string }
  | { status: 'should_download'; reason?: string };

/**
 * Check if the proctor has internet access and whether their examination pack is already latest.
 */
export async function evaluateProctorPackUpdate(options?: {
  isConnected?: boolean | null;
  isInternetReachable?: boolean | null;
}): Promise<ProctorPackUpdateAction> {
  const isOnline = options?.isConnected !== false && options?.isInternetReachable !== false;
  if (!isOnline) {
    return {
      status: 'no_internet',
      title: 'No Internet Access',
      message: 'You are not connected to internet access. Please connect to the internet to update the examination pack.',
    };
  }

  const currentToday = await OfflineStore.isPackDownloadedToday();
  const hasPack = await OfflineStore.hasPack();

  if (hasPack && currentToday.downloadedToday) {
    const freshness = await OfflineExamRepository.checkPackUpdateStatus();
    if (!freshness.updateRequired) {
      return {
        status: 'already_latest',
        title: 'Exam Pack is Latest',
        message: 'Your Examination Pack is already up to date. You have the latest version of schedules, questions, and examinee assignments.',
      };
    }
    return {
      status: 'should_download',
      reason: freshness.reason ?? undefined,
    };
  }

  return {
    status: 'should_download',
    reason: !hasPack ? 'no_pack' : 'stale_date',
  };
}
