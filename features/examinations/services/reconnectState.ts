export type ReconnectVariant = 'proctor' | 'connection' | null;
export type ReconnectState = 'lost' | 'restored' | 'error' | 'max-offline' | null;

/**
 * Number of consecutive heartbeat/API failures to our own server before we
 * treat the device as "connection lost" (no usable path to the server) rather
 * than "proctor disconnected" (server reachable, proctor not).
 */
const CONNECTION_LOST_FAILURE_THRESHOLD = 3;

export interface ComputeReconnectStateInput {
  /** wifiLocked || reconnecting || kioskRecoveryPending */
  connectionInterrupted: boolean;
  /** 'wifi_lost' | 'wrong_network' | 'proctor_network_change' | null */
  disconnectReason: 'wifi_lost' | 'wrong_network' | 'proctor_network_change' | null;
  /** Proctor disconnect confirmed by the gate probe */
  proctorDisconnectConfirmed: boolean;
  /** Unlock/reconnect succeeded and restored state is showing */
  proctorConnectedState: boolean;
  /** PIN verified after reconnect */
  pinVerifiedAfterReconnect: boolean;
  /** Reconnect success flag (transient, cleared after ~3s) */
  reconnectSuccess: boolean;
  /** PIN required due to grace expiry */
  requiresPin: boolean;
  /** Automatic retry exhausted / manual retry failed */
  reconnectFailed: boolean;
  /** Manual reconnect failed */
  manualReconnectFailed: boolean;
  /** NetInfo isConnected (null = unknown) */
  isOnline: boolean | null;
  /** Consecutive failed heartbeat/API requests to our server */
  consecutiveHeartbeatFailures: number;
  /** Fatal error (expired attempt, session ended, invalid session) */
  error: string | null;
  /** Max offline policy exceeded */
  maxOfflineExceeded: boolean;
  /** Exam room ended by proctor */
  roomEnded: boolean;
  /** Exam is leaving/navigating away */
  isLeavingExam: boolean;
}

export function computeReconnectState(
  input: ComputeReconnectStateInput
): { variant: ReconnectVariant; state: ReconnectState } {
  // Not interrupted and not restoring → no overlay (normal exam)
  if (
    !input.connectionInterrupted &&
    !input.proctorConnectedState &&
    !input.reconnectSuccess &&
    !input.error &&
    !input.maxOfflineExceeded
  ) {
    return { variant: null, state: null };
  }

  // Room ended / session ended → handled by exit flow, not this overlay
  if (input.roomEnded || input.isLeavingExam) {
    return { variant: null, state: null };
  }

  // Fatal error state
  if (input.error) {
    return { variant: null, state: 'error' };
  }

  // Max offline policy exceeded
  if (input.maxOfflineExceeded) {
    return { variant: null, state: 'max-offline' };
  }

  // Keep the restored prompt visible until the student confirms re-pinning.
  // The transient reconnectSuccess flag can expire before they tap the button.
  if (input.reconnectSuccess || input.proctorConnectedState) {
    return { variant: input.proctorConnectedState ? 'proctor' : null, state: 'restored' };
  }

  // Lost state — determine variant by priority
  if (input.connectionInterrupted) {
    // Connection lost: no internet at all, or N consecutive failures to our own server
    // Confirm with lightweight checks so a single failed request does not trigger it
    const connectionLost =
      input.isOnline === false || input.consecutiveHeartbeatFailures >= CONNECTION_LOST_FAILURE_THRESHOLD;

    if (connectionLost) {
      return { variant: 'connection', state: 'lost' };
    }

    // Proctor disconnected: server reachable, proctor/session not
    return { variant: 'proctor', state: 'lost' };
  }

  return { variant: null, state: null };
}

/**
 * Returns true when the overlay should be shown based on the computed state.
 */
export function isReconnectingVisible(state: ReconnectState | null): boolean {
  return state !== null && state !== 'restored';
}

/**
 * Returns true when the restored countdown/auto-return screen should be shown.
 */
export function isRestoredVisible(state: ReconnectState | null): boolean {
  return state === 'restored';
}
