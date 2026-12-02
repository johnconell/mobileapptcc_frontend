import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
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

const BASE_RETRY_INTERVAL_MS = 2500;
const MAX_RETRY_INTERVAL_MS = 30_000;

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
  networkBanner: string | null;
  retryNow: () => void;
} {
  const [reconnecting, setReconnecting] = useState(false);
  const [networkBanner, setNetworkBanner] = useState<string | null>(null);
  const activeRef = useRef(enabled);
  const inFlightRef = useRef(false);
  const reconnectingRef = useRef(false);
  const retryAttemptRef = useRef(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastWifiRef = useRef<boolean | null>(null);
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

  const attemptRef = useRef<() => Promise<void>>(async () => undefined);
  const scheduleRetry = useCallback(() => {
    if (!activeRef.current || retryTimerRef.current) return;
    const delay = Math.min(
      BASE_RETRY_INTERVAL_MS * 2 ** retryAttemptRef.current,
      MAX_RETRY_INTERVAL_MS,
    );
    retryAttemptRef.current += 1;
    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null;
      void attemptRef.current();
    }, delay);
  }, []);

  const attemptRejoin = useCallback(async () => {
    if (!activeRef.current || inFlightRef.current) return;
    const releaseReconnectLock = PeerExamClient.acquireReconnectLock();
    if (!releaseReconnectLock) {
      scheduleRetry();
      return;
    }

    inFlightRef.current = true;
    setReconnectState(true);
    try {
      if (!(await PeerExamClient.isActive())) {
        setReconnectState(false);
        return;
      }
      const wifi = await getExamineeWifiState();
      if (!wifi.isWifi) {
        setNetworkBanner(EXAM_WIFI_RECONNECT_MESSAGE);
        scheduleRetry();
        return;
      }

      setNetworkBanner(null);
      const result = await LobbyRepository.rejoinPeerStudent();
      if (result.ok && result.pulse) {
        clearRetry();
        retryAttemptRef.current = 0;
        setReconnectState(false);
        await onReconnectedRef.current?.(result.pulse);
        return;
      }

      if (result.terminal === 'transferred') {
        clearRetry();
        setReconnectState(false);
        await onDeviceTransferredRef.current?.();
        return;
      }

      if (result.terminal === 'declined') {
        clearRetry();
        setReconnectState(false);
        await onAdmissionDeclinedRef.current?.();
        return;
      }

      if (result.terminal === 'ended') {
        clearRetry();
        setReconnectState(false);
        await onSessionEndedRef.current?.();
        return;
      }

      if (result.terminal === 'removed') {
        clearRetry();
        setReconnectState(false);
        await onRemovedRef.current?.();
        return;
      }

      if (isTerminal(result)) {
        clearRetry();
        setReconnectState(false);
        return;
      }

      // Discover only the saved exam on the local LAN, validating its pinned
      // identity and room before replacing a stale host address.
      await PeerExamClient.refreshHostOnLan();
      scheduleRetry();
    } catch {
      await PeerExamClient.refreshHostOnLan();
      scheduleRetry();
    } finally {
      inFlightRef.current = false;
      releaseReconnectLock();
    }
  }, [clearRetry, scheduleRetry, setReconnectState]);

  attemptRef.current = attemptRejoin;

  const retryNow = useCallback(() => {
    void attemptRejoin();
  }, [attemptRejoin]);

  useEffect(() => {
    activeRef.current = enabled;
    if (!enabled) {
      clearRetry();
      retryAttemptRef.current = 0;
      setReconnectState(false);
      setNetworkBanner(null);
      lastWifiRef.current = null;
      return;
    }

    let cancelled = false;
    const onNetworkState = (state: { type: string; isConnected: boolean | null }) => {
      if (cancelled) return;
      const isWifi = state.type === 'wifi' && state.isConnected === true;
      const wasWifi = lastWifiRef.current;
      lastWifiRef.current = isWifi;

      if (!isWifi) {
        setNetworkBanner(EXAM_WIFI_RECONNECT_MESSAGE);
        setReconnectState(true);
        scheduleRetry();
        return;
      }

      setNetworkBanner(null);
      if (wasWifi === false || reconnectingRef.current) {
        void attemptRejoin();
      }
    };

    const networkSubscription = NetInfo.addEventListener(onNetworkState);
    const appStateSubscription = AppState.addEventListener('change', (state) => {
      if (!cancelled && state === 'active') void attemptRejoin();
    });
    const peerUnsubscribe = PeerExamClient.subscribeConnection((event) => {
      if (cancelled) return;
      if (event === 'drop') {
        setNetworkBanner(EXAM_WIFI_RECONNECT_MESSAGE);
        setReconnectState(true);
        void attemptRejoin();
      } else {
        clearRetry();
        setReconnectState(false);
        setNetworkBanner(null);
      }
    });

    void NetInfo.fetch().then((state) => {
      if (!cancelled) onNetworkState(state);
    });

    return () => {
      cancelled = true;
      activeRef.current = false;
      clearRetry();
      networkSubscription();
      appStateSubscription.remove();
      peerUnsubscribe();
    };
  }, [attemptRejoin, clearRetry, enabled, scheduleRetry, setReconnectState]);

  return { reconnecting, networkBanner, retryNow };
}

