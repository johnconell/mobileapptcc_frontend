export type ProctorExitAction = 'navigate' | 'leave' | 'end_exam';

export function resolveProctorExitAction(
  status: string | null | undefined,
  unavailable = false,
): ProctorExitAction {
  if (unavailable || !status || status === 'ended') return 'navigate';
  return status === 'in_progress' ? 'end_exam' : 'leave';
}

/** A signed-out proctor must be allowed to leave even while an exam was active. */
export function resolveProctorBeforeRemoveAction(
  status: string | null | undefined,
  unavailable: boolean,
  isAuthenticated: boolean,
  allowLeave: boolean,
): ProctorExitAction | null {
  if (!isAuthenticated || allowLeave) return null;
  const action = resolveProctorExitAction(status, unavailable);
  return action === 'navigate' ? null : action;
}
