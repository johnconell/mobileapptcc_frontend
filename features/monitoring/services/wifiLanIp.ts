/**
 * Wi‑Fi LAN IP helpers — prefer the private Wi‑Fi address, never a cellular/
 * public/CGNAT IP. Shared so peer hosting and room-open checks stay consistent
 * without circular imports between PeerExamServer and proctorWifiLock.
 */
import * as Network from 'expo-network';
import { Platform } from 'react-native';
import { getPreferredAndroidLanIp } from '@/features/examinations/services/ExamSecurityService';
import { traceEvent } from '@/shared/utils/debugDiagnostics';

/** RFC1918 private ranges (typical campus / hotspot Wi‑Fi). */
export function isPrivateLanIp(ip: string | null | undefined): boolean {
  if (!ip) return false;
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

function sanitizeCandidate(ip: string | null | undefined): string | null {
  if (!ip) return null;
  const trimmed = String(ip).trim();
  if (
    !trimmed ||
    trimmed === '0.0.0.0' ||
    trimmed.startsWith('127.') ||
    trimmed.startsWith('169.254.')
  ) {
    return null;
  }
  return trimmed;
}

export function selectReachableLanIp(input: {
  detailIp?: string | null;
  genericIp?: string | null;
  nativeAndroidIp?: string | null;
  isWifi: boolean;
  isAndroid: boolean;
}): string | null {
  const detailIp = sanitizeCandidate(input.detailIp);
  const genericIp = sanitizeCandidate(input.genericIp);
  const nativeAndroidIp = sanitizeCandidate(input.nativeAndroidIp);

  // An explicit Wi-Fi address is the strongest signal. If Android reports
  // cellular as the primary route, use only an address from a Wi-Fi/hotspot/
  // Ethernet interface discovered natively; never substitute a cellular IP.
  if (input.isWifi && detailIp && isPrivateLanIp(detailIp)) return detailIp;
  if (input.isAndroid && nativeAndroidIp && isPrivateLanIp(nativeAndroidIp)) {
    return nativeAndroidIp;
  }
  if (input.isWifi && genericIp && isPrivateLanIp(genericIp)) return genericIp;
  return null;
}

/**
 * Resolve the Wi‑Fi LAN IP suitable for hosting a peer exam server.
 * Returns null when Wi‑Fi is not active or the only IP looks like cellular/WAN.
 */
export async function resolveWifiLanIp(): Promise<{
  ip: string | null;
  isWifi: boolean;
  type: Network.NetworkStateType | null;
  /** True when the OS primary route is cellular (or IP is not private LAN). */
  cellularLikely: boolean;
  isInternetReachable: boolean | null;
}> {
  try {
    const net = await Network.getNetworkStateAsync();
    traceEvent('network.wifi-state', { isConnected: net.isConnected ?? null, isInternetReachable: net.isInternetReachable ?? null, type: net.type ?? null, ipAddress: (net as { details?: { ipAddress?: string | null } }).details?.ipAddress ?? null });
    const type = net.type ?? null;
    const isWifi = net.isConnected === true && type === Network.NetworkStateType.WIFI;
    const isCellular = type === Network.NetworkStateType.CELLULAR;

    // Prefer explicit Wi‑Fi detail IP when expo-network exposes it.
    const detailIp = sanitizeCandidate(
      (net as { details?: { ipAddress?: string | null } }).details?.ipAddress,
    );
    const genericIp = sanitizeCandidate(
      await Network.getIpAddressAsync().catch(() => null),
    );
    const nativeAndroidIp =
      Platform.OS === 'android' ? await getPreferredAndroidLanIp() : null;
    const preferred = selectReachableLanIp({
      detailIp,
      genericIp,
      nativeAndroidIp,
      isWifi,
      isAndroid: Platform.OS === 'android',
    });
    const hasLanInterface = Boolean(preferred);
    traceEvent('network.wifi-ip-selection', { preferredIp: preferred, isWifi, isCellular, hasLanInterface });

    const cellularLikely =
      isCellular ||
      (!hasLanInterface && isWifi && Boolean(genericIp || detailIp)) ||
      (isWifi && Boolean(genericIp) && !isPrivateLanIp(genericIp));

    return {
      ip: preferred,
      isWifi: isWifi || hasLanInterface,
      type,
      cellularLikely,
      isInternetReachable: net.isInternetReachable ?? null,
    };
  } catch {
    traceEvent('network.wifi-state.error');
    return {
      ip: null,
      isWifi: false,
      type: null,
      cellularLikely: false,
      isInternetReachable: null,
    };
  }
}

/** True when the device reports real internet reachability (not just LAN). */
export async function assertCloudInternetReachable(): Promise<void> {
  try {
    const net = await Network.getNetworkStateAsync();
    if (net.isConnected === false) {
      throw new Error(
        'No network connection. Connect to Wi‑Fi or mobile data with internet access, then sync again.',
      );
    }
    // isInternetReachable === false means LAN-only (campus Wi‑Fi without WAN).
    // null/undefined = unknown — allow the request and let HTTP fail clearly.
    if (net.isInternetReachable === false) {
      throw new Error(
        'This network has no internet access (LAN only). Connect to a network that can reach the Admin API, then sync again.',
      );
    }
  } catch (err) {
    if (err instanceof Error && /No network|no internet/i.test(err.message)) {
      throw err;
    }
    // If Network API itself fails, proceed — cloudFetch will surface the error.
  }
}
