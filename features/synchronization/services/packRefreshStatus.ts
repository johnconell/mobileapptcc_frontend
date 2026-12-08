export type PackRefreshStatus = {
  checked: boolean;
  updateRequired: boolean;
  message: string;
  rescheduledSince: number;
  rescheduledToday: number;
  questionsChangedSince: number;
  questionsChangedToday: number;
  reason: 'reschedule' | 'questions' | 'fingerprint' | 'stale_day' | null;
};

export type PackNoticeState = Omit<PackRefreshStatus, 'checked'>;

export function resolvePackNoticeAfterRefresh(
  current: PackNoticeState,
  downloadedToday: boolean,
  status: PackRefreshStatus,
): PackNoticeState {
  if (!downloadedToday) {
    return {
      ...current,
      updateRequired: true,
      message: "Download today's latest examination pack before opening a room.",
      reason: 'stale_day',
    };
  }

  if (!status.checked) return current;

  return {
    updateRequired: status.updateRequired,
    message: status.message,
    rescheduledSince: status.rescheduledSince,
    rescheduledToday: status.rescheduledToday,
    questionsChangedSince: status.questionsChangedSince,
    questionsChangedToday: status.questionsChangedToday,
    reason: status.reason,
  };
}
