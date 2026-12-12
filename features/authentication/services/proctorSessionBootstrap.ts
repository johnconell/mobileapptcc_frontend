import type { ProctorProfile } from '@/shared/types';
import type { NavigationState, PartialState } from '@react-navigation/native';

type StoredSessionExpiry = {
  exp?: unknown;
  expires_at?: unknown;
  expiresAt?: unknown;
};

/**
 * The API issues opaque Sanctum tokens with no configured expiration. If a
 * stored session does carry an expiry, honor it locally before restoring auth.
 */
export function isLocallyValidProctorSession(
  profile: (ProctorProfile & StoredSessionExpiry) | null | undefined,
  nowMs = Date.now(),
): profile is ProctorProfile & StoredSessionExpiry {
  if (!profile || !String(profile.id ?? '').trim() || !String(profile.token ?? '').trim()) {
    return false;
  }

  const expiryValue = profile.exp ?? profile.expires_at ?? profile.expiresAt;
  if (expiryValue == null || expiryValue === '') return true;

  let expiryMs: number;
  if (typeof expiryValue === 'number' || /^\d+(\.\d+)?$/.test(String(expiryValue))) {
    const numeric = Number(expiryValue);
    expiryMs = numeric < 100_000_000_000 ? numeric * 1000 : numeric;
  } else {
    expiryMs = Date.parse(String(expiryValue));
  }

  return Number.isFinite(expiryMs) && expiryMs > nowMs;
}

export type ProctorStartupDestination = {
  route: string;
  recoveryMessage?: string;
};

let startupDestination: ProctorStartupDestination | null = null;
let sessionRevision = 0;
let logoutInProgress = false;
let explicitlyLoggedOut = false;
let logoutFlight: Promise<unknown> | null = null;
let logoutUiFlight: Promise<void> | null = null;
let logoutSessionWasCleared = false;
const logoutSessionClearedCallbacks = new Set<() => void>();
let sessionExpiryFlight: Promise<void> | null = null;
let sessionExpiredMessage: string | null = null;

/** Return the active logout result to every caller until it settles. */
export function runSingleFlightProctorLogout<T>(
  operation: (onSessionCleared: () => void) => Promise<T>,
  onSessionCleared?: () => void,
): Promise<T> {
  if (logoutFlight) {
    if (onSessionCleared) {
      if (logoutSessionWasCleared) {
        try {
          onSessionCleared();
        } catch (error) {
          console.warn('[PROCTOR LOGOUT] Session-cleared callback failed:', error);
        }
      }
      else logoutSessionClearedCallbacks.add(onSessionCleared);
    }
    return logoutFlight as Promise<T>;
  }

  logoutSessionWasCleared = false;
  logoutSessionClearedCallbacks.clear();
  if (onSessionCleared) logoutSessionClearedCallbacks.add(onSessionCleared);
  const notifySessionCleared = () => {
    if (logoutSessionWasCleared) return;
    logoutSessionWasCleared = true;
    for (const callback of logoutSessionClearedCallbacks) {
      try {
        callback();
      } catch (error) {
        console.warn('[PROCTOR LOGOUT] Session-cleared callback failed:', error);
      }
    }
    logoutSessionClearedCallbacks.clear();
  };

  const flight = Promise.resolve().then(() => operation(notifySessionCleared));
  logoutFlight = flight;
  void flight.finally(() => {
    if (logoutFlight === flight) {
      logoutFlight = null;
      logoutSessionClearedCallbacks.clear();
    }
  }).catch(() => undefined);
  return flight;
}

/** Run logout once, navigate immediately after local auth clears, and always
 * leave the proctor screens if auth cleanup or teardown fails. */
export function runProctorLogoutFlow(
  logout: (onSessionCleared: () => void) => Promise<void>,
  isSessionCleared: () => boolean,
  navigateToLogin: () => void,
  showCleanupFailure: (error: unknown) => void,
): Promise<void> {
  if (logoutUiFlight) return logoutUiFlight;

  let navigationStarted = false;
  const navigateOnce = () => {
    if (navigationStarted) return;
    navigationStarted = true;
    navigateToLogin();
  };
  const flight = (async () => {
    let failure: unknown;
    try {
      await logout(() => {
        // Leave the proctor screens as soon as local credentials are cleared.
        // Service teardown may be slow or unavailable and must not hold navigation.
        navigateOnce();
      });
    } catch (error) {
      failure = error;
    } finally {
      navigateOnce();
    }

    if (failure) {
      console.error('[PROCTOR LOGOUT] logout operation failed:', failure);
      if (!isSessionCleared()) showCleanupFailure(failure);
    }
  })();
  logoutUiFlight = flight;
  void flight.finally(() => {
    if (logoutUiFlight === flight) logoutUiFlight = null;
  }).catch(() => undefined);
  return flight;
}

export type ProctorLogoutStep = {
  label: string;
  run: () => Promise<unknown> | unknown;
};

type RootNavigationLike = {
  resetRoot: (state: PartialState<NavigationState>) => void;
  getRootState?: () => NavigationState | undefined;
};

export function resetProctorNavigationToLogin(
  rootNavigation: RootNavigationLike | null,
  fallback: () => void,
): void {
  if (typeof __DEV__ !== 'undefined' && __DEV__) {
    console.info('[PROCTOR LOGOUT TRACE] navigation-reset-to-login:start');
  }
  try {
    if (!rootNavigation) {
      fallback();
      if (typeof __DEV__ !== 'undefined' && __DEV__) {
        console.info('[PROCTOR LOGOUT TRACE] navigation-reset-to-login:fallback-complete');
      }
      return;
    }
    const proctorLoginStack: PartialState<NavigationState> = {
      index: 1,
      routes: [
        { name: 'index', params: { stay: '1', from: 'logout' } },
        {
          name: '(proctor)',
          state: { index: 0, routes: [{ name: 'login' }] },
        },
      ],
    };
    const rootRouteName = rootNavigation.getRootState?.()?.routes?.[0]?.name;
    const nextState: PartialState<NavigationState> =
      rootRouteName === '__root'
        ? {
            index: 0,
            routes: [{ name: '__root', state: proctorLoginStack }],
          }
        : proctorLoginStack;

    rootNavigation.resetRoot(nextState);
    if (typeof __DEV__ !== 'undefined' && __DEV__) {
      console.info('[PROCTOR LOGOUT TRACE] navigation-reset-to-login:complete');
    }
  } catch (error) {
    console.error('[PROCTOR LOGOUT] root navigation reset failed:', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    fallback();
    if (typeof __DEV__ !== 'undefined' && __DEV__) {
      console.info('[PROCTOR LOGOUT TRACE] navigation-reset-to-login:fallback-complete');
    }
  }
}

export type ProctorLogoutPhases = {
  stopServices: readonly ProctorLogoutStep[];
  clearRoomState: readonly ProctorLogoutStep[];
  clearSession: readonly ProctorLogoutStep[];
};

/** Run logout phases in order; a failed cleanup step never skips later phases. */
export async function runProctorLogoutPhases(
  phases: ProctorLogoutPhases,
  onFailure: (phase: keyof ProctorLogoutPhases, label: string, error: unknown) => void,
): Promise<Array<{ phase: keyof ProctorLogoutPhases; label: string; error: unknown }>> {
  const failures: Array<{ phase: keyof ProctorLogoutPhases; label: string; error: unknown }> = [];
  const ordered: Array<[keyof ProctorLogoutPhases, readonly ProctorLogoutStep[]]> = [
    ['stopServices', phases.stopServices],
    ['clearRoomState', phases.clearRoomState],
    ['clearSession', phases.clearSession],
  ];

  for (const [phase, steps] of ordered) {
    for (const step of steps) {
      if (typeof __DEV__ !== 'undefined' && __DEV__) {
        console.info('[PROCTOR LOGOUT TRACE] step:start', phase, step.label);
      }
      try {
        await step.run();
        if (typeof __DEV__ !== 'undefined' && __DEV__) {
          console.info('[PROCTOR LOGOUT TRACE] step:complete', phase, step.label);
        }
      } catch (error) {
        failures.push({ phase, label: step.label, error });
        if (typeof __DEV__ !== 'undefined' && __DEV__) {
          console.info('[PROCTOR LOGOUT TRACE] step:failed', phase, step.label);
        }
        try {
          onFailure(phase, step.label, error);
        } catch {
          // Logging/reporting failures must not interrupt logout either.
        }
      }
    }
  }

  return failures;
}

export function setProctorStartupDestination(destination: ProctorStartupDestination | null) {
  startupDestination = destination;
}

export function getProctorStartupDestination(): ProctorStartupDestination | null {
  return startupDestination;
}

export function isExplicitPublicLandingRequest(params: {
  stay?: string;
  from?: string;
}): boolean {
  return params.stay === '1' || params.from === 'login' || params.from === 'logout';
}

export function getProctorSessionRevision(): number {
  return sessionRevision;
}

export function canRestoreProctorSession(revision: number): boolean {
  return revision === sessionRevision && !logoutInProgress && !explicitlyLoggedOut;
}

export function beginProctorLogout(): boolean {
  if (logoutInProgress || explicitlyLoggedOut) return false;
  sessionRevision += 1;
  logoutInProgress = true;
  explicitlyLoggedOut = true;
  startupDestination = null;
  return true;
}

export function completeProctorLogout(): void {
  logoutInProgress = false;
}

/** Run logout work with the auth restore guard released on every outcome. */
export async function releaseProctorLogoutFlagAfter<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } finally {
    completeProctorLogout();
  }
}

export function isProctorLogoutInProgress(): boolean {
  return logoutInProgress;
}

/** Bound a cleanup operation that may wait on storage, native APIs, or LAN work. */
export async function withProctorLogoutTimeout<T>(
  step: string,
  operation: () => Promise<T>,
  timeoutMs = 3000,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise<T>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`Logout cleanup timed out: ${step}`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

export function cancelProctorLogout(): void {
  sessionRevision += 1;
  logoutInProgress = false;
  explicitlyLoggedOut = false;
}

export function markProctorLoginSucceeded(): void {
  sessionRevision += 1;
  logoutInProgress = false;
  explicitlyLoggedOut = false;
  sessionExpiredMessage = null;
}

export function bumpProctorSessionRevision(): void {
  sessionRevision += 1;
  startupDestination = null;
}

export function setProctorSessionExpiredMessage(message: string | null): void {
  sessionExpiredMessage = message;
}

export function consumeProctorSessionExpiredMessage(): string | null {
  const message = sessionExpiredMessage;
  sessionExpiredMessage = null;
  return message;
}

export function runSingleFlightProctorSessionExpiry(
  operation: () => Promise<void>,
): Promise<void> {
  if (sessionExpiryFlight) return sessionExpiryFlight;
  const flight = Promise.resolve().then(operation);
  sessionExpiryFlight = flight;
  void flight.finally(() => {
    if (sessionExpiryFlight === flight) {
      sessionExpiryFlight = null;
    }
  }).catch(() => undefined);
  return flight;
}
