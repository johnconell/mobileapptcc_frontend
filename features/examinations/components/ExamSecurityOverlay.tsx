import React from 'react';
import { ViolationWarningScreen } from '@/features/examinations/components/ViolationWarningScreen';

interface ExamSecurityOverlayProps {
  visible: boolean;
  violationCount: number;
  maxViolations: number;
  message?: string;
  onContinue: () => void;
  onSubmit: () => void;
}

export function ExamSecurityOverlay({
  visible,
  violationCount,
  maxViolations,
  message = 'Your attempt to leave the examination was recorded and sent to your proctor.',
  onContinue,
  onSubmit,
}: ExamSecurityOverlayProps) {
  return (
    <ViolationWarningScreen
      visible={visible}
      current={violationCount}
      max={maxViolations}
      title="You tried to exit the examination"
      message={message}
      onReturn={onContinue}
      secondaryAction={{ label: 'Submit Examination', onPress: onSubmit }}
    />
  );
}
