import React from 'react';
import { ViolationWarningScreen } from '@/features/examinations/components/ViolationWarningScreen';

interface UnpinnedViolationOverlayProps {
  visible: boolean;
  current: number;
  max: number;
  message: string;
  error?: string | null;
  isRepinning: boolean;
  onReturn: () => void;
}

export function UnpinnedViolationOverlay({
  visible,
  current,
  max,
  message,
  error,
  isRepinning,
  onReturn,
}: UnpinnedViolationOverlayProps) {
  return (
    <ViolationWarningScreen
      visible={visible}
      current={current}
      max={max}
      title="You left the examination"
      message={message}
      error={error}
      isBusy={isRepinning}
      onReturn={onReturn}
    />
  );
}
