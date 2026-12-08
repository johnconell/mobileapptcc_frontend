export type PeerNetworkSnapshot = {
  type: string | null;
  isConnected: boolean | null;
  ssid: string | null;
  ipAddress: string | null;
};

export type PeerRecoveryTrigger =
  | 'foreground'
  | 'network_change'
  | 'peer_drop'
  | 'retry';

export type PeerWifiSsidComparison = 'unknown' | 'match' | 'unverified_mismatch' | 'mismatch';

type PeerIdentity = {
  code: string;
  peerPublicKey: string;
  scheduleId: number | null;
  roomId: number | null;
};

type DiscoveredPeer = {
  host: string;
  port: number;
  code: string;
  peerPublicKey: string;
  scheduleId?: number | null;
  roomId?: number | null;
  wifiSsid?: string | null;
};

export function normalizePeerWifiSsid(value: unknown): string | null {
  const ssid = String(value ?? '').replace(/^"|"$/g, '').trim();
  if (!ssid || /^<?unknown\s*ssid>?$/i.test(ssid) || ssid === '02:00:00:00:00:00') {
    return null;
  }
  return ssid;
}

export function comparePeerWifiSsid(
  currentSsid: unknown,
  expectedSsid: unknown,
  expectedSsidWasRefreshed: boolean,
): PeerWifiSsidComparison {
  const current = normalizePeerWifiSsid(currentSsid)?.toLowerCase();
  const expected = normalizePeerWifiSsid(expectedSsid)?.toLowerCase();
  if (!current || !expected) return 'unknown';
  if (current === expected) return 'match';
  return expectedSsidWasRefreshed ? 'mismatch' : 'unverified_mismatch';
}

export function shouldRecoverForNetworkChange(
  previous: PeerNetworkSnapshot | null,
  next: PeerNetworkSnapshot,
): boolean {
  if (!previous || next.type !== 'wifi' || next.isConnected !== true) return false;
  if (previous.type !== next.type || previous.isConnected !== next.isConnected) return true;

  const hasIdentity =
    Boolean(previous.ssid || previous.ipAddress) &&
    Boolean(next.ssid || next.ipAddress);
  if (!hasIdentity) return true;

  return previous.ssid !== next.ssid || previous.ipAddress !== next.ipAddress;
}

export function isSamePeerNetworkSnapshot(
  left: PeerNetworkSnapshot | null,
  right: PeerNetworkSnapshot,
): boolean {
  return Boolean(
    left &&
    left.type === right.type &&
    left.isConnected === right.isConnected &&
    left.ssid === right.ssid &&
    left.ipAddress === right.ipAddress,
  );
}

export async function probeSavedTargetThenCurrentSubnet<T>(
  probeSavedTarget: () => Promise<T | null>,
  readCurrentIp: () => Promise<string | null>,
  scanCurrentSubnet: (ip: string) => Promise<T | null>,
): Promise<T | null> {
  const savedTarget = await probeSavedTarget();
  if (savedTarget) return savedTarget;

  const currentIp = await readCurrentIp();
  if (!currentIp) return null;
  return scanCurrentSubnet(currentIp);
}

export function decidePeerRecoveryAction(input: {
  enabled: boolean;
  inFlight: boolean;
}): 'ignore' | 'queue' | 'run' {
  if (!input.enabled) return 'ignore';
  return input.inFlight ? 'queue' : 'run';
}

export function peerReconnectRetryDelay(attempt: number): number {
  const delays = [2000, 3000, 5000];
  return delays[Math.min(Math.max(0, Math.floor(attempt)), delays.length - 1)];
}

export function updatePeerTargetFromDiscovery(
  current: PeerIdentity,
  discovered: DiscoveredPeer,
): DiscoveredPeer & { scheduleId: number | null; roomId: number | null; wifiSsid: string | null } | null {
  if (
    discovered.code.trim().toUpperCase() !== current.code.trim().toUpperCase() ||
    discovered.peerPublicKey.trim().toLowerCase() !== current.peerPublicKey.trim().toLowerCase() ||
    (current.scheduleId != null && discovered.scheduleId !== current.scheduleId) ||
    (current.roomId != null && discovered.roomId !== current.roomId)
  ) {
    return null;
  }

  return {
    ...discovered,
    code: discovered.code.trim().toUpperCase(),
    peerPublicKey: discovered.peerPublicKey.trim().toLowerCase(),
    scheduleId: discovered.scheduleId ?? null,
    roomId: discovered.roomId ?? null,
    wifiSsid: normalizePeerWifiSsid(discovered.wifiSsid),
  };
}
