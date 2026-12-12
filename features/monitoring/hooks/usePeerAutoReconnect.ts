import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import NetInfo, { type NetInfoState } from '@react-native-community/netinfo';
import { PeerExamClient } from '@/features/examinations/services/peerExamClient';
import {
  type PeerRejoinResult,
  type StudentHeartbeat,
  LobbyRepository,
} from '@/features/lobby/repositories/LobbyRepository';
import {
  EXAM_WIFI_RECONNECT_MESSAGE,
  getExamineeWifiState,
} from '@/features/monitoring/services/examineeWifiBinding';
import {
  decidePeerRecoveryAction,
  isSamePeerNetworkSnapshot,
  normalizePeerWifiSsid,
  peerReconnectRetryDelay,
  shouldRecoverForNetworkChange,
  type PeerNetworkSnapshot,
  type PeerRecoveryTrigger,
} from '@/features/monitoring/services/peerAutoReconnectPolicy';
import { isExpectedBackground } from '@/features/examinations/services/expectedBackground';
import { releaseKioskForProctorLoss } from '@/features/examinations/services/examSessionRestrictions';

type UsePeerAutoReconnectOptions = {
  enabled: boolean;
  onReconnected?: (pulse: StudentHeartbeat) => void | Promise<void>;
  onDeviceTransferred?: () => void | Promise<void>;
  onAdmissionDeclined?: () => void | Promise<void>;
  onRemoved?: () => void | Promise<void>;
  onSessionEnded?: () => void | Promise<void>;
};

function isTerminal(result: PeerRejoinResult): boolean {
  return (
    result.terminal === 'removed' ||
    result.terminal === 'ended' ||
    result.terminal === 'transferred' ||
    result.terminal === 'declined'
  );
}

function networkSnapshot(state: NetInfoState): PeerNetworkSnapshot {
  const details = state.details as { ssid?: string | null; ipAddress?: string | null } | null;
  const ipAddress = String(details?.ipAddress ?? '').trim();
  return {
    type: state.type ?? null,
    isConnected: state.isConnected ?? null,
    ssid: normalizePeerWifiSsid(details?.ssid),
    ipAddress: ipAddress || null,
  };
}

/** Keeps a saved peer attempt alive across Wi-Fi/mobile-data route changes. */
export function usePeerAutoReconnect({
  enabled,
  onReconnected,
  onDeviceTransferred,
  onAdmissionDeclined,
  onRemoved,
  onSessionEnded,
}: UsePeerAutoReconnectOptions): {
  reconnecting: boolean;
  recoveryPending: boolean;
  networkBanner: string | null;
  showQrFallback: boolean;
  retryNow: () => void;
} {
  const [reconnecting, setReconnecting] = useState(false);
  const [recoveryPending, setRecoveryPending] = useState(false);
  const [networkBanner, setNetworkBanner] = useState<string | null>(null);
  const [showQrFallback, setShowQrFallback] = useState(false);
  const activeRef = useRef(enabled);
  const inFlightRef = useRef(false);
  const reconnectingRef = useRef(false);
  const recoveryPendingRef = useRef(false);
  const retryAttemptRef = useRef(0);
  const pendingImmediateRef = useRef(false);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastNetworkRef = useRef<PeerNetworkSnapshot | null>(null);
  const onReconnectedRef = useRef(onReconnected);
  onReconnectedRef.current = onReconnected;
  const onDeviceTransferredRef = useRef(onDeviceTransferred);
  onDeviceTransferredRef.current = onDeviceTransferred;
  const onAdmissionDeclinedRef = useRef(onAdmissionDeclined);
  onAdmissionDeclinedRef.current = onAdmissionDeclined;
  const onRemovedRef = useRef(onRemoved);
  onRemovedRef.current = onRemoved;
  const onSessionEndedRef = useRef(onSessionEnded);
  onSessionEndedRef.current = onSessionEnded;

  const clearRetry = useCallback(() => {
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const setReconnectState = useCallback((value: boolean) => {
    reconnectingRef.current = value;
    setReconnecting(value);
  }, []);

  const setRecoveryState = useCallback((value: boolean) => {
    recoveryPendingRef.current = value;
    setRecoveryPending(value);
  }, []);

  const attemptRef = useRef<() => Promise<void>>(async () => undefined);
  const scheduleRetry = useCallback(() => {
    if (!activeRef.current || retryTimerRef.current) return;
    setShowQrFallback(retryAttemptRef.current >= 2);
    const delay = peerReconnectRetryDelay(retryAttemptRef.current);
    retryAttemptRef.current += 1;
    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null;
      void attemptRef.current();
    }, delay);
  }, []);

  const attemptRejoin = useCallback(async () => {
    if (!activeRef.current || isExpectedBackground()) return;
    if (inFlightRef.current) {
      pendingImmediateRef.current = true;
      clearRetry();
      return;
    }

    const releaseReconnectLock = PeerExamClient.acquireReconnectLock();
    if (!releaseReconnectLock) {
      setRecoveryState(true);
      scheduleRetry();
      return;
    }

    inFlightRef.current = true;
    setRecoveryState(true);
    setReconnectState(true);
    try {
      if (!(await PeerExamClient.isActive())) {
        setRecoveryState(false);
        setNetworkBanner(null);
        return;
      }
      if (!activeRef.current) return;

      const wifi = await getExamineeWifiState();
      if (!activeRef.current) return;
      if (!wifi.isWifi) {
        setNetworkBanner(EXAM_WIFI_RECONNECT_MESSAGE);
        scheduleRetry();
        return;
      }

      setNetworkBanner('Connection lost. Connect to the proctor’s Wi-Fi.');
      // Discovery checks the saved address once, then scans the current /24.
      // Do this before token rejoin so a stale host cannot consume two long
      // request retries before the new interface is examined.
      const hostFound = await PeerExamClient.refreshHostOnLan();
      if (!activeRef.current) return;
      if (!hostFound) {
        setNetworkBanner('Still looking for the proctor... make sure you are on the same Wi-Fi.');
        scheduleRetry();
        return;
      }

      const result = await LobbyRepository.rejoinPeerStudent();
      if (!activeRef.current) return;
      if (result.ok && result.pulse) {
        clearRetry();
        retryAttemptRef.current = 0;
        setReconnectState(false);
        try {
          await onReconnectedRef.current?.(result.pulse);
        } catch (error) {
          console.warn('[PEER RECONNECT] Reconnect completion callback failed:', {
            errorName: error instanceof Error ? error.name : 'UnknownError',
          });
          setNetworkBanner('Still looking for the proctor... make sure you are on the same Wi-Fi.');
          scheduleRetry();
          return;
        }
        setRecoveryState(false);
        setNetworkBanner(null);
        return;
      }

      if (result.terminal === 'transferred') {
        clearRetry();
        setRecoveryState(false);
        setNetworkBanner(null);
        await onDeviceTransferredRef.current?.();
        return;
      }
      if (result.terminal === 'declined') {
        clearRetry();
        setRecoveryState(false);
        setNetworkBanner(null);
        await onAdmissionDeclinedRef.current?.();
        return;
      }
      if (result.terminal === 'ended') {
        clearRetry();
        setRecoveryState(false);
        setNetworkBanner(null);
        await onSessionEndedRef.current?.();
        return;
      }
      if (result.terminal === 'removed') {
        clearRetry();
        setRecoveryState(false);
        setNetworkBanner(null);
        await onRemovedRef.current?.();
        return;
      }
      if (isTerminal(result)) {
        clearRetry();
        setRecoveryState(false);
        setNetworkBanner(null);
        return;
      }

      setNetworkBanner('Still looking for the proctor... make sure you are on the same Wi-Fi.');
      scheduleRetry();
    } catch (error) {
      if (__DEV__) {
        console.warn('[PEER RECONNECT] Recovery attempt failed:', {
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
      }
      setNetworkBanner('Still looking for the proctor... make sure you are on the same Wi-Fi.');
      scheduleRetry();
    } finally {
      setReconnectState(false);
      inFlightRef.current = false;
      releaseReconnectLock();

      const runQueuedRecovery = pendingImmediateRef.current && recoveryPendingRef.current;
      pendingImmediateRef.current = false;
      if (runQueuedRecovery && activeRef.current) {
        clearRetry();
        setTimeout(() => void attemptRef.current(), 0);
      }
    }
  }, [clearRetry, scheduleRetry, setRecoveryState, setReconnectState]);

  attemptRef.current = attemptRejoin;

  const requestRecovery = useCallback(
    (trigger: PeerRecoveryTrigger) => {
      const action = decidePeerRecoveryAction({
        enabled: activeRef.current,
        inFlight: inFlightRef.current,
      });
      if (action === 'ignore') return;

      setRecoveryState(true);
      if (trigger !== 'retry') {
        setNetworkBanner('Connection lost. Connect to the proctor’s Wi-Fi.');
      }
      clearRetry();

      if (action === 'queue') {
        pendingImmediateRef.current = true;
        return;
      }

      void attemptRef.current();
    },
    [clearRetry, setRecoveryState],
  );

  const retryNow = useCallback(() => {
    retryAttemptRef.current = 0;
    setShowQrFallback(false);
    requestRecovery('retry');
  }, [requestRecovery]);

  useEffect(() => {
    activeRef.current = enabled;
    if (!enabled) {
      clearRetry();
      retryAttemptRef.current = 0;
      setShowQrFallback(false);
      pendingImmediateRef.current = false;
      lastNetworkRef.current = null;
      setReconnectState(false);
      setRecoveryState(false);
      setNetworkBanner(null);
      return;
    }

    let cancelled = false;
    let skipInitialNetworkEvent = true;
    const onNetworkState = (state: NetInfoState) => {
      if (cancelled) return;
      const next = networkSnapshot(state);
      const previous = lastNetworkRef.current;

      if (skipInitialNetworkEvent) {
        skipInitialNetworkEvent = false;
        lastNetworkRef.current = next;
        if (!previous || isSamePeerNetworkSnapshot(previous, next)) {
          if (next.type !== 'wifi' || next.isConnected !== true) {
            void releaseKioskForProctorLoss('network_offline');
            setRecoveryState(true);
            setNetworkBanner(EXAM_WIFI_RECONNECT_MESSAGE);
            scheduleRetry();
          }
          return;
        }
      }

      lastNetworkRef.current = next;
      if (next.type !== 'wifi' || next.isConnected !== true) {
        void releaseKioskForProctorLoss('network_offline');
        setRecoveryState(true);
        setNetworkBanner(EXAM_WIFI_RECONNECT_MESSAGE);
        scheduleRetry();
        return;
      }

      const networkChanged = shouldRecoverForNetworkChange(previous, next);
      if (networkChanged) {
        void releaseKioskForProctorLoss('network_changed');
      }
      if (
        networkChanged ||
        recoveryPendingRef.current ||
        reconnectingRef.current
      ) {
        retryAttemptRef.current = 0;
        setShowQrFallback(false);
        requestRecovery('network_change');
      }
    };

    const networkSubscription = NetInfo.addEventListener(onNetworkState);
    void NetInfo.fetch().then((state) => {
      if (!cancelled && !lastNetworkRef.current) {
        lastNetworkRef.current = networkSnapshot(state);
      }
    });

    const appStateSubscription = AppState.addEventListener('change', (state) => {
      if (cancelled) return;
      if (state === 'active') {
        if (recoveryPendingRef.current || reconnectingRef.current) {
          requestRecovery('foreground');
          return;
        }
        void PeerExamClient.isActive()
          .then(async (peerActive) => {
            if (cancelled || !peerActive) return;
            const reachable = await PeerExamClient.ping().catch(() => false);
            if (!cancelled && !reachable) {
              requestRecovery('foreground');
            }
          })
          .catch(() => undefined);
      }
    });
    const peerUnsubscribe = PeerExamClient.subscribeConnection((event) => {
      if (cancelled) return;
      if (event === 'drop') {
        void releaseKioskForProctorLoss('peer_transport_failure');
        setRecoveryState(true);
        setNetworkBanner('Connection lost. Connect to the proctor’s Wi-Fi.');
        requestRecovery('peer_drop');
      } else if (recoveryPendingRef.current && !inFlightRef.current) {
        requestRecovery('retry');
      }
    });

    return () => {
      cancelled = true;
      activeRef.current = false;
      clearRetry();
      networkSubscription();
      appStateSubscription.remove();
      peerUnsubscribe();
    };
  }, [
    clearRetry,
    enabled,
    requestRecovery,
    scheduleRetry,
    setReconnectState,
    setRecoveryState,
  ]);

  return { reconnecting, recoveryPending, networkBanner, showQrFallback, retryNow };
}
