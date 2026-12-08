import React, { memo } from 'react';
import { StyleSheet, View } from 'react-native';
import { Layers, List } from 'lucide-react-native';
import type { ExamNavMode } from '@/features/examinations/stores/examStore';
import { AppButton } from './primitives';

export interface ExamViewToggleProps {
  mode: ExamNavMode;
  onToggle: () => void;
  disabled?: boolean;
  testID?: string;
  tutorialRef?: React.Ref<View>;
  onTutorialPress?: (action: () => void) => void;
}

function ExamViewToggleComponent({ mode, onToggle, disabled = false, testID, tutorialRef, onTutorialPress }: ExamViewToggleProps) {
  const isScroll = mode === 'scroll';
  const label = isScroll ? 'Scroll view' : 'One by one';
  const Icon = isScroll ? List : Layers;

  return (
    <View ref={tutorialRef} collapsable={false}>
      <AppButton
        testID={testID}
        onPress={onTutorialPress ? () => onTutorialPress(onToggle) : onToggle}
        disabled={disabled}
        accessibilityLabel={`${label}. Tap to switch view.`}
        variant="filled"
        label={label}
        labelStyle={styles.label}
        icon={(color) => <Icon size={18} color={color} strokeWidth={2.2} />}
        style={styles.button}
      />
    </View>
  );
}

export const ExamViewToggle = memo(ExamViewToggleComponent);

const styles = StyleSheet.create({
  button: {
    flexShrink: 0,
    paddingHorizontal: 18,
  },
  label: { fontSize: 15, fontWeight: '500' },
});
