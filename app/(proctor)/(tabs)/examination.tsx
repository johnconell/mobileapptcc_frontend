import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import {
  FlatList,
  Text,
  View,
  StyleSheet,
  Alert,
  LayoutAnimation,
  Platform,
  UIManager,
  Modal,
  Pressable,
  TextInput,
  ActivityIndicator,
} from 'react-native';
import { useRouter, useFocusEffect, useRootNavigation } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Network from 'expo-network';
import { useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Bell,
  ChevronDown,
  CheckCircle2,
  Database,
  DoorOpen,
  LockKeyhole,
  LogOut,
  RefreshCw,
  Search,
  X,
} from 'lucide-react-native';
import { Card, Button, EmptyState, StatusChip } from '@/shared/components/ui';
import { Skeleton, SkeletonCard } from '@/shared/components/ui/Skeleton';
import { useSkeletonLoadingTimeout } from '@/components/skeleton';
import { ProctorScheduleRow, type ScheduleEntry } from '@/features/schedules/components/ProctorScheduleRow';
import { MyExaminationSchedule } from '@/features/schedules/components/MyExaminationSchedule';
import { useSchedules } from '@/features/schedules/hooks/useSchedules';
import {
  getServerClockEstimate,
  ScheduleRepository,
  type OfficialExaminationDay,
} from '@/features/schedules/repositories/ScheduleRepository';
import { LobbyRepository } from '@/features/lobby/repositories/LobbyRepository';
import { QUERY_KEYS } from '@/shared/constants';
import { useProctorStore } from '@/features/proctors/stores/proctorStore';
import { isLocalApiMode } from '@/features/local-testing/localMode';
import { seedLocalTestData } from '@/features/local-testing/localApiStore';
import {
  ensureExamPackCached,
  evaluateProctorPackUpdate,
} from '@/features/synchronization/services/ensureExamPack';
import { OfflineStore } from '@/features/synchronization/services/offlineStore';
import { OfflineExamRepository } from '@/features/synchronization/services/offlineExamRepository';
import { resolvePackNoticeAfterRefresh } from '@/features/synchronization/services/packRefreshStatus';
import { assertCampusWifiForJoin } from '@/features/monitoring/services/campusWifiGate';
import { shadows } from '@/shared/theme';
import type { ExamSchedule, ExamSession } from '@/shared/types';
import { confirmProctorLogout, resetProctorNavigationToLogin } from '@/features/authentication/utils/confirmProctorLogout';
import { useHardwareBack } from '@/shared/hooks/useHardwareBack';
import { useAppTheme } from '@/shared/hooks/useAppTheme';
import { useScheduleRedesignTheme } from '@/features/schedules/components/scheduleRedesignTheme';
import { userFacingError } from '@/shared/utils/userFacingError';
import { ApiError } from '@/shared/services/api';
import { getExamPackBannerState } from '@/features/proctors/utils/proctorStatusLabels';
import { handleProctorSessionExpired } from '@/features/authentication/services/proctorSessionExpiry';
import { traceEvent } from '@/shared/utils/debugDiagnostics';
import { extractNumericScheduleId, matchOpenedRoom } from '@/features/schedules/utils/examScheduleStatus';
import {
  compareScheduleTimeline,
  formatManilaMonth,
  formatManilaScheduleDate,
  formatScheduleOpeningTime,
  getManilaDateIso,
  getProctorScheduleAvailability,
  getScheduleTimelinePhase,
  splitScheduleDays,
} from '@/features/schedules/utils/proctorScheduleWindow';

if (Platform.OS === 'android' && UIManager.setLayoutAnimationEnabledExperimental) {
  UIManager.setLayoutAnimationEnabledExperimental(true);
}

type PackSummary = Awaited<ReturnType<typeof OfflineStore.getPackSummary>>;
const SCHEDULE_ENTRIES_QUERY_KEY = ['proctor', 'schedule-entries'] as const;

type SelectedSlotDetails = {
  session: ExamSession;
  schedule: ExamSchedule;
  sidNum: number;
  roomId: number;
  roomName: string;
  capacity: number;
  isOpened: boolean;
  isEnded: boolean;
  openedCode: string;
  openedStatus: 'lobby_open' | 'in_progress' | 'ended';
};

export default function ProctorExaminationTabScreen() {
  const router = useRouter();
  const rootNavigation = useRootNavigation();
  const insets = useSafeAreaInsets();
  const { colors, isDark } = useAppTheme();
  const scheduleTheme = useScheduleRedesignTheme();
  const queryClient = useQueryClient();
  const profile = useProctorStore((s) => s.profile);
  const setSelectedSchedule = useProctorStore((s) => s.setSelectedSchedule);
  const setSelectedSession = useProctorStore((s) => s.setSelectedSession);
  const schedulesQuery = useSchedules(Boolean(profile));
  const [refreshing, setRefreshing] = useState(false);
  const [internetAvailable, setInternetAvailable] = useState<boolean | null>(null);
  const [pack, setPack] = useState<PackSummary | null>(null);
  const [packReadError, setPackReadError] = useState<string | null>(null);
  const [openedRooms, setOpenedRooms] = useState<
    Record<string, { code: string; openedAt: string; status: 'lobby_open' | 'in_progress' | 'ended' }>
  >({});

  // Search state
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  // Open Room Modal State
  const [openModalVisible, setOpenModalVisible] = useState(false);
  const [selectedSlot, setSelectedSlot] = useState<SelectedSlotDetails | null>(null);
  const [busy, setBusy] = useState(false);
  const [seeding, setSeeding] = useState(false);

  // Tracks multiple expanded schedules simultaneously
  const [scheduleEntries, setScheduleEntries] = useState<ScheduleEntry[]>(
    () => queryClient.getQueryData<ScheduleEntry[]>(SCHEDULE_ENTRIES_QUERY_KEY) ?? [],
  );
  const [officialDays, setOfficialDays] = useState<OfficialExaminationDay[]>([]);
  const [scheduleEntriesLoading, setScheduleEntriesLoading] = useState(false);
  const [scheduleEntriesError, setScheduleEntriesError] = useState<string | null>(null);
  const [scheduleEntriesAttempt, setScheduleEntriesAttempt] = useState(0);
  const [expandedMonths, setExpandedMonths] = useState<Set<string>>(new Set());
  const [lockedSchedule, setLockedSchedule] = useState<{
    date: string;
    entries: ScheduleEntry[];
    upcoming: boolean;
  } | null>(null);
  const [showLockedDetails, setShowLockedDetails] = useState(false);
  const scheduleListRef = useRef<FlatList<{ key: string; title: string; kind: string }> | null>(null);

  const [todayStatus, setTodayStatus] = useState<{
    downloadedToday: boolean;
    packDate: string | null;
    today: string;
  }>({
    downloadedToday: false,
    packDate: null,
    today: getManilaDateIso(Date.now()),
  });
  const [packNotice, setPackNotice] = useState<{
    updateRequired: boolean;
    message: string;
    rescheduledSince: number;
    rescheduledToday: number;
    questionsChangedSince: number;
    questionsChangedToday: number;
    reason: 'reschedule' | 'questions' | 'fingerprint' | 'stale_day' | null;
  }>({
    updateRequired: false,
    message: '',
    rescheduledSince: 0,
    rescheduledToday: 0,
    questionsChangedSince: 0,
    questionsChangedToday: 0,
    reason: null,
  });
  const packUpdateInFlightRef = useRef(false);
  const lastAutomaticPackAttemptAtRef = useRef(0);
  const previousInternetReachableRef = useRef<boolean | null>(null);
  const packUpdateBlocksNewRoom =
    packNotice.updateRequired &&
    (packNotice.reason !== 'stale_day' || internetAvailable === true);

  const refreshPackData = useCallback(async () => {
    try {
      const [summary, today, rooms] = await Promise.all([
        OfflineStore.getPackSummary(),
        OfflineStore.isPackDownloadedToday(),
        OfflineStore.getOpenedRooms(),
      ]);
      setPackReadError(null);
      setPack(summary);
      setTodayStatus(today);
      setOpenedRooms(rooms);
      setPackNotice((current) =>
        resolvePackNoticeAfterRefresh(current, today.downloadedToday, {
          checked: false,
          updateRequired: false,
          message: '',
          rescheduledSince: 0,
          rescheduledToday: 0,
          questionsChangedSince: 0,
          questionsChangedToday: 0,
          reason: null,
        }),
      );

      const status = await OfflineExamRepository.checkPackUpdateStatus();
      if (status.sessionExpired) return;
      setPackNotice((current) =>
        resolvePackNoticeAfterRefresh(current, today.downloadedToday, status),
      );
      const updateRequired = status.updateRequired || !today.downloadedToday;
      if (
        !updateRequired ||
        (!status.checked && today.downloadedToday) ||
        packUpdateInFlightRef.current ||
        Date.now() - lastAutomaticPackAttemptAtRef.current < 60_000
      ) return;
      const network = await Network.getNetworkStateAsync().catch(() => null);
      if (network?.isInternetReachable !== true) return;

      const hasActiveRoom = Object.values(rooms).some(
        (room) => room.status === 'lobby_open' || room.status === 'in_progress',
      );
      if (hasActiveRoom) {
        setPackNotice((current) => ({
          ...current,
          message: 'An examination room is active. Finish the active room before updating the exam pack.',
        }));
        return;
      }

      lastAutomaticPackAttemptAtRef.current = Date.now();
      packUpdateInFlightRef.current = true;
      setRefreshing(true);
      try {
        const update = await ensureExamPackCached({
          force: true,
          includeAuth: true,
          allowCacheFallback: false,
        });
        if (update.sessionExpired) return;
        if (!update.ok) throw new Error(update.message);

        await queryClient.invalidateQueries({ queryKey: QUERY_KEYS.schedules });
        const [freshSummary, freshToday, freshRooms] = await Promise.all([
          OfflineStore.getPackSummary(),
          OfflineStore.isPackDownloadedToday(),
          OfflineStore.getOpenedRooms(),
        ]);
        setPack(freshSummary);
        setTodayStatus(freshToday);
        setOpenedRooms(freshRooms);
        const freshStatus = await OfflineExamRepository.checkPackUpdateStatus();
        if (freshStatus.sessionExpired) return;
        setPackNotice((current) =>
          resolvePackNoticeAfterRefresh(current, freshToday.downloadedToday, freshStatus),
        );
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) return;
        const message = error instanceof Error ? error.message : 'Unknown download error.';
        console.error('[EXAM SCHEDULES] Automatic exam pack update failed:', {
          errorName: error instanceof Error ? error.name : 'UnknownError',
          message,
        });
        setPackNotice((current) => ({
          ...current,
          message: `${current.message || 'Exam pack status could not be refreshed.'} Automatic update failed: ${message}`,
        }));
      } finally {
        packUpdateInFlightRef.current = false;
        setRefreshing(false);
      }
    } catch (error) {
      console.error('[EXAM SCHEDULES] Cached pack could not be read:', {
        errorName: error instanceof Error ? error.name : 'StorageError',
      });
      setPackReadError(error instanceof Error ? error.message : 'Saved examination data could not be read.');
    }
  }, [queryClient]);

  useEffect(() => {
    void refreshPackData();
  }, [refreshPackData]);

  useEffect(() => {
    let active = true;
    const refreshConnection = async () => {
      const state = await Network.getNetworkStateAsync().catch(() => null);
      if (!active) return;
      if (state?.isInternetReachable === true) {
        setInternetAvailable(true);
        if (previousInternetReachableRef.current === false) {
          lastAutomaticPackAttemptAtRef.current = 0;
          void refreshPackData();
        }
        previousInternetReachableRef.current = true;
      }
      else if (state?.isInternetReachable === false || state?.isConnected === false) {
        setInternetAvailable(false);
        previousInternetReachableRef.current = false;
      } else {
        setInternetAvailable(null);
      }
    };
    void refreshConnection();
    const interval = setInterval(() => void refreshConnection(), 5000);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [refreshPackData]);

  useEffect(() => {
    const interval = setInterval(() => {
      if (previousInternetReachableRef.current === true) void refreshPackData();
    }, 30_000);
    return () => clearInterval(interval);
  }, [refreshPackData]);

  const [clockTick, setClockTick] = useState(0);
  useEffect(() => {
    const interval = setInterval(() => setClockTick((tick) => tick + 1), 15_000);
    return () => clearInterval(interval);
  }, []);

  const serverClockNowMs = useMemo(() => getServerClockEstimate(), [clockTick]);
  const scheduleNowMs = serverClockNowMs ?? Date.now();
  const todayIso = getManilaDateIso(scheduleNowMs);

  useEffect(() => {
    if (schedulesQuery.isLoading && !schedulesQuery.data) return;
    const schedules = schedulesQuery.data ?? [];
    let active = true;
    setScheduleEntriesLoading(schedules.length > 0);
    setScheduleEntriesError(null);
    void Promise.all(
      schedules.map(async (schedule) => {
        const sessions = await ScheduleRepository.getSessionsBySchedule(schedule.id);
        return sessions.map((session) => ({ schedule, session }));
      }),
    )
      .then((groups) => {
        if (active) {
          const entries = groups.flat();
          setScheduleEntries(entries);
          queryClient.setQueryData(SCHEDULE_ENTRIES_QUERY_KEY, entries);
          setScheduleEntriesLoading(false);
        }
      })
      .catch((error) => {
        console.error('Failed to load schedule time slots:', error);
        if (active) {
          const cachedEntries = queryClient.getQueryData<ScheduleEntry[]>(
            SCHEDULE_ENTRIES_QUERY_KEY,
          );
          if (!cachedEntries?.length) {
            setScheduleEntries([]);
            setScheduleEntriesError('Unable to load examination time slots.');
          }
          setScheduleEntriesLoading(false);
        }
      });
    return () => {
      active = false;
    };
  }, [queryClient, schedulesQuery.data, schedulesQuery.isLoading, scheduleEntriesAttempt]);

  useEffect(() => {
    let active = true;
    void ScheduleRepository.getOfficialExaminationDays().then((days) => {
      if (active) setOfficialDays(days);
    });
    return () => {
      active = false;
    };
  }, [schedulesQuery.data, scheduleEntriesAttempt]);

  const scheduleDataLoading =
    schedulesQuery.isLoading ||
    scheduleEntriesLoading;
  const scheduleLoadingTimedOut = useSkeletonLoadingTimeout(
    scheduleDataLoading,
    10_000,
    scheduleEntriesAttempt,
  );
  const showScheduleSkeleton =
    scheduleDataLoading &&
    !scheduleEntries.length &&
    !scheduleLoadingTimedOut &&
    !(
      internetAvailable !== true &&
      schedulesQuery.data?.some((schedule) => schedule.offlineReady)
    );
  const scheduleLoadingError =
    (!scheduleEntries.length && scheduleLoadingTimedOut) ||
    (!scheduleEntries.length && schedulesQuery.isError) ||
    (!scheduleEntries.length && Boolean(scheduleEntriesError));

  const retryScheduleLoading = () => {
    setScheduleEntriesError(null);
    setScheduleEntriesAttempt((attempt) => attempt + 1);
    void schedulesQuery.refetch();
    if (internetAvailable !== false) schedulesQuery.retryCloudRefresh();
  };

  useFocusEffect(
    useCallback(() => {
      void refreshPackData();
    }, [refreshPackData]),
  );

  useHardwareBack(() => {
    if (openModalVisible) {
      setOpenModalVisible(false);
      return true;
    }
    return false;
  });

  const downloadPack = async () => {
    if (packUpdateInFlightRef.current) return;

    // 1. Evaluate connectivity and pack status
    try {
      const rooms = await OfflineStore.getOpenedRooms();
      if (Object.values(rooms).some(
        (room) => room.status === 'lobby_open' || room.status === 'in_progress',
      )) {
        Alert.alert(
          'Room Active',
          'Finish the active examination room before updating the exam pack.',
        );
        return;
      }

      const netState = await Network.getNetworkStateAsync().catch(() => null);
      const decision = await evaluateProctorPackUpdate({
        isConnected: netState?.isConnected,
        isInternetReachable: netState?.isInternetReachable,
      });

      if (decision.status === 'no_internet') {
        Alert.alert(decision.title, decision.message, [{ text: 'OK', style: 'default' }]);
        return;
      }

      if (decision.status === 'already_latest') {
        Alert.alert(decision.title, decision.message, [{ text: 'OK', style: 'default' }]);
        await refreshPackData();
        return;
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        return;
      }
      Alert.alert(
        'No Internet Access',
        'You are not connected to internet access. Please connect to the internet to update the examination pack.',
        [{ text: 'OK', style: 'default' }]
      );
      return;
    }

    setRefreshing(true);
    packUpdateInFlightRef.current = true;
    try {

      // 3. Download/refresh the pack from cloud
      const result = await ensureExamPackCached({
        force: true,
        includeAuth: true,
        allowCacheFallback: false,
      });

      if (result.sessionExpired) {
        return;
      }

      await queryClient.invalidateQueries({ queryKey: QUERY_KEYS.schedules });
      await refreshPackData();
      const summary = await OfflineStore.getPackSummary();

      if (!result.ok) {
        if (/internet|network|connect|timeout|timed out|reach server/i.test(result.message)) {
          Alert.alert(
            'No Internet Access',
            'You are not connected to internet access. Please connect to the internet to update the examination pack.',
            [{ text: 'OK', style: 'default' }]
          );
        } else {
          Alert.alert('Download Failed', result.message);
        }
      } else if (result.fromCache) {
        Alert.alert(
          'Using Cached Exam Pack',
          `Could not connect to the cloud server (${result.message}).\n\nExisting offline exam pack is loaded: ${summary.students} student(s) and ${summary.questions} questions.`,
          [
            { text: 'Cancel', style: 'cancel' },
            {
              text: 'Use for Today',
              onPress: async () => {
                await OfflineStore.markPackAcknowledgedToday();
                await refreshPackData();
              },
            },
          ],
        );
      } else {
        Alert.alert(
          'Exam Pack Updated Successfully',
          `The Examination Pack has been updated to the latest version.\n\n${summary.students} student(s) and ${summary.questions} question(s) are ready on this device.`,
          [{ text: 'OK', style: 'default' }]
        );
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        return;
      }
      const msg = error instanceof Error ? error.message : String(error);
      if (/internet|network|connect|timeout|timed out|reach server/i.test(msg)) {
        Alert.alert(
          'No Internet Access',
          'You are not connected to internet access. Please connect to the internet to update the examination pack.',
          [{ text: 'OK', style: 'default' }]
        );
      } else {
        Alert.alert(
          'Update Failed',
          userFacingError(
            error,
            'Unable to download the examination pack. Check your internet connection and try again.',
          ),
        );
      }
    } finally {
      packUpdateInFlightRef.current = false;
      setRefreshing(false);
    }
  };

  const handleSeedTestData = () => {
    Alert.alert(
      'Seed Test Examination Data',
      'This will populate a live Manila examination schedule for today (active right now), assign 15 examinees, and prepare the local offline pack for Peer LAN hosting.\n\nExisting candidate attempts will be preserved.\n\nProceed?',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Seed Data',
          onPress: async () => {
            setSeeding(true);
            try {
              const res = await seedLocalTestData({
                useCurrentTimeWindow: true,
                proctorId: profile?.id ? Number(profile.id) : 901,
              });
              await queryClient.invalidateQueries({ queryKey: QUERY_KEYS.schedules });
              await schedulesQuery.refetch();
              await refreshPackData();
              Alert.alert(
                'Test Data Seeded Successfully',
                `Schedule: ${res.scheduleTitle}\nTime Window: ${res.timeSlot}\nRoom: ${res.roomName} (Cap: ${res.capacity})\nExaminees: ${res.examineesCount}\nQuestions: ${res.questionsCount}\nProctor: ${res.proctorName}\n\nThe room is ready to open immediately or host over Peer LAN.`,
              );
            } catch (err) {
              console.error('Failed to seed local test data:', {
                errorName: err instanceof Error ? err.name : 'UnknownError',
              });
              Alert.alert(
                'Seeding Failed',
                userFacingError(err, 'Unable to prepare local test data. Please try again.'),
              );
            } finally {
              setSeeding(false);
            }
          },
        },
      ],
    );
  };

  // Select a schedule first, then let the proctor choose an authorized room.
  const handleSelectTimeSlot = async (schedule: ExamSchedule, session: ExamSession) => {
    if (packUpdateInFlightRef.current) {
      Alert.alert('Updating Examination Pack', 'Please wait for the examination pack update to finish.');
      return;
    }
    const matchedOpened = matchOpenedRoom(openedRooms, session);
    if (matchedOpened?.status === 'ended') {
      Alert.alert(
        'Examination Locked',
        'This examination has already ended and is locked. It cannot be opened again.',
      );
      return;
    }
    const alreadyOpened = Boolean(matchedOpened);
    if (packUpdateBlocksNewRoom && !alreadyOpened) {
      Alert.alert(
        'Examination Pack Update Required',
        packNotice.message || 'Update the examination pack before opening a room.',
      );
      return;
    }
    setSelectedSchedule(schedule);
    setSelectedSession(session);
    router.push({
      pathname: '/(proctor)/rooms' as any,
      params: { sessionId: session.id, scheduleId: schedule.id },
    });
  };

  // Open Room or Enter Existing Lobby
  const handleConfirmRoomAction = async () => {
    if (!selectedSlot) return;
    if (!selectedSlot.isOpened && packUpdateInFlightRef.current) {
      Alert.alert('Updating Examination Pack', 'Please wait for the examination pack update to finish.');
      return;
    }
    if (
      !selectedSlot.isOpened &&
      packUpdateBlocksNewRoom
    ) {
      Alert.alert(
        'Examination Pack Update Required',
        packNotice.message || 'Update the examination pack before opening a room.',
      );
      return;
    }

    const availability = getProctorScheduleAvailability(
      {
        date: selectedSlot.schedule.examinationDateIso || selectedSlot.schedule.examinationDate,
        startTime: selectedSlot.session.startTime,
        endTime: selectedSlot.session.endTime,
        timeLabel: selectedSlot.session.timeLabel,
      },
      scheduleNowMs,
      todayIso,
    );
    if (!selectedSlot.isOpened && availability !== 'available') return;

    // Target route params
    const queryParams: Record<string, string> = {
      sessionId: selectedSlot.session.id,
      roomId: String(selectedSlot.roomId),
      scheduleId: String(selectedSlot.sidNum),
      roomName: selectedSlot.roomName,
      roomCode: selectedSlot.openedCode,
      roomStatus: selectedSlot.openedStatus,
    };

    // If already open, enter directly without re-initializing
    if (selectedSlot.isOpened) {
      setOpenModalVisible(false);
      router.replace(`/(proctor)/lobby?${new URLSearchParams(queryParams).toString()}` as any);
      return;
    }

    // If already ended, go to results
    if (selectedSlot.isEnded) {
      setOpenModalVisible(false);
      router.push('/(proctor)/(tabs)/results');
      return;
    }

    // Otherwise, validate and open room
    const executeOpenRoom = async () => {
      setBusy(true);
      const openStartedAt = Date.now();
      traceEvent('room.open.start', { scheduleId: selectedSlot.sidNum, roomId: selectedSlot.roomId });
      try {
        // 2. Wi-Fi check
        const { PeerExamClient } = await import('@/features/examinations/services/peerExamClient');
        traceEvent('room.open.peer-client-clear.start');
        await PeerExamClient.clear();
        traceEvent('room.open.peer-client-clear.end');
        traceEvent('room.open.pack-check.start');
        const hasPack = await OfflineStore.hasPack();
        traceEvent('room.open.pack-check.end', { hasPack });
        traceEvent('room.open.wifi-check.start', { requiresServer: !hasPack });
        const wifiCheck = await assertCampusWifiForJoin({ requireServer: !hasPack, isProctor: true });
        traceEvent('room.open.wifi-check.end', { ok: wifiCheck.ok, reason: wifiCheck.ok ? null : wifiCheck.message });

        if (!wifiCheck.ok) {
          Alert.alert(
            'Unable to Open Room',
            wifiCheck.message ?? 'Please connect to the examination Wi-Fi network and try again.',
          );
          return;
        }

        // 3. Ensure lobby / open room
        traceEvent('room.open.ensure-lobby.start', { source: hasPack ? 'offline-pack' : 'cloud-or-existing' });
        const snapshot = await LobbyRepository.ensureLobby(
          selectedSlot.session.id,
          undefined,
          String(selectedSlot.roomId),
        );
        traceEvent('room.open.ensure-lobby.end', { status: snapshot?.status ?? null, elapsedMs: Date.now() - openStartedAt });

        // 4. Update opened rooms
        const updatedOpened = await OfflineStore.getOpenedRooms();
        setOpenedRooms(updatedOpened);

        const openedKey = `${selectedSlot.sidNum}:${selectedSlot.roomId}`;
        const newOpened = updatedOpened[openedKey];
        queryParams.roomCode = queryParams.roomCode || newOpened?.code || snapshot?.examinationCode || '';
        queryParams.roomStatus = newOpened?.status || 'lobby_open';

        setOpenModalVisible(false);
        router.replace(`/(proctor)/lobby?${new URLSearchParams(queryParams).toString()}` as any);
      } catch (err) {
        traceEvent('room.open.error', { message: err instanceof Error ? err.message : String(err), elapsedMs: Date.now() - openStartedAt });
        console.error('Failed to open examination room:', {
          errorName: err instanceof Error ? err.name : 'UnknownError',
        });
        Alert.alert(
          'Unable to Open Room',
          userFacingError(err, 'Unable to open this examination room. Check the room data and local Wi-Fi, then try again.'),
        );
      } finally {
        traceEvent('room.open.end', { elapsedMs: Date.now() - openStartedAt });
        setBusy(false);
      }
    };

    setBusy(true);
    try {
      // 1. Pack download check
      const todayCheck = await OfflineStore.isPackDownloadedToday();
      const hasPack = await OfflineStore.hasPack();

      if (!todayCheck.downloadedToday) {
        setBusy(false);
        if (hasPack) {
          Alert.alert(
            "Today's Exam Module",
            `The examination module on this device was cached on ${todayCheck.packDate ?? 'a previous session'}.\n\nWould you like to open the room with this cached module, or download the latest update?`,
            [
              { text: 'Cancel', style: 'cancel' },
              {
                text: 'Use Cached Pack',
                onPress: async () => {
                  await OfflineStore.markPackAcknowledgedToday();
                  await refreshPackData();
                  void executeOpenRoom();
                },
              },
              {
                text: 'Download Latest',
                onPress: () => {
                  setOpenModalVisible(false);
                  void downloadPack();
                },
              },
            ],
          );
          return;
        }

        Alert.alert(
          "Download Exam Module Required",
          `You must download today's latest examination module and passkeys before opening an examination room.`,
          [
            { text: 'Cancel', style: 'cancel' },
            {
              text: 'Download Now',
              onPress: () => {
                setOpenModalVisible(false);
                void downloadPack();
              },
            },
          ],
        );
        return;
      }

      void executeOpenRoom();
    } catch (err) {
      setBusy(false);
      console.error('Validation error before opening room:', {
        errorName: err instanceof Error ? err.name : 'UnknownError',
      });
      Alert.alert(
        'Validation Error',
        userFacingError(err, 'Unable to validate the examination room setup. Please try again.'),
      );
    }
  };

  const filteredSchedules = useMemo(() => {
    const list = schedulesQuery.data ?? [];
    if (!searchQuery.trim()) return list;
    const q = searchQuery.toLowerCase().trim();
    return list.filter((item) => {
      const matchName = (item.name || '').toLowerCase().includes(q);
      const matchDate = (item.examinationDate || '').toLowerCase().includes(q);
      const matchVenue = (item.venue || '').toLowerCase().includes(q);
      const matchTime = (item.timeLabel || '').toLowerCase().includes(q);
      return matchName || matchDate || matchVenue || matchTime;
    });
  }, [schedulesQuery.data, searchQuery]);

  const visibleScheduleIds = useMemo(
    () => new Set(filteredSchedules.map((schedule) => schedule.id)),
    [filteredSchedules],
  );
  const visibleEntries = useMemo(
    () => scheduleEntries.filter((entry) => visibleScheduleIds.has(entry.schedule.id)),
    [scheduleEntries, visibleScheduleIds],
  );
  const dayGroups = useMemo(() => {
    const groups = new Map<string, ScheduleEntry[]>();
    for (const entry of visibleEntries) {
      const date = String(
        entry.schedule.examinationDateIso || entry.schedule.examinationDate,
      ).slice(0, 10);
      const group = groups.get(date) ?? [];
      group.push(entry);
      groups.set(date, group);
    }
    for (const group of groups.values()) {
      group.sort((a, b) =>
        compareScheduleTimeline(
          {
            date: String(a.schedule.examinationDateIso || a.schedule.examinationDate).slice(0, 10),
            startTime: a.session.startTime,
            endTime: a.session.endTime,
            timeLabel: a.session.timeLabel,
          },
          {
            date: String(b.schedule.examinationDateIso || b.schedule.examinationDate).slice(0, 10),
            startTime: b.session.startTime,
            endTime: b.session.endTime,
            timeLabel: b.session.timeLabel,
          },
          scheduleNowMs,
        ),
      );
    }
    return groups;
  }, [visibleEntries, scheduleNowMs]);

  const orderedDays = splitScheduleDays(dayGroups, todayIso);
  const todayEntries = orderedDays.today;
  const upcomingDays = orderedDays.upcoming;
  const currentMonthDays = orderedDays.currentMonthPrevious;
  const olderMonthGroups = orderedDays.previousMonths;
  const hasPreviousDays =
    currentMonthDays.length > 0 || olderMonthGroups.some(([, days]) => days.length > 0);
  const scheduleSections = useMemo(
    () => [{ key: 'my-schedule', title: 'My Schedule', kind: 'schedule' }],
    [],
  );

  const lockedDayStatus = (entries: ScheduleEntry[]) =>
    entries.some(
      ({ schedule, session }) =>
        session.historyStatus === 'completed' ||
        schedule.status === 'completed' ||
        matchOpenedRoom(openedRooms, session)?.status === 'ended',
    )
      ? 'Completed'
      : 'Missed';

  const selectedAvailability = selectedSlot
    ? getProctorScheduleAvailability(
        {
          date: selectedSlot.schedule.examinationDateIso || selectedSlot.schedule.examinationDate,
          startTime: selectedSlot.session.startTime,
          endTime: selectedSlot.session.endTime,
          timeLabel: selectedSlot.session.timeLabel,
        },
        scheduleNowMs,
        todayIso,
      )
    : 'checking';
  const selectedOpenTime = selectedSlot
    ? formatScheduleOpeningTime({
        date: selectedSlot.schedule.examinationDateIso || selectedSlot.schedule.examinationDate,
        startTime: selectedSlot.session.startTime,
        timeLabel: selectedSlot.session.timeLabel,
      })
    : null;

  const toggleMonth = (month: string) => {
    setExpandedMonths((previous) => {
      const next = new Set(previous);
      if (next.has(month)) next.delete(month);
      else next.add(month);
      return next;
    });
  };

  const showLockedSchedule = (date: string, entries: ScheduleEntry[]) => {
    setLockedSchedule({ date, entries, upcoming: date > todayIso });
    setShowLockedDetails(false);
  };

  const lockedScheduleMessage = lockedSchedule
    ? lockedSchedule.upcoming
      ? `You can only open today's schedule (${formatManilaScheduleDate(todayIso, true)}). This schedule is for ${formatManilaScheduleDate(lockedSchedule.date)}. It will be available on that day.`
      : `You can only open today's schedule (${formatManilaScheduleDate(todayIso, true)}). This schedule is for ${formatManilaScheduleDate(lockedSchedule.date)}, so it is view only.`
    : '';

  const scheduleName = selectedSlot
    ? selectedSlot.schedule.name.replace(/Entrance\s+Examination/gi, '').trim() ||
      selectedSlot.schedule.name
    : 'Examination Schedule';

  return (
    <View style={[styles.screen, { paddingTop: insets.top, backgroundColor: scheduleTheme.background }]}>
      {/* 1. REFERENCE HEADER NAV BAR (Avatar on Left, Search/Logout on Right) */}
      <View style={[styles.navBar, { backgroundColor: scheduleTheme.background }]}>
        {/* Proctor Avatar Circle */}
        <View style={[styles.navAvatarCircle, { backgroundColor: scheduleTheme.surface, borderColor: scheduleTheme.border }]}>
          <Text style={[styles.navAvatarText, { color: scheduleTheme.text }]}>
            {profile?.displayName
              ? profile.displayName
                  .split(' ')
                  .map((n) => n[0])
                  .join('')
                  .slice(0, 2)
                  .toUpperCase()
              : 'P1'}
          </Text>
        </View>

        {/* Right Icon Actions: Update Pack, Search & Logout */}
        <View style={styles.navRightRow}>
          <Pressable
            accessibilityRole="button"
            style={[
              styles.navIconBtn,
              { backgroundColor: scheduleTheme.surface, borderColor: scheduleTheme.border },
              refreshing && { opacity: 0.6 },
            ]}
            onPress={() => void downloadPack()}
            accessibilityLabel="Update Examination Pack"
            hitSlop={8}
            disabled={refreshing}
          >
            {refreshing ? (
              <ActivityIndicator size="small" color={scheduleTheme.primary} />
            ) : (
              <RefreshCw size={17} color={scheduleTheme.text} />
            )}
          </Pressable>

          <Pressable
            accessibilityRole="button"
            style={[
              styles.navIconBtn,
              {
                backgroundColor: isSearchOpen ? scheduleTheme.primary : scheduleTheme.surface,
                borderColor: isSearchOpen ? scheduleTheme.primary : scheduleTheme.border,
              },
            ]}
            onPress={() => setIsSearchOpen(!isSearchOpen)}
            accessibilityLabel="Search Schedules"
            hitSlop={8}
          >
            <Search size={18} color={isSearchOpen ? '#FFFFFF' : scheduleTheme.text} />
          </Pressable>

          <Pressable
            accessibilityRole="button"
            style={[styles.navIconBtn, { backgroundColor: scheduleTheme.surface, borderColor: scheduleTheme.border }]}
            onPress={() => confirmProctorLogout(undefined, undefined, undefined, () =>
              resetProctorNavigationToLogin(rootNavigation, () =>
                router.replace('/(proctor)/login'),
              ),
            )}
            accessibilityLabel="Logout"
            hitSlop={8}
          >
            <LogOut size={18} color={colors.danger} />
          </Pressable>
        </View>
      </View>

      <FlatList
        ref={scheduleListRef}
        data={scheduleSections}
        keyExtractor={(item) => item.key}
        contentContainerStyle={styles.list}
        ListHeaderComponent={
          <View style={styles.headerBlock}>
            {/* Screen Title Block */}
            <View style={[styles.screenTitleRow, { display: 'none' }]}>
              <Text style={[styles.screenHeading, { color: colors.textPrimary }]}>Examination Schedules</Text>
              <Text style={[styles.screenSubheading, { color: colors.textSecondary }]}>
                {todayStatus.downloadedToday
                  ? 'Offline Pack Ready · Updated Today'
                  : pack?.ready
                    ? "Update Required for Today's Exam"
                    : 'Download Pack Required'}
              </Text>
            </View>

            <View
              style={[
                styles.connectionChip,
                { display: 'none', backgroundColor: internetAvailable ? colors.successMuted : colors.cardMuted },
              ]}
            >
              <View
                style={[
                  styles.connectionDot,
                  { backgroundColor: internetAvailable ? colors.success : colors.textMuted },
                ]}
              />
              <Text
                style={[
                  styles.connectionText,
                  { color: internetAvailable ? colors.success : colors.textSecondary },
                ]}
              >
                {internetAvailable
                  ? 'Online'
                  : 'Offline mode: showing downloaded schedules'}
              </Text>
            </View>

            <View style={[styles.screenTitleRow, { flexDirection: 'row', alignItems: 'flex-end', justifyContent: 'space-between', gap: 12 }]}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={[styles.screenHeading, { color: scheduleTheme.text }]}>Examination Schedules</Text>
                <Text style={[styles.screenSubheading, { color: scheduleTheme.secondaryText }]}>
                  {formatManilaScheduleDate(todayIso, true)}
                </Text>
              </View>
              <View style={[styles.connectionChip, { backgroundColor: internetAvailable ? scheduleTheme.successBackground : scheduleTheme.dangerBackground }]}>
                <View style={[styles.connectionDot, { backgroundColor: internetAvailable ? scheduleTheme.successText : scheduleTheme.dangerText }]} />
                <Text style={[styles.connectionText, { color: internetAvailable ? scheduleTheme.successText : scheduleTheme.dangerText }]}>
                  {internetAvailable ? 'Online' : 'Offline'}
                </Text>
              </View>
            </View>

            {/* Expandable Search Input */}
            {isSearchOpen && (
              <View style={[styles.searchPillContainer, { backgroundColor: colors.card, borderColor: colors.cardBorder }]}>
                <Search size={16} color={colors.textMuted} />
                <TextInput
                  style={[styles.searchInput, { color: colors.textPrimary }]}
                  placeholder="Search schedules, rooms, venues…"
                  placeholderTextColor={colors.textMuted}
                  value={searchQuery}
                  onChangeText={setSearchQuery}
                  autoCapitalize="none"
                  autoCorrect={false}
                />
                {searchQuery.length > 0 && (
                  <Pressable onPress={() => setSearchQuery('')} hitSlop={8}>
                    <X size={15} color={colors.textMuted} />
                  </Pressable>
                )}
              </View>
            )}

            {/* TOP ACTION CARD: UPDATE EXAMINATION PACK */}
            <View
              style={[
                styles.topPackActionCard,
                {
                  backgroundColor: scheduleTheme.surface,
                  borderColor:
                    packNotice.updateRequired || !todayStatus.downloadedToday
                      ? isDark
                        ? colors.cardBorder
                        : '#FECACA'
                      : scheduleTheme.border,
                },
              ]}
            >
            {(() => {
              const packBanner = getExamPackBannerState({
                downloadedToday: todayStatus.downloadedToday,
                updateRequired: packNotice.updateRequired,
                hasPack: (pack?.questions ?? 0) > 0,
                internetAvailable,
                profile,
              });
              const isLatest = packBanner.status === 'latest';
              const isOffline = packBanner.status === 'offline';
              const pillBg = isLatest
                ? scheduleTheme.successBackground
                : isOffline
                  ? (isDark ? colors.cardMuted : '#FEF3C7')
                  : (isDark ? colors.dangerMuted : '#FEE2E2');
              const pillColor = isLatest
                ? scheduleTheme.successText
                : isOffline
                  ? '#B45309'
                  : colors.danger;

              return (
                <>
                  <View style={styles.topPackActionHeader}>
                    <View
                      style={[
                        styles.topPackActionIconWrap,
                        { backgroundColor: pillBg },
                      ]}
                    >
                      <Database size={20} color={pillColor} />
                    </View>
                    <View style={styles.topPackActionInfo}>
                      <View style={styles.topPackActionTitleRow}>
                        <Text style={[styles.topPackActionTitle, { color: scheduleTheme.text }]}>
                          Examination Pack
                        </Text>
                        <View style={[styles.packStatusPill, { backgroundColor: pillBg }]}>
                          {isLatest ? (
                            <CheckCircle2 size={12} color={pillColor} />
                          ) : (
                            <AlertTriangle size={12} color={pillColor} />
                          )}
                          <Text style={[styles.packStatusPillText, { color: pillColor }]}>
                            {packBanner.pillLabel}
                          </Text>
                        </View>
                      </View>
                      <Text style={[styles.topPackActionSub, { color: scheduleTheme.secondaryText }]} numberOfLines={2}>
                        {packBanner.requiresSignIn
                          ? 'Your session is not active for cloud updates. Sign in to update the examination pack.'
                          : todayStatus.downloadedToday
                            ? packNotice.updateRequired
                              ? packNotice.message || 'Updated examination data is available from the cloud.'
                              : `Downloaded Today · ${pack?.students ?? 0} students · ${pack?.questions ?? 0} questions`
                            : (pack?.questions ?? 0) > 0
                              ? `Saved on ${todayStatus.packDate ?? 'previous date'} · ${isOffline ? 'Offline mode ready.' : 'Update before opening rooms.'}`
                              : "Download today's examination pack before opening rooms."}
                      </Text>
                    </View>
                  </View>

                  {packReadError ? (
                    <Text style={[styles.packReadErrorText, { color: colors.danger }]} accessibilityRole="alert">
                      {packReadError} Tap Update Examination Pack to retry.
                    </Text>
                  ) : null}

                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={packBanner.actionLabel}
                    disabled={refreshing}
                    onPress={() => {
                      if (packBanner.requiresSignIn) {
                        void handleProctorSessionExpired();
                        return;
                      }
                      void downloadPack();
                    }}
                    style={[
                      styles.updatePackTopBtn,
                      { backgroundColor: scheduleTheme.primary },
                      refreshing && { opacity: 0.75 },
                    ]}
                  >
                    {refreshing ? (
                      <ActivityIndicator size="small" color="#FFFFFF" style={{ marginRight: 8 }} />
                    ) : (
                      <RefreshCw size={16} color="#FFFFFF" style={{ marginRight: 8 }} />
                    )}
                    <Text style={styles.updatePackTopBtnText}>
                      {refreshing ? 'Updating Examination Pack…' : packBanner.actionLabel}
                    </Text>
                  </Pressable>
                </>
              );
            })()}

              {isLocalApiMode() && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Seed Test Data"
                  disabled={refreshing || seeding}
                  onPress={handleSeedTestData}
                  style={[
                    styles.seedDataTopBtn,
                    { borderColor: scheduleTheme.border, backgroundColor: scheduleTheme.surface },
                    (refreshing || seeding) && { opacity: 0.5 },
                  ]}
                >
                  <Database size={15} color={colors.accent} style={{ marginRight: 6 }} />
                  <Text style={[styles.seedDataTopBtnText, { color: colors.accent }]}>
                    {seeding ? 'Seeding Test Data…' : 'Seed Test Data'}
                  </Text>
                </Pressable>
              )}
            </View>

            <View style={[styles.legendContainer, { backgroundColor: colors.card, borderColor: colors.cardBorder }]}>
              <Text style={[styles.intro, { color: colors.textSecondary }]}>
                Open Room is available only for today&apos;s schedule. Other dates are locked and view only.
              </Text>
            </View>
          </View>
        }
        ListEmptyComponent={
          schedulesQuery.isLoading ? null : searchQuery ? (
            <EmptyState title="No matching schedules found" />
          ) : !internetAvailable ? (
            <View style={styles.offlineEmptyState}>
              <Text style={[styles.offlineEmptyText, { color: colors.textSecondary }]}>
                No schedules downloaded. Connect to the internet and download today&apos;s exam pack.
              </Text>
              <Button
                title="Retry"
                variant="outline"
                onPress={retryScheduleLoading}
              />
            </View>
          ) : (
            <EmptyState title="No examination schedules available" />
          )
        }
        renderItem={({ item: section }) => {
          if (section.kind === 'schedule') {
            return (
              <MyExaminationSchedule
                entries={visibleEntries}
                officialDays={officialDays}
                todayIso={todayIso}
                nowMs={scheduleNowMs}
                openedRooms={openedRooms}
                loading={showScheduleSkeleton}
                error={
                  scheduleLoadingError
                    ? scheduleEntriesError ||
                      (scheduleLoadingTimedOut
                        ? 'Loading schedules took too long.'
                        : 'Unable to load examination schedules.')
                    : null
                }
                onRetry={retryScheduleLoading}
                onOpen={(entry) => void handleSelectTimeSlot(entry.schedule, entry.session)}
                needsPackUpdate={packNotice.updateRequired || !todayStatus.downloadedToday}
                packUpdateMessage={packNotice.message}
                packUpdateBusy={refreshing}
                onDownloadPack={() => void downloadPack()}
              />
            );
          }
          if (section.kind === 'today') {
            return (
              <View style={styles.scheduleSection}>
                <Text style={[styles.scheduleSectionTitle, { color: colors.textPrimary }]}>
                  Today&apos;s Schedule
                </Text>
                {todayIso ? (
                  <Text style={[styles.scheduleSectionDate, { color: colors.textSecondary }]}>
                    {formatManilaScheduleDate(todayIso, true)}
                  </Text>
                ) : null}
                {scheduleLoadingError ? (
                  <View style={styles.scheduleLoadError}>
                    <Text style={[styles.scheduleSectionEmpty, { color: colors.textSecondary }]}>
                      {scheduleEntriesError ||
                        (scheduleLoadingTimedOut
                          ? 'Loading schedules took too long.'
                          : 'Unable to load examination schedules.')}
                    </Text>
                    <Button title="Retry" variant="outline" onPress={retryScheduleLoading} />
                  </View>
                ) : showScheduleSkeleton ? (
                  <View style={styles.scheduleSkeletonGroup}>
                    {[0, 1].map((item) => (
                      <SkeletonCard
                        key={item}
                        style={[
                          styles.scheduleSkeletonCard,
                          { backgroundColor: colors.card, borderColor: colors.cardBorder },
                        ]}
                      >
                        <View style={styles.scheduleSkeletonTop}>
                          <Skeleton height={17} width="42%" />
                          <Skeleton height={22} width={58} radius={12} />
                        </View>
                        <View style={styles.scheduleSkeletonMiddle}>
                          <Skeleton height={13} width="30%" />
                          <Skeleton height={13} width="35%" />
                        </View>
                        <View style={styles.scheduleSkeletonBottom}>
                          <Skeleton height={12} width="25%" />
                          <Skeleton height={36} width={110} radius={10} />
                        </View>
                      </SkeletonCard>
                    ))}
                  </View>
                ) : todayEntries.length ? (
                  todayEntries.map((entry, index) => {
                    const opened = matchOpenedRoom(openedRooms, entry.session);
                    const displayEntry = {
                      ...entry,
                      session: { ...entry.session, status: opened?.status ?? entry.session.status },
                    };
                    const availability = getProctorScheduleAvailability(
                      {
                        date: todayIso,
                        startTime: entry.session.startTime,
                        endTime: entry.session.endTime,
                        timeLabel: entry.session.timeLabel,
                      },
                      scheduleNowMs,
                      todayIso,
                    );
                    const phase = getScheduleTimelinePhase(
                      {
                        date: todayIso,
                        startTime: entry.session.startTime,
                        endTime: entry.session.endTime,
                        timeLabel: entry.session.timeLabel,
                      },
                      scheduleNowMs,
                    );
                    return (
                      <ProctorScheduleRow
                        key={`${entry.schedule.id}:${entry.session.id}:${index}`}
                        entry={displayEntry}
                        dateLabel={todayIso}
                        mode="today"
                        availability={availability}
                        status={opened?.status === 'ended' ? 'Ended — Locked' : opened?.status === 'in_progress' ? 'In progress' : opened?.status === 'lobby_open' ? 'Lobby open' : phase === 'completed' ? 'Ended' : phase === 'active' ? 'In progress' : 'Scheduled'}
                        onOpen={() => void handleSelectTimeSlot(entry.schedule, entry.session)}
                      />
                    );
                  })
                ) : (
                  <Text style={[styles.scheduleSectionEmpty, { color: colors.textSecondary }]}>
                    No examination scheduled today.
                  </Text>
                )}
              </View>
            );
          }

          if (section.kind === 'upcoming') {
            return (
              <View style={styles.scheduleSection}>
                {upcomingDays.length ? (
                  <>
                    <Text style={[styles.scheduleSectionTitle, { color: colors.textPrimary }]}>
                      Upcoming
                    </Text>
                    {upcomingDays.map(([date, entries]) => (
                      <ProctorScheduleRow
                        key={date}
                        entries={entries}
                        dateLabel={formatManilaScheduleDate(date)}
                        mode="locked"
                        badge="Not today"
                        onLockedPress={() => showLockedSchedule(date, entries)}
                      />
                    ))}
                  </>
                ) : null}
              </View>
            );
          }

          return (
            <View style={styles.scheduleSection}>
              {showScheduleSkeleton && !scheduleLoadingError ? (
                <>
                  <Text style={[styles.scheduleSectionTitle, { color: colors.textPrimary }]}>
                    Previous Schedules
                  </Text>
                  <View style={styles.previousSkeletonRows}>
                    {[0, 1, 2].map((item) => (
                      <View key={item} style={styles.previousSkeletonRow}>
                        <Skeleton height={14} width="42%" />
                        <Skeleton height={12} width="27%" />
                        <Skeleton height={12} width={48} radius={10} />
                      </View>
                    ))}
                  </View>
                </>
              ) : hasPreviousDays ? (
                <>
                  <Text style={[styles.scheduleSectionTitle, { color: colors.textPrimary }]}>
                    Previous Schedules
                  </Text>
                  {currentMonthDays.map(([date, entries]) => (
                    <ProctorScheduleRow
                      key={date}
                      entries={entries}
                      dateLabel={formatManilaScheduleDate(date)}
                      mode="locked"
                      status={lockedDayStatus(entries)}
                      onLockedPress={() => showLockedSchedule(date, entries)}
                    />
                  ))}
                  {olderMonthGroups.map(([month, days]) => {
                      const expanded = expandedMonths.has(month);
                      return (
                        <View key={month} style={styles.monthGroup}>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityState={{ expanded }}
                            onPress={() => toggleMonth(month)}
                            style={[
                              styles.monthHeader,
                              { backgroundColor: colors.cardMuted, borderColor: colors.cardBorder },
                            ]}
                          >
                            <Text style={[styles.monthTitle, { color: colors.textPrimary }]}>
                              {formatManilaMonth(`${month}-01`)}
                            </Text>
                            <ChevronDown
                              size={19}
                              color={colors.textSecondary}
                              style={{ transform: [{ rotate: expanded ? '180deg' : '0deg' }] }}
                            />
                          </Pressable>
                          {expanded
                            ? days
                                .sort(([a], [b]) => b.localeCompare(a))
                                .map(([date, entries]) => (
                                  <ProctorScheduleRow
                                    key={date}
                                    entries={entries}
                                    dateLabel={formatManilaScheduleDate(date)}
                                    mode="locked"
                                    status={lockedDayStatus(entries)}
                                    onLockedPress={() => showLockedSchedule(date, entries)}
                                  />
                                ))
                            : null}
                        </View>
                      );
                    })}
                </>
              ) : null}
            </View>
          );
        }}
      />

      {/* OPEN EXAMINATION ROOM DIRECT MODAL */}
      <Modal
        visible={openModalVisible}
        transparent
        animationType="fade"
        onRequestClose={() => !busy && setOpenModalVisible(false)}
      >
        <View style={styles.modalOverlay}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => !busy && setOpenModalVisible(false)}
          />

          <View style={[styles.modalCard, { backgroundColor: colors.modal, borderColor: colors.cardBorder }]}>
            <View style={styles.modalHeader}>
              <View
                style={[
                  styles.modalIconWrap,
                  selectedSlot?.isOpened && { backgroundColor: isDark ? colors.successMuted : '#DCFCE7' },
                  selectedSlot?.isEnded && { backgroundColor: isDark ? colors.cardMuted : '#E5E7EB' },
                ]}
              >
                <DoorOpen
                  size={22}
                  color={
                    selectedSlot?.isOpened
                      ? colors.success
                      : selectedSlot?.isEnded
                        ? colors.textMuted
                        : colors.accent
                  }
                />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={[styles.modalTitle, { color: colors.textPrimary }]}>
                  {selectedSlot?.isOpened
                    ? 'Enter Examination Lobby'
                    : selectedSlot?.isEnded || selectedAvailability === 'ended'
                      ? 'Examination Ended'
                      : 'Open Examination Room'}
                </Text>
                <Text style={[styles.modalSubtitle, { color: colors.textSecondary }]}>
                  {selectedSlot?.isOpened
                    ? 'Room is currently active and broadcasting'
                    : selectedSlot?.isEnded || selectedAvailability === 'ended'
                      ? 'This session has ended and is closed'
                      : selectedAvailability === 'checking'
                        ? 'Checking the official schedule time'
                      : 'Confirm details to launch the lobby'}
                </Text>
              </View>
            </View>

            {/* DETAIL TABLE */}
            <View style={[styles.detailTable, { backgroundColor: colors.cardMuted, borderColor: colors.cardBorder }]}>
              <View style={styles.detailRow}>
                <Text style={[styles.detailLabel, { color: colors.textSecondary }]}>Room</Text>
                <Text style={[styles.detailValueBold, { color: colors.textPrimary }]}>
                  {selectedSlot?.roomName || 'Room 101'}
                </Text>
              </View>

              <View style={styles.detailRow}>
                <Text style={[styles.detailLabel, { color: colors.textSecondary }]}>Schedule</Text>
                <Text style={[styles.detailValue, { color: colors.textSecondary }]}>
                  {scheduleName}
                </Text>
              </View>

              <View style={styles.detailRow}>
                <Text style={[styles.detailLabel, { color: colors.textSecondary }]}>Time</Text>
                <Text style={[styles.detailValue, { color: colors.textSecondary }]}>
                  {selectedSlot?.session.timeLabel || '9:30 AM - 10:30 AM'}
                </Text>
              </View>

              <View style={styles.detailRow}>
                <Text style={[styles.detailLabel, { color: colors.textSecondary }]}>Capacity</Text>
                <Text style={[styles.detailValue, { color: colors.textSecondary }]}>
                  {selectedSlot?.capacity ?? 60} Applicants
                </Text>
              </View>

              <View style={styles.detailRow}>
                <Text style={[styles.detailLabel, { color: colors.textSecondary }]}>Status</Text>
                <StatusChip
                  label={
                    selectedSlot?.isOpened
                      ? selectedSlot?.openedStatus === 'in_progress'
                        ? 'In Progress'
                        : 'Lobby Open'
                      : selectedSlot?.isEnded
                        ? 'Ended'
                        : 'Not opened'
                  }
                  tone={
                    selectedSlot?.isOpened
                      ? 'success'
                      : selectedSlot?.isEnded
                        ? 'danger'
                        : 'default'
                  }
                />
              </View>
            </View>

            <Text style={[styles.modalNotice, { backgroundColor: colors.cardMuted, color: colors.textSecondary }]}>
              {selectedSlot?.isOpened
                ? 'This room is already open for this batch. Entering the lobby again is disabled.'
                : selectedSlot?.isEnded || selectedAvailability === 'ended'
                  ? 'This examination time slot has ended. Retakes and duplicate sessions are prohibited. Tap View Results to inspect submissions.'
                  : selectedAvailability === 'too_early' && selectedOpenTime
                    ? `Opening is available at ${selectedOpenTime}.`
                    : selectedAvailability === 'checking'
                      ? 'The app is waiting for the server clock before enabling room access.'
                  : 'Opening this room will generate the examination QR code, start the local Wi-Fi peer server, and allow examinees to enter the lobby.'}
            </Text>

            {/* MODAL ACTIONS: [Cancel/Close] [Enter Lobby / Open Room / View Results] */}
            <View style={styles.modalActions}>
              <Button
                title={selectedSlot?.isEnded ? 'Close' : 'Cancel'}
                variant="outline"
                disabled={busy}
                onPress={() => setOpenModalVisible(false)}
                style={{ flex: 1, borderColor: colors.cardBorder, backgroundColor: colors.cardMuted }}
              />
              <Button
                title={
                  selectedSlot?.isOpened
                    ? selectedSlot.openedStatus === 'in_progress'
                      ? 'In Progress'
                      : 'Lobby Open'
                    : selectedSlot?.isEnded || selectedAvailability === 'ended'
                      ? 'Ended'
                      : selectedAvailability === 'too_early' && selectedOpenTime
                        ? `Opens at ${selectedOpenTime}`
                        : selectedAvailability === 'checking'
                          ? 'Checking time…'
                          : selectedAvailability === 'not_available'
                            ? 'Not available yet'
                            : 'Open Room'
                }
                variant="primary"
                loading={busy}
                disabled={
                  Boolean(selectedSlot?.isOpened) ||
                  Boolean(selectedSlot?.isEnded) ||
                  (!selectedSlot?.isOpened && selectedAvailability !== 'available')
                }
                onPress={handleConfirmRoomAction}
                style={{
                  flex: 1,
                  backgroundColor: selectedSlot?.isOpened || selectedSlot?.isEnded ? colors.cardMuted : colors.accent,
                }}
              />
            </View>
          </View>
        </View>
      </Modal>

      <Modal
        visible={Boolean(lockedSchedule)}
        transparent
        animationType="slide"
        onRequestClose={() => setLockedSchedule(null)}
      >
        <View style={styles.modalOverlay}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => setLockedSchedule(null)}
          />
          <View style={[styles.lockedModalCard, { backgroundColor: colors.modal, borderColor: colors.cardBorder }]}>
            <View style={styles.lockedModalTitleRow}>
              <LockKeyhole size={21} color={colors.warning} />
              <Text style={[styles.modalTitle, { color: colors.textPrimary }]}>
                Can&apos;t open this schedule
              </Text>
            </View>
            <Text style={[styles.lockedModalBody, { color: colors.textSecondary }]}>
              {lockedScheduleMessage}
            </Text>

            {showLockedDetails && lockedSchedule ? (
              <View style={[styles.lockedDetails, { backgroundColor: colors.cardMuted, borderColor: colors.cardBorder }]}>
                <Text style={[styles.lockedDetailsTitle, { color: colors.textPrimary }]}>
                  Batches and students
                </Text>
                <FlatList
                  data={lockedSchedule.entries}
                  keyExtractor={(item, index) => `${item.schedule.id}:${item.session.id}:${index}`}
                  style={styles.lockedDetailsList}
                  renderItem={({ item }) => (
                    <View style={styles.lockedDetailsRow}>
                      <View style={{ flex: 1 }}>
                        <Text style={[styles.lockedDetailsPrimary, { color: colors.textPrimary }]}>
                          {item.session.timeLabel}
                        </Text>
                        <Text style={[styles.lockedDetailsSecondary, { color: colors.textSecondary }]}>
                          {item.session.batchNumber}
                        </Text>
                      </View>
                      <Text style={[styles.lockedDetailsSecondary, { color: colors.textSecondary }]}>
                        {item.session.registeredStudents} students
                      </Text>
                    </View>
                  )}
                />
              </View>
            ) : null}

            <View style={styles.lockedModalActions}>
              <Button
                title={showLockedDetails ? 'Hide details' : 'View details'}
                variant="outline"
                onPress={() => setShowLockedDetails((visible) => !visible)}
                style={[styles.lockedModalButton, { borderColor: colors.cardBorder }]}
              />
              <Button
                title="Go to today’s schedule"
                variant="primary"
                onPress={() => {
                  setLockedSchedule(null);
                  scheduleListRef.current?.scrollToIndex({ index: 0, animated: true });
                }}
                style={[styles.lockedModalButton, { backgroundColor: colors.accent }]}
              />
              <Button
                title="OK"
                variant="outline"
                onPress={() => setLockedSchedule(null)}
                style={[styles.lockedModalButton, { borderColor: colors.cardBorder }]}
              />
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  navBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingVertical: 12,
  },
  navAvatarCircle: {
    width: 38,
    height: 38,
    borderRadius: 19,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  navAvatarText: {
    fontSize: 14,
    fontWeight: '800',
  },
  navRightRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  navIconBtn: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
  },
  list: {
    paddingHorizontal: 18,
    paddingTop: 8,
    gap: 12,
    paddingBottom: 100,
  },
  scheduleSection: {
    gap: 10,
    marginBottom: 12,
  },
  scheduleSectionTitle: {
    fontSize: 13,
    fontWeight: '800',
    letterSpacing: 0.25,
    marginHorizontal: 2,
  },
  scheduleSectionDate: {
    fontSize: 13,
    fontWeight: '600',
    marginHorizontal: 2,
    marginTop: -7,
  },
  scheduleSectionEmpty: {
    fontSize: 13,
    paddingHorizontal: 4,
    paddingVertical: 8,
  },
  scheduleSkeletonGroup: {
    gap: 10,
  },
  scheduleSkeletonCard: {
    minHeight: 116,
    borderWidth: 1,
    borderRadius: 16,
    paddingVertical: 13,
    paddingHorizontal: 14,
    gap: 10,
  },
  scheduleSkeletonTop: {
    minHeight: 22,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  scheduleSkeletonMiddle: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 12,
  },
  scheduleSkeletonBottom: {
    marginTop: 'auto',
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  previousSkeletonRows: {
    gap: 10,
  },
  previousSkeletonRow: {
    minHeight: 52,
    paddingHorizontal: 14,
    borderRadius: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  scheduleLoadError: {
    gap: 8,
    alignItems: 'flex-start',
  },
  monthGroup: {
    gap: 8,
  },
  monthHeader: {
    minHeight: 48,
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  monthTitle: {
    fontSize: 14,
    fontWeight: '800',
  },
  lockedModalCard: {
    width: '92%',
    maxHeight: '85%',
    borderWidth: 1,
    borderRadius: 20,
    padding: 20,
    gap: 14,
    alignSelf: 'center',
  },
  lockedModalTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  lockedModalBody: {
    fontSize: 14,
    lineHeight: 21,
  },
  lockedDetails: {
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    minHeight: 72,
    maxHeight: 210,
  },
  lockedDetailsTitle: {
    fontSize: 13,
    fontWeight: '800',
    marginBottom: 8,
  },
  lockedDetailsList: {
    flexGrow: 0,
  },
  lockedDetailsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: '#88888855',
    paddingVertical: 8,
    gap: 8,
  },
  lockedDetailsPrimary: {
    fontSize: 13,
    fontWeight: '700',
  },
  lockedDetailsSecondary: {
    fontSize: 12,
    fontWeight: '600',
  },
  lockedModalActions: {
    gap: 8,
  },
  lockedModalButton: {
    minHeight: 42,
  },
  headerBlock: {
    gap: 14,
    marginBottom: 6,
  },
  screenTitleRow: {
    marginBottom: 2,
  },
  connectionChip: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  connectionDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  connectionText: {
    fontSize: 11,
    fontWeight: '600',
  },
  offlineEmptyState: {
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 24,
    paddingVertical: 30,
  },
  offlineEmptyText: {
    fontSize: 14,
    lineHeight: 21,
    textAlign: 'center',
  },
  screenHeading: {
    fontSize: 26,
    fontWeight: '900',
    letterSpacing: -0.5,
  },
  screenSubheading: {
    fontSize: 13,
    fontWeight: '600',
    marginTop: 3,
  },
  searchPillContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderWidth: 1,
    gap: 10,
  },
  searchInput: {
    flex: 1,
    fontSize: 14,
    padding: 0,
  },
  topPackActionCard: {
    borderWidth: 1,
    borderRadius: 16,
    padding: 14,
    gap: 12,
    marginTop: 4,
    marginBottom: 6,
    ...shadows.card,
  },
  topPackActionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  topPackActionIconWrap: {
    width: 38,
    height: 38,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  topPackActionInfo: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  topPackActionTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  topPackActionTitle: {
    fontSize: 14,
    fontWeight: '800',
  },
  packStatusPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
  },
  packStatusPillText: {
    fontSize: 11,
    fontWeight: '700',
  },
  topPackActionSub: {
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '500',
  },
  packReadErrorText: {
    fontSize: 12,
    fontWeight: '600',
    marginTop: -4,
  },
  updatePackTopBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 12,
    paddingVertical: 12,
    paddingHorizontal: 16,
    minHeight: 44,
  },
  updatePackTopBtnText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '700',
    letterSpacing: 0.2,
  },
  seedDataTopBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 12,
    paddingVertical: 10,
    paddingHorizontal: 14,
    borderWidth: 1,
    marginTop: 2,
  },
  seedDataTopBtnText: {
    fontSize: 13,
    fontWeight: '600',
  },
  legendContainer: {
    display: 'none',
    borderRadius: 14,
    padding: 12,
    borderWidth: 1,
    gap: 8,
    marginTop: 2,
  },
  intro: {
    fontSize: 12,
    lineHeight: 18,
    fontWeight: '500',
  },
  legend: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 14,
    paddingVertical: 4,
  },
  legendItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  legendDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  legendDotIdle: {
    backgroundColor: '#262626',
    borderWidth: 1,
    borderColor: '#52525B',
  },
  legendDotOpen: {
    backgroundColor: '#7A1F2B',
  },
  legendDotProgress: {
    backgroundColor: '#3B82F6',
  },
  legendLabel: {
    fontSize: 11,
    fontWeight: '700',
  },

  // DIRECT ROOM MODAL STYLING
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.75)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20,
  },
  modalCard: {
    width: '100%',
    maxWidth: 420,
    borderWidth: 1,
    borderRadius: 22,
    padding: 22,
    gap: 16,
    ...shadows.card,
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  modalIconWrap: {
    width: 44,
    height: 44,
    borderRadius: 14,
    backgroundColor: '#2A1414',
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalIconWrapOpened: {
    backgroundColor: '#142918',
  },
  modalIconWrapEnded: {
    backgroundColor: '#1E1E1E',
  },
  modalTitle: {
    fontSize: 18,
    fontWeight: '800',
  },
  modalSubtitle: {
    fontSize: 12,
    marginTop: 2,
    fontWeight: '500',
  },
  detailTable: {
    borderRadius: 14,
    padding: 14,
    borderWidth: 1,
    gap: 10,
  },
  detailRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  detailLabel: {
    fontSize: 12,
    fontWeight: '600',
    color: '#71717A',
  },
  detailValue: {
    fontSize: 12,
    fontWeight: '700',
    color: '#D4D4D8',
    flexShrink: 1,
    textAlign: 'right',
  },
  detailValueBold: {
    fontSize: 14,
    fontWeight: '800',
    color: '#FFFFFF',
  },
  modalNotice: {
    fontSize: 11,
    color: '#A1A1AA',
    lineHeight: 16,
    backgroundColor: '#1E1E1E',
    padding: 12,
    borderRadius: 10,
    fontWeight: '500',
  },
  modalActions: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 4,
  },
});
