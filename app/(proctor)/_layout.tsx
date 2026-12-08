import React, { useEffect } from 'react';
import { Stack } from 'expo-router';
import { useAppTheme } from '@/shared/hooks/useAppTheme';
import { useProctorStore } from '@/features/proctors/stores/proctorStore';
import { AuthRepository } from '@/features/authentication/repositories/AuthRepository';
import * as Network from 'expo-network';
import { traceEvent } from '@/shared/utils/debugDiagnostics';

/**
 * Auth switch: logged-out proctors stay on a real Stack (Login only) so hardware
 * back can pop to Landing. Logged-in proctors see tabs + pushed screens.
 * Do not render Login as a detached child — that broke goBack() after logout.
 */
export default function ProctorRootLayout() {
  const { colors } = useAppTheme();
  const profile = useProctorStore((s) => s.profile);

  useEffect(() => {
    let active = true;
    void (async () => {
      const startedAt = Date.now();
      traceEvent('auth.bootstrap.start');
      try {
        if (useProctorStore.getState().profile) {
          traceEvent('auth.bootstrap.decision', { source: 'memory', authenticated: true, elapsedMs: Date.now() - startedAt });
          return;
        }
        const storageStartedAt = Date.now();
        const cachedSession = await AuthRepository.getCachedSessionFast();
        traceEvent('auth.storage.read.end', { cachedSession: Boolean(cachedSession), elapsedMs: Date.now() - storageStartedAt });
        if (!active) return;
        if (cachedSession) {
          useProctorStore.getState().setProfile(cachedSession);
        }

        traceEvent('auth.bootstrap.decision', { source: cachedSession ? 'storage' : 'none', authenticated: Boolean(cachedSession), elapsedMs: Date.now() - startedAt });
        if (!cachedSession) return;

        const network = await Network.getNetworkStateAsync().catch(() => null);
        traceEvent('auth.network', { isConnected: network?.isConnected ?? null, isInternetReachable: network?.isInternetReachable ?? null, type: network?.type ?? null, ipAddress: (network as { details?: { ipAddress?: string | null } } | null)?.details?.ipAddress ?? null });
        if (!active || network?.isInternetReachable !== true) return;

        traceEvent('auth.session.verify.start');
        const verifiedSession = await AuthRepository.getSession();
        traceEvent('auth.session.verify.end', { found: Boolean(verifiedSession) });
        if (!active) return;
        const currentProfile = useProctorStore.getState().profile;
        if (currentProfile?.token !== cachedSession.token) return;
        useProctorStore.getState().setProfile(verifiedSession);
      } catch (err) {
        traceEvent('auth.bootstrap.error', { message: err instanceof Error ? err.message : String(err) });
        console.warn('[PROCTOR AUTH] Session hydrate failed:', err);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const stackOptions = {
    headerShown: false,
    contentStyle: { flex: 1, backgroundColor: colors.background },
    animation: 'fade' as const,
    animationDuration: 200,
  };

  if (!profile) {
    return (
      <Stack key="logged-out" initialRouteName="login" screenOptions={stackOptions}>
        <Stack.Screen name="login" options={{ animation: 'none' }} />
        <Stack.Screen name="index" />
      </Stack>
    );
  }

  return (
    <Stack
      key="authenticated"
      screenOptions={{
        headerShown: false,
        contentStyle: { flex: 1, backgroundColor: colors.background },
        animation: 'fade',
        animationDuration: 200,
      }}
    >
      <Stack.Screen name="(tabs)" />
      <Stack.Screen name="index" />
      <Stack.Screen name="login" options={{ animation: 'none' }} />
      <Stack.Screen name="account" />
      <Stack.Screen name="lobby" />
      <Stack.Screen name="room" />
      <Stack.Screen name="rooms" />
      <Stack.Screen name="sessions" />
      <Stack.Screen name="notifications" />
    </Stack>
  );
}
