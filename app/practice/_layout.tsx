import React, { useCallback, useEffect } from 'react';
import { Stack, useFocusEffect } from 'expo-router';
import { useIsFocused } from '@react-navigation/native';
import { View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { useThemeTokens } from '@/shared/contexts/ThemeContext';
import { ErrorBoundary } from '@/shared/components/ErrorBoundary';
import { PracticeTutorialProvider } from '@/features/practice/components/PracticeTutorialProvider';
import { usePracticeRoomHeartbeat } from '@/features/lobby/hooks/usePracticeRoomHeartbeat';
import { usePracticeStore } from '@/features/practice/practiceStore';
import { useStudentStore } from '@/features/applicants/stores/studentStore';
import { releasePracticeLobbyNavigation } from '@/features/examinations/services/studentStartTransition';

export default function PracticeLayout() {
  const { theme } = useThemeTokens();
  const isFocused = useIsFocused();
  const setPracticeMode = usePracticeStore((s) => s.setPracticeMode);
  usePracticeRoomHeartbeat(isFocused);

  useFocusEffect(
    useCallback(() => {
      setPracticeMode(true);
      return () => {
        setPracticeMode(false);
        const sessionId = useStudentStore.getState().scannedSessionId;
        if (sessionId) {
          releasePracticeLobbyNavigation(sessionId);
        }
      };
    }, [setPracticeMode]),
  );

  useEffect(() => {
    return () => {
      setPracticeMode(false);
    };
  }, [setPracticeMode]);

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
            <Stack.Screen name="completed" />
          </Stack>
        </View>
        </PracticeTutorialProvider>
      </ErrorBoundary>
    </SafeAreaProvider>
  );
}
