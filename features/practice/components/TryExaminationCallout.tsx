import React, { useEffect, useRef } from 'react';
import { Animated, StyleSheet, Text, View } from 'react-native';
import { ArrowDown, Sparkles } from 'lucide-react-native';
import { typography } from '@/shared/theme';
import { useExamineeRedesignTheme } from '@/shared/theme/examineeRedesign';

export function TryExaminationCallout({ message }: { message: string }) {
  const theme = useExamineeRedesignTheme();
  const arrowBounce = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const animation = Animated.loop(
      Animated.sequence([
        Animated.timing(arrowBounce, {
          toValue: 6,
          duration: 650,
          useNativeDriver: true,
        }),
        Animated.timing(arrowBounce, {
          toValue: 0,
          duration: 650,
          useNativeDriver: true,
        }),
      ]),
    );
    animation.start();
    return () => animation.stop();
  }, [arrowBounce]);

  return (
    <Animated.View
      style={[
        styles.pointerWrap,
        { transform: [{ translateY: arrowBounce }] },
      ]}
    >
      <View
        style={[
          styles.callout,
          {
            backgroundColor: theme.warningBackground,
            borderColor: theme.warningBorder,
          },
        ]}
      >
        <Sparkles size={14} color={theme.gold} />
        <Text style={[styles.calloutText, { color: theme.text }]}>{message}</Text>
        <ArrowDown size={15} color={theme.gold} strokeWidth={2.5} />
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  pointerWrap: {
    alignItems: 'center',
    marginBottom: 8,
    marginTop: 6,
  },
  callout: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 20,
    borderWidth: 1.5,
    gap: 6,
    elevation: 3,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.12,
    shadowRadius: 4,
  },
  calloutText: {
    fontSize: 12,
    fontFamily: typography.subtitle.fontFamily,
    fontWeight: '700',
  },
});
