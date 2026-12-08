import type { ProctorProfile } from '@/shared/types';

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

/** Run the UI logout flow once, navigate as soon as auth is cleared, and
 * report cleanup failures only after the signed-out route is active. */
export function runProctorLogoutFlow(
  logout: (onSessionCleared: () => void) => Promise<void>,
  isSessionCleared: () => boolean,
  navigateToPublicLanding: () => void,
  showCleanupFailure: (error: unknown) => void,
): Promise<void> {
  if (logoutUiFlight) return logoutUiFlight;

  let navigationStarted = false;
  const navigateOnce = () => {
    if (navigationStarted) return;
    navigationStarted = true;
    navigateToPublicLanding();
  };
  const flight = (async () => {
    let failure: unknown;
    try {
      await logout(navigateOnce);
    } catch (error) {
      failure = error;
    } finally {
      if (isSessionCleared()) navigateOnce();
    }

    if (failure !== undefined) {
      if (isSessionCleared()) {
        showCleanupFailure(failure);
      } else {
        throw failure;
      }
    }
  })();
  logoutUiFlight = flight;
  void flight.finally(() => {
    if (logoutUiFlight === flight) logoutUiFlight = null;
  }).catch(() => undefined);
  return flight;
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
}
