import React, { useCallback, useEffect, useState } from 'react';
import {
  DeviceEventEmitter,
  View,
  Text,
  Pressable,
  StyleSheet,
  Platform,
  Alert,
  ActivityIndicator,
  LayoutChangeEvent,
  BackHandler,
} from 'react-native';
import { Tabs, useRouter, useSegments } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { Path } from 'react-native-svg';
import { Home, ClipboardList, BarChart3, Settings, RefreshCw } from 'lucide-react-native';
import { OfflineStore } from '@/features/synchronization/services/offlineStore';
import {
  OfflineExamRepository,
  resultSyncFailureMessage,
} from '@/features/synchronization/services/offlineExamRepository';
import type { BottomTabBarProps } from '@react-navigation/bottom-tabs';
import { ExamSecurityService } from '@/features/examinations/services/ExamSecurityService';
import { RESULTS_CHANGED_EVENT } from '@/features/synchronization/services/offlineStore';

import { useAppTheme } from '@/shared/hooks/useAppTheme';
import { useProctorStore } from '@/features/proctors/stores/proctorStore';

const BRAND = '#7A1F2B';
const FAB_SIZE = 62;
const BAR_HEIGHT = 72;
const NOTCH_GAP = 8;
const NOTCH_RADIUS = FAB_SIZE / 2 + NOTCH_GAP;
const CORNER_RADIUS = 34;

/** Pill bar path with a smooth concave cradle at the top center. */
function notchedBarPath(width: number, height: number): string {
  const mid = width / 2;
  const r = CORNER_RADIUS;
  const nr = NOTCH_RADIUS;
  const blend = 10;

  return [
    `M ${r} 0`,
    `L ${mid - nr - blend} 0`,
    `C ${mid - nr - blend / 2} 0 ${mid - nr} ${blend * 0.35} ${mid - nr} ${blend}`,
    `A ${nr} ${nr} 0 0 0 ${mid + nr} ${blend}`,
    `C ${mid + nr} ${blend * 0.35} ${mid + nr + blend / 2} 0 ${mid + nr + blend} 0`,
    `L ${width - r} 0`,
    `A ${r} ${r} 0 0 1 ${width} ${r}`,
    `L ${width} ${height - r}`,
    `A ${r} ${r} 0 0 1 ${width - r} ${height}`,
    `L ${r} ${height}`,
    `A ${r} ${r} 0 0 1 0 ${height - r}`,
    `L 0 ${r}`,
    `A ${r} ${r} 0 0 1 ${r} 0`,
    'Z',
  ].join(' ');
}

const TAB_LABELS: Record<string, string> = {
  dashboard: 'Home',
  examination: 'Exam',
  results: 'Results',
  settings: 'Settings',
};

function CustomCapsuleTabBar({
  state,
  descriptors,
  navigation,
  pendingSyncCount,
  autoSyncing,
  onSyncComplete,
}: BottomTabBarProps & {
  pendingSyncCount: number;
  autoSyncing: boolean;
  onSyncComplete?: () => void;
}) {
  const insets = useSafeAreaInsets();
  const { colors: themeColors, isDark } = useAppTheme();
  const [syncing, setSyncing] = useState(false);
  const [barWidth, setBarWidth] = useState(340);

  const barFill = isDark ? themeColors.card : '#FFFFFF';
  const barStroke = isDark ? themeColors.cardBorder : '#D4C4B0';
  const iconIdle = isDark ? themeColors.textSecondary : '#4A3F36';
  const activeFg = isDark ? themeColors.card : '#FFFFFF';

  const handleSync = useCallback(async () => {
    if (syncing || autoSyncing) return;
    try {
      setSyncing(true);
      const result = await OfflineExamRepository.syncQueuedToCloud();
      onSyncComplete?.();
      Alert.alert(
        result.message === 'Result synchronization is already in progress.'
          ? 'Synchronization in progress'
          : result.synced === 0
          ? 'No results to sync'
          : result.synced < pendingSyncCount
            ? 'Partial sync'
            : 'Sync complete',
        result.message,
      );
    } catch (error) {
      Alert.alert(
        'Sync failed',
        resultSyncFailureMessage(error),
      );
    } finally {
      setSyncing(false);
    }
  }, [autoSyncing, syncing, onSyncComplete, pendingSyncCount]);

  const onBarLayout = (e: LayoutChangeEvent) => {
    const w = Math.round(e.nativeEvent.layout.width);
    if (w > 0 && w !== barWidth) setBarWidth(w);
  };

  const leftRoutes = state.routes.filter(
    (r) => r.name === 'dashboard' || r.name === 'examination',
  );
  const rightRoutes = state.routes.filter(
    (r) => r.name === 'results' || r.name === 'settings',
  );

  const renderTab = (route: (typeof state.routes)[number]) => {
    const index = state.routes.findIndex((r) => r.key === route.key);
    const { options } = descriptors[route.key];
    const isFocused = state.index === index;

    const onPress = () => {
      const event = navigation.emit({
        type: 'tabPress',
        target: route.key,
        canPreventDefault: true,
      });
      if (!isFocused && !event.defaultPrevented) {
        navigation.navigate(route.name);
      }
    };

    const onLongPress = () => {
      navigation.emit({ type: 'tabLongPress', target: route.key });
    };

    const iconColor = isFocused ? activeFg : iconIdle;
    const iconSize = 22;
    const stroke = isFocused ? 2.6 : 2.4;

    let icon: React.ReactNode = null;
    if (route.name === 'dashboard') {
      icon = <Home size={iconSize} color={iconColor} strokeWidth={stroke} />;
    } else if (route.name === 'examination') {
      icon = <ClipboardList size={iconSize} color={iconColor} strokeWidth={stroke} />;
    } else if (route.name === 'results') {
      icon = <BarChart3 size={iconSize} color={iconColor} strokeWidth={stroke} />;
    } else {
      icon = <Settings size={iconSize} color={iconColor} strokeWidth={stroke} />;
    }

    const label = TAB_LABELS[route.name] ?? options.title ?? route.name;

    return (
      <Pressable
        key={route.key}
        accessibilityRole="button"
        accessibilityState={isFocused ? { selected: true } : {}}
        accessibilityLabel={options.tabBarAccessibilityLabel || label}
        testID={options.tabBarButtonTestID || (options as any).tabBarTestID}
        onPress={onPress}
        onLongPress={onLongPress}
        style={[
          styles.tabItem,
          isFocused && {
            backgroundColor: themeColors.accent,
            shadowColor: isDark ? 'transparent' : '#7A1F2B',
            elevation: isDark ? 0 : 5,
          },
        ]}
        hitSlop={8}
      >
        {icon}
        <Text
          style={[
            styles.tabLabel,
            isFocused ? { color: activeFg } : { color: iconIdle },
          ]}
          numberOfLines={1}
        >
          {label}
        </Text>
      </Pressable>
    );
  };

  const fabTop = -(FAB_SIZE / 2) + 10;

  return (
    <View
      style={[styles.tabBarWrapper, { bottom: Math.max(10, insets.bottom + 4) }]}
      pointerEvents="box-none"
    >
      <View style={styles.barRow} pointerEvents="box-none">
        <View
          style={[
            styles.barShell,
            isDark && {
              shadowColor: 'transparent',
              elevation: 0,
            },
          ]}
          onLayout={onBarLayout}
        >
          <Svg
            width={barWidth}
            height={BAR_HEIGHT}
            style={styles.barSvg}
            pointerEvents="none"
          >
            <Path
              d={notchedBarPath(barWidth, BAR_HEIGHT)}
              fill={barFill}
              stroke={barStroke}
              strokeWidth={1.5}
            />
          </Svg>

          <View style={styles.tabsRow} pointerEvents="box-none">
            <View style={styles.sideGroup}>{leftRoutes.map(renderTab)}</View>
            <View style={styles.centerSpacer} />
            <View style={styles.sideGroup}>{rightRoutes.map(renderTab)}</View>
          </View>

          <Pressable
            style={[
              styles.syncFab,
              {
                top: fabTop,
                backgroundColor: themeColors.accent,
                borderColor: barFill,
                shadowColor: isDark ? 'transparent' : '#7A1F2B',
                elevation: isDark ? 0 : 18,
              },
              pendingSyncCount > 0 && {
                backgroundColor: isDark ? themeColors.accent : '#9B2C3A',
              },
            ]}
            onPress={handleSync}
            disabled={syncing || autoSyncing}
            accessibilityRole="button"
            accessibilityLabel="Sync results to Admin"
          >
            {syncing || autoSyncing ? (
              <ActivityIndicator size="small" color={activeFg} />
            ) : (
              <>
                <RefreshCw size={21} color={activeFg} strokeWidth={2.7} />
                <Text style={[styles.syncFabLabel, { color: activeFg }]}>Sync</Text>
              </>
            )}
            {pendingSyncCount > 0 && !syncing && !autoSyncing && (
              <View
                style={[
                  styles.syncFabBadge,
                  {
                    backgroundColor: isDark ? themeColors.modal : '#FFFFFF',
                    borderColor: themeColors.accent,
                  },
                ]}
              >
                <Text style={[styles.syncFabBadgeText, { color: themeColors.accent }]}>
                  {pendingSyncCount > 99 ? '99+' : pendingSyncCount}
                </Text>
              </View>
            )}
          </Pressable>
        </View>
      </View>
    </View>
  );
}

export default function ProctorTabsLayout() {
  const segments = useSegments();
  const router = useRouter();
  const [pendingSyncCount, setPendingSyncCount] = useState(0);
  const [autoSyncing, setAutoSyncing] = useState(false);

  const refreshPending = useCallback(async () => {
    try {
      const pending = await OfflineStore.pendingResults();
      setPendingSyncCount(pending.length);
      setAutoSyncing(pending.some((result) => result.sync_status === 'syncing'));
    } catch (error) {
      console.error('[RESULT SYNC] Unable to read the persistent result queue:', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const checkPending = async () => {
      try {
        const pending = await OfflineStore.pendingResults();
        if (!cancelled) {
          setPendingSyncCount(pending.length);
          setAutoSyncing(pending.some((result) => result.sync_status === 'syncing'));
        }
      } catch (error) {
        console.error('[RESULT SYNC] Unable to read the persistent result queue:', {
          errorName: error instanceof Error ? error.name : 'UnknownError',
        });
      }
    };

    void checkPending();
    const resultsSubscription = DeviceEventEmitter.addListener(
      RESULTS_CHANGED_EVENT,
      () => void checkPending(),
    );
    const interval = setInterval(checkPending, 3000);
    return () => {
      cancelled = true;
      resultsSubscription.remove();
      clearInterval(interval);
    };
  }, [segments]);

  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      // A logout resets auth immediately, but this listener can remain mounted
      // briefly while the nested navigator changes from tabs to Login. Never
      // route a stale back event to a protected tab during that transition.
      if (!useProctorStore.getState().profile) {
        console.info('[PROCTOR NAVIGATION] Ignoring tab back after logout');
        return true;
      }
      const currentTab = segments[segments.length - 1];
      if (currentTab && currentTab !== 'dashboard') {
        router.replace('/(proctor)/(tabs)/dashboard');
        return true;
      }
      void ExamSecurityService.moveTaskToBackground();
      return true;
    });
    return () => subscription.remove();
  }, [router, segments]);

  return (
    <Tabs
      tabBar={(props) => (
        <CustomCapsuleTabBar
          {...props}
          pendingSyncCount={pendingSyncCount}
          autoSyncing={autoSyncing}
          onSyncComplete={refreshPending}
        />
      )}
      screenOptions={{
        headerShown: false,
        tabBarAllowFontScaling: false,
      }}
    >
      <Tabs.Screen name="dashboard" options={{ title: 'Dashboard' }} />
      <Tabs.Screen name="examination" options={{ title: 'Examination' }} />
      <Tabs.Screen name="results" options={{ title: 'Results' }} />
      <Tabs.Screen name="settings" options={{ title: 'Settings' }} />
    </Tabs>
  );
}

const styles = StyleSheet.create({
  tabBarWrapper: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 999,
  },
  barRow: {
    width: '100%',
    alignItems: 'center',
    paddingTop: FAB_SIZE / 2 + 6,
  },
  barShell: {
    width: '92%',
    maxWidth: 400,
    minWidth: 310,
    height: BAR_HEIGHT,
    position: 'relative',
    alignItems: 'center',
    justifyContent: 'center',
    ...Platform.select({
      ios: {
        shadowColor: '#1A1210',
        shadowOffset: { width: 0, height: 10 },
        shadowOpacity: 0.28,
        shadowRadius: 18,
      },
      android: {
        elevation: 18,
      },
      web: {
        boxShadow: '0px 12px 32px rgba(26, 18, 16, 0.28)',
      },
    }),
  },
  barSvg: {
    position: 'absolute',
    left: 0,
    top: 0,
  },
  tabsRow: {
    ...StyleSheet.absoluteFillObject,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 6,
    paddingTop: 4,
    zIndex: 1,
  },
  sideGroup: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-evenly',
  },
  centerSpacer: {
    width: FAB_SIZE + NOTCH_GAP * 2,
  },
  tabItem: {
    minWidth: 52,
    height: 56,
    borderRadius: 16,
    paddingHorizontal: 4,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
    backgroundColor: 'transparent',
  },
  tabItemActive: {
    borderRadius: 16,
  },
  tabLabel: {
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.15,
  },
  syncFab: {
    position: 'absolute',
    zIndex: 3,
    width: FAB_SIZE,
    height: FAB_SIZE,
    borderRadius: FAB_SIZE / 2,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 1,
    borderWidth: 4,
  },
  syncFabPending: {},
  syncFabLabel: {
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 0.2,
    marginTop: -1,
  },
  syncFabBadge: {
    position: 'absolute',
    top: -2,
    right: -2,
    borderRadius: 10,
    minWidth: 20,
    height: 20,
    paddingHorizontal: 4,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1.5,
  },
  syncFabBadgeText: {
    fontSize: 10,
    fontWeight: '800',
  },
});
