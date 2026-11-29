import React from 'react';
import { ActivityIndicator, Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { ShieldAlert } from 'lucide-react-native';
import { colors, shadows } from '@/shared/theme';

interface UnpinnedViolationOverlayProps {
  visible: boolean;
  message: string;
  error?: string | null;
  isRepinning: boolean;
  onReturn: () => void;
}

export function UnpinnedViolationOverlay({
  visible,
  message,
  error,
  isRepinning,
  onReturn,
}: UnpinnedViolationOverlayProps) {
  return (
    <Modal visible={visible} animationType="fade" transparent={false} onRequestClose={() => undefined}>
      <View style={styles.screen}>
        <View style={styles.card}>
          <View style={styles.iconWrap}>
            <ShieldAlert size={36} color={colors.danger} />
          </View>
          <Text style={styles.title}>Return to your examination</Text>
          <Text style={styles.message}>{message}</Text>
          {error ? <Text style={styles.error}>{error}</Text> : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Return to exam"
            disabled={isRepinning}
            onPress={onReturn}
            style={[styles.button, isRepinning && styles.buttonDisabled]}
          >
            {isRepinning ? (
              <ActivityIndicator color={colors.white} />
            ) : (
              <Text style={styles.buttonText}>Return to exam</Text>
            )}
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  card: {
    width: '100%',
    maxWidth: 400,
    backgroundColor: colors.surface,
    borderRadius: 24,
    padding: 24,
    gap: 14,
    ...shadows.card,
  },
  iconWrap: {
    width: 72,
    height: 72,
    borderRadius: 24,
    backgroundColor: '#FEE2E2',
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'center',
  },
  title: {
    fontSize: 22,
    fontWeight: '800',
    color: colors.ink,
    textAlign: 'center',
  },
  message: {
    fontSize: 16,
    lineHeight: 24,
    color: colors.inkSecondary,
    textAlign: 'center',
    fontWeight: '600',
  },
  error: {
    fontSize: 13,
    lineHeight: 19,
    color: colors.danger,
    textAlign: 'center',
    fontWeight: '600',
  },
  button: {
    minHeight: 52,
    borderRadius: 14,
    backgroundColor: colors.secondary,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 20,
  },
  buttonDisabled: { opacity: 0.7 },
  buttonText: { color: colors.white, fontSize: 16, fontWeight: '700' },
});
