import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { isWifiConnected } from '@/features/monitoring/services/campusWifiGate';
import * as Network from 'expo-network';
import { PeerExamClient } from '@/features/examinations/services/peerExamClient';
import { shouldOfferReconnectExit } from '@/features/monitoring/services/reconnectExitPolicy';

export type WifiDisconnectReason =
  | 'wifi_lost'               // Wi-Fi turned off or disconnected entirely
  | 'wrong_network'           // Student connected to a different Wi-Fi network
  | 'proctor_network_change'; // Student on correct Wi-Fi but proctor changed IP

/**
 * Grace period before PIN escalation (2 minutes). The exam is never submitted
 * solely because its network connection was interrupted.
 */
const GRACE_PERIOD_SECONDS = 120;

type WifiGateOptions = {
  enabled: boolean;
  onDisconnect?: (reason: WifiDisconnectReason) => void;
  /** Configurable grace period in seconds (configured by admin). Defaults to 120s. */
  gracePeriodSeconds?: number;
};

/**
 * Campus anti-cheat: exam requires any Wi‑Fi connection on the correct network.
 * Turning Wi‑Fi off (or leaving Wi‑Fi) locks the exam until reconnect succeeds.
 * Connecting to the WRONG Wi-Fi is also detected and reported separately.
 * Includes a configurable grace period before a reconnect PIN is required
 * for Wi-Fi loss or a wrong-network change.
 *
 * When Wi-Fi is up but the proctor peer is unreachable and the SSID matches,
 * the saved exam identity can be rediscovered on the local LAN. Proctor-side
 * network changes do not count as examinee violations.
 *
 * Three disconnect reasons:
 *   'wifi_lost'             — Wi-Fi turned off or dropped entirely
 *   'wrong_network'         — Student connected to a different Wi-Fi SSID
 *   'proctor_network_change'— Student on correct Wi-Fi, proctor changed IP
 */
export function useWifiExamGate({
  enabled,
  onDisconnect,
  gracePeriodSeconds,
}: WifiGateOptions) {
  const [wifiLocked, setWifiLocked] = useState(false);
  const [requiresPin, setRequiresPin] = useState(false);
  const [wifiConnected, setWifiConnected] = useState(true);
  const [disconnectReason, setDisconnectReason] = useState<WifiDisconnectReason | null>(null);
  const [graceSecondsRemaining, setGraceSecondsRemaining] = useState<number | null>(null);
  const [reconnectFailed, setReconnectFailed] = useState(false);
  const wasConnected = useRef(true);
  const disconnectStartTime = useRef<number | null>(null);
  const tickRef = useRef<() => void>(() => {});

  const effectiveGraceSeconds =
    typeof gracePeriodSeconds === 'number' && gracePeriodSeconds > 0
      ? gracePeriodSeconds
      : GRACE_PERIOD_SECONDS;

  const onDisconnectRef = useRef(onDisconnect);
  onDisconnectRef.current = onDisconnect;

  const checkWifi = useCallback(async (): Promise<boolean> => {
    const ok = await isWifiConnected();
    setWifiConnected(ok);
    return ok;
  }, []);

  const unlockAfterReconnect = useCallback(async (isPinVerified = false) => {
    const ok = await checkWifi();
    if (!ok) {
      setWifiLocked(true);
      return false;
    }

    if (await PeerExamClient.isActive()) {
      let reachable = await PeerExamClient.ping();
      if (!reachable) {
        await PeerExamClient.refreshHostOnLan();
        reachable = await PeerExamClient.ping();
      }
      if (!reachable) {
        setWifiLocked(true);
        setDisconnectReason('proctor_network_change');
        return false;
      }
    }

    if (!requiresPin || isPinVerified) {
      if (isPinVerified) {
        setRequiresPin(false);
      }
      setWifiLocked(false);
      setDisconnectReason(null);
      setGraceSecondsRemaining(null);
      setReconnectFailed(false);
      wasConnected.current = true;
      disconnectStartTime.current = null;
      return true;
    }

    return false;
  }, [checkWifi, requiresPin]);

  useEffect(() => {
    if (!enabled) {
      setWifiLocked(false);
      setRequiresPin(false);
      setDisconnectReason(null);
      setGraceSecondsRemaining(null);
      setReconnectFailed(false);
      wasConnected.current = true;
      disconnectStartTime.current = null;
      return;
    }

    let cancelled = false;

    const tick = async () => {
      const netState = await Network.getNetworkStateAsync();
      const isWifi = netState.type === Network.NetworkStateType.WIFI;

      const isPeer = await PeerExamClient.isActive();
      let serverReachable = true;
      let reason: WifiDisconnectReason = 'wifi_lost';

      if (!isWifi) {
        // Wi-Fi is completely off (cellular or no connection).
        serverReachable = false;
        reason = 'wifi_lost';
      } else if (isPeer) {
        // Student is on SOME Wi-Fi. First check whether it is the CORRECT network
        // by comparing SSIDs. On Android 10+ SSID may be empty without fine-location
        // permission — in that case fall through to a ping-based check only.
        const peerTarget = await PeerExamClient.getTarget();
        const currentSsid = ((netState as Record<string, unknown>).ssid as string | undefined) ?? '';
        const expectedSsid = peerTarget?.wifiSsid ?? '';

        const cleanCurrent = currentSsid.replace(/^"|"$/g, '').trim();
        const cleanExpected = expectedSsid.replace(/^"|"$/g, '').trim();

        const ssidsKnown =
          cleanCurrent.length > 0 &&
          cleanExpected.length > 0 &&
          cleanCurrent.toLowerCase() !== '<unknown ssid>';

        if (ssidsKnown && cleanCurrent.toLowerCase() !== cleanExpected.toLowerCase()) {
          // Student switched to a different Wi-Fi network.
          serverReachable = false;
          reason = 'wrong_network';
        } else {
          // SSIDs match (or we can't read them) — check if the proctor is reachable.
          serverReachable = await PeerExamClient.ping();
          if (!serverReachable) {
            // Reconnect through the single LAN-only student reconnect loop.
            reason = 'proctor_network_change';
          }
        }
      }

      if (cancelled) return;

      const connectionOk = isWifi && serverReachable;

      if (!connectionOk) {
        setWifiLocked(true);
        setDisconnectReason(reason);
        if (!disconnectStartTime.current) {
          disconnectStartTime.current = Date.now();
        }

        const elapsed = (Date.now() - disconnectStartTime.current) / 1000;
        const remaining = Math.max(0, Math.ceil(effectiveGraceSeconds - elapsed));
        setGraceSecondsRemaining(remaining);
        setReconnectFailed(shouldOfferReconnectExit(elapsed * 1000));

        // Only wifi_lost and wrong_network escalate to PIN — proctor change does not.
        const escalatesPin = reason === 'wifi_lost' || reason === 'wrong_network';
        if (escalatesPin && elapsed > effectiveGraceSeconds) {
          setRequiresPin(true);
        }

        if (wasConnected.current) {
          wasConnected.current = false;
          onDisconnectRef.current?.(reason);
        }
      } else {
        if (!requiresPin) {
          setWifiLocked(false);
          setDisconnectReason(null);
          setGraceSecondsRemaining(null);
          setReconnectFailed(false);
          wasConnected.current = true;
          disconnectStartTime.current = null;
        }
      }
    };

    tickRef.current = () => void tick();
    void tick();
    const id = setInterval(tick, 3000);
    const appStateSubscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') tickRef.current();
    });

    return () => {
      cancelled = true;
      clearInterval(id);
      appStateSubscription.remove();
    };
  }, [enabled, requiresPin, effectiveGraceSeconds]);

  return {
    wifiLocked,
    requiresPin,
    wifiConnected,
    disconnectReason,
    graceSecondsRemaining,
    reconnectFailed,
    unlockAfterReconnect,
    setWifiLocked,
    setRequiresPin,
  };
}
