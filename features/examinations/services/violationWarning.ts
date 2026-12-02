import { shouldAutoSubmitForViolation } from '@/shared/utils/violationLimit';

export type ViolationWarningContent = {
  current: number;
  max: number;
  counterLabel: string;
  remaining: number;
  remainingLabel: string;
  isLastWarning: boolean;
  consequence: string;
};

export function createViolationWarningContent(
  current: number,
  max: number,
): ViolationWarningContent | null {
  if (shouldAutoSubmitForViolation(current, max)) return null;

  const remaining = Math.max(max - current, 0);
  return {
    current,
    max,
    counterLabel: `VIOLATION ${current} OF ${max}`,
    remaining,
    remainingLabel: `${remaining} ${remaining === 1 ? 'violation' : 'violations'} left before auto-submit`,
    isLastWarning: remaining === 1,
    consequence: remaining === 1
      ? 'One more violation and your exam is submitted automatically.'
      : `At ${max} of ${max} your exam is submitted automatically, even if you haven't finished.`,
  };
}

export function consumeViolationOverlayBack(visible: boolean): boolean {
  return visible;
}
