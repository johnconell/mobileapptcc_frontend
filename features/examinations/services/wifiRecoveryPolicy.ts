export const WIFI_RECOVERY_RETURN_LIMIT_MS = 60_000;
export const WIFI_RECOVERY_STARTED_AT_KEY = 'tcc.student.wifi_recovery_started_at';

export function wifiRecoveryExceededReturnLimit(startedAt: number, returnedAt: number): boolean {
  return Number.isFinite(startedAt) && returnedAt - startedAt > WIFI_RECOVERY_RETURN_LIMIT_MS;
}
