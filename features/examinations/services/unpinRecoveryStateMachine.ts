import { appStorage } from '@/shared/services/storage';
import { clampViolationLimit } from '@/shared/utils/violationLimit';

export const UNPIN_RECOVERY_STORAGE_KEY = 'tcc.student.unpin_recovery_state';
export const UNPIN_RECONNECT_TIMEOUT_MS = 12_000;

export type UnpinRecoveryPhase =
  | 'EXAM'
  | 'WARNING'
  | 'VIOLATION'
  | 'RECONNECTING'
  | 'APP_PIN';

export type UnpinRecoveryState = {
  phase: UnpinRecoveryPhase;
  violationRecorded: boolean;
  violationCount: number;
  maxViolations: number;
  reconnectError: string | null;
  pinError: string | null;
  /**
   * Stable ID of the unpinning event being handled. It is used as the
   * incident ID so the same unpin can never be counted twice (including
   * after an app restart or a delivery retry).
   */
  unpinEventId?: string | null;
};

export type PersistedUnpinRecovery = {
  sessionId: string | null;
  phase: UnpinRecoveryPhase;
  violationRecorded: boolean;
  violationCount: number;
  maxViolations: number;
  unpinEventId?: string | null;
  updatedAt: number;
};

export type UnpinRecoveryEvent =
  | { type: 'UNPIN_DETECTED' }
  | { type: 'UNPIN_EVENT_STARTED'; eventId: string }
  | { type: 'APP_BACKGROUNDED' }
  | { type: 'VIOLATION_RECORDED'; violationCount: number; maxViolations: number }
  | { type: 'TAP_RETURN' }
  | { type: 'RECONNECT_FAILED'; error: string }
  | { type: 'RECONNECT_RETRY' }
  | { type: 'RECONNECT_SUCCEEDED' }
  | { type: 'PIN_FAILED'; error: string }
  | { type: 'PIN_CONFIRMED' }
  | { type: 'RESET' };

export function createInitialUnpinRecoveryState(
  violationCount = 0,
  maxViolations = 3,
): UnpinRecoveryState {
  return {
    phase: 'EXAM',
    violationRecorded: false,
    violationCount,
    maxViolations,
    reconnectError: null,
    pinError: null,
    unpinEventId: null,
  };
}

/**
 * Single state machine for the student unpin / leave -> return -> reconnect -> App PIN flow:
 * EXAM -> WARNING -> VIOLATION -> RECONNECTING -> APP_PIN -> EXAM
 */
export function reduceUnpinRecovery(
  state: UnpinRecoveryState,
  event: UnpinRecoveryEvent,
): UnpinRecoveryState {
  switch (event.type) {
    case 'UNPIN_DETECTED': {
      if (state.phase !== 'EXAM') return state;
      return {
        ...state,
        phase: 'WARNING',
        violationRecorded: false,
        reconnectError: null,
        pinError: null,
      };
    }

    case 'UNPIN_EVENT_STARTED': {
      // Only a fresh unpin from the exam starts a new event; while the
      // recovery flow is already open the existing event is kept.
      if (state.phase !== 'EXAM' && state.unpinEventId) return state;
      return {
        ...state,
        phase: 'VIOLATION',
        violationRecorded: false,
        unpinEventId: event.eventId,
        reconnectError: null,
        pinError: null,
      };
    }

    case 'APP_BACKGROUNDED': {
      if (state.phase === 'WARNING' || state.phase === 'EXAM') {
        return {
          ...state,
          phase: 'VIOLATION',
          reconnectError: null,
          pinError: null,
        };
      }
      return state;
    }

    case 'VIOLATION_RECORDED': {
      return {
        ...state,
        phase: 'VIOLATION',
        violationRecorded: true,
        violationCount: event.violationCount,
        maxViolations: event.maxViolations,
      };
    }

    case 'TAP_RETURN': {
      if (state.phase !== 'WARNING' && state.phase !== 'VIOLATION') return state;
      return {
        ...state,
        phase: 'RECONNECTING',
        reconnectError: null,
        pinError: null,
      };
    }

    case 'RECONNECT_FAILED': {
      if (state.phase !== 'RECONNECTING') return state;
      return {
        ...state,
        reconnectError: event.error,
      };
    }

    case 'RECONNECT_RETRY': {
      if (state.phase !== 'RECONNECTING') return state;
      return {
        ...state,
        reconnectError: null,
      };
    }

    case 'RECONNECT_SUCCEEDED': {
      if (state.phase !== 'RECONNECTING') return state;
      return {
        ...state,
        phase: 'APP_PIN',
        reconnectError: null,
        pinError: null,
      };
    }

    case 'PIN_FAILED': {
      if (state.phase !== 'APP_PIN') return state;
      return {
        ...state,
        pinError: event.error,
      };
    }

    case 'PIN_CONFIRMED': {
      if (state.phase !== 'APP_PIN') return state;
      return {
        ...state,
        phase: 'EXAM',
        violationRecorded: false,
        unpinEventId: null,
        reconnectError: null,
        pinError: null,
      };
    }

    case 'RESET': {
      return createInitialUnpinRecoveryState(state.violationCount, state.maxViolations);
    }
  }
}

/**
 * Normalizes a persisted phase on app reopen so the student never skips
 * straight back into the exam or gets stuck on a spinner.
 */
export function normalizeRestoredPhase(phase: UnpinRecoveryPhase): UnpinRecoveryPhase {
  if (phase === 'APP_PIN') return 'APP_PIN';
  if (phase === 'WARNING' || phase === 'VIOLATION' || phase === 'RECONNECTING') {
    return 'VIOLATION';
  }
  return 'EXAM';
}

export function canBypassRecoveryPhase(phase: UnpinRecoveryPhase): boolean {
  return phase === 'EXAM';
}

export async function saveUnpinRecoveryState(
  sessionId: string | null,
  state: UnpinRecoveryState,
): Promise<void> {
  if (state.phase === 'EXAM') {
    await appStorage.deleteItem(UNPIN_RECOVERY_STORAGE_KEY).catch(() => undefined);
    return;
  }
  const payload: PersistedUnpinRecovery = {
    sessionId,
    phase: state.phase,
    violationRecorded: state.violationRecorded,
    violationCount: state.violationCount,
    maxViolations: state.maxViolations,
    unpinEventId: state.unpinEventId ?? null,
    updatedAt: Date.now(),
  };
  await appStorage.setItem(UNPIN_RECOVERY_STORAGE_KEY, JSON.stringify(payload)).catch(() => undefined);
}

export async function loadUnpinRecoveryState(
  sessionId: string | null,
): Promise<UnpinRecoveryState | null> {
  const raw = await appStorage.getItem(UNPIN_RECOVERY_STORAGE_KEY).catch(() => null);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedUnpinRecovery>;
    if (!parsed || typeof parsed.phase !== 'string') return null;
    if (sessionId && parsed.sessionId && parsed.sessionId !== sessionId) return null;
    const restoredPhase = normalizeRestoredPhase(parsed.phase as UnpinRecoveryPhase);
    if (restoredPhase === 'EXAM') return null;
    return {
      phase: restoredPhase,
      violationRecorded: Boolean(parsed.violationRecorded),
      violationCount: typeof parsed.violationCount === 'number' ? parsed.violationCount : 0,
      maxViolations: clampViolationLimit(parsed.maxViolations),
      reconnectError: null,
      pinError: null,
      unpinEventId: typeof parsed.unpinEventId === 'string' ? parsed.unpinEventId : null,
    };
  } catch {
    return null;
  }
}

export async function clearUnpinRecoveryState(): Promise<void> {
  await appStorage.deleteItem(UNPIN_RECOVERY_STORAGE_KEY).catch(() => undefined);
}
