export const PROCTOR_DISCONNECT_CONFIRMATION_FAILURES = 2;

export type ProctorDisconnectProbe = {
  wifiConnected: boolean;
  peerActive: boolean;
  currentSsid: string;
  expectedSsid: string;
  peerReachable: boolean;
};

function normalizeSsid(ssid: string): string {
  return ssid.replace(/^"|"$/g, '').trim().toLowerCase();
}

export function isTrustedProctorDisconnectProbe(probe: ProctorDisconnectProbe): boolean {
  const currentSsid = normalizeSsid(probe.currentSsid);
  const expectedSsid = normalizeSsid(probe.expectedSsid);
  return (
    probe.wifiConnected &&
    probe.peerActive &&
    currentSsid.length > 0 &&
    expectedSsid.length > 0 &&
    currentSsid !== '<unknown ssid>' &&
    currentSsid === expectedSsid &&
    !probe.peerReachable
  );
}

export function observeProctorDisconnectProbe(
  previousFailures: number,
  probe: ProctorDisconnectProbe,
): { failures: number; confirmed: boolean } {
  const failures = isTrustedProctorDisconnectProbe(probe) ? previousFailures + 1 : 0;
  return {
    failures,
    confirmed: failures >= PROCTOR_DISCONNECT_CONFIRMATION_FAILURES,
  };
}
