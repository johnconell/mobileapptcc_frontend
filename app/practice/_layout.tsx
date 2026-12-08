import React from 'react';
import { Stack } from 'expo-router';
import { Pressable, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { useThemeTokens } from '@/shared/contexts/ThemeContext';
import { ErrorBoundary } from '@/shared/components/ErrorBoundary';
import { PracticeTutorialProvider } from '@/features/practice/components/PracticeTutorialProvider';
import { usePracticeStore } from '@/features/practice/practiceStore';
import { useExamineeRedesignTheme } from '@/shared/theme/examineeRedesign';

function BackToLobbyAction() {
  const router = useRouter();
  const theme = useExamineeRedesignTheme();
  const resetPractice = usePracticeStore((state) => state.resetPractice);
  const returnRoute = usePracticeStore((state) => state.returnRoute);
  const backLabel = returnRoute === '/(student)/lobby' ? 'Back to lobby' : 'Back to landing page';

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={backLabel}
      onPress={() => {
        const destination = usePracticeStore.getState().returnRoute;
        resetPractice();
        router.replace(destination as any);
      }}
      style={{
        position: 'absolute',
        top: 42,
        left: 16,
        zIndex: 20000,
        elevation: 20,
        minHeight: 42,
        justifyContent: 'center',
        paddingHorizontal: 14,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.cardBorder,
        backgroundColor: theme.card,
      }}
    >
      <Text style={{ color: theme.text, fontFamily: 'Poppins_600SemiBold', fontSize: 14 }}>
        {backLabel}
      </Text>
    </Pressable>
  );
}

export default function PracticeLayout() {
  const { theme } = useThemeTokens();

  return (
    <SafeAreaProvider>
      <ErrorBoundary
        fallbackTitle="Practice Mode Error"
        fallbackMessage="Practice mode encountered an unexpected display issue. Your mock examination progress is preserved in memory."
      >
        <PracticeTutorialProvider>
        <View style={{ flex: 1, backgroundColor: theme.surface0 }}>
          <Stack
            screenOptions={{
              headerShown: false,
              contentStyle: { backgroundColor: theme.surface0 },
              animation: 'slide_from_right',
            }}
          >
            <Stack.Screen name="scan" />
            <Stack.Screen name="passkey" />
            <Stack.Screen name="confirmation" />
            <Stack.Screen
              name="lobby"
              options={{
                gestureEnabled: false,
                animation: 'fade',
              }}
            />
            <Stack.Screen
              name="exam"
              options={{
                gestureEnabled: false,
                animation: 'none',
                headerShown: false,
              }}
            />
            <Stack.Screen
              name="submitting"
              options={{
                gestureEnabled: false,
                animation: 'fade',
              }}
            />
            <Stack.Screen name="completed" />
          </Stack>
        </View>
        </PracticeTutorialProvider>
        <BackToLobbyAction />
      </ErrorBoundary>
    </SafeAreaProvider>
  );
}
