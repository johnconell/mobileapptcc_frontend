import React, { memo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Layers, List } from 'lucide-react-native';
import type { ExamNavMode } from '@/features/examinations/stores/examStore';
import { useThemeTokens } from '@/shared/contexts/ThemeContext';

export interface ExamViewToggleProps {
  mode: ExamNavMode;
  onToggle: () => void;
  disabled?: boolean;
  testID?: string;
  tutorialRef?: React.Ref<View>;
  onTutorialPress?: (action: () => void) => void;
}

function ExamViewToggleComponent({ mode, onToggle, disabled = false, testID, tutorialRef, onTutorialPress }: ExamViewToggleProps) {
  const { theme, isDark } = useThemeTokens();
  const isScroll = mode === 'scroll';
  const label = isScroll ? 'Scroll view' : 'One by one';
  const Icon = isScroll ? List : Layers;

  return (
    <Pressable
      ref={tutorialRef}
      testID={testID}
      onPress={onTutorialPress ? () => onTutorialPress(onToggle) : onToggle}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={`${label}. Tap to switch view.`}
      style={({ pressed }) => [
        styles.button,
        {
          backgroundColor: pressed && !disabled ? theme.accentSoft : (isDark ? theme.surface2 : theme.surface1),
          borderColor: isDark ? theme.borderEmphasized : theme.border,
          transform: [{ scale: pressed && !disabled ? 0.98 : 1 }],
        },
        disabled && styles.disabled,
        pressed && !disabled && styles.pressed,
      ]}
    >
      <Icon size={16} color={theme.accentText} strokeWidth={2.2} />
      <Text numberOfLines={1} maxFontSizeMultiplier={1.2} style={[styles.label, { color: theme.textPrimary }]}>{label}</Text>
    </Pressable>
  );
}

export const ExamViewToggle = memo(ExamViewToggleComponent);

const styles = StyleSheet.create({
  button: {
    minHeight: 40,
    flexShrink: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
    paddingHorizontal: 13,
    borderRadius: 12,
    borderWidth: 1.5,
  },
  label: { fontSize: 12, fontWeight: '700' },
  disabled: { opacity: 0.5 },
  pressed: { opacity: 0.88 },
});
