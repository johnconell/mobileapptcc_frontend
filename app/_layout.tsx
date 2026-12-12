// @ts-ignore Expo handles this stylesheet import at runtime.
import '../global.css';

import React, { useEffect, useRef, useState } from 'react';
import { Alert, AppState, Platform, Pressable, Text, View } from 'react-native';
import { Stack, usePathname, useRouter, useRootNavigation, useSegments } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import * as SplashScreen from 'expo-splash-screen';
import {
  ExamKeepAwakeService,
  shouldKeepAwakeForSegments,
} from '@/features/examinations/services/examKeepAwake';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import {
  useFonts,
  Poppins_400Regular,
  Poppins_500Medium,
  Poppins_600SemiBold,
} from '@expo-google-fonts/poppins';
import { AppProviders } from '@/shared/providers/AppProviders';
import NetInfo, { type NetInfoState } from '@react-native-community/netinfo';
import { ThemeProvider, useThemeTokens } from '@/shared/contexts/ThemeContext';
import { hydrateApiBaseUrl } from '@/shared/services/api';
import { useSettingsStore } from '@/features/settings/stores/settingsStore';
import { colors } from '@/shared/theme';
import { startNetworkMonitoring } from '@/features/monitoring/services/networkMonitor';
import { ExamSecurityService } from '@/features/examinations/services/ExamSecurityService';
import {
  isExpectedBackground,
  scheduleClearExpectedBackground,
} from '@/features/examinations/services/expectedBackground';
import { recoverOrphanedStudentKioskAtStartup } from '@/features/examinations/services/resumeExamSession';
import { LocalTestingBanner } from '@/features/local-testing/LocalTestingBanner';
import { ErrorBoundary } from '@/shared/components/ErrorBoundary';
import * as Network from 'expo-network';
import { OfflineStore } from '@/features/synchronization/services/offlineStore';
import { PeerExamServer } from '@/features/examinations/services/peerExamServer';
import { PeerExamClient } from '@/features/examinations/services/peerExamClient';
import { releaseKioskForProctorLoss } from '@/features/examinations/services/examSessionRestrictions';
import {
  normalizePeerWifiSsid,
  shouldRecoverForNetworkChange,
  type PeerNetworkSnapshot,
} from '@/features/monitoring/services/peerAutoReconnectPolicy';
import {
  isRetryableResultSyncError,
  OfflineExamRepository,
} from '@/features/synchronization/services/offlineExamRepository';
import { useProctorStore } from '@/features/proctors/stores/proctorStore';
import { logAppStart } from '@/shared/utils/debugDiagnostics';
import { AuthRepository } from '@/features/authentication/repositories/AuthRepository';
import { resolveProctorDestination } from '@/features/examinations/services/restoreProctorDestination';
import { setProctorStartupDestination } from '@/features/authentication/services/proctorSessionBootstrap';
import { StudentExamStartCountdown } from '@/features/examinations/components/StudentExamStartCountdown';
import { setRootNavigation } from '@/shared/utils/rootNavigation';

SplashScreen.preventAutoHideAsync().catch(() => undefined);

/** Keep the display awake across navigation for the complete live exam flow. */
function ExamFlowKeepAwake() {
  const segments = useSegments() as readonly string[];
  const group = segments[0];
  const screen = segments[1];
  const isProctorRoute = group === '(proctor)';
  const isStudentExamFlow =
    group === '(student)' &&
    ['lobby', 'exam', 'submitting'].includes(String(screen));
  const isProctorMonitoring = group === '(proctor)' && screen === 'lobby';
  const keepAwakeEnabled = shouldKeepAwakeForSegments(segments);

  // Driven solely by the boolean `keepAwakeEnabled` so transitions like
  // lobby -> practice -> exam -> submitting never release and re-acquire the lock.
  useEffect(() => {
    if (!keepAwakeEnabled) {
      void ExamKeepAwakeService.release();
      return;
    }

    void ExamKeepAwakeService.activate();

    const appStateSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        void ExamKeepAwakeService.reactivateIfActive();
      }
    });

    return () => {
      appStateSub.remove();
      void ExamKeepAwakeService.release();
    };
  }, [keepAwakeEnabled]);

  useEffect(() => {
    if (isStudentExamFlow && Platform.OS === 'android') {
      void ExamSecurityService.startStudentExamKeepAlive();
    }
    if (isProctorMonitoring && Platform.OS === 'android') {
      void ExamSecurityService.startExamHostKeepAlive();
    }
    if (isProctorRoute) {
      PeerExamServer.setProctorForeground(AppState.currentState === 'active');
    }

    const subscription = AppState.addEventListener('change', (state) => {
      if (isProctorRoute) {
        PeerExamServer.setProctorForeground(state === 'active');
      }
      if (state === 'active') {
        scheduleClearExpectedBackground();
      }
      if (state === 'active' && keepAwakeEnabled) {
        if (isStudentExamFlow && Platform.OS === 'android') {
          void ExamSecurityService.startStudentExamKeepAlive();
        }
        if (isProctorMonitoring && Platform.OS === 'android') {
          void ExamSecurityService.startExamHostKeepAlive();
        }
      }
    });

    return () => {
      subscription.remove();
      if (isProctorRoute) PeerExamServer.setProctorForeground(false);
      if (isStudentExamFlow && Platform.OS === 'android') {
        void ExamSecurityService.stopStudentExamKeepAlive();
      }
    };
  }, [keepAwakeEnabled, isStudentExamFlow, isProctorMonitoring, isProctorRoute]);

  return null;
}

function ProctorKioskLossMonitor() {
  useEffect(() => {
    let previous: PeerNetworkSnapshot | null = null;
    const release = (
      signal: 'network_offline' | 'network_changed' | 'peer_transport_failure' | 'proctor_backgrounded',
    ) => {
      void releaseKioskForProctorLoss(signal).catch((error) => {
        console.warn('[EXAM RECOVERY] Proctor-loss kiosk release failed:', {
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
      });
    };
    const snapshot = (state: NetInfoState): PeerNetworkSnapshot => {
      const details = state.details as { ssid?: string | null; ipAddress?: string | null } | null;
      return {
        type: state.type ?? null,
        isConnected: state.isConnected ?? null,
        ssid: normalizePeerWifiSsid(details?.ssid),
        ipAddress: String(details?.ipAddress ?? '').trim() || null,
      };
    };
    const networkSubscription = NetInfo.addEventListener((state) => {
      const next = snapshot(state);
      const changed = shouldRecoverForNetworkChange(previous, next);
      previous = next;
      if (state.isConnected === false || state.type !== 'wifi') {
        release('network_offline');
      } else if (changed) {
        release('network_changed');
      }
    });
    const peerSubscription = PeerExamClient.subscribeConnection((event) => {
      if (event === 'drop') release('peer_transport_failure');
    });
    const appStateSubscription = AppState.addEventListener('change', (state) => {
      // Never release Lock Task on sleep / screen-off / inactive transitions.
      if (state !== 'active' || isExpectedBackground()) return;
      void PeerExamClient.isActive().then(async (peerActive) => {
        if (!peerActive || (await PeerExamClient.ping())) return;
        release('peer_transport_failure');
      }).catch((error) => {
        console.warn('[PEER RECONNECT] App-state reachability check failed:', {
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
      });
    });

    return () => {
      networkSubscription();
      peerSubscription();
      appStateSubscription.remove();
    };
  }, []);

  return null;
}

function AutomaticResultSync() {
  const token = useProctorStore((state) => state.profile?.token);
  const offlineSession = useProctorStore((state) => state.profile?.offlineSession);

  useEffect(() => {
    if (!token || offlineSession) return;

    let active = true;
    let syncing = false;
    let retryAttempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const syncWhenOnline = async () => {
      if (!active || syncing) return;
      syncing = true;
      try {
        const network = await Network.getNetworkStateAsync();
        if (!active || network.isConnected !== true || network.isInternetReachable === false) return;

        const pending = await OfflineStore.pendingResults();
        if (!active || !pending.length) return;

        const result = await OfflineExamRepository.syncQueuedToCloud();
        console.info('[RESULT SYNC] Automatic synchronization completed:', {
          confirmed: result.synced,
        });
        retryAttempt = 0;
      } catch (error) {
        console.warn('[RESULT SYNC] Automatic synchronization did not complete:', {
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
        if (active && isRetryableResultSyncError(error)) {
          const delay = Math.min(300_000, 5_000 * 2 ** Math.min(retryAttempt, 6));
          retryAttempt += 1;
          if (retryTimer) clearTimeout(retryTimer);
          retryTimer = setTimeout(() => void syncWhenOnline(), delay);
        }
      } finally {
        syncing = false;
      }
    };

    const networkSubscription = Network.addNetworkStateListener((state) => {
      if (state.isConnected === true && state.isInternetReachable !== false) {
        retryAttempt = 0;
        if (retryTimer) clearTimeout(retryTimer);
        void syncWhenOnline();
      }
    });
    const appStateSubscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') void syncWhenOnline();
    });

    void syncWhenOnline();
    return () => {
      active = false;
      networkSubscription.remove();
      appStateSubscription.remove();
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [offlineSession, token]);

  return null;
}

function ProctorResumeRouting() {
  const profile = useProctorStore((state) => state.profile);
  const pathname = usePathname();
  const router = useRouter();

  useEffect(() => {
    let active = true;
    let resolving = false;
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active' || !profile || resolving) return;
      resolving = true;
      void resolveProctorDestination(profile, 'restore')
        .then((destination) => {
          if (!active) return;
          if (destination.recoveryMessage) {
            Alert.alert('Room recovery', destination.recoveryMessage);
          }
          const targetPath = destination.route.split('?')[0];
          if (targetPath === '/(proctor)/lobby') {
            void PeerExamServer.restore().catch((error) => {
              console.error('[APP RESUME] Peer room restore failed:', {
                errorName: error instanceof Error ? error.name : 'UnknownError',
              });
            });
          }
          if (targetPath !== pathname) {
            router.replace(destination.route as any);
          }
        })
        .catch((error) => {
          console.error('[APP RESUME] Proctor destination recovery failed:', {
            errorName: error instanceof Error ? error.name : 'UnknownError',
          });
        })
        .finally(() => {
          resolving = false;
        });
    });

    return () => {
      active = false;
      subscription.remove();
    };
  }, [pathname, profile, router]);

  return null;
}

function ThemedAppContent() {
  const { isDark, theme } = useThemeTokens();
  const [transitionsReady, setTransitionsReady] = useState(false);

  useEffect(() => {
    setTransitionsReady(true);
  }, []);

  return (
    <>
      <ExamFlowKeepAwake />
      <ProctorKioskLossMonitor />
      <AutomaticResultSync />
      <ProctorResumeRouting />
      <StatusBar style={isDark ? 'light' : 'dark'} />
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: theme.surface0 },
          animation: transitionsReady ? 'fade' : 'none',
          animationDuration: 200,
        }}
      >
        <Stack.Screen name="index" />
        <Stack.Screen name="offline-prepare" />
        <Stack.Screen name="(student)" />
        <Stack.Screen name="(proctor)" />
        <Stack.Screen name="practice" />
      </Stack>
      <LocalTestingBanner />
      <StudentExamStartCountdown />
    </>
  );
}

export default function RootLayout() {
  const rootNavigation = useRootNavigation();
  const hydrate = useSettingsStore((s) => s.hydrate);
  const [startupError, setStartupError] = useState(false);
  const [startupAttempt, setStartupAttempt] = useState(0);
  const [startupAuthReady, setStartupAuthReady] = useState(false);
  const proctorStartupAttempted = useRef(false);
  const [fontsLoaded] = useFonts({
    Poppins_400Regular,
    Poppins_500Medium,
    Poppins_600SemiBold,
  });

  useEffect(() => {
    setRootNavigation(rootNavigation);
    return () => setRootNavigation(null);
  }, [rootNavigation]);

  useEffect(() => {
    void logAppStart();
  }, []);

  useEffect(() => {
    let cleanupNetwork: () => void = () => {};
    let active = true;

    async function prepare() {
      setStartupError(false);
      try {
        cleanupNetwork = startNetworkMonitoring();
        await hydrateApiBaseUrl();
        await hydrate();
        await recoverOrphanedStudentKioskAtStartup();

        // Restore the proctor session at the app root, before any route can
        // show the landing page. This is storage-only; server verification is
        // deliberately detached from first-screen navigation.
        if (fontsLoaded && !proctorStartupAttempted.current) {
          proctorStartupAttempted.current = true;
          const cachedSession = await AuthRepository.getCachedSessionFast();
          if (active && cachedSession) {
            useProctorStore.getState().setProfile(cachedSession);
          }
          const destination = await resolveProctorDestination(cachedSession);
          if (active) {
            setProctorStartupDestination(destination);
          }
          if (active && cachedSession) {
            void AuthRepository.verifyRestoredSessionInBackground(cachedSession).then((result) => {
              const current = useProctorStore.getState().profile;
              if (current?.token !== cachedSession.token) return;
              if (result.status === 'verified') {
                useProctorStore.getState().setProfile(result.profile);
              } else if (result.status === 'rejected') {
                useProctorStore.getState().setProfile(null);
                setProctorStartupDestination(null);
              }
            });
          }
          if (active) setStartupAuthReady(true);
        }
      } catch (error) {
        proctorStartupAttempted.current = false;
        console.error('[APP STARTUP] Initialization failed:', {
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
        if (active) setStartupError(true);
      } finally {
        if (active && fontsLoaded) setStartupAuthReady(true);
        if (fontsLoaded) {
          await SplashScreen.hideAsync().catch((error) => {
            console.warn('[APP STARTUP] Could not dismiss splash screen:', {
              errorName: error instanceof Error ? error.name : 'UnknownError',
            });
          });
        }
      }
    }
    void prepare();

    return () => {
      active = false;
      cleanupNetwork();
    };
  }, [hydrate, fontsLoaded, startupAttempt]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return;
      void recoverOrphanedStudentKioskAtStartup().catch((error) => {
        console.warn('[APP RESUME] Could not verify exam pinning state:', {
          errorName: error instanceof Error ? error.name : 'SecurityError',
        });
      });
    });
    return () => subscription.remove();
  }, []);

  if (!fontsLoaded || !startupAuthReady) {
    return <View style={{ flex: 1, backgroundColor: colors.background }} />;
  }

  if (startupError) {
    return (
      <View style={{ flex: 1, justifyContent: 'center', padding: 24, backgroundColor: colors.background }}>
        <Text style={{ color: colors.ink, fontSize: 20, fontWeight: '700', textAlign: 'center' }}>
          Unable to prepare the app
        </Text>
        <Text style={{ color: colors.inkSecondary, fontSize: 14, lineHeight: 21, textAlign: 'center', marginTop: 10 }}>
          Local app data could not be loaded. Your saved examination data was not intentionally cleared. Retry to recover the session.
        </Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => setStartupAttempt((attempt) => attempt + 1)}
          style={{ alignSelf: 'center', marginTop: 20, paddingHorizontal: 24, paddingVertical: 12, borderRadius: 12, backgroundColor: colors.primary }}
        >
          <Text style={{ color: colors.white, fontWeight: '700' }}>Retry</Text>
        </Pressable>
      </View>
    );
  }

  return (
    <ErrorBoundary fallbackTitle="The app needs to recover" fallbackMessage="An unexpected screen error occurred. Your examination data is kept locally; try again or reopen the app.">
      <GestureHandlerRootView style={{ flex: 1 }}>
        <AppProviders>
          <ThemeProvider>
            <ThemedAppContent />
          </ThemeProvider>
        </AppProviders>
      </GestureHandlerRootView>
    </ErrorBoundary>
  );
}
