import { appStorage } from '@/shared/services/storage';

export const DEFAULT_MAX_VIOLATIONS = 3;
export const MIN_MAX_VIOLATIONS = 1;
export const MAX_MAX_VIOLATIONS = 10;

const MAX_VIOLATIONS_STORAGE_KEY = 'tcc.exam.max_violations';

/** Normalize the value frozen into the downloaded exam package/session. */
export function clampViolationLimit(value?: unknown): number {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    return DEFAULT_MAX_VIOLATIONS;
  }

  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < MIN_MAX_VIOLATIONS) return DEFAULT_MAX_VIOLATIONS;
  return Math.min(MAX_MAX_VIOLATIONS, parsed);
}

export function shouldAutoSubmitForViolation(count: number, limit: unknown): boolean {
  return count >= clampViolationLimit(limit);
}

/** Preserve an already-open room's limit when the proctor refreshes its pack. */
export function resolveRoomViolationLimit(packLimit?: unknown, sessionLimit?: unknown): number {
  return sessionLimit === undefined || sessionLimit === null
    ? clampViolationLimit(packLimit)
    : clampViolationLimit(sessionLimit);
}

export function formatViolationCounter(count: number, limit: unknown): string {
  return `Violation ${count} of ${clampViolationLimit(limit)}`;
}

/** Persist only a value copied from a downloaded package/session snapshot. */
export async function persistViolationLimit(value?: unknown): Promise<void> {
  await appStorage.setItem(MAX_VIOLATIONS_STORAGE_KEY, String(clampViolationLimit(value)));
}

export async function resolveViolationLimit(): Promise<number> {
  const persisted = await appStorage.getItem(MAX_VIOLATIONS_STORAGE_KEY);
  if (persisted !== null) return clampViolationLimit(persisted);

  try {
    const { ExamPreloader } = await import('@/features/examinations/services/examPreloader');
    const settings = await ExamPreloader.getCachedSettings();
    if (settings?.max_violations !== undefined) {
      return clampViolationLimit(settings.max_violations);
    }
  } catch {
    // Old packs without examination settings use the default below.
  }

  return DEFAULT_MAX_VIOLATIONS;
}
