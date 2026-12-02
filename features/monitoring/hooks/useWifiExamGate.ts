import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { isWifiConnected } from '@/features/monitoring/services/campusWifiGate';
import * as Network from 'expo-network';
import { PeerExamClient } from '@/features/examinations/services/peerExamClient';
import { shouldOfferReconnectExit } from '@/features/monitoring/services/reconnectExitPolicy';
import { observeProctorDisconnectProbe } from '@/features/monitoring/services/proctorDisconnectRecovery';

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
  const [proctorDisconnectConfirmed, setProctorDisconnectConfirmed] = useState(false);
  const [wifiNetworkName, setWifiNetworkName] = useState<string | null>(null);
  const wasConnected = useRef(true);
  const disconnectStartTime = useRef<number | null>(null);
  const tickRef = useRef<() => void>(() => {});
  const proctorDisconnectFailures = useRef(0);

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
      setProctorDisconnectConfirmed(false);
      wasConnected.current = true;
      disconnectStartTime.current = null;
      proctorDisconnectFailures.current = 0;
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
      setProctorDisconnectConfirmed(false);
      setWifiNetworkName(null);
      wasConnected.current = true;
      disconnectStartTime.current = null;
      proctorDisconnectFailures.current = 0;
      return;
    }

    let cancelled = false;
    let tickInFlight = false;

    const tick = async () => {
      if (cancelled || tickInFlight) return;
      tickInFlight = true;
      try {
        const netState = await Network.getNetworkStateAsync();
        const isWifi = netState.type === Network.NetworkStateType.WIFI;
        const currentSsid = ((netState as Record<string, unknown>).ssid as string | undefined) ?? '';
        const isPeer = await PeerExamClient.isActive();
        const peerTarget = isPeer ? await PeerExamClient.getTarget() : null;
        const expectedSsid = peerTarget?.wifiSsid ?? '';
        const cleanCurrent = currentSsid.replace(/^"|"$/g, '').trim();
        const cleanExpected = expectedSsid.replace(/^"|"$/g, '').trim();
        let serverReachable = true;
        let reason: WifiDisconnectReason = 'wifi_lost';

        if (!isWifi) {
          serverReachable = false;
          reason = 'wifi_lost';
        } else if (isPeer) {
          const ssidsKnown =
            cleanCurrent.length > 0 &&
            cleanExpected.length > 0 &&
            cleanCurrent.toLowerCase() !== '<unknown ssid>';

          if (ssidsKnown && cleanCurrent.toLowerCase() !== cleanExpected.toLowerCase()) {
            serverReachable = false;
            reason = 'wrong_network';
          } else {
            serverReachable = await PeerExamClient.ping();
            if (!serverReachable) reason = 'proctor_network_change';
          }
        }

        if (cancelled) return;
        setWifiNetworkName(
          cleanCurrent.length > 0 && cleanCurrent.toLowerCase() !== '<unknown ssid>'
            ? cleanCurrent
            : null,
        );

        const probe = observeProctorDisconnectProbe(proctorDisconnectFailures.current, {
          wifiConnected: isWifi,
          peerActive: isPeer,
          currentSsid: cleanCurrent,
          expectedSsid: cleanExpected,
          peerReachable: serverReachable,
        });
        proctorDisconnectFailures.current = probe.failures;
        setProctorDisconnectConfirmed(probe.confirmed);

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
      } finally {
        tickInFlight = false;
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
    proctorDisconnectConfirmed,
    wifiNetworkName,
    unlockAfterReconnect,
    setWifiLocked,
    setRequiresPin,
  };
}
