import { appStorage } from '@/shared/services/storage';

/**
 * Official three-strike rule: only manual unpinning during an active
 * examination counts as a violation, and the third unpinning automatically
 * submits the examination. The limit is fixed and is not configurable.
 */
export const DEFAULT_MAX_VIOLATIONS = 3;
export const OFFICIAL_MAX_VIOLATIONS = DEFAULT_MAX_VIOLATIONS;
export const MIN_MAX_VIOLATIONS = 1;
export const MAX_MAX_VIOLATIONS = 20;

const MAX_VIOLATIONS_STORAGE_KEY = 'tcc.exam.max_violations';

/**
 * Normalize a violation limit from admin settings, exam pack, or session
 * snapshot. Defaults to 3 only when unset/invalid and clamps to 1..20.
 */
export function clampViolationLimit(value?: unknown): number {
  if (value === null || value === undefined) return DEFAULT_MAX_VIOLATIONS;
  if (typeof value === 'string' && value.trim() === '') return DEFAULT_MAX_VIOLATIONS;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_MAX_VIOLATIONS;
  return Math.min(MAX_MAX_VIOLATIONS, Math.max(MIN_MAX_VIOLATIONS, Math.floor(parsed)));
}

export function shouldAutoSubmitForViolation(count: number, limit?: unknown): boolean {
  return Number.isFinite(count) && count >= clampViolationLimit(limit);
}

/** Preserve an already-open room's limit when the proctor refreshes its pack. */
export function resolveRoomViolationLimit(packLimit?: unknown, sessionLimit?: unknown): number {
  return sessionLimit === undefined || sessionLimit === null
    ? clampViolationLimit(packLimit)
    : clampViolationLimit(sessionLimit);
}

export function formatViolationCounter(count: number, limit?: unknown): string {
  return `Violation ${count} of ${clampViolationLimit(limit)}`;
}

/** Persist a limit copied from a downloaded package/session snapshot. */
export async function persistViolationLimit(value?: unknown): Promise<void> {
  await appStorage.setItem(MAX_VIOLATIONS_STORAGE_KEY, String(clampViolationLimit(value)));
}

export async function resolveViolationLimit(): Promise<number> {
  try {
    const raw = await appStorage.getItem(MAX_VIOLATIONS_STORAGE_KEY);
    if (raw != null && raw.trim() !== '') {
      return clampViolationLimit(raw);
    }
  } catch {
    // Fall back to default when storage is unavailable.
  }
  return DEFAULT_MAX_VIOLATIONS;
}
