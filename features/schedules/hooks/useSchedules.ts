import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
import * as Network from 'expo-network';
import { QUERY_KEYS } from '@/shared/constants';
import { ScheduleRepository } from '@/features/schedules/repositories/ScheduleRepository';
import { traceEvent } from '@/shared/utils/debugDiagnostics';

export function useSchedules(enabled = true) {
  const queryClient = useQueryClient();
  const [refreshAttempt, setRefreshAttempt] = useState(0);
  const query = useQuery({
    queryKey: QUERY_KEYS.schedules,
    queryFn: async () => {
      const startedAt = Date.now();
      traceEvent('schedules.local.start');
      try {
        const schedules = await ScheduleRepository.getLocalSchedules();
        traceEvent('schedules.local.end', { count: schedules.length, source: 'pack+saved-catalog', elapsedMs: Date.now() - startedAt });
        return schedules;
      } catch (error) {
        traceEvent('schedules.local.error', { message: error instanceof Error ? error.message : String(error), elapsedMs: Date.now() - startedAt });
        throw error;
      }
    },
    enabled,
    staleTime: 30_000,
    retry: false,
  });

  useEffect(() => {
    if (!enabled) {
      return undefined;
    }
    let active = true;
    const refresh = async () => {
      const network = await Network.getNetworkStateAsync().catch(() => null);
      traceEvent('schedules.network', { isConnected: network?.isConnected ?? null, isInternetReachable: network?.isInternetReachable ?? null, type: network?.type ?? null, ipAddress: (network as { details?: { ipAddress?: string | null } } | null)?.details?.ipAddress ?? null });
      if (!active) return;
      if (network?.isInternetReachable !== true) return;
      try {
        const startedAt = Date.now();
        traceEvent('schedules.api.start');
        await ScheduleRepository.refreshSchedulesFromCloud();
        const schedules = await ScheduleRepository.getLocalSchedules();
        traceEvent('schedules.api.end', { count: schedules.length, elapsedMs: Date.now() - startedAt });
        if (active) {
          queryClient.setQueryData(QUERY_KEYS.schedules, schedules);
        }
      } catch (error) {
        traceEvent('schedules.api.error', { message: error instanceof Error ? error.message : String(error) });
        // A cloud failure never changes the local schedule result into an error.
      }
    };
    void refresh();
    const interval = setInterval(() => void refresh(), 30_000);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [enabled, queryClient, refreshAttempt]);

  const retryCloudRefresh = useCallback(
    () => setRefreshAttempt((attempt) => attempt + 1),
    [],
  );

  return {
    data: query.data,
    isLoading: query.isLoading,
    isError: query.isError,
    refetch: query.refetch,
    retryCloudRefresh,
  };
}

export function useSessions(scheduleId?: string) {
  return useQuery({
    queryKey: QUERY_KEYS.sessions(scheduleId ?? ''),
    queryFn: () => ScheduleRepository.getSessionsBySchedule(scheduleId!),
    enabled: Boolean(scheduleId),
    networkMode: 'always',
  });
}

export function useRooms(sessionId?: string, enabled = true) {
  return useQuery({
    queryKey: QUERY_KEYS.rooms(sessionId ?? ''),
    queryFn: () => ScheduleRepository.getRoomsBySession(sessionId!),
    enabled: Boolean(sessionId) && enabled,
    refetchInterval: 2000,
    retry: (count, error) => {
      const status = (error as { status?: number })?.status;
      if (status === 401 || status === 403) return false;
      return count < 1;
    },
  });
}
