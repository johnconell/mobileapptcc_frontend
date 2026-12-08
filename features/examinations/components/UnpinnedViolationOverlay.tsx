import React from 'react';
import { Modal } from 'react-native';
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
    <Modal
      visible={visible}
      animationType="none"
      transparent={false}
      statusBarTranslucent
      onRequestClose={() => undefined}
    >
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
    </Modal>
  );
}
