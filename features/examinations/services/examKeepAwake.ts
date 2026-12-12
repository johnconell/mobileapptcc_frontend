export const EXAM_KEEP_AWAKE_TAG = 'tcc-exam-flow-root';

export interface KeepAwakeAdapter {
  activate: (tag: string) => Promise<void> | void;
  deactivate: (tag: string) => Promise<void> | void;
}

let cachedDefaultAdapter: KeepAwakeAdapter | null | undefined;
let testAdapter: KeepAwakeAdapter | null = null;
let keepAwakeActive = false;

function getAdapter(): KeepAwakeAdapter | null {
  if (testAdapter) return testAdapter;
  if (cachedDefaultAdapter !== undefined) return cachedDefaultAdapter;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('expo-keep-awake') as {
      activateKeepAwakeAsync?: (tag?: string) => Promise<void>;
      deactivateKeepAwake?: (tag?: string) => Promise<void> | void;
    };
    if (typeof mod?.activateKeepAwakeAsync === 'function' && typeof mod?.deactivateKeepAwake === 'function') {
      cachedDefaultAdapter = {
        activate: (tag) => mod.activateKeepAwakeAsync!(tag),
        deactivate: (tag) => mod.deactivateKeepAwake!(tag),
      };
      return cachedDefaultAdapter;
    }
  } catch {
    // Unsupported environment (e.g., Node tests, Expo Go/web without native module)
  }
  cachedDefaultAdapter = null;
  return null;
}

/**
 * Single route predicate for ExamFlowKeepAwake.
 * Active for:
 * - Student lobby (including 10s start countdown overlay), active exam, and submitting
 * - Student Try Examination / practice routes
 * - Proctor lobby monitoring
 *
 * Explicitly OFF for completed, landing, scan, login, etc. so the device sleeps normally once finished.
 */
export function shouldKeepAwakeForSegments(segments: readonly string[]): boolean {
  const group = segments[0];
  const screen = segments[1];
  const isStudentActiveExam =
    group === '(student)' && ['lobby', 'exam', 'submitting'].includes(String(screen));
  const isPractice = group === 'practice';
  const isProctorLobby = group === '(proctor)' && screen === 'lobby';
  return isStudentActiveExam || isPractice || isProctorLobby;
}

export const ExamKeepAwakeService = {
  isActive(): boolean {
    return keepAwakeActive;
  },

  async activate(options?: { force?: boolean }): Promise<boolean> {
    const force = options?.force === true;
    if (keepAwakeActive && !force) {
      return true;
    }
    const wasActive = keepAwakeActive;
    keepAwakeActive = true;
    const adapter = getAdapter();
    if (!adapter) return false;
    try {
      if (force && wasActive) {
        // expo-keep-awake on Android only adds FLAG_KEEP_SCREEN_ON when its tag
        // set is empty, so re-activating an existing tag is a native no-op.
        // Cycle the tag so the flag is re-applied to the current window after
        // screen-off/resume or activity recreation. UI-thread ordering keeps the
        // final state "on".
        await Promise.resolve(adapter.deactivate(EXAM_KEEP_AWAKE_TAG)).catch(() => undefined);
        if (!keepAwakeActive) return false;
      }
      await adapter.activate(EXAM_KEEP_AWAKE_TAG);
      if (!keepAwakeActive) {
        // Released while activation was in flight.
        await Promise.resolve(adapter.deactivate(EXAM_KEEP_AWAKE_TAG)).catch(() => undefined);
        return false;
      }
      return true;
    } catch (error) {
      console.warn('[KEEP-AWAKE] Failed to activate exam keep-awake lock.', error);
      return false;
    }
  },

  async reactivateIfActive(): Promise<boolean> {
    if (!keepAwakeActive) return false;
    return this.activate({ force: true });
  },

  async release(): Promise<void> {
    const wasActive = keepAwakeActive;
    keepAwakeActive = false;
    if (!wasActive) return;
    const adapter = getAdapter();
    if (!adapter) return;
    try {
      await adapter.deactivate(EXAM_KEEP_AWAKE_TAG);
    } catch (error) {
      console.warn('[KEEP-AWAKE] Failed to release exam keep-awake lock.', error);
    }
  },

  __setAdapterForTest(adapter: KeepAwakeAdapter | null): void {
    testAdapter = adapter;
    keepAwakeActive = false;
  },
};
