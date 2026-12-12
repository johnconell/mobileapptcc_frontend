import React, { useMemo, useRef, useState } from 'react';
import {
  Animated,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type TextInputProps,
} from 'react-native';
import { X } from 'lucide-react-native';
import { useReducedMotion } from '@/shared/hooks/useReducedMotion';
import { useExamineeRedesignTheme } from '@/shared/theme/examineeRedesign';

export type GroupedCodeInputProps = {
  value: string;
  onChangeText: (raw: string) => void;
  groups?: number;
  groupSize?: number;
  placeholder?: string;
  uppercase?: boolean;
  error?: boolean;
  onFocus?: () => void;
  onBlur?: () => void;
  onSubmitEditing?: () => void;
  returnKeyType?: TextInputProps['returnKeyType'];
  testID?: string;
  accessibilityLabel?: string;
  inputRef?: React.RefObject<TextInput | null>;
  clearButtonTestID?: string;
  clearButtonAccessibilityLabel?: string;
  onClear?: () => void;
};

export function stripCodeValue(text: string, uppercase = true): string {
  const cleaned = text.replace(/[^A-Za-z0-9]/g, '');
  return uppercase ? cleaned.toUpperCase() : cleaned;
}

export function formatGroupedCode(
  raw: string,
  groupSize = 4,
  groups = 2,
): string {
  const maxLen = groupSize * groups;
  const trimmed = raw.slice(0, maxLen);
  if (!trimmed) return '';
  const parts: string[] = [];
  for (let i = 0; i < trimmed.length; i += groupSize) {
    parts.push(trimmed.slice(i, i + groupSize));
  }
  let out = parts.join('-');
  if (trimmed.length > 0 && trimmed.length % groupSize === 0 && trimmed.length < maxLen) {
    out += '-';
  }
  return out;
}

export function GroupedCodeInput({
  value,
  onChangeText,
  groups = 2,
  groupSize = 4,
  placeholder,
  uppercase = true,
  error = false,
  onFocus,
  onBlur,
  onSubmitEditing,
  returnKeyType = 'done',
  testID,
  accessibilityLabel,
  inputRef,
  clearButtonTestID,
  clearButtonAccessibilityLabel,
  onClear,
}: GroupedCodeInputProps) {
  const theme = useExamineeRedesignTheme();
  const reducedMotion = useReducedMotion();
  const [focused, setFocused] = useState(false);
  const localInputRef = useRef<TextInput | null>(null);
  const scaleAnim = useRef(new Animated.Value(1)).current;
  const maxLen = groups * groupSize;

  const setMergedRef = (node: TextInput | null) => {
    localInputRef.current = node;
    if (inputRef) {
      inputRef.current = node;
    }
  };

  const rawValue = useMemo(
    () => stripCodeValue(value || '', uppercase).slice(0, maxLen),
    [value, uppercase, maxLen],
  );
  const displayValue = useMemo(
    () => formatGroupedCode(rawValue, groupSize, groups),
    [rawValue, groupSize, groups],
  );
  const inputSelection = useMemo(
    () =>
      displayValue.length > 0
        ? { start: displayValue.length, end: displayValue.length }
        : undefined,
    [displayValue.length],
  );

  const defaultPlaceholder = useMemo(
    () =>
      placeholder ??
      Array.from({ length: groups }, () => 'X'.repeat(groupSize)).join('-'),
    [placeholder, groups, groupSize],
  );

  const handleFocus = () => {
    setFocused(true);
    if (!reducedMotion) {
      Animated.spring(scaleAnim, {
        toValue: 1.02,
        useNativeDriver: true,
        friction: 7,
        tension: 140,
      }).start();
    }
    onFocus?.();
  };

  const handleBlur = () => {
    setFocused(false);
    if (!reducedMotion) {
      Animated.spring(scaleAnim, {
        toValue: 1,
        useNativeDriver: true,
        friction: 7,
        tension: 120,
      }).start();
    } else {
      scaleAnim.setValue(1);
    }
    onBlur?.();
  };

  const handleChangeText = (text: string) => {
    let next = stripCodeValue(text, uppercase);
    // Backspace over an auto-added dash: text became shorter than displayValue
    // without removing any alphanumeric character, so drop the preceding char too.
    if (next.length === rawValue.length && text.length < displayValue.length) {
      next = next.slice(0, -1);
    }
    onChangeText(next.slice(0, maxLen));
  };

  const borderColor = error
    ? theme.error
    : focused
      ? theme.primary
      : theme.cardBorder;

  return (
    <View style={styles.wrapper}>
      <Pressable
        onPress={() => localInputRef.current?.focus()}
        accessible={false}
      >
        <Animated.View
          style={[
            styles.inputBox,
            {
              backgroundColor: theme.card,
              borderColor,
              transform: [{ scale: scaleAnim }],
            },
            focused && !error && [styles.inputBoxFocused, { shadowColor: theme.primary }],
          ]}
        >
          {!displayValue && !focused ? (
            <Text
              pointerEvents="none"
              style={[styles.placeholderOverlay, { color: theme.placeholder }]}
            >
              {defaultPlaceholder}
            </Text>
          ) : null}
          <TextInput
            ref={setMergedRef}
            testID={testID}
            accessibilityLabel={accessibilityLabel}
            style={[styles.input, { color: theme.text }]}
            value={displayValue}
            selection={inputSelection}
            onChangeText={handleChangeText}
            onFocus={handleFocus}
            onBlur={handleBlur}
            onSubmitEditing={onSubmitEditing}
            returnKeyType={returnKeyType}
            selectionColor={theme.primary}
            autoCapitalize={uppercase ? 'characters' : 'none'}
            autoCorrect={false}
            autoComplete="off"
            spellCheck={false}
          />
          {onClear && rawValue.length > 0 ? (
            <Pressable
              testID={clearButtonTestID}
              accessibilityRole="button"
              accessibilityLabel={clearButtonAccessibilityLabel || 'Clear'}
              onPress={onClear}
              hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
              style={({ pressed }) => [
                styles.clearButton,
                { backgroundColor: theme.secondaryCard },
                pressed && styles.clearButtonPressed,
              ]}
            >
              <X size={16} color={theme.secondaryText} strokeWidth={2.2} />
            </Pressable>
          ) : null}
        </Animated.View>
      </Pressable>

      <View style={styles.pillsRow}>
        {Array.from({ length: groups }, (_, index) => {
          const isComplete = rawValue.length >= (index + 1) * groupSize;
          return (
            <View
              key={index}
              style={[
                styles.pill,
                { backgroundColor: isComplete ? theme.primary : theme.cardBorder },
              ]}
            />
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: {
    width: '100%',
  },
  inputBox: {
    position: 'relative',
    width: '100%',
    minHeight: 62,
    paddingVertical: 10,
    borderRadius: 15,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  inputBoxFocused: {
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.22,
    shadowRadius: 12,
    elevation: 6,
  },
  placeholderOverlay: {
    position: 'absolute',
    left: 44,
    right: 44,
    textAlign: 'center',
    letterSpacing: 3,
    fontSize: 24,
    fontFamily: 'Poppins_600SemiBold',
  },
  input: {
    width: '100%',
    textAlign: 'center',
    textAlignVertical: 'center',
    paddingVertical: 0,
    paddingHorizontal: 44,
    includeFontPadding: false,
    letterSpacing: 3,
    fontSize: 24,
    fontFamily: 'Poppins_600SemiBold',
  },
  clearButton: {
    position: 'absolute',
    right: 14,
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  clearButtonPressed: {
    opacity: 0.7,
  },
  pillsRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 7,
    marginTop: 12,
  },
  pill: {
    width: 28,
    height: 6,
    borderRadius: 3,
  },
});
