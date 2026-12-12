import type { LobbyStudent } from '@/shared/types';

export type LobbyStudentWithDevice = LobbyStudent & {
  deviceId?: string | null;
};

/**
 * Deduplicate pending join requests by applicant id and (applicantKey + deviceId)
 * so the same student/device never creates two pending prompts.
 */
export function dedupePendingRequests<T extends LobbyStudentWithDevice>(requests: T[]): T[] {
  const seenIds = new Set<string>();
  const seenApplicantDevice = new Set<string>();
  const result: T[] = [];

  for (const request of requests) {
    const idKey = String(request.id);
    if (seenIds.has(idKey)) continue;

    const applicantKey = String(request.studentId || request.applicantCode || request.id).trim();
    const deviceKey = request.deviceId ? String(request.deviceId).trim() : '';
    if (applicantKey && deviceKey) {
      const composite = `${applicantKey}::${deviceKey}`;
      if (seenApplicantDevice.has(composite)) continue;
      seenApplicantDevice.add(composite);
    }

    seenIds.add(idKey);
    result.push(request);
  }

  return result;
}

export function getMoreWaitingLabel(pendingCount: number): string | null {
  if (pendingCount <= 1) return null;
  return `${pendingCount - 1} more waiting`;
}

export type StudentTransitionEvent =
  | { type: 'join_request'; student: LobbyStudent }
  | { type: 'reconnected_toast'; message: string }
  | { type: 'none' };

/**
 * Classifies a student roster transition for the proctor lobby:
 * - Already-approved students reconnecting NEVER enter the approval flow and
 *   only produce a non-blocking reconnect toast.
 * - Pending connected students (including declined students who retry) enter
 *   the custom Student Joining Request modal.
 */
export function classifyStudentLobbyTransition(
  previous: LobbyStudent | undefined,
  current: LobbyStudent,
): StudentTransitionEvent {
  if (
    current.approvalStatus === 'pending' &&
    current.isConnected !== false &&
    current.status !== 'not_arrived'
  ) {
    const becameEligible =
      !previous ||
      previous.status === 'not_arrived' ||
      previous.isConnected === false ||
      previous.approvalStatus === 'declined' ||
      previous.approvalRequestedAt !== current.approvalRequestedAt;
    if (becameEligible) {
      return { type: 'join_request', student: current };
    }
    return { type: 'none' };
  }

  if (
    current.approvalStatus === 'approved' &&
    previous?.status === 'disconnected' &&
    (current.status === 'waiting' || current.status === 'taking_exam' || current.status === 'connected')
  ) {
    return {
      type: 'reconnected_toast',
      message: `${current.fullName} reconnected`,
    };
  }

  return { type: 'none' };
}
