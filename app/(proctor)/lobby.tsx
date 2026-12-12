import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AppState, BackHandler, ScrollView, Modal, Pressable as RNPressable, Text, TextInput, View, StyleSheet, Alert, Share, useWindowDimensions, Platform, type PressableProps, type StyleProp, type ViewStyle } from 'react-native';
import { useLocalSearchParams, useRootNavigation, useRouter } from 'expo-router';
import { useNavigation } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useQueryClient } from '@tanstack/react-query';
import * as Clipboard from 'expo-clipboard';
import { Button } from '@/shared/components/ui/Button';
import { ErrorBoundary } from '@/shared/components/ErrorBoundary';
import { Card } from '@/shared/components/ui/Card';
import { ConfirmationModal } from '@/shared/components/ui/Dialog';
import { Header } from '@/shared/components/ui/Header';
import { QrCodePanel } from '@/shared/components/ui/QrCodePanel';
import {
  Skeleton,
  SkeletonCircle,
} from '@/shared/components/ui/Skeleton';
import { useSkeletonLoadingTimeout } from '@/components/skeleton';
import { StatusChip } from '@/shared/components/ui/StatusChip';
import { StatisticCard } from '@/shared/components/ui/StatisticCard';
import { useLobby } from '@/features/lobby/hooks/useLobby';
import { LobbyRepository } from '@/features/lobby/repositories/LobbyRepository';
import { QUERY_KEYS } from '@/shared/constants';
import { PeerExamServer } from '@/features/examinations/services/peerExamServer';
import { resolveHeartbeatMonitoringStatus } from '@/features/monitoring/services/studentHeartbeatStatus';
import { EmergencyReportSync } from '@/features/examinations/services/emergencyReportSync';
import { ExamSecurityService } from '@/features/examinations/services/ExamSecurityService';
import { OfflineStore } from '@/features/synchronization/services/offlineStore';
import { startProctorHostIpSync } from '@/features/monitoring/services/proctorHostIpSync';
import { useLobbyStore } from '@/features/lobby/stores/lobbyStore';
import { useProctorStore } from '@/features/proctors/stores/proctorStore';
import { useAppTheme } from '@/shared/hooks/useAppTheme';
import { DEFAULT_MAX_VIOLATIONS } from '@/shared/utils/violationLimit';
import { colors } from '@/shared/theme';
import type { LobbyStudent } from '@/shared/types';
import { safeBack } from '@/shared/utils';
import { userFacingError } from '@/shared/utils/userFacingError';
import { sortStudentsAlphabetical } from '@/features/synchronization/utils/studentNameOrder';
import { resolveProctorDestination } from '@/features/examinations/services/restoreProctorDestination';
import { resolveProctorBeforeRemoveAction, resolveProctorExitAction } from '@/features/lobby/utils/proctorExitAction';
import {
  classifyStudentLobbyTransition,
  dedupePendingRequests,
  getMoreWaitingLabel,
} from '@/features/lobby/utils/proctorAdmissionQueue';
import { confirmProctorLogout, resetProctorNavigationToLogin } from '@/features/authentication/utils/confirmProctorLogout';
import {
  // keep existing imports below — do not break the rest of this file
  Copy,
  Users,
  UserX,
  Play,
  CheckCircle2,
  AlertTriangle,
  ArrowDownUp,
  ArrowLeft,
  RefreshCw,
  Check,
  Share2,
  Wifi,
  WifiOff,
  Search,
  Bell,
  X,
  ChevronDown,
  ChevronUp,
  ChevronRight,
  Keyboard,
  CalendarDays,
  Clock,
  MapPin,
  DoorOpen,
  ShieldAlert,
  LogOut,
} from 'lucide-react-native';

type PressableBoxProps = Omit<PressableProps, 'style'> & { style?: StyleProp<ViewStyle> };

function PressableBox({ android_ripple, ...props }: PressableBoxProps) {
  return (
    <RNPressable
      {...props}
      android_ripple={android_ripple ?? { color: 'rgba(0,0,0,0.06)' }}
    />
  );
}

function formatTime(iso: string | null | undefined) {
  if (!iso) return '—';
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function securityIncidentLabel(type: string): string {
  const labels: Record<string, string> = {
    UNPINNED: 'App unpinned',
    EXIT_EXAMINATION: 'Exit attempt',
    APP_BACKGROUND: 'App backgrounded',
    SCREENSHOT_ATTEMPT: 'Screenshot attempt',
    SCREEN_RECORDING_ATTEMPT: 'Screen recording attempt',
    APP_SWITCH: 'App switch',
    WIFI_DISCONNECT: 'Wi-Fi interruption',
    MULTI_WINDOW: 'Multi-window detected',
    ANOMALY: 'Security anomaly',
  };
  return labels[type] ?? 'Security event';
}

function formatScheduleDate(value: string | null | undefined) {
  const raw = String(value ?? '').trim();
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return raw || 'Date not set';
  const [, year, month, day] = match;
  return new Date(Number(year), Number(month) - 1, Number(day)).toLocaleDateString([], {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

function formatScheduleClock(value: string | null | undefined) {
  const raw = String(value ?? '').trim();
  const match = raw.match(/(?:^|T)(\d{1,2}):(\d{2})(?::\d{2})?/);
  if (!match) return raw;
  const hour24 = Number(match[1]);
  const hour12 = hour24 % 12 || 12;
  return `${hour12}:${match[2]} ${hour24 >= 12 ? 'PM' : 'AM'}`;
}

function formatScheduleTime(start: string | null | undefined, end: string | null | undefined, fallback?: string) {
  const startLabel = formatScheduleClock(start);
  const endLabel = formatScheduleClock(end);
  if (startLabel && endLabel) return `${startLabel}–${endLabel}`;
  if (startLabel) return startLabel;
  if (endLabel) return endLabel;
  const label = String(fallback ?? '').trim();
  if (label && !['standard session', 'offline exam'].includes(label.toLowerCase())) return label;
  return 'Time not set';
}

function formatRemaining(seconds: number | null | undefined) {
  if (seconds == null || Number.isNaN(seconds)) return '—';
  const total = Math.max(0, Math.floor(seconds));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function liveRemainingSeconds(lobby: {
  status?: string;
  emergencySuspended?: boolean;
  remainingSeconds?: number | null;
  session?: {
    startedAt?: string | null;
    durationMinutes?: number | null;
    endsAt?: string | null;
    remainingSeconds?: number | null;
  } | null;
}): number | null {
  if (lobby.emergencySuspended) {
    return lobby.session?.remainingSeconds ?? lobby.remainingSeconds ?? null;
  }
  if (lobby.status !== 'in_progress') {
    return lobby.session?.remainingSeconds ?? lobby.remainingSeconds ?? null;
  }
  const startedAt = lobby.session?.startedAt;
  const durationMinutes = lobby.session?.durationMinutes;
  if (startedAt && durationMinutes && durationMinutes > 0) {
    const elapsed = (Date.now() - new Date(startedAt).getTime()) / 1000;
    return Math.max(0, Math.round(durationMinutes * 60 - elapsed));
  }
  return lobby.session?.remainingSeconds ?? lobby.remainingSeconds ?? null;
}

/**
 * Proctor lobby reference palette (approved light mockup).
 * Mirrors the `@/shared/theme` light tokens (cream / maroon) plus the gold hero accents,
 * kept in one place so every block of this screen stays consistent.
 */
const LOBBY = {
  background: '#FAF7F2',
  card: '#FFFDF8',
  border: '#E6DCCB',
  maroon: '#7B1C2B',
  gold: '#F3D58A',
  ink: '#2B1A1A',
  muted: '#7A6A63',
  danger: '#A32D2D',
  onMaroon: '#FFF6E5',
  softBorder: '#D9C9B4',
  softFill: '#F3ECE0',
  divider: '#EDE4D8',
} as const;

/** Monitoring tile tones (background / text) — values from the approved mockup. */
const LOBBY_STATUS_TONES = {
  waiting: { bg: '#FAEEDA', text: '#633806' },
  answering: { bg: '#E6F1FB', text: '#0C447C' },
  submitted: { bg: '#EAF3DE', text: '#27500A' },
  disconnected: { bg: '#FCEBEB', text: '#791F1F' },
} as const;

/** "2 min ago" style label for the last time a student was seen on the LAN. */
function formatLastSeen(iso: string | null | undefined) {
  if (!iso) return 'Unknown';
  const stamp = new Date(iso).getTime();
  if (Number.isNaN(stamp)) return 'Unknown';
  const minutes = Math.max(0, Math.floor((Date.now() - stamp) / 60000));
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

/** Initials for the roster avatar (API value first, fall back to the full name). */
function initialsOf(student: { avatarInitials?: string | null; fullName?: string | null }) {
  const fromApi = String(student.avatarInitials ?? '').trim();
  if (fromApi) return fromApi.slice(0, 2).toUpperCase();
  const parts = String(student.fullName ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return 'ST';
  return parts
    .slice(0, 2)
    .map((part) => part[0])
    .join('')
    .toUpperCase();
}

function ProctorLobbyContent() {
  const router = useRouter();
  const rootNavigation = useRootNavigation();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { width: windowWidth } = useWindowDimensions();
  const queryClient = useQueryClient();
  const { colors: themeColors, isDark } = useAppTheme();
  const { sessionId, roomId, examSessionId, scheduleId } = useLocalSearchParams<{
    sessionId: string;
    roomId?: string;
    examSessionId?: string;
    scheduleId?: string;
  }>();
  const setSnapshot = useLobbyStore((s) => s.setSnapshot);
  const storeLobby = useLobbyStore((s) => s.snapshot);
  const profile = useProctorStore((s) => s.profile);
  const selectedSchedule = useProctorStore((s) => s.selectedSchedule);
  const [busy, setBusy] = useState(false);
  const [startOpen, setStartOpen] = useState(false);
  const [endOpen, setEndOpen] = useState(false);
  const [endExamOpen, setEndExamOpen] = useState(false);
  const [leaveOpen, setLeaveOpen] = useState(false);
  const [allowLeave, setAllowLeave] = useState(false);
  const [ready, setReady] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [openError, setOpenError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [selected, setSelected] = useState<LobbyStudent | null>(null);
  const [examSetModalVisible, setExamSetModalVisible] = useState(false);
  const [examSetSearch, setExamSetSearch] = useState('');
  const [syncPending, setSyncPending] = useState<number | null>(null);
  const [syncConfigured, setSyncConfigured] = useState(false);
  const knownStudentIds = useRef<Set<string>>(new Set());
  const knownStudentMeta = useRef<Map<string, LobbyStudent>>(new Map());
  const knownStudentStatus = useRef<Map<string, LobbyStudent['status']>>(new Map());
  const checkInReady = useRef(false);
  const pendingLeaveContinuationRef = useRef<(() => void) | null>(null);
  const [notifications, setNotifications] = useState<
    Array<{ id: string; title: string; body: string; at: string; kind: 'connect' | 'disconnect' }>
  >([]);
  const [clockTick, setClockTick] = useState(0);
  const [activeStatusFilter, setActiveStatusFilter] = useState<
    'waiting' | 'taking' | 'submitted' | 'disconnected' | null
  >('taking');
  const [reconnectCode, setReconnectCode] = useState<string | null>(null);
  const [reconnectExpiresAt, setReconnectExpiresAt] = useState<string | null>(null);
  const [transferModalStudent, setTransferModalStudent] = useState<LobbyStudent | null>(null);
  const [transferPin, setTransferPin] = useState<string | null>(null);
  const [transferExpiresAt, setTransferExpiresAt] = useState<string | null>(null);
  const [transferRemainingSeconds, setTransferRemainingSeconds] = useState<number>(600);
  const [peerHost, setPeerHost] = useState<string | null>(null);
  const [hosting, setHosting] = useState(PeerExamServer.info());
  const [batteryOptimizationExempt, setBatteryOptimizationExempt] = useState(true);
  const [serverLastHeartbeat, setServerLastHeartbeat] = useState<number>(Date.now());
  const [cloudCode, setCloudCode] = useState<string | null>(null);
  const [cloudQrValue, setCloudQrValue] = useState<string | null>(null);
  const [cloudSessionId, setCloudSessionId] = useState<number | null>(null);
  const [admissionRequest, setAdmissionRequest] = useState<LobbyStudent | null>(null);
  const [pendingRequests, setPendingRequests] = useState<LobbyStudent[]>([]);
  const [reconnectToast, setReconnectToast] = useState<string | null>(null);
  const reconnectToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRequestsRef = useRef<LobbyStudent[]>([]);
  const admissionRequestRef = useRef<LobbyStudent | null>(null);

  const showReconnectToast = (message: string) => {
    setReconnectToast(message);
    if (reconnectToastTimerRef.current) clearTimeout(reconnectToastTimerRef.current);
    reconnectToastTimerRef.current = setTimeout(() => {
      reconnectToastTimerRef.current = null;
      setReconnectToast(null);
    }, 3000);
  };

  useEffect(() => {
    return () => {
      if (reconnectToastTimerRef.current) clearTimeout(reconnectToastTimerRef.current);
    };
  }, []);

  const replacePendingRequests = (requests: LobbyStudent[]) => {
    const unique = dedupePendingRequests(requests);
    const previous = pendingRequestsRef.current;
    const unchanged =
      previous.length === unique.length &&
      previous.every(
        (request, index) =>
          request.id === unique[index]?.id &&
          request.approvalStatus === unique[index]?.approvalStatus &&
          request.status === unique[index]?.status &&
          request.lastActivityAt === unique[index]?.lastActivityAt,
      );

    pendingRequestsRef.current = unique;
    if (!unchanged) setPendingRequests(unique);

    const activeId = admissionRequestRef.current?.id;
    const nextActive =
      (activeId ? unique.find((request) => request.id === activeId) : null) ?? unique[0] ?? null;
    admissionRequestRef.current = nextActive;
    if (admissionRequest?.id !== nextActive?.id) setAdmissionRequest(nextActive);
  };

  const queueAdmissionRequest = (student: LobbyStudent) => {
    if (student.approvalStatus !== 'pending' || student.isConnected === false || student.status === 'not_arrived') {
      return;
    }
    const current = pendingRequestsRef.current;
    const existingIndex = current.findIndex((request) => request.id === student.id);
    if (existingIndex >= 0) {
      const existingRequest = current[existingIndex];
      if (existingRequest.approvalStatus === 'pending' && existingRequest.status !== 'declined') return;
      const reopened = [...current];
      reopened[existingIndex] = student;
      replacePendingRequests(reopened);
      return;
    }
    replacePendingRequests([...current, student]);
  };

  const removePendingRequest = (studentId: string) => {
    replacePendingRequests(pendingRequestsRef.current.filter((request) => request.id !== studentId));
  };

  const updateApproval = async (
    student: LobbyStudent,
    approvalStatus: 'approved' | 'declined',
  ) => {
    try {
      const snapshot = await LobbyRepository.setStudentApproval(student.id, approvalStatus);
      setSelected(null);
      if (snapshot) {
        setSnapshot(snapshot);
      }
      // Advance the queue immediately. The applicant receives the decision on
      // its next LAN heartbeat while the next request is shown on this screen.
      removePendingRequest(student.id);
      await queryClient.invalidateQueries({ queryKey: QUERY_KEYS.lobby(sessionId, roomId) });
    } catch (error) {
      Alert.alert(
        'Unable to update admission',
        userFacingError(error, 'Keep the examination LAN active and try again.'),
      );
    }
  };

  const handleRemoveStudent = (student: LobbyStudent) => {
    Alert.alert(
      'Remove Examinee',
      `Examinee: ${student.fullName}\n\nAre you sure you want to remove this examinee from the session? Their device will be immediately disconnected.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Remove Examinee',
          style: 'destructive',
          onPress: async () => {
            try {
              await LobbyRepository.removeStudent(student.id, 'Removed by proctor');
              await refresh();
              Alert.alert('Examinee Removed', `${student.fullName} has been removed from this room.`);
            } catch (err) {
              Alert.alert('Removal Failed', userFacingError(err, 'Could not remove this student. Please try again.'));
            }
          },
        },
      ],
    );
  };

  useEffect(() => {
    if (!transferExpiresAt || !transferPin) return;
    const calculateSeconds = () => {
      const msLeft = new Date(transferExpiresAt).getTime() - Date.now();
      return Math.max(0, Math.floor(msLeft / 1000));
    };
    setTransferRemainingSeconds(calculateSeconds());
    const interval = setInterval(() => {
      setTransferRemainingSeconds(calculateSeconds());
    }, 1000);
    return () => clearInterval(interval);
  }, [transferExpiresAt, transferPin]);

  const handleInitiateTransfer = (student: LobbyStudent) => {
    if (student.status !== 'disconnected') {
      Alert.alert(
        'Transfer to new phone?',
        "This will disconnect the student's current phone. Continue?",
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: 'Continue',
            style: 'default',
            onPress: () => {
              void generateTransferPin(student);
            },
          },
        ],
      );
    } else {
      void generateTransferPin(student);
    }
  };

  const generateTransferPin = async (student: LobbyStudent) => {
    setBusy(true);
    try {
      const grant = await LobbyRepository.createTransferGrant(student.id);
      if (!grant) {
        throw new Error('Transfer grant is only available in peer examination rooms.');
      }
      setTransferModalStudent(student);
      setTransferPin(grant.pin);
      setTransferExpiresAt(grant.expiresAt);
      setSelected(null);
    } catch (err) {
      Alert.alert('Transfer failed', userFacingError(err, 'Unable to create transfer PIN.'));
    } finally {
      setBusy(false);
    }
  };

  // REPLICATION STATES: SWAP MODAL ('Switch Active Room') & SEND MODAL ('Room Access Code')
  const [swapModalVisible, setSwapModalVisible] = useState(false);
  const [codeModalVisible, setCodeModalVisible] = useState(false);
  const [keypadCode, setKeypadCode] = useState('');
  const [availableRooms, setAvailableRooms] = useState<
    Array<{ id: number; name: string; capacity: number }>
  >([]);
  const [targetRoomId, setTargetRoomId] = useState<number | null>(null);

  const handleKeypadPress = (digit: string) => {
    if (keypadCode.length < 6) {
      setKeypadCode((prev) => prev + digit);
    }
  };

  const handleKeypadBackspace = () => {
    setKeypadCode((prev) => prev.slice(0, -1));
  };

  const handleKeypadClear = () => {
    setKeypadCode('');
  };

  const handleKeypadRandom = () => {
    const randomCode = Math.floor(1000 + Math.random() * 9000).toString();
    setKeypadCode(randomCode);
  };

  const handleApplyCustomCode = () => {
    if (keypadCode.length < 4) {
      Alert.alert('Invalid Code', 'Please enter at least a 4-digit code.');
      return;
    }
    if (storeLobby) {
      setSnapshot({
        ...storeLobby,
        examinationCode: keypadCode,
      });
      setCodeModalVisible(false);
      Alert.alert('Access Code Updated', `Room Access Code set to ${keypadCode}`);
    }
  };

  const handleConfirmRoomSwitch = () => {
    if (!targetRoomId) return;
    const targetRoom = availableRooms.find((r) => r.id === targetRoomId);
    if (!targetRoom) return;

    setSwapModalVisible(false);
    const queryParams: Record<string, string> = {
      sessionId: String(sessionId),
      roomId: String(targetRoom.id),
      roomName: targetRoom.name,
      scheduleId: String(scheduleId || ''),
    };
    pendingLeaveContinuationRef.current = () =>
      router.replace(`/(proctor)/lobby?${new URLSearchParams(queryParams).toString()}` as any);
    setAllowLeave(true);
  };

  const handleShareCode = async () => {
    const codeToShare = cloudCode || storeLobby?.examinationCode || lobby?.examinationCode;
    if (!codeToShare) return;
    try {
      await Share.share({
        message: `Examination Access Code: ${codeToShare}\nRoom: ${storeLobby?.session?.roomName || lobby?.session?.roomName || 'Exam Room'}\nConnect to Wi-Fi: ${storeLobby?.wifiSsid || lobby?.wifiSsid || 'Testing Wi-Fi'}`,
      });
    } catch {
      // ignore
    }
  };

  const lobbyQuery = useLobby(
    ready && !openError ? sessionId : undefined,
    roomId,
  );

  const pushNotification = (
    kind: 'connect' | 'disconnect',
    title: string,
    body: string,
  ) => {
    const at = new Date().toISOString();
    setNotifications((prev) =>
      [{ id: `${kind}-${at}-${Math.random().toString(36).slice(2, 7)}`, title, body, at, kind }, ...prev].slice(
        0,
        40,
      ),
    );
  };

  useEffect(() => {
    let cancelled = false;
    async function load() {
      if (!sessionId) return;
      setOpenError(null);
      setReady(false);
      setSnapshot(null);
      knownStudentIds.current = new Set();
      checkInReady.current = false;
      try {
        // Resume a peer session that survived an app kill, then load the lobby.
        await PeerExamServer.restore();
        let snapshot = await LobbyRepository.fetchProctorLobby(
          sessionId,
          roomId,
          examSessionId,
        );
        if (cancelled) return;
        if (!snapshot) {
          const localRoom = PeerExamServer.info();
          if (localRoom.code) {
            setOpenError(
              localRoom.status === 'ended'
                ? 'This saved examination has ended. Return to the dashboard to review results; the room will not be reopened.'
                : 'The saved local examination is still present, but its schedule or room identity did not match this link. The app will not create a replacement room. Return to the examination list and resume the saved room.',
            );
            return;
          }
          const { OfflineStore } = await import('@/features/synchronization/services/offlineStore');
          if (roomId) {
            const opened = await OfflineStore.getOpenedRooms();
            const sid = await OfflineStore.resolveOpenedScheduleId(sessionId);
            const savedRoom = opened[`${sid}:${Number(roomId)}`] ?? opened[`${sessionId}:${roomId}`];
            if (savedRoom?.status === 'ended') {
              setOpenError(
                'This examination has already ended and is locked. Return to the dashboard or results tab; the room cannot be reopened.',
              );
              return;
            }
          }
          if (await OfflineStore.hasPack()) {
            try {
              snapshot = await LobbyRepository.ensureLobby(sessionId, undefined, roomId);
            } catch {
              // ignore
            }
          }
        }
        if (!snapshot) {
          setOpenError(
            'This room lobby is not available. Go back and open the lobby, or view results if the exam already ended.',
          );
          return;
        }
        knownStudentIds.current = new Set(snapshot.students.map((s) => s.id));
        knownStudentMeta.current = new Map(snapshot.students.map((s) => [s.id, s]));
        knownStudentStatus.current = new Map(
          snapshot.students.map((s) => [s.id, s.status]),
        );
        replacePendingRequests(
          snapshot.students.filter(
            (student) =>
              student.approvalStatus === 'pending' &&
              student.isConnected !== false &&
              student.status !== 'not_arrived',
          ),
        );
        checkInReady.current = true;
        setSnapshot(snapshot);
        setPeerHost(PeerExamServer.info().host);

        try {
          const pack = await OfflineStore.getPack();
          const roomsList: Array<{ id: number; name: string; capacity: number }> = [];
          (pack?.schedules ?? []).forEach((s) => {
            (s.rooms ?? []).forEach((r) => {
              if (!roomsList.some((ex) => ex.id === r.id)) {
                roomsList.push({
                  id: r.id,
                  name: r.room_name || `Room ${r.id}`,
                  capacity: Math.min(30, Number(r.capacity ?? 30)),
                });
              }
            });
          });
          if (roomsList.length === 0) {
            roomsList.push(
              { id: 101, name: 'Room 101 · Testing Lab A', capacity: 30 },
              { id: 102, name: 'Room 102 · Testing Lab B', capacity: 30 },
              { id: 103, name: 'Room 103 · Multimedia Hall', capacity: 30 },
            );
          }
          setAvailableRooms(roomsList);
          if (roomId) {
            setTargetRoomId(Number(roomId));
          } else if (roomsList.length > 0) {
            setTargetRoomId(roomsList[0].id);
          }
        } catch {
          // ignore
        }

        await queryClient.invalidateQueries({
          queryKey: QUERY_KEYS.lobby(sessionId, roomId),
        });
      } catch (error) {
        if (cancelled) return;
        setOpenError(
          userFacingError(error, 'Unable to load the examination lobby. Retry to restore the saved room session.'),
        );
      } finally {
        if (!cancelled) setReady(true);
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [sessionId, roomId, examSessionId, setSnapshot, queryClient, loadAttempt]);

  useEffect(() => {
    let mounted = true;
    if (Platform.OS !== 'android') {
      setBatteryOptimizationExempt(true);
      return;
    }
    const checkExemption = () => {
      void ExamSecurityService.isIgnoringBatteryOptimizations().then((isExempt) => {
        if (mounted) setBatteryOptimizationExempt(isExempt);
      });
    };
    checkExemption();
    const appStateSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') checkExemption();
    });
    return () => {
      mounted = false;
      appStateSub.remove();
    };
  }, []);

  // Peer mode: push updates to UI, throttled with trailing execution so status transitions update immediately.
  useEffect(() => {
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    let lastRefresh = 0;
    const unsub = PeerExamServer.subscribe(() => {
      const now = Date.now();
      setPeerHost(PeerExamServer.info().host);
      setHosting(PeerExamServer.info());
      setServerLastHeartbeat(now);

      const triggerInvalidation = () => {
        lastRefresh = Date.now();
        void queryClient.invalidateQueries({
          queryKey: QUERY_KEYS.lobby(sessionId, roomId),
        });
      };

      if (now - lastRefresh > 1200) {
        if (refreshTimer) {
          clearTimeout(refreshTimer);
          refreshTimer = null;
        }
        triggerInvalidation();
      } else if (!refreshTimer) {
        refreshTimer = setTimeout(() => {
          refreshTimer = null;
          triggerInvalidation();
        }, Math.max(200, 1200 - (now - lastRefresh)));
      }
    });

    return () => {
      unsub();
      if (refreshTimer) clearTimeout(refreshTimer);
    };
  }, [queryClient, sessionId, roomId]);

  useEffect(() => {
    if (lobbyQuery.data) {
      setSnapshot(lobbyQuery.data);
      if (selected) {
        const latest = lobbyQuery.data.students.find((s) => s.id === selected.id) ?? null;
        setSelected(latest);
        if (latest?.status === 'disconnected') {
          setReconnectCode(latest.reconnectCode ?? null);
          setReconnectExpiresAt(latest.reconnectCodeExpiresAt ?? null);
        } else {
          setReconnectCode(null);
          setReconnectExpiresAt(null);
        }
      }

      // Real-time connect / disconnect notifications (LAN poll — no internet required).
      if (checkInReady.current) {
        const currentStudents = lobbyQuery.data.students;
        const currentIds = new Set(currentStudents.map((s) => s.id));
        const eligibleRequests = currentStudents.filter(
          (student) =>
            student.approvalStatus === 'pending' &&
            student.isConnected !== false &&
            student.status !== 'not_arrived',
        );
        const eligibleRequestIds = new Set(eligibleRequests.map((student) => student.id));

        // Assigned roster rows start as `not_arrived`. When the same student
        // joins, the row changes to `waiting` instead of receiving a new ID.
        // Detect that transition explicitly so the approval prompt cannot be
        // missed, and keep the queue deduplicated for repeated polling.
        eligibleRequests.forEach((student) => {
          const previous = knownStudentMeta.current.get(student.id);
          const transition = classifyStudentLobbyTransition(previous, student);
          if (transition.type === 'join_request') {
            queueAdmissionRequest(student);
          }
        });
        replacePendingRequests(
          pendingRequestsRef.current
            .filter((request) => eligibleRequestIds.has(request.id))
            .map((request) => currentStudents.find((student) => student.id === request.id) ?? request),
        );

        const newcomers = currentStudents.filter(
          (s) => !knownStudentIds.current.has(s.id),
        );
        newcomers.forEach((student) => {
          knownStudentIds.current.add(student.id);
          knownStudentMeta.current.set(student.id, student);
          knownStudentStatus.current.set(student.id, student.status);
          const timeLabel = formatTime(student.joinedAt || new Date().toISOString());
          const statusLabel =
            student.status === 'waiting'
              ? 'Waiting'
              : student.status === 'connected'
                ? 'Connected'
                : student.status === 'taking_exam'
                  ? 'Taking'
                  : student.status === 'disconnected'
                    ? 'Disconnected'
                    : student.status === 'finished'
                      ? 'Done'
                      : student.status.replace(/_/g, ' ');
          if (!eligibleRequestIds.has(student.id)) {
            pushNotification(
              'connect',
              'Student Connected',
              `${student.fullName} connected to the examination system at ${timeLabel}. Status: ${statusLabel}.`,
            );
          }
        });

        const leftIds = [...knownStudentIds.current].filter((id) => !currentIds.has(id));
        leftIds.forEach((id) => {
          const prev = knownStudentMeta.current.get(id);
          knownStudentIds.current.delete(id);
          knownStudentMeta.current.delete(id);
          knownStudentStatus.current.delete(id);
          const name = prev?.fullName || 'A student';
          const timeLabel = formatTime(new Date().toISOString());
          pushNotification(
            'disconnect',
            'Student Disconnected',
            `${name} left the examination lobby at ${timeLabel}.`,
          );
        });

        currentStudents.forEach((s) => {
          const prev = knownStudentMeta.current.get(s.id);
          const prevStatus = knownStudentStatus.current.get(s.id);
          if (
            prevStatus &&
            prevStatus !== 'disconnected' &&
            s.status === 'disconnected'
          ) {
            const timeLabel = formatTime(new Date().toISOString());
            pushNotification(
              'disconnect',
              'Student Disconnected',
              `${s.fullName} lost Wi‑Fi or stopped heartbeating at ${timeLabel}. Issue a reconnect code if the reason is valid.`,
            );
          }
          const transition = classifyStudentLobbyTransition(prev, s);
          if (transition.type === 'reconnected_toast') {
            showReconnectToast(transition.message);
            pushNotification('connect', 'Student Reconnected', transition.message);
          }
          knownStudentIds.current.add(s.id);
          knownStudentMeta.current.set(s.id, s);
          knownStudentStatus.current.set(s.id, s.status);
        });
      } else if (lobbyQuery.data.students.length) {
        lobbyQuery.data.students.forEach((s) => {
          knownStudentIds.current.add(s.id);
          knownStudentMeta.current.set(s.id, s);
          knownStudentStatus.current.set(s.id, s.status);
        });
      }
    }
  }, [admissionRequest?.id, lobbyQuery.data, setSnapshot, selected]);

  const lobby = lobbyQuery.data ?? storeLobby;

  useEffect(() => {
    let active = true;
    let syncing = false;
    const syncReports = async () => {
      if (!active || syncing) return;
      syncing = true;
      try {
        await EmergencyReportSync.syncPending();
      } catch (error) {
        console.warn('[Proctor Lobby] Emergency report retry failed:', error);
      } finally {
        syncing = false;
      }
    };
    const interval = setInterval(() => void syncReports(), 15000);
    const appStateSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void syncReports();
    });
    void syncReports();
    return () => {
      active = false;
      clearInterval(interval);
      appStateSub.remove();
    };
  }, []);

  // Detect Wi‑Fi / DHCP changes: refresh local peer QR host IP and push to Laravel.
  useEffect(() => {
    const cloudSessionId =
      lobby?.session?.examSessionId ??
      (examSessionId ? Number(examSessionId) : null);
    // peerHost is expected to become null while DHCP moves between networks.
    // Keep the monitor alive from the local session identity instead; offline
    // rooms do not have a cloud session id to fall back to.
    const hasLocalSession = Boolean(hosting.code) && lobby?.status !== 'ended';
    if (!hasLocalSession && !cloudSessionId) return;

    return startProctorHostIpSync({
      examSessionId:
        cloudSessionId && Number.isFinite(cloudSessionId) ? cloudSessionId : null,
      onHostChanged: (host) => {
        setPeerHost(host);
        void queryClient.invalidateQueries({
          queryKey: QUERY_KEYS.lobby(sessionId, roomId),
        });
      },
    });
  }, [
    hosting.code,
    lobby?.status,
    lobby?.session?.examSessionId,
    examSessionId,
    queryClient,
    sessionId,
    roomId,
  ]);

  // Live countdown tick while the examination is running.
  useEffect(() => {
    if (lobby?.status !== 'in_progress') return;
    const id = setInterval(() => setClockTick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [lobby?.status]);

  const remainingLive = lobby ? liveRemainingSeconds(lobby) : null;
  void clockTick; // re-render dependency for remainingLive

  useEffect(() => {
    if (!lobby?.status || lobby.status !== 'ended') return;
    const examSessionId = lobby.session?.examSessionId;
    if (!examSessionId) return;
    let cancelled = false;
    void LobbyRepository.syncPendingCount(examSessionId)
      .then((info) => {
        if (cancelled) return;
        setSyncPending(info.pending);
        setSyncConfigured(info.configured);
      })
      .catch(() => {
        if (!cancelled) setSyncPending(null);
      });
    return () => {
      cancelled = true;
    };
  }, [lobby?.status, lobby?.session?.examSessionId, lobby?.finishedCount]);

  const navigateToProctorDestination = async () => {
    try {
      const destination = await resolveProctorDestination(profile, 'leave');
      pendingLeaveContinuationRef.current = () => router.replace(destination.route as any);
      setAllowLeave(true);
    } catch (error) {
      Alert.alert(
        'Unable to leave lobby',
        userFacingError(error, 'Unable to open Examination Schedules. The lobby and student connections remain active.'),
      );
    }
  };

  const goBack = () => {
    requestLeave();
  };

  const handleLogout = () => {
    confirmProctorLogout(() => setAllowLeave(true), undefined, undefined, () =>
      resetProctorNavigationToLogin(rootNavigation, () =>
        router.replace('/(proctor)/login'),
      ),
    );
  };

  const requestLeave = () => {
    const action = resolveProctorExitAction(lobby?.status, !ready || Boolean(openError) || !lobby);
    if (action === 'navigate') {
      void navigateToProctorDestination();
      return;
    }
    if (action === 'end_exam') {
      setEndExamOpen(true);
      return;
    }
    setLeaveOpen(true);
  };

  useEffect(() => {
    const unsubscribe = navigation.addListener('beforeRemove', (event) => {
      const actionType = event.data?.action?.type;
      if (actionType && actionType !== 'GO_BACK' && actionType !== 'POP' && actionType !== 'POP_TO_TOP') {
        return;
      }
      const authenticated = Boolean(useProctorStore.getState().profile);
      const action = resolveProctorBeforeRemoveAction(
        lobby?.status,
        !ready || Boolean(openError) || !lobby,
        authenticated,
        allowLeave,
      );
      if (!action) {
        if (!authenticated && typeof __DEV__ !== 'undefined' && __DEV__) {
          console.info('[PROCTOR LOGOUT TRACE] lobby-before-remove:allow-signed-out-reset');
        }
        return;
      }

      event.preventDefault();
      if (typeof __DEV__ !== 'undefined' && __DEV__) {
        console.info('[PROCTOR LOGOUT TRACE] lobby-before-remove:blocked', action);
      }
      if (action === 'end_exam') {
        setEndExamOpen(true);
      } else {
        setLeaveOpen(true);
      }
    });
    return unsubscribe;
  }, [allowLeave, lobby?.status, navigation, openError, ready]);

  useEffect(() => {
    if (!allowLeave) return;
    const continuation = pendingLeaveContinuationRef.current;
    pendingLeaveContinuationRef.current = null;
    continuation?.();
  }, [allowLeave]);

  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (leaveOpen) {
        setLeaveOpen(false);
        return true;
      }
      if (endOpen) {
        setEndOpen(false);
        return true;
      }
      if (endExamOpen) {
        setEndExamOpen(false);
        return true;
      }
      if (!ready || !lobby || lobby.status === 'ended') {
        void navigateToProctorDestination();
        return true;
      }
      requestLeave();
      return true;
    });
    return () => subscription.remove();
  }, [ready, lobby?.status, leaveOpen, endOpen, endExamOpen, openError, profile]);

  useEffect(() => {
    if (lobby?.status === 'ended') {
      setLeaveOpen(false);
      setEndOpen(false);
      setEndExamOpen(false);
    }
  }, [lobby?.status]);

  // ─── Derived student lists (MUST be above every early-return) ─────────────
  // React requires hooks to run the same number of times on every render.
  // These were originally placed AFTER `if (!ready) return` — that caused
  // "Rendered more hooks than during previous render" crash → blank screen.
  const [monitoringNow, setMonitoringNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setMonitoringNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const studentsList = useMemo(
    () => {
      const list = Array.isArray(lobby?.students) ? lobby!.students : [];
      return sortStudentsAlphabetical(
        list.map((student) => ({
          ...student,
          status: resolveHeartbeatMonitoringStatus(
            student.status,
            student.lastActivityAt,
            monitoringNow,
          ),
        })),
      );
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [lobby?.students, monitoringNow],
  );
  const waitingStudents = useMemo(
    () =>
      studentsList.filter(
        (s) =>
          (s.status === 'waiting' || s.status === 'connected') &&
          s.approvalStatus !== 'declined',
      ),
    [studentsList],
  );
  const takingStudents = useMemo(
    () =>
      studentsList.filter(
        (s) =>
          (s.status === 'taking_exam' || s.status === 'warning') &&
          s.approvalStatus !== 'declined',
      ),
    [studentsList],
  );
  const completedStudents = useMemo(
    () =>
      studentsList.filter(
        (s) =>
          (s.status === 'finished' ||
            (s.status === 'terminated' &&
              (Boolean(s.submittedAt) || s.terminationReason === 'policy_violation'))) &&
          s.approvalStatus !== 'declined',
      ),
    [studentsList],
  );
  const disconnectedStudents = useMemo(
    () =>
      studentsList.filter(
        (s) =>
          s.status === 'disconnected' &&
          s.approvalStatus !== 'declined',
      ),
    [studentsList],
  );
  const pendingApprovalCount = useMemo(
    () =>
      studentsList.filter(
        (student) =>
          student.approvalStatus === 'pending' && student.status !== 'declined',
      ).length,
    [studentsList],
  );
  const searchableExamSetStudents = useMemo(() => {
    const query = examSetSearch.trim().toLowerCase();
    if (!query) return studentsList;
    return studentsList.filter((student) =>
      [student.fullName, student.studentId, student.applicantCode, student.examSet]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(query)),
    );
  }, [examSetSearch, studentsList]);
  const loadingTimedOut = useSkeletonLoadingTimeout(!ready && !openError, 10_000, loadAttempt);
  // ─────────────────────────────────────────────────────────────────────────

  if (!ready) {
    const loadingQrSize = Math.min(340, Math.max(200, windowWidth - 56));
    const loadingQrValue =
      storeLobby?.qrValue ||
      storeLobby?.examinationCode ||
      cloudQrValue ||
      cloudCode;
    return (
      <View style={[styles.screen, { backgroundColor: themeColors.background, paddingTop: insets.top }]}>
        <View style={styles.navBar}>
          <PressableBox
            accessibilityRole="button"
            accessibilityLabel="Go back"
            style={styles.navCircleBtn}
            onPress={goBack}
            hitSlop={6}
          >
            <ArrowLeft size={20} color={LOBBY.ink} strokeWidth={2.2} />
          </PressableBox>
          <View style={styles.navCenterBlock}>
            <Text style={styles.navTitleText} numberOfLines={1} maxFontSizeMultiplier={1.2}>
              Entrance Examination
            </Text>
            <Text style={styles.navSubtitleText} numberOfLines={1} maxFontSizeMultiplier={1.2}>
              Connecting to peer server…
            </Text>
          </View>
          <View style={styles.navActionSpacer} />
        </View>
        <ScrollView contentContainerStyle={styles.loadingLobbyContent}>
          {loadingTimedOut ? (
            <View style={styles.loadingError}>
              <Text style={[styles.errorTitle, { color: themeColors.textPrimary }]}>
                Lobby is taking longer than expected
              </Text>
              <Text style={[styles.errorBody, { color: themeColors.textSecondary }]}>
                Check the connection and retry loading the lobby.
              </Text>
              <Button
                title="Retry"
                onPress={() => {
                  setReady(false);
                  setLoadAttempt((attempt) => attempt + 1);
                }}
              />
            </View>
          ) : null}

          {!loadingTimedOut ? (
            <View style={styles.scheduleHeroCard}>
              <View style={styles.scheduleHeroTopRow}>
                <Text style={styles.scheduleHeroEyebrow}>Current schedule</Text>
                <Skeleton height={20} width={82} radius={12} />
              </View>
              <Skeleton height={20} width="58%" />
              <Skeleton height={16} width="42%" />
              <View style={styles.scheduleHeroChipsRow}>
                <Skeleton height={30} width="30%" radius={12} />
                <Skeleton height={30} width="36%" radius={12} />
                <Skeleton height={30} width="24%" radius={12} />
              </View>
            </View>
          ) : null}

          <View style={styles.accessPassCard}>
            <View style={styles.passHeaderRow}>
              <Text style={styles.passHeaderTitle}>Examination access pass</Text>
              <Text style={styles.passHeaderHint}>Students scan this</Text>
            </View>
            <View
              style={[
                styles.qrWhiteFrame,
                { width: loadingQrSize, height: loadingQrSize },
              ]}
            >
              {loadingQrValue ? (
                <QrCodePanel
                  value={loadingQrValue}
                  size={loadingQrSize - 30}
                  frame={false}
                  note={null}
                />
              ) : (
                <Text style={styles.loadingQrPlaceholder}>
                  QR code will appear when the room is ready.
                </Text>
              )}
            </View>
            <Text style={styles.qrHint}>Room access pass</Text>
          </View>

          {!loadingTimedOut ? (
            <View style={styles.loadingMonitoring}>
              <View style={styles.loadingMonitoringGrid}>
                {['Waiting', 'Answering', 'Submitted', 'Disconnected'].map((label) => (
                  <View key={label} style={styles.loadingMonitoringTile}>
                    <Skeleton height={22} width={34} />
                    <Text style={styles.loadingMonitoringLabel}>{label}</Text>
                    <Skeleton height={11} width="48%" />
                  </View>
                ))}
              </View>
              <View style={styles.loadingStudentRows}>
                {[0, 1, 2].map((item) => (
                  <View key={item} style={styles.loadingStudentRow}>
                    <SkeletonCircle size={42} />
                    <View style={styles.loadingStudentDetails}>
                      <Skeleton height={14} width="58%" />
                      <Skeleton height={11} width="39%" />
                    </View>
                    <Skeleton height={24} width={72} radius={12} />
                  </View>
                ))}
              </View>
            </View>
          ) : null}
        </ScrollView>
        <View style={[styles.closeFooter, { paddingBottom: Math.max(insets.bottom, 12) }]}>
          <PressableBox
            accessibilityRole="button"
            accessibilityLabel="Close lobby"
            accessibilityState={{ disabled: true, busy: true }}
            disabled
            style={[styles.closeLobbyBtn, styles.closeLobbyBtnDisabled]}
          >
            <DoorOpen size={20} color={LOBBY.danger} strokeWidth={2.2} />
            <Text style={styles.closeLobbyBtnText}>Close lobby</Text>
          </PressableBox>
        </View>
      </View>
    );
  }

  if (openError || !lobby) {
    return (
      <View style={[styles.screen, { backgroundColor: themeColors.background, paddingTop: insets.top }]}>
        <View style={styles.navBar}>
          <PressableBox
            accessibilityRole="button"
            accessibilityLabel="Go back"
            style={styles.navCircleBtn}
            onPress={goBack}
            hitSlop={6}
          >
            <ArrowLeft size={20} color={LOBBY.ink} strokeWidth={2.2} />
          </PressableBox>
          <View style={styles.navCenterBlock}>
            <Text style={styles.navTitleText} numberOfLines={1} maxFontSizeMultiplier={1.2}>
              Entrance Examination
            </Text>
            <Text style={styles.navSubtitleText} numberOfLines={1} maxFontSizeMultiplier={1.2}>
              Proctor lobby
            </Text>
          </View>
          <View style={styles.navActionSpacer} />
        </View>

        <View style={styles.errorWrap}>
          <Text style={[styles.errorTitle, { color: themeColors.textPrimary }]}>Lobby not available</Text>
          <Text style={[styles.errorBody, { color: themeColors.textSecondary }]}>
            {openError || 'No examination session is available for this room.'}
          </Text>
          <Button
            title="Back to examination schedules"
            fullWidth
            onPress={goBack}
            style={{ backgroundColor: colors.primary }}
          />
        </View>
      </View>
    );
  }

  const refresh = async () => {
    await queryClient.invalidateQueries({
      queryKey: QUERY_KEYS.lobby(sessionId, roomId),
    });
  };

  const resumeExistingRoom = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const restored = await PeerExamServer.restore();
      setHosting(PeerExamServer.info());
      if (!restored) throw new Error('The saved examination room is not available on this device.');
      await refresh();
      Alert.alert(
        'Examination resumed',
        'The existing room is active again. The original timer, roster, and saved answers were preserved.',
      );
    } catch (error) {
      Alert.alert(
        'Unable to resume examination',
        userFacingError(error, 'Reconnect to the examination Wi‑Fi and try again.'),
      );
    } finally {
      setBusy(false);
    }
  };

  const displayCode = cloudCode || lobby?.examinationCode || '----';
  const displayQrValue = lobby?.qrValue || cloudQrValue || displayCode;

  const applyEmergencyAction = async (suspend: boolean) => {
    if (busy) return;
    setBusy(true);
    try {
      if (!suspend) {
        const snapshot = await PeerExamServer.resumeAfterEmergency();
        setSnapshot(snapshot);
        await refresh();
        return;
      }

      const reason = 'Emergency interruption reported by the proctor.';
      const snapshot = await PeerExamServer.suspendForEmergency(reason);
      setSnapshot(snapshot);
      await refresh();
      try {
        const report = await EmergencyReportSync.recordLocalSuspension({
          scheduleId: Number(snapshot.schedule?.id ?? scheduleId),
          roomId: Number(snapshot.roomId ?? roomId),
          reason,
        });
        const message = report.pending > 0
          ? `The room is suspended and the report is encrypted on this device for retry. ${report.error ? `Last sync error: ${report.error}` : ''}`
          : 'The room is suspended and the report was sent to the server.';
        Alert.alert('Emergency suspension', message);
      } catch (error) {
        Alert.alert(
          'Suspended locally',
          `The room is paused, but its report could not be saved: ${userFacingError(error, 'Check the room details and try reporting again.')}`,
        );
      }
    } catch (error) {
      Alert.alert(
        suspend ? 'Unable to suspend examination' : 'Unable to resume examination',
        userFacingError(error, 'The room state could not be changed. Please try again.'),
      );
    } finally {
      setBusy(false);
    }
  };

  const confirmEmergencyAction = () => {
    if (lobby.emergencySuspended) {
      Alert.alert(
        'Resume examination?',
        'The proctor-local timer will continue from the remaining time. Confirm that it is safe to resume.',
        [
          { text: 'Keep suspended', style: 'cancel' },
          { text: 'Resume', onPress: () => void applyEmergencyAction(false) },
        ],
      );
      return;
    }
    Alert.alert(
      'Emergency suspension',
      'Pause this room immediately. Student answers will be preserved and the report will sync when the device reconnects.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Suspend and report', style: 'destructive', onPress: () => void applyEmergencyAction(true) },
      ],
    );
  };

  const copyCode = async () => {
    try {
      const codeToCopy = displayCode !== '----' ? displayCode : (lobby.examinationCode ?? '');
      await Clipboard.setStringAsync(codeToCopy);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      Alert.alert('Examination Code', displayCode);
    }
  };

  const scheduleLabel =
    lobby.schedule?.name ||
    selectedSchedule?.name ||
    'Examination Schedule';
  const rawRoom = lobby.session?.roomName || lobby.roomName || 'Room 01';
  const cleanRoomLabel =
    rawRoom
      .replace(/\s*·\s*Batch\s*\d+/gi, '')
      .replace(/\s*-\s*Batch\s*\d+/gi, '')
      .replace(/\s*,\s*Batch\s*\d+/gi, '')
      .replace(/\s*Batch\s*\d+/gi, '')
      .trim() || 'Room 01';
  const roomLabel = cleanRoomLabel;

  const activeSchedule = lobby.schedule || selectedSchedule;
  const liveSelectedStudent = selected
    ? studentsList.find((student) => student.id === selected.id) ?? selected
    : null;
  const liveSelectedStatus = liveSelectedStudent?.status;
  const examDate = formatScheduleDate(
    activeSchedule?.examinationDate ||
    activeSchedule?.examinationDateIso ||
    '',
  );
  const sessionTime = formatScheduleTime(
    lobby.session?.startTime,
    lobby.session?.endTime,
    lobby.session?.timeLabel || activeSchedule?.timeLabel,
  );

  const monitoringTabs: Array<{
    key: 'waiting' | 'taking' | 'submitted' | 'disconnected';
    label: string;
    subtitle: string;
    /** Label for the value shown on the right of the list header ("N students · <metric>"). */
    metric: string;
    count: number;
    emptyMessage: string;
    students: LobbyStudent[];
    icon: (color: string) => React.ReactNode;
    tone: { bg: string; text: string };
    /** Pill value shown on the right of each student row. */
    pillOf: (student: LobbyStudent) => string;
  }> = [
    {
      key: 'waiting',
      label: 'Waiting',
      subtitle: 'In lobby',
      metric: 'Joined',
      count: waitingStudents.length,
      emptyMessage: 'No students are waiting in the lobby.',
      students: waitingStudents,
      icon: (color: string) => <Clock size={20} color={color} strokeWidth={2.2} />,
      tone: LOBBY_STATUS_TONES.waiting,
      pillOf: (student) => formatTime(student.joinedAt),
    },
    {
      key: 'taking',
      label: 'Answering',
      subtitle: 'Taking exam',
      metric: 'Started',
      count: takingStudents.length,
      emptyMessage: 'No students are answering the examination right now.',
      students: takingStudents,
      icon: (color: string) => <Play size={20} color={color} strokeWidth={2.2} />,
      tone: LOBBY_STATUS_TONES.answering,
      pillOf: (student) => formatTime(student.startedAt ?? student.lastActivityAt),
    },
    {
      key: 'submitted',
      label: 'Submitted',
      subtitle: 'Completed',
      metric: 'Submitted',
      count: completedStudents.length,
      emptyMessage: 'No students have submitted the examination yet.',
      students: completedStudents,
      icon: (color: string) => <CheckCircle2 size={20} color={color} strokeWidth={2.2} />,
      tone: LOBBY_STATUS_TONES.submitted,
      pillOf: (student) =>
        student.submittedAt
          ? formatTime(student.submittedAt)
          : student.status === 'terminated'
            ? 'Auto-submitted'
            : 'Submitted',
    },
    {
      key: 'disconnected',
      label: 'Disconnected',
      subtitle: 'Offline',
      metric: 'Last seen',
      count: disconnectedStudents.length,
      emptyMessage: 'No students are disconnected.',
      students: disconnectedStudents,
      icon: (color: string) => <WifiOff size={20} color={color} strokeWidth={2.2} />,
      tone: LOBBY_STATUS_TONES.disconnected,
      pillOf: (student) => formatLastSeen(student.lastActivityAt),
    },
  ];

  const currentTab = monitoringTabs.find((t) => t.key === activeStatusFilter) ?? null;

  // QR must stay big so students can scan it: white square frame, full card width, max 340dp.
  const qrFrameSize = Math.min(340, Math.max(200, windowWidth - 56));
  const qrSize = qrFrameSize - 30;
  const listenerLabel =
    hosting.listenerState === 'live'
      ? 'LAN live'
      : hosting.listenerState === 'reconnecting'
        ? 'LAN reconnecting'
        : hosting.listenerState === 'unavailable'
          ? 'Network unavailable'
          : 'LAN stopped';

  return (
    <View style={[styles.screen, { paddingTop: insets.top }]}>
      {/* A. HEADER — back and centered title */}
      <View style={styles.navBar}>
        <PressableBox
          accessibilityRole="button"
          accessibilityLabel="Go back"
          style={styles.navCircleBtn}
          onPress={requestLeave}
          hitSlop={6}
        >
          <ArrowLeft size={20} color={LOBBY.ink} strokeWidth={2.2} />
        </PressableBox>

        <View style={styles.navCenterBlock}>
          <Text
            style={styles.navTitleText}
            numberOfLines={1}
            maxFontSizeMultiplier={1.2}
          >
            Entrance Examination
          </Text>
          <Text
            style={styles.navSubtitleText}
            numberOfLines={1}
            maxFontSizeMultiplier={1.2}
          >
            Proctor lobby
          </Text>
        </View>

        <PressableBox
          accessibilityRole="button"
          accessibilityLabel="Log out"
          style={styles.navCircleBtn}
          onPress={handleLogout}
          hitSlop={6}
        >
          <LogOut size={19} color={LOBBY.ink} strokeWidth={2.2} />
        </PressableBox>
      </View>

      {Platform.OS === 'android' && !batteryOptimizationExempt ? (
        <View style={styles.batteryWarningBanner}>
          <AlertTriangle size={18} color={LOBBY.gold} strokeWidth={2.2} />
          <Text style={styles.batteryWarningText}>
            Battery restrictions may pause this room when the screen is off.
          </Text>
          <PressableBox
            accessibilityRole="button"
            accessibilityLabel="Open battery settings"
            style={styles.batteryWarningButton}
            android_ripple={{ color: 'rgba(255,255,255,0.18)', borderless: false }}
            onPress={() => void ExamSecurityService.requestBatteryOptimizationExemption()}
          >
            <Text style={styles.batteryWarningButtonText}>Allow</Text>
          </PressableBox>
        </View>
      ) : null}

      {reconnectToast ? (
        <View style={styles.reconnectToastBanner} accessibilityLiveRegion="polite">
          <CheckCircle2 size={16} color="#16A34A" strokeWidth={2.2} />
          <Text style={styles.reconnectToastText} numberOfLines={1}>
            {reconnectToast}
          </Text>
        </View>
      ) : null}

      <ScrollView contentContainerStyle={styles.list}>
        <View style={styles.headerBlock}>
            {/* ============================================================= */}
            {/* B. CURRENT SCHEDULE HERO — solid maroon, gold accents, schedule shown once */}
            <View
              style={styles.scheduleHeroCard}
              accessibilityLabel={`Current schedule: ${scheduleLabel}`}
            >
              <View style={styles.scheduleHeroTopRow}>
                <Text style={styles.scheduleHeroEyebrow} maxFontSizeMultiplier={1.2}>
                  Current schedule
                </Text>
                <View style={styles.scheduleHeroLivePill}>
                  {hosting.listenerState === 'live' ? (
                    <Wifi size={15} color={LOBBY.maroon} strokeWidth={2.4} />
                  ) : hosting.listenerState === 'reconnecting' ? (
                    <RefreshCw size={15} color={LOBBY.maroon} strokeWidth={2.4} />
                  ) : (
                    <WifiOff size={15} color={LOBBY.maroon} strokeWidth={2.4} />
                  )}
                  <Text style={styles.scheduleHeroLiveText} maxFontSizeMultiplier={1.2}>
                    {listenerLabel}
                  </Text>
                </View>
              </View>

              <Text style={styles.scheduleHeroDate} maxFontSizeMultiplier={1.2}>
                {examDate}
              </Text>

              <View style={styles.scheduleHeroTimeRow}>
                <Clock size={18} color={LOBBY.gold} strokeWidth={2.2} />
                <Text style={styles.scheduleHeroTimeText} maxFontSizeMultiplier={1.25}>
                  {sessionTime}
                </Text>
              </View>

              <View style={styles.scheduleHeroChipsRow}>
                <View style={styles.scheduleHeroChip}>
                  <MapPin size={15} color={LOBBY.onMaroon} strokeWidth={2} />
                  <Text style={styles.scheduleHeroChipText} maxFontSizeMultiplier={1.25}>
                    {cleanRoomLabel}
                  </Text>
                </View>
                <View style={styles.scheduleHeroChip}>
                  <Users size={15} color={LOBBY.onMaroon} strokeWidth={2} />
                  <Text style={styles.scheduleHeroChipText} maxFontSizeMultiplier={1.25}>
                    {`${lobby.registeredCount || studentsList.length} candidates`}
                  </Text>
                </View>
                <View style={styles.scheduleHeroChip}>
                  <Wifi size={15} color={LOBBY.onMaroon} strokeWidth={2} />
                  <Text style={styles.scheduleHeroChipText} maxFontSizeMultiplier={1.25}>
                    {`IP ${peerHost || hosting.host || 'LAN host'}`}
                  </Text>
                </View>
              </View>
            </View>

            {/* C. EXAMINATION ACCESS PASS — big QR, code + copy/share, two equal buttons */}
            <View style={styles.accessPassCard}>
              <View style={styles.passHeaderRow}>
                <Text style={styles.passHeaderTitle} maxFontSizeMultiplier={1.2}>
                  Examination access pass
                </Text>
                <Text style={styles.passHeaderHint} maxFontSizeMultiplier={1.2}>
                  Students scan this
                </Text>
              </View>

              {/* Big, square white QR frame (students must be able to scan it) */}
              <View
                style={[
                  styles.qrWhiteFrame,
                  { width: qrFrameSize, height: qrFrameSize },
                ]}
              >
                {hosting.listenerState === 'live' && (peerHost || hosting.host) ? (
                  <QrCodePanel
                    value={displayQrValue}
                    size={qrSize}
                    frame={false}
                    note={null}
                  />
                ) : (
                  <View style={styles.qrUnavailable}>
                    <WifiOff size={42} color={LOBBY.maroon} strokeWidth={2} />
                    <Text style={styles.qrUnavailableText}>
                      {hosting.listenerState === 'reconnecting'
                        ? 'Reconnecting to the local network…'
                        : 'Connect this phone to the examination Wi-Fi or a supported hotspot.'}
                    </Text>
                  </View>
                )}
              </View>

              <Text style={styles.qrHint} maxFontSizeMultiplier={1.2}>
                {lobby.emergencySuspended
                  ? 'Emergency suspension · New scans are blocked'
                  : lobby.status === 'in_progress'
                  ? 'Exam in progress · New scans are locked'
                  : hosting.listenerState !== 'live'
                    ? 'QR access is paused until the local network recovers'
                    : peerHost || hosting.host
                    ? `Connect to ${lobby.wifiSsid || 'Exam Wi-Fi'} then scan`
                    : 'Hold steady · Students scan the QR with their device to enter'}
              </Text>

              {/* Room access code + copy / share */}
              <View style={styles.accessCodeRow}>
                <Text style={styles.accessCodeValue} maxFontSizeMultiplier={1.3}>
                  {displayCode}
                </Text>
                <PressableBox
                  style={styles.codeSquareBtn}
                  onPress={copyCode}
                  accessibilityRole="button"
                  accessibilityLabel="Copy access code"
                  hitSlop={6}
                >
                  {copied ? (
                    <Check size={20} color="#27500A" strokeWidth={2.4} />
                  ) : (
                    <Copy size={20} color={LOBBY.maroon} strokeWidth={2.2} />
                  )}
                </PressableBox>
                <PressableBox
                  style={styles.codeSquareBtn}
                  onPress={handleShareCode}
                  accessibilityRole="button"
                  accessibilityLabel="Share access code"
                  hitSlop={6}
                >
                  <Share2 size={20} color={LOBBY.maroon} strokeWidth={2.2} />
                </PressableBox>
              </View>
              <Text style={styles.accessCodeHint} maxFontSizeMultiplier={1.2}>
                Room access code
              </Text>

              {lobby.status === 'in_progress' && hosting.listenerState !== 'live' ? (
                <View style={styles.recoveryActionBox}>
                  <Text style={styles.recoveryActionText}>
                    This saved examination is waiting for the local LAN listener to reconnect.
                  </Text>
                  <Button
                    title="Resume Examination"
                    variant="primary"
                    loading={busy}
                    onPress={() => void resumeExistingRoom()}
                    style={{ backgroundColor: LOBBY.maroon }}
                  />
                </View>
              ) : null}

              {/* Two equal actions: Regenerate QR (outline) · Start Examination (filled) */}
              <View style={styles.passActionsRow}>
                <Button
                  title="Regenerate QR"
                  variant="outline"
                  icon={<RefreshCw size={17} color={LOBBY.maroon} strokeWidth={2.2} />}
                  loading={busy}
                  disabled={lobby.can_control === false || lobby.status === 'ended' || lobby.status === 'in_progress'}
                  onPress={async () => {
                    if (!sessionId) return;
                    if (lobby.can_control === false) {
                      Alert.alert(
                        'Not allowed',
                        'Only the proctor who opened this lobby can regenerate the code.',
                      );
                      return;
                    }
                    setBusy(true);
                    try {
                      const snapshot = await LobbyRepository.regenerateQr(sessionId, roomId);
                      setSnapshot(snapshot);
                      await refresh();
                    } catch (error) {
                      Alert.alert(
                        'Unable to regenerate',
                        userFacingError(error, 'Unable to regenerate the room QR code. Please try again.'),
                      );
                    } finally {
                      setBusy(false);
                    }
                  }}
                  style={[styles.passActionBtn, { borderColor: LOBBY.softBorder }]}
                />

                <Button
                  title={
                    lobby.status === 'in_progress'
                      ? 'End Examination'
                      : lobby.status === 'ended'
                        ? 'Session Ended'
                        : 'Start Examination'
                  }
                  variant="primary"
                  icon={
                    lobby.status === 'in_progress' ? (
                      <DoorOpen size={17} color={LOBBY.onMaroon} strokeWidth={2.2} />
                    ) : (
                      <Play size={17} color={LOBBY.onMaroon} strokeWidth={2.2} />
                    )
                  }
                  loading={busy}
                  disabled={
                    lobby.can_control === false ||
                    lobby.status === 'ended' ||
                    (lobby.emergencySuspended && lobby.status !== 'in_progress')
                  }
                  onPress={() => {
                    if (lobby.can_control === false) {
                      Alert.alert('Not allowed', 'Only the proctor who opened this lobby can control it.');
                      return;
                    }
                    if (lobby.status === 'in_progress') {
                      setEndOpen(true);
                    } else {
                      setStartOpen(true);
                    }
                  }}
                  style={[styles.passActionBtn, { backgroundColor: LOBBY.maroon }]}
                />
              </View>
              {lobby.emergencySuspended ? (
                <View
                  accessibilityRole="alert"
                  style={{
                    marginTop: 12,
                    padding: 12,
                    borderRadius: 10,
                    borderWidth: 1,
                    borderColor: '#B54708',
                    backgroundColor: '#FFF4E5',
                    flexDirection: 'row',
                    alignItems: 'flex-start',
                    gap: 9,
                  }}
                >
                  <AlertTriangle size={18} color="#B54708" />
                  <Text style={{ flex: 1, color: '#663C00', fontSize: 13, lineHeight: 18 }}>
                    Emergency suspension is active. New applicants are blocked and the exam timer is paused.
                    {lobby.emergencyReason ? ` ${lobby.emergencyReason}` : ''}
                  </Text>
                </View>
              ) : null}
              {lobby.transferPinLocked ? (
                <View
                  accessibilityRole="alert"
                  style={{
                    marginTop: 12,
                    padding: 12,
                    borderRadius: 10,
                    borderWidth: 1,
                    borderColor: '#B54708',
                    backgroundColor: '#FFF4E5',
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 9,
                  }}
                >
                  <AlertTriangle size={18} color="#B54708" />
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: '#663C00', fontSize: 13, fontWeight: '600' }}>
                      PIN Attempts Locked
                    </Text>
                    <Text style={{ color: '#663C00', fontSize: 12, lineHeight: 16 }}>
                      Transfer PIN attempts are temporarily locked due to excessive failed attempts.
                    </Text>
                  </View>
                  <PressableBox
                    accessibilityRole="button"
                    accessibilityLabel="Unlock PIN attempts"
                    onPress={async () => {
                      setBusy(true);
                      try {
                        await LobbyRepository.clearTransferPinLockout();
                        await refresh();
                        Alert.alert('PIN Lockout Cleared', 'Students may now retry entering reconnection PINs.');
                      } catch (error) {
                        Alert.alert('Unable to clear lockout', userFacingError(error, 'Could not reset PIN lockout.'));
                      } finally {
                        setBusy(false);
                      }
                    }}
                    style={{
                      paddingVertical: 6,
                      paddingHorizontal: 10,
                      borderRadius: 6,
                      backgroundColor: '#B54708',
                    }}
                  >
                    <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '600' }}>
                      Unlock PINs
                    </Text>
                  </PressableBox>
                </View>
              ) : null}
              <Button
                title={lobby.emergencySuspended ? 'Resume after emergency' : 'Emergency suspension'}
                variant={lobby.emergencySuspended ? 'outline' : 'danger'}
                icon={
                  lobby.emergencySuspended
                    ? <Play size={17} color={LOBBY.maroon} strokeWidth={2.2} />
                    : <AlertTriangle size={17} color={LOBBY.onMaroon} strokeWidth={2.2} />
                }
                loading={busy}
                disabled={lobby.can_control === false || lobby.status === 'ended'}
                onPress={confirmEmergencyAction}
                style={{ marginTop: 10 }}
              />
            </View>

            {lobby.status === 'ended' ? (
              <View style={{ gap: 10, marginTop: 12 }}>
                <Button
                  title={
                    syncPending != null && syncPending > 0
                      ? `Sync results to Admin (${syncPending})`
                      : syncPending === 0
                        ? 'Results synced to Admin'
                        : 'Sync results to Admin'
                  }
                  size="lg"
                  fullWidth
                  loading={busy}
                  disabled={busy || syncPending === 0}
                  onPress={async () => {
                    const examSessionId = lobby.session?.examSessionId || lobby.session?.id;
                    if (!examSessionId) {
                      Alert.alert('Unable to sync', 'No local or remote session identifier found.');
                      return;
                    }
                    setBusy(true);
                    try {
                      const result = await LobbyRepository.syncToAdmin(examSessionId);
                      const info = await LobbyRepository.syncPendingCount(examSessionId);
                      setSyncPending(info.pending);
                      setSyncConfigured(info.configured);
                      Alert.alert(
                        result.failed > 0 || info.pending > 0
                          ? 'Sync partially complete'
                          : 'Synced',
                        result.message,
                      );
                    } catch (error) {
                      Alert.alert(
                        'Sync failed',
                        userFacingError(
                          error,
                          'Results remain saved on this device but could not be synchronized. Retry when the server is available.',
                        ),
                      );
                    } finally {
                      setBusy(false);
                    }
                  }}
                  style={{ backgroundColor: colors.primary }}
                />
                {syncConfigured === false ? (
                  <Text style={styles.ownerHint}>
                    Set ADMIN_SYNC_URL and ADMIN_SYNC_TOKEN on the LAN server, then restart Laravel.
                  </Text>
                ) : (
                  <Text style={styles.ownerHint}>
                    You can leave and return later via View results & sync if you forget to sync now.
                  </Text>
                )}
                {lobby.can_control === false && (
                  <Text style={styles.ownerHint}>
                    Viewing only — opened by {lobby.proctor_name || 'another proctor'}.
                  </Text>
                )}
              </View>
            ) : null}

            {lobby.status === 'ended' ? (
              <Card style={[styles.endedBanner, { backgroundColor: isDark ? themeColors.card : '#ECFDF5', borderColor: themeColors.success }]}>
                <CheckCircle2 size={22} color={themeColors.success} />
                <View style={{ flex: 1 }}>
                  <Text style={[styles.endedTitle, { color: themeColors.success }]}>Examination ended</Text>
                  <Text style={[styles.endedBody, { color: themeColors.textSecondary }]}>
                    This session is closed
                    {lobby.endedAt ? ` · ${formatTime(lobby.endedAt)}` : ''}
                    . Sync results to Admin when you are back online.
                  </Text>
                </View>
              </Card>
            ) : null}

            {lobby.status === 'in_progress' ? (
              <Card style={[styles.timerCard, { backgroundColor: themeColors.card, borderColor: themeColors.cardBorder }]}>
                <Text style={[styles.timerCardTitle, { color: themeColors.textMuted }]} maxFontSizeMultiplier={1.2}>
                  Time remaining
                </Text>
                <Text style={[styles.timerCardValue, { color: themeColors.accent }]} maxFontSizeMultiplier={1.2}>
                  {formatRemaining(remainingLive)}
                </Text>
              </Card>
            ) : null}

            {/* D. MONITORING — equal-width 2×2 tiles + the selected status roster */}
            <View style={[styles.monitoringSection, { backgroundColor: themeColors.card, borderColor: themeColors.cardBorder }]}>
              <View style={styles.monitoringHeaderRow}>
                <Text style={[styles.monitoringSectionTitle, { color: themeColors.textPrimary }]} maxFontSizeMultiplier={1.2}>
                  Monitoring
                </Text>
                <Text style={[styles.monitoringSectionSubtitle, { color: themeColors.textMuted }]} maxFontSizeMultiplier={1.2}>
                  Tap a status to see students
                </Text>
              </View>

              <PressableBox
                accessibilityRole="button"
                accessibilityLabel="View students and examination sets"
                onPress={() => setExamSetModalVisible(true)}
                style={[styles.examSetDirectoryButton, { borderColor: themeColors.cardBorder, backgroundColor: themeColors.card }]}
              >
                <View style={styles.examSetDirectoryText}>
                  <Text style={[styles.examSetDirectoryTitle, { color: themeColors.textPrimary }]}>
                    View Students &amp; Examination Sets
                  </Text>
                  <Text style={[styles.examSetDirectorySubtitle, { color: themeColors.textSecondary }]}>
                    Search the live roster by student, applicant ID, or set.
                  </Text>
                </View>
                {pendingApprovalCount > 0 ? (
                  <View style={[styles.pendingApprovalBadge, { backgroundColor: themeColors.warningMuted }]}>
                    <Text style={[styles.pendingApprovalBadgeText, { color: themeColors.warning }]}>
                      {pendingApprovalCount} pending
                    </Text>
                  </View>
                ) : null}
                <ChevronRight size={20} color={themeColors.textMuted} />
              </PressableBox>

              <View style={styles.statusCardsGrid}>
                {monitoringTabs.map((tab) => {
                  const isActive = activeStatusFilter === tab.key;
                  return (
                    <PressableBox
                      key={tab.key}
                      accessibilityRole="button"
                      accessibilityState={{ selected: isActive }}
                      accessibilityLabel={`${tab.label}: ${tab.count} students. ${tab.subtitle}`}
                      onPress={() =>
                        setActiveStatusFilter((prev) => (prev === tab.key ? null : tab.key))
                      }
                      android_ripple={{ color: 'rgba(0,0,0,0.05)', borderless: false }}
                      style={[
                        styles.statusCard,
                        {
                          backgroundColor: tab.tone.bg,
                          borderColor: isActive ? tab.tone.text : LOBBY.border,
                          borderWidth: isActive ? 3 : 1,
                        },
                      ]}
                    >
                      {tab.icon(tab.tone.text)}
                      <Text
                        style={[styles.cardCountText, { color: tab.tone.text }]}
                        maxFontSizeMultiplier={1.2}
                      >
                        {tab.count}
                      </Text>
                      <Text
                        style={[styles.cardLabelText, { color: tab.tone.text }]}
                        maxFontSizeMultiplier={1.2}
                      >
                        {tab.label}
                      </Text>
                      <Text
                        style={[styles.cardSubtitleText, { color: tab.tone.text }]}
                        maxFontSizeMultiplier={1.2}
                      >
                        {tab.subtitle}
                      </Text>
                    </PressableBox>
                  );
                })}
              </View>

              <View style={styles.incidentCard}>
                <View style={styles.incidentHeader}>
                  <ShieldAlert size={18} color={LOBBY.danger} />
                  <Text style={styles.incidentTitle} maxFontSizeMultiplier={1.2}>
                    Security incidents ({lobby.violationsDetected}) · Maximum {lobby.violationLimit ?? DEFAULT_MAX_VIOLATIONS} per examinee
                  </Text>
                </View>
                <Text style={styles.incidentNote} maxFontSizeMultiplier={1.15}>
                  Detected events are evidence for review; they do not prove the action was blocked.
                </Text>
                {(lobby.recentViolations ?? []).slice(0, 5).map((incident) => (
                  <View key={incident.id} style={styles.incidentRow}>
                    <View style={styles.incidentText}>
                      <Text style={styles.incidentStudent} maxFontSizeMultiplier={1.15}>
                        {incident.studentName}: {securityIncidentLabel(incident.type)}
                        {incident.countsAsViolation === false || incident.type !== 'UNPINNED'
                          ? ' · Monitoring only'
                          : ` (${incident.violationCount}/${lobby.violationLimit ?? DEFAULT_MAX_VIOLATIONS})`}
                      </Text>
                      {incident.message ? (
                        <Text style={styles.incidentMessage} maxFontSizeMultiplier={1.15}>
                          {incident.message}
                        </Text>
                      ) : null}
                    </View>
                    <Text style={styles.incidentTime} maxFontSizeMultiplier={1.1}>
                      {formatTime(incident.occurredAt)}
                    </Text>
                  </View>
                ))}
                {!(lobby.recentViolations ?? []).length ? (
                  <Text style={styles.incidentEmpty} maxFontSizeMultiplier={1.15}>
                    No incidents have been reported for this session.
                  </Text>
                ) : null}
              </View>

              {activeStatusFilter && currentTab ? (
                <View style={styles.statusListBlock}>
                  <View style={styles.statusListHeaderRow}>
                    <Text
                      style={[styles.statusListTitle, { color: currentTab.tone.text }]}
                      maxFontSizeMultiplier={1.2}
                    >
                      {currentTab.label}
                    </Text>
                    <Text style={styles.statusListMeta} maxFontSizeMultiplier={1.2}>
                      {`${currentTab.students.length} students · ${currentTab.metric}`}
                    </Text>
                  </View>

                  {currentTab.students.length === 0 ? (
                    <Text style={styles.statusListEmpty} maxFontSizeMultiplier={1.2}>
                      {currentTab.emptyMessage}
                    </Text>
                  ) : (
                    currentTab.students.map((item) => (
                      <PressableBox
                        key={item.id}
                        accessibilityRole="button"
                        accessibilityLabel={`${item.fullName}, applicant ${item.studentId || 'unknown'}, ${currentTab.pillOf(item)}`}
                        onPress={() => {
                          setSelected(item);
                          setReconnectCode(item.reconnectCode ?? null);
                          setReconnectExpiresAt(item.reconnectCodeExpiresAt ?? null);
                        }}
                        style={styles.statusRow}
                      >
                        <View
                          style={[styles.statusRowAvatar, { backgroundColor: currentTab.tone.bg }]}
                        >
                          <Text
                            style={[styles.statusRowAvatarText, { color: currentTab.tone.text }]}
                            maxFontSizeMultiplier={1.15}
                          >
                            {initialsOf(item)}
                          </Text>
                        </View>
                        <View style={styles.statusRowInfo}>
                          <Text style={styles.statusRowName} maxFontSizeMultiplier={1.25}>
                            {item.fullName}
                          </Text>
                          <View style={styles.statusRowIdLine}>
                            <Text style={styles.statusRowId} maxFontSizeMultiplier={1.25}>
                              {item.studentId || item.applicantCode || 'No applicant number'}
                            </Text>
                            <View style={[styles.examSetChip, { backgroundColor: isDark ? themeColors.accentMuted : themeColors.accent }]}>
                              <Text style={[styles.examSetChipText, { color: isDark ? themeColors.accent : '#FFFFFF' }]}>{item.examSet || 'Set 1'}</Text>
                            </View>
                            {(() => {
                              const limit = lobby.violationLimit ?? DEFAULT_MAX_VIOLATIONS;
                              const count = item.violationCount ?? 0;
                              const isCritical = count > 0 && count >= Math.max(1, limit - 1);
                              const chipBg = isCritical
                                ? (isDark ? '#3A2326' : '#FDEAEA')
                                : count > 0
                                  ? (isDark ? '#3A301E' : '#FFF3D7')
                                  : (isDark ? '#272B32' : '#EEF0F4');
                              const chipText = isCritical
                                ? (isDark ? '#FFB9C0' : '#9F2420')
                                : count > 0
                                  ? (isDark ? '#F6D98A' : '#785000')
                                  : (isDark ? '#D6DAE3' : '#5E5A50');
                              return (
                                <View style={[styles.examSetChip, { backgroundColor: chipBg }]}>
                                  <Text style={[styles.examSetChipText, { color: chipText }]} maxFontSizeMultiplier={1.2}>
                                    {`Violations ${count}/${limit}`}
                                  </Text>
                                </View>
                              );
                            })()}
                          </View>
                          {item.deviceTransferred && item.approvalStatus === 'pending' ? (
                            <View
                              style={[
                                styles.deviceTransferredRowBadge,
                                { backgroundColor: isDark ? '#3D2A14' : '#FFF3E0', borderColor: '#F59E0B' },
                              ]}
                            >
                              <Text
                                style={[
                                  styles.deviceTransferredRowBadgeText,
                                  { color: isDark ? '#FBBF24' : '#B45309' },
                                ]}
                              >
                                Device changed - waiting for approval
                              </Text>
                            </View>
                          ) : null}
                        </View>
                        <View
                          style={[styles.statusRowPill, { backgroundColor: currentTab.tone.bg }]}
                        >
                          <Text
                            style={[styles.statusRowPillText, { color: currentTab.tone.text }]}
                            maxFontSizeMultiplier={1.25}
                          >
                            {currentTab.pillOf(item)}
                          </Text>
                        </View>
                      </PressableBox>
                    ))
                  )}
                </View>
              ) : (
                <Text style={styles.statusListEmpty} maxFontSizeMultiplier={1.2}>
                  {studentsList.length === 0
                    ? 'No students have joined yet. Share the QR code or access code.'
                    : 'Tap a status above to see the students in it.'}
                </Text>
              )}
            </View>

          </View>
        </ScrollView>

        {lobby.status !== 'ended' ? (
          <View style={[styles.closeFooter, { paddingBottom: Math.max(insets.bottom, 12) }]}>
            <PressableBox
              accessibilityRole="button"
              accessibilityLabel={
                lobby.status === 'in_progress'
                  ? 'End and close examination room'
                  : 'Close lobby'
              }
              disabled={lobby.can_control === false || busy}
              onPress={() => setEndOpen(true)}
              style={[
                styles.closeLobbyBtn,
                lobby.can_control === false && styles.closeLobbyBtnDisabled,
              ]}
            >
              <DoorOpen size={20} color={LOBBY.danger} strokeWidth={2.2} />
              <Text style={styles.closeLobbyBtnText} maxFontSizeMultiplier={1.2}>
                {lobby.status === 'in_progress' ? 'End & close examination room' : 'Close lobby'}
              </Text>
            </PressableBox>
          </View>
        ) : null}

      <ConfirmationModal
        visible={startOpen}
        title="Start Examination?"
        description="Students who already scanned the QR and selected their name (Waiting) will move to Taking. Exam Security Mode activates on student devices. New QR scans will be blocked."
        confirmLabel="Yes, start"
        cancelLabel="No"
        loading={busy}
        onCancel={() => setStartOpen(false)}
        onConfirm={async () => {
          if (!sessionId) return;
          // Validate required data and LAN connectivity before starting the exam.
          try {
            const { OfflineStore } = await import('@/features/synchronization/services/offlineStore');
            const todayCheck = await OfflineStore.isPackDownloadedToday();
            if (!todayCheck.downloadedToday) {
              const hasPack = await OfflineStore.hasPack();
              if (hasPack) {
                // Device already has the pack; acknowledge so the exam can proceed smoothly.
                await OfflineStore.markPackAcknowledgedToday();
              } else {
                Alert.alert(
                  "Today's Exam Module Required",
                  `The exam pack on this phone was not downloaded today (${todayCheck.today}). You must update the exam pack before starting to ensure rescheduled applicants are included.`,
                  [
                    { text: 'Cancel', style: 'cancel' },
                    {
                      text: 'Go to Download',
                      onPress: () => {
                        setStartOpen(false);
                        router.push('/(proctor)/(tabs)/examination');
                      },
                    },
                  ],
                );
                return;
              }
            }

            const pack = await OfflineStore.getPack();
            const missing: string[] = [];
            if (!pack) {
              missing.push('Offline Exam Pack');
            } else {
              const hasQuestions = (pack.question_banks ?? []).some((b) => (b.subjects ?? []).some((s) => (s.questions ?? []).length > 0));
              if (!hasQuestions) missing.push('Question Bank');

              // Only block on critical missing data. Examination settings can use defaults.
              const sid = lobby?.session?.scheduleId ?? null;
              let scheduleExists = false;
              if (sid && String(sid).startsWith('date-')) {
                const d = String(sid).substring(5, 15);
                const t = String(sid).substring(16).replace(/-/g, ' ').toLowerCase().trim();
                scheduleExists = (pack.schedules ?? []).some((s) => {
                  const sDate = (s.exam_date || '').trim();
                  const sTitle = (s.title || 'Entrance Examination').toLowerCase().trim();
                  return sDate === d && (sTitle === t || t.includes(sTitle) || sTitle.includes(t));
                });
                if (!scheduleExists) {
                  scheduleExists = (pack.schedules ?? []).some((s) => (s.exam_date || '').trim() === d);
                }
              } else if (sid) {
                const sidClean = String(sid).replace(/^offline-/, '');
                scheduleExists = (pack.schedules ?? []).some((s) => String(s.id) === sidClean);
              }

              if (!scheduleExists && sid && (pack.schedules ?? []).length > 0) {
                scheduleExists = true;
              }

              if (!scheduleExists && sid) missing.push('Schedule Alignment');
            }
            if (missing.length) {
              Alert.alert(
                'System Update Required',
                `The following items are outdated or missing:\n\n• ${missing.join('\n• ')}\n\nPlease synchronize before starting the examination.`,
              );
              return;
            }

            // CRITICAL ISSUE 4: PROCTOR READINESS VALIDATION
            const notReady = Number(lobby?.notReadyCount ?? 0);
            if (notReady > 0) {
              Alert.alert(
                'Applicants Not Ready',
                `There are ${notReady} applicant(s) who have not completed package verification.\n\nAll connected applicants must download and verify the examination package before starting.`,
              );
              return;
            }

            // Wi‑Fi / LAN validation
            // If already hosting locally (peerHost is active), we don't need to reach the central server.
            const { assertCampusWifiForJoin } = await import('@/features/monitoring/services/campusWifiGate');
            const wifi = await assertCampusWifiForJoin({ requireServer: !peerHost, isProctor: true });
            if (!wifi.ok) {
              Alert.alert(
                'Unable to start',
                wifi.message ?? 'Please connect to the examination Wi‑Fi and try again.',
              );
              return;
            }

            setBusy(true);
            try {
              const snapshot = await LobbyRepository.startExamination(sessionId, roomId);
              setSnapshot(snapshot);
              await refresh();
              setStartOpen(false);
            } catch (error) {
              Alert.alert('Unable to start', userFacingError(error, 'Unable to start the examination. Check the room and local network, then try again.'));
            } finally {
              setBusy(false);
            }
          } catch (err) {
            Alert.alert('Unable to start', userFacingError(err, 'Unable to start the examination. Check the room and local network, then try again.'));
          }
        }}
      />

      <ConfirmationModal
        visible={endOpen}
        title={
          lobby?.status === 'lobby_open'
            ? 'Close this lobby?'
            : 'End examination and close the room?'
        }
        description={
          lobby?.status === 'lobby_open'
            ? 'Students will no longer be able to join with this QR or access code. You can open the room again later.'
            : 'This ends the exam now, auto-submits every student still answering, and closes the session. This cannot be undone.'
        }
        confirmLabel={lobby?.status === 'lobby_open' ? 'Yes, close lobby' : 'Yes, end and close'}
        cancelLabel="Cancel"
        danger
        loading={busy}
        onCancel={() => setEndOpen(false)}
        onConfirm={async () => {
          if (!sessionId) return;
          setBusy(true);
          try {
            const wasLobbyOnly = lobby?.status === 'lobby_open';
            await LobbyRepository.closeLobby(sessionId, roomId);
            setSnapshot(null);
            await refresh();
            await queryClient.invalidateQueries({ queryKey: QUERY_KEYS.rooms(sessionId) });
            await queryClient.invalidateQueries({ queryKey: QUERY_KEYS.schedules });
            setEndOpen(false);
            Alert.alert(
              wasLobbyOnly ? 'Lobby closed' : 'Examination ended',
              wasLobbyOnly
                ? 'This room is closed but not ended. You can open it again when ready.'
                : 'All active examinees were submitted and the session is closed.',
            );
            pendingLeaveContinuationRef.current = () =>
              router.replace('/(proctor)/(tabs)/examination');
            setAllowLeave(true);
          } catch (error) {
            Alert.alert(
              'Unable to close',
              userFacingError(error, 'Unable to close the room. The saved room session was left unchanged; retry.'),
            );
          } finally {
            setBusy(false);
          }
        }}
      />

      <ConfirmationModal
        visible={endExamOpen}
        title="End examination?"
        description="Leaving now will end the examination for all students."
        confirmLabel="End examination"
        cancelLabel="Cancel"
        danger
        loading={busy}
        onCancel={() => setEndExamOpen(false)}
        onConfirm={async () => {
          if (!sessionId) return;
          setBusy(true);
          try {
            const snapshot = await LobbyRepository.endExamination(sessionId, roomId);
            setSnapshot(snapshot);
            await refresh();
            await queryClient.invalidateQueries({ queryKey: QUERY_KEYS.schedules });
            setEndExamOpen(false);
            pendingLeaveContinuationRef.current = () =>
              router.replace('/(proctor)/(tabs)/examination');
            setAllowLeave(true);
          } catch (error) {
            Alert.alert(
              'Unable to end examination',
              userFacingError(error, 'Unable to end the examination. Students remain connected; retry.'),
            );
          } finally {
            setBusy(false);
          }
        }}
      />

      <ConfirmationModal
        visible={leaveOpen}
        title="Leave this lobby?"
        description="Leaving this screen does not close the room. Students stay connected and the exam keeps running. Use Close lobby to close the room."
        confirmLabel="Yes, leave"
        cancelLabel="Stay"
        onCancel={() => {
          setLeaveOpen(false);
        }}
        onConfirm={() => {
          setLeaveOpen(false);
          void navigateToProctorDestination();
        }}
      />

      <Modal
        visible={Boolean(admissionRequest)}
        animationType="fade"
        transparent
        accessibilityViewIsModal
        onRequestClose={() => undefined}
      >
        <View style={[styles.modalOverlay, { backgroundColor: themeColors.overlay }]}>
          <PressableBox style={StyleSheet.absoluteFill} onPress={() => undefined} />
          {admissionRequest ? (
            <View style={[styles.floatingModalCard, { backgroundColor: isDark ? themeColors.modal : '#FFFFFF', borderColor: themeColors.cardBorder }]}>
              <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ gap: 10 }}>
                <View style={styles.detailHeader}>
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.detailTitle, { color: themeColors.textPrimary }]}>
                      {admissionRequest.deviceTransferred ? 'Device Transfer Request' : 'Student Joining Request'}
                    </Text>
                    <Text style={[styles.detailSubtitle, { color: themeColors.textSecondary }]}>
                      {admissionRequest.deviceTransferred
                        ? 'Student switched devices and is waiting for your approval to resume.'
                        : 'A new applicant is waiting for your decision.'}
                    </Text>
                    {getMoreWaitingLabel(pendingRequests.length) ? (
                      <Text style={[styles.moreWaitingText, { color: themeColors.accent }]}>
                        {getMoreWaitingLabel(pendingRequests.length)}
                      </Text>
                    ) : null}
                  </View>
                </View>
                {admissionRequest.deviceTransferred ? (
                  <View
                    style={[
                      styles.deviceTransferredBadge,
                      { backgroundColor: isDark ? '#3D2A14' : '#FFF3E0', borderColor: '#F59E0B' },
                    ]}
                  >
                    <Text
                      style={[
                        styles.deviceTransferredBadgeText,
                        { color: isDark ? '#FBBF24' : '#B45309' },
                      ]}
                    >
                      Device changed - waiting for approval
                    </Text>
                  </View>
                ) : null}
                <DetailRow label="Name" value={admissionRequest.fullName} />
                <DetailRow label="Applicant" value={admissionRequest.studentId || admissionRequest.applicantCode || '—'} />
                <DetailRow label="Program/Course" value={admissionRequest.programName || admissionRequest.programCode || 'Not provided'} />
                <DetailRow label="Room" value={lobby?.roomName || lobby?.session?.roomName || 'Assigned room'} />
                <DetailRow label="Examination Set" value={admissionRequest.examSet || 'Set 1'} />
                <DetailRow label="Status" value={admissionRequest.deviceTransferred ? 'Device changed - waiting for approval' : 'Waiting for approval'} />
                <View style={styles.detailActions}>
                  <Button
                    title="Approve Student"
                    onPress={async () => {
                      const request = admissionRequest;
                      await updateApproval(request, 'approved');
                    }}
                  />
                  <Button
                    title="Decline"
                    variant="outline"
                    onPress={async () => {
                      const request = admissionRequest;
                      await updateApproval(request, 'declined');
                    }}
                  />
                </View>
              </ScrollView>
            </View>
          ) : null}
        </View>
      </Modal>

      <Modal
        visible={Boolean(selected)}
        animationType="slide"
        transparent
        onRequestClose={() => {
          setSelected(null);
          setReconnectCode(null);
          setReconnectExpiresAt(null);
        }}
      >
        <View style={styles.detailOverlay}>
          <PressableBox
            style={StyleSheet.absoluteFill}
            onPress={() => {
              setSelected(null);
              setReconnectCode(null);
              setReconnectExpiresAt(null);
            }}
          />
          {selected ? (
            <View style={[styles.detailSheet, { backgroundColor: themeColors.card }]}>
              <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ gap: 10, paddingBottom: 24 }}>
                <Text style={[styles.detailTitle, { color: themeColors.textPrimary }]}>{selected.fullName}</Text>
              {selected.deviceTransferred && selected.approvalStatus === 'pending' ? (
                <View
                  style={[
                    styles.deviceTransferredBadge,
                    { backgroundColor: isDark ? '#3D2A14' : '#FFF3E0', borderColor: '#F59E0B' },
                  ]}
                >
                  <Text
                    style={[
                      styles.deviceTransferredBadgeText,
                      { color: isDark ? '#FBBF24' : '#B45309' },
                    ]}
                  >
                    Device changed - waiting for approval
                  </Text>
                </View>
              ) : (
                <StatusChip status={liveSelectedStatus ?? selected.status} />
              )}
              <DetailRow label="Examination Set" value={selected.examSet || 'Set 1'} />
              <DetailRow label="Applicant ID" value={selected.studentId || selected.applicantCode || '—'} />
              <DetailRow label="Gmail" value={selected.email} />
              <DetailRow label="Desired Program" value={selected.programName} />
              <DetailRow
                label="Download"
                value={`${Math.round(selected.downloadPercent ?? (selected.isReady ? 100 : 0))}%`}
              />
              <DetailRow
                label="Verification"
                value={selected.hashVerified || selected.isReady ? 'Verified' : 'Pending'}
              />
              <DetailRow
                label="Ready Status"
                value={selected.moduleReady || selected.isReady ? 'Ready' : 'Not ready'}
              />
              <DetailRow
                label="Current Status"
                value={
                  liveSelectedStatus === 'taking_exam'
                    ? 'Taking'
                    : liveSelectedStatus === 'disconnected'
                      ? 'Disconnected'
                      : liveSelectedStatus === 'finished'
                        ? 'Submitted'
                        : liveSelectedStatus === 'terminated'
                          ? 'Auto-submitted'
                          : (liveSelectedStatus ?? selected.status).replace('_', ' ')
                }
              />
              <DetailRow label="Time Connected" value={formatTime(selected.joinedAt)} />
              <DetailRow label="Time Started" value={formatTime(selected.startedAt)} />
              <DetailRow label="Last Activity" value={formatTime(selected.lastActivityAt)} />
              {(() => {
                const limit = lobby.violationLimit ?? DEFAULT_MAX_VIOLATIONS;
                const count = liveSelectedStudent?.violationCount ?? 0;
                const termination = liveSelectedStudent?.terminationReason;
                return (
                  <>
                    <DetailRow label="Violations" value={`${count}/${limit}`} />
                    {termination ? (
                      <DetailRow
                        label="Submission reason"
                        value={termination === 'policy_violation'
                          ? 'Auto-submitted: maximum violations reached'
                          : termination.replace(/_/g, ' ')}
                      />
                    ) : null}
                  </>
                );
              })()}

              {liveSelectedStatus === 'disconnected' ? (
                <View style={[styles.reconnectBox, { backgroundColor: isDark ? '#2A1818' : themeColors.accentMuted }]}>
                  <Text style={[styles.reconnectLabel, { color: themeColors.textMuted }]}>Reconnect PIN (tell the student)</Text>
                  <Text style={[styles.reconnectCode, { color: themeColors.accent }]}>
                    {reconnectCode || selected.reconnectCode || '————'}
                  </Text>
                  <Text style={[styles.reconnectHint, { color: themeColors.textSecondary }]}>
                    6-digit PIN only — never the examination / QR code. Student enters it on the
                    lock screen after Wi‑Fi is back, or on the Examination Key screen if replacing phone.
                    {(reconnectExpiresAt || selected.reconnectCodeExpiresAt)
                      ? ` Expires ${formatTime(reconnectExpiresAt || selected.reconnectCodeExpiresAt)}.`
                      : ''}
                  </Text>
                </View>
              ) : null}

              <View style={styles.detailActions}>
                <DetailRow
                  label="Attendance"
                  value={selected.attendanceStatus === 'present'
                    ? 'Present'
                    : selected.attendanceStatus === 'absent'
                      ? 'Absent'
                      : 'Not Arrived'}
                />
                {liveSelectedStatus === 'disconnected' ? (
                  <Button
                    title="Issue new reconnect PIN"
                    fullWidth
                    loading={busy}
                    onPress={async () => {
                      setBusy(true);
                      try {
                        const result = await LobbyRepository.allowStudentReconnect(selected.id);
                        setReconnectCode(result.reconnectCode);
                        setReconnectExpiresAt(result.expiresAt);
                        await refresh();
                      } catch (error) {
                        Alert.alert(
                          'Reconnect failed',
                          userFacingError(error, 'Unable to issue a reconnect code. Please try again.'),
                        );
                      } finally {
                        setBusy(false);
                      }
                    }}
                  />
                ) : null}
                {liveSelectedStatus === 'warning' ? (
                  <Button
                    title="Continue Exam"
                    fullWidth
                    loading={busy}
                    onPress={async () => {
                      setBusy(true);
                      try {
                        await LobbyRepository.resumeStudent(selected.id);
                        await refresh();
                        setSelected(null);
                        setReconnectCode(null);
                      } catch (error) {
                        Alert.alert(
                          'Unable to resume examination',
                          userFacingError(error, 'Unable to resume this examination. Please retry or ask the student to reconnect.'),
                        );
                      } finally {
                        setBusy(false);
                      }
                    }}
                  />
                ) : null}
                {selected.deviceTransferred && selected.approvalStatus === 'pending' ? (
                  <>
                    <Button
                      title="Approve Device Transfer"
                      fullWidth
                      loading={busy}
                      onPress={async () => {
                        await updateApproval(selected, 'approved');
                        setSelected(null);
                      }}
                    />
                    <Button
                      title="Decline"
                      variant="outline"
                      fullWidth
                      loading={busy}
                      onPress={async () => {
                        await updateApproval(selected, 'declined');
                        setSelected(null);
                      }}
                    />
                  </>
                ) : null}
                {selected.approvalStatus === 'approved' &&
                liveSelectedStatus !== 'finished' &&
                !selected.submittedAt ? (
                  <Button
                    title="Transfer to new phone"
                    fullWidth
                    loading={busy}
                    onPress={() => handleInitiateTransfer(selected)}
                  />
                ) : null}
                  {(liveSelectedStatus === 'waiting' || liveSelectedStatus === 'connected' || liveSelectedStatus === 'disconnected') ? (
                    <Button
                      title="Remove from Lobby"
                      variant="danger"
                      fullWidth
                      loading={busy}
                      onPress={async () => {
                        Alert.alert(
                          'Remove student?',
                          'This removes the student from the lobby so they must re-scan or re-register to rejoin.',
                          [
                            { text: 'Cancel', style: 'cancel' },
                            {
                              text: 'Remove',
                              style: 'destructive',
                              onPress: async () => {
                                setBusy(true);
                                try {
                                  await LobbyRepository.removeStudent(selected.id);
                                  await refresh();
                                  setSelected(null);
                                  setReconnectCode(null);
                                } catch (error) {
                                  Alert.alert(
                                    'Unable to remove',
                                    userFacingError(error, 'Unable to remove the student from this lobby. Please try again.'),
                                  );
                                } finally {
                                  setBusy(false);
                                }
                              },
                            },
                          ],
                        );
                      }}
                    />
                  ) : null}
                {liveSelectedStatus === 'warning' ||
                liveSelectedStatus === 'taking_exam' ||
                liveSelectedStatus === 'disconnected' ? (
                  <Button
                    title="Terminate Examination"
                    variant="danger"
                    fullWidth
                    loading={busy}
                    onPress={async () => {
                      setBusy(true);
                      await LobbyRepository.terminateStudent(selected.id);
                      await refresh();
                      setBusy(false);
                      setSelected(null);
                      setReconnectCode(null);
                    }}
                  />
                ) : null}
                <Button
                  title="Close"
                  variant="outline"
                  fullWidth
                  onPress={() => {
                    setSelected(null);
                    setReconnectCode(null);
                    setReconnectExpiresAt(null);
                  }}
                />
              </View>
            </ScrollView>
          </View>
          ) : null}
        </View>
      </Modal>

      {/* Transfer PIN Modal */}
      <Modal
        visible={Boolean(transferModalStudent && transferPin)}
        animationType="fade"
        transparent
        accessibilityViewIsModal
        onRequestClose={() => {
          setTransferModalStudent(null);
          setTransferPin(null);
          setTransferExpiresAt(null);
        }}
      >
        <View style={styles.detailOverlay}>
          <PressableBox
            style={StyleSheet.absoluteFill}
            onPress={() => {
              setTransferModalStudent(null);
              setTransferPin(null);
              setTransferExpiresAt(null);
            }}
          />
          {transferModalStudent && transferPin ? (
            <View style={[styles.detailSheet, { backgroundColor: themeColors.card }]}>
              <View style={styles.detailHeader}>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.detailTitle, { color: themeColors.textPrimary }]}>
                    Transfer to New Phone
                  </Text>
                  <Text style={[styles.detailSubtitle, { color: themeColors.textSecondary }]}>
                    {transferModalStudent.fullName}
                  </Text>
                </View>
              </View>

              <View
                style={[
                  styles.reconnectBox,
                  { backgroundColor: isDark ? '#2A1818' : themeColors.accentMuted },
                ]}
              >
                <Text style={[styles.reconnectLabel, { color: themeColors.textMuted }]}>
                  Reconnection PIN (tell the student)
                </Text>
                <Text style={[styles.reconnectCode, { color: themeColors.accent }]}>
                  {transferPin}
                </Text>
                <Text
                  style={[
                    styles.countdownText,
                    { color: transferRemainingSeconds > 60 ? themeColors.accent : themeColors.danger },
                  ]}
                >
                  {transferRemainingSeconds > 0
                    ? `Expires in ${Math.floor(transferRemainingSeconds / 60)}:${
                        transferRemainingSeconds % 60 < 10 ? '0' : ''
                      }${transferRemainingSeconds % 60}`
                    : 'PIN Expired'}
                </Text>
                <Text style={[styles.reconnectHint, { color: themeColors.textSecondary }]}>
                  Student scans the room QR on the new phone and types this PIN
                </Text>
              </View>

              <View style={styles.detailActions}>
                <Button
                  title="Generate new PIN"
                  fullWidth
                  loading={busy}
                  onPress={async () => {
                    if (!transferModalStudent) return;
                    await generateTransferPin(transferModalStudent);
                  }}
                />
                <Button
                  title="Close"
                  variant="outline"
                  fullWidth
                  onPress={() => {
                    setTransferModalStudent(null);
                    setTransferPin(null);
                    setTransferExpiresAt(null);
                  }}
                />
              </View>
            </View>
          ) : null}
        </View>
      </Modal>

      <Modal
        visible={examSetModalVisible}
        transparent
        animationType="slide"
        onRequestClose={() => setExamSetModalVisible(false)}
      >
        <View style={styles.directoryOverlay}>
          <PressableBox
            style={StyleSheet.absoluteFill}
            onPress={() => setExamSetModalVisible(false)}
          />
          <View style={[styles.directorySheet, { backgroundColor: themeColors.card }]}>
            <View style={styles.directoryHeader}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.directoryTitle, { color: themeColors.textPrimary }]}>
                  Students &amp; Examination Sets
                </Text>
                <Text style={[styles.directorySubtitle, { color: themeColors.textSecondary }]}>
                  Room roster · {lobby?.assignedCount ?? lobby?.registeredCount ?? studentsList.length} assigned · {lobby?.presentCount ?? 0} present · {lobby?.connectedCount ?? 0} connected
                </Text>
              </View>
              <PressableBox
                accessibilityRole="button"
                accessibilityLabel="Close student examination set list"
                onPress={() => setExamSetModalVisible(false)}
                hitSlop={10}
              >
                <X size={22} color={themeColors.textMuted} />
              </PressableBox>
            </View>

            <View style={[styles.directorySearch, { borderColor: themeColors.cardBorder, backgroundColor: themeColors.cardMuted }]}>
              <Search size={18} color={themeColors.textMuted} />
              <TextInput
                value={examSetSearch}
                onChangeText={setExamSetSearch}
                placeholder="Search student, applicant ID, or set"
                placeholderTextColor={themeColors.textMuted}
                style={[styles.directorySearchInput, { color: themeColors.textPrimary }]}
                autoCapitalize="none"
                returnKeyType="search"
              />
            </View>

            <ScrollView style={styles.directoryList} contentContainerStyle={styles.directoryListContent}>
              {searchableExamSetStudents.length ? searchableExamSetStudents.map((student) => {
                const attendance = student.attendanceStatus === 'present'
                  ? 'Present'
                  : student.attendanceStatus === 'absent'
                    ? 'Absent'
                    : 'Not Arrived';
                const isTransferredPending = Boolean(student.deviceTransferred && student.approvalStatus === 'pending');
                const admission = isTransferredPending
                  ? 'Device changed - waiting for approval'
                  : student.approvalStatus === 'approved'
                    ? 'Admitted'
                    : student.approvalStatus === 'declined'
                      ? 'Declined'
                      : 'Awaiting approval';
                const status = student.status === 'taking_exam'
                  ? 'Answering'
                  : student.status === 'finished'
                    ? 'Submitted'
                    : student.status === 'terminated'
                      ? 'Auto-submitted'
                      : student.status === 'disconnected'
                        ? 'Disconnected'
                        : student.attendanceStatus === 'absent'
                          ? 'Absent'
                          : student.status === 'not_arrived'
                            ? 'Not Arrived'
                            : student.status === 'waiting'
                              ? 'Waiting'
                              : student.status.replace(/_/g, ' ');
                return (
                  <PressableBox
                    key={student.id}
                    style={[styles.directoryRow, { borderColor: themeColors.cardBorder }]}
                    onPress={() => {
                      setExamSetModalVisible(false);
                      setSelected(student);
                    }}
                  >
                    <View style={styles.directoryRowMain}>
                      <Text style={[styles.directoryRowName, { color: themeColors.textPrimary }]} numberOfLines={1}>
                        {student.fullName}
                      </Text>
                      <Text style={[styles.directoryRowId, { color: themeColors.textSecondary }]} numberOfLines={1}>
                        {student.studentId || student.applicantCode || 'No applicant ID'}
                      </Text>
                    </View>
                    <View style={styles.directoryRowMeta}>
                      <View style={[styles.examSetChip, { backgroundColor: themeColors.accentMuted }]}>
                        <Text style={[styles.examSetChipText, { color: themeColors.accent }]}>
                          {student.examSet || 'Set 1'}
                        </Text>
                      </View>
                      <Text style={[styles.directoryAdmission, { color: student.attendanceStatus === 'present' ? themeColors.success : student.attendanceStatus === 'absent' ? themeColors.danger : themeColors.warning }]}>
                        {attendance}
                      </Text>
                      <Text style={[styles.directoryStatus, { color: isTransferredPending ? '#F59E0B' : student.approvalStatus === 'approved' ? themeColors.success : student.approvalStatus === 'declined' ? themeColors.danger : themeColors.warning, fontWeight: isTransferredPending ? '700' : '600' }]}>
                        {admission}
                      </Text>
                      <Text style={[styles.directoryStatus, { color: themeColors.textMuted }]}>
                        {status}
                      </Text>
                    </View>
                  </PressableBox>
                );
              }) : (
                <Text style={[styles.directoryEmpty, { color: themeColors.textSecondary }]}>
                  No students match this search.
                </Text>
              )}
            </ScrollView>
          </View>
        </View>
      </Modal>

      {/* =================================================================== */}
      {/* 2. 'SWAP TOKENS INSTANTLY' → SWITCH ACTIVE ROOM/BATCH MODAL         */}
      {/* Two stacked cards, circular swap icon, room selector, red button    */}
      {/* =================================================================== */}
      <Modal
        visible={swapModalVisible}
        transparent
        animationType="slide"
        onRequestClose={() => setSwapModalVisible(false)}
      >
        <View style={[styles.modalOverlay, { backgroundColor: themeColors.overlay }]}>
          <PressableBox style={StyleSheet.absoluteFill} onPress={() => setSwapModalVisible(false)} />
          <View style={[styles.swapModalCard, { backgroundColor: isDark ? themeColors.modal : '#FFFFFF', borderColor: themeColors.cardBorder }]}>
            <View style={styles.swapModalHeader}>
              <Text style={[styles.swapModalTitle, { color: themeColors.textPrimary }]}>Switch Active Room</Text>
              <PressableBox onPress={() => setSwapModalVisible(false)} hitSlop={8}>
                <X size={20} color={themeColors.textSecondary} />
              </PressableBox>
            </View>
            <Text style={[styles.swapModalSub, { color: themeColors.textMuted }]}>
              Migrate local Wi-Fi broadcasting and student check-ins to a different room session.
            </Text>

            {/* CARD 1: CURRENT ACTIVE ROOM */}
            <View style={[styles.swapCard, { backgroundColor: isDark ? themeColors.cardMuted : '#F8F9FA', borderColor: themeColors.cardBorder }]}>
              <Text style={[styles.swapCardTag, { color: themeColors.accent }]}>CURRENT ACTIVE ROOM</Text>
              <View style={styles.swapCardMain}>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.swapCardTitle, { color: themeColors.textPrimary }]}>
                    {lobby.session?.roomName || lobby.roomName || 'Room 101'}
                  </Text>
                  <Text style={[styles.swapCardMeta, { color: themeColors.textMuted }]}>
                    {examDate} · {sessionTime} · {lobby.registeredCount || studentsList.length} Registered Candidates
                  </Text>
                </View>
                <View style={[styles.swapActiveBadge, { backgroundColor: themeColors.successMuted }]}>
                  <Text style={[styles.swapActiveBadgeText, { color: themeColors.success }]}>Active</Text>
                </View>
              </View>
            </View>

            {/* CIRCULAR SWAP ICON */}
            <View style={styles.swapCircleWrapper}>
              <View style={[styles.swapCircle, { backgroundColor: themeColors.accent, borderColor: isDark ? themeColors.modal : '#FFFFFF' }]}>
                <ArrowDownUp size={18} color={isDark ? themeColors.background : '#FFFFFF'} />
              </View>
            </View>

            {/* CARD 2: SWITCH TO ROOM */}
            <View style={[styles.swapCard, { backgroundColor: isDark ? themeColors.cardMuted : '#F8F9FA', borderColor: themeColors.cardBorder }]}>
              <Text style={[styles.swapCardTag, { color: themeColors.accent }]}>SWITCH TO ROOM</Text>
              <View style={styles.roomSelectGrid}>
                {availableRooms.map((rm) => {
                  const isSelected = targetRoomId === rm.id;
                  return (
                    <PressableBox
                      key={rm.id}
                      style={[
                        styles.roomSelectOption,
                        {
                          backgroundColor: isDark ? themeColors.modal : '#FFFFFF',
                          borderColor: isSelected ? themeColors.accent : themeColors.cardBorder,
                        },
                      ]}
                      onPress={() => setTargetRoomId(rm.id)}
                    >
                      <View style={{ flex: 1 }}>
                        <Text
                          style={[
                            styles.roomOptionName,
                            { color: themeColors.textPrimary },
                            isSelected && { color: themeColors.accent },
                          ]}
                          numberOfLines={1}
                        >
                          {rm.name}
                        </Text>
                        <Text style={[styles.roomOptionCap, { color: themeColors.textMuted }]}>
                          Capacity: {rm.capacity} Applicants
                        </Text>
                      </View>
                      {isSelected && (
                        <View style={[styles.roomCheckBadge, { backgroundColor: themeColors.accent }]}>
                          <Check size={14} color={isDark ? themeColors.background : '#FFFFFF'} />
                        </View>
                      )}
                    </PressableBox>
                  );
                })}
              </View>
            </View>

            {/* DETAIL ROW */}
            <View style={[styles.swapDetailNotice, { backgroundColor: isDark ? themeColors.cardMuted : '#F4F5F7' }]}>
              <Text style={[styles.swapNoticeText, { color: themeColors.textMuted }]}>
                The local HTTP server and WebSocket beacon will immediately rebind to the selected room.
              </Text>
            </View>

            {/* CONFIRM BUTTON */}
            <Button
              title="Confirm Room Switch"
              variant="primary"
              size="lg"
              fullWidth
              onPress={handleConfirmRoomSwitch}
            />
          </View>
        </View>
      </Modal>

      {/* =================================================================== */}
      {/* 3. 'SEND TOKENS' → GENERATE/ENTER ROOM ACCESS CODE MODAL           */}
      {/* Large 4-digit code display, numeric keypad, bold red button        */}
      {/* =================================================================== */}
      <Modal
        visible={codeModalVisible}
        transparent
        animationType="slide"
        onRequestClose={() => setCodeModalVisible(false)}
      >
        <View style={[styles.modalOverlay, { backgroundColor: themeColors.overlay }]}>
          <PressableBox style={StyleSheet.absoluteFill} onPress={() => setCodeModalVisible(false)} />
          <View style={[styles.codeModalCard, { backgroundColor: isDark ? themeColors.modal : '#FFFFFF', borderColor: themeColors.cardBorder }]}>
            <View style={styles.swapModalHeader}>
              <Text style={[styles.swapModalTitle, { color: themeColors.textPrimary }]}>Room Access Code</Text>
              <PressableBox onPress={() => setCodeModalVisible(false)} hitSlop={8}>
                <X size={20} color={themeColors.textSecondary} />
              </PressableBox>
            </View>
            <Text style={[styles.swapModalSub, { color: themeColors.textMuted }]}>
              Enter a custom numeric access code or generate a random passkey for examinees.
            </Text>

            {/* LARGE CODE DISPLAY AREA */}
            <View style={[styles.keypadDisplayContainer, { backgroundColor: isDark ? themeColors.cardMuted : '#F8F9FA', borderColor: themeColors.cardBorder }]}>
              <View style={styles.keypadDigitsRow}>
                {[0, 1, 2, 3].map((idx) => {
                  const char = keypadCode[idx];
                  const isCurrent = keypadCode.length === idx;
                  return (
                    <View
                      key={idx}
                      style={[
                        styles.keypadDigitBox,
                        {
                          backgroundColor: isDark ? themeColors.modal : '#FFFFFF',
                          borderColor: isCurrent || char ? themeColors.accent : themeColors.cardBorder,
                        },
                      ]}
                    >
                      <Text style={[styles.keypadDigitText, { color: themeColors.textPrimary }]}>{char || '—'}</Text>
                    </View>
                  );
                })}
              </View>
              <Text style={[styles.keypadDisplayHint, { color: themeColors.textMuted }]}>
                {keypadCode.length >= 4 ? 'Ready to Apply' : `Enter ${Math.max(0, 4 - keypadCode.length)} more digits`}
              </Text>
            </View>

            {/* NUMERIC KEYPAD GRID */}
            <View style={styles.keypadGrid}>
              {[
                ['1', '2', '3'],
                ['4', '5', '6'],
                ['7', '8', '9'],
                ['C', '0', '⌫'],
              ].map((row, rIdx) => (
                <View key={rIdx} style={styles.keypadRow}>
                  {row.map((btn) => (
                    <PressableBox
                      key={btn}
                      style={[
                        styles.keypadBtn,
                        {
                          backgroundColor: isDark ? themeColors.cardMuted : '#F0F2F5',
                          borderColor: themeColors.cardBorder,
                        },
                      ]}
                      onPress={() => {
                        if (btn === 'C') handleKeypadClear();
                        else if (btn === '⌫') handleKeypadBackspace();
                        else handleKeypadPress(btn);
                      }}
                      hitSlop={6}
                    >
                      <Text
                        style={[
                          styles.keypadBtnText,
                          { color: themeColors.textPrimary },
                          (btn === 'C' || btn === '⌫') && [styles.keypadSpecialBtnText, { color: themeColors.accent }],
                        ]}
                      >
                        {btn}
                      </Text>
                    </PressableBox>
                  ))}
                </View>
              ))}
            </View>

            {/* ACTIONS: RANDOMIZE & SET CODE */}
            <View style={{ flexDirection: 'row', gap: 10, marginTop: 6 }}>
              <Button
                title="Randomize"
                variant="outline"
                onPress={handleKeypadRandom}
                style={{ flex: 1, borderColor: themeColors.cardBorder, backgroundColor: isDark ? themeColors.cardMuted : '#FFFFFF' }}
              />
              <Button
                title="Set Access Code"
                variant="primary"
                onPress={handleApplyCustomCode}
                style={{ flex: 2, backgroundColor: themeColors.accent }}
              />
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

/**
 * Default export — what Expo Router mounts.
 * ProctorLobbyContent is wrapped in ErrorBoundary so any render crash
 * shows a visible on-screen message instead of a blank white screen.
 */
export default function ProctorLobbyScreen() {
  const { useRouter } = require('expo-router');
  const router = useRouter();
  const profile = useProctorStore((state) => state.profile);
  return (
    <ErrorBoundary
      fallbackTitle="Examination Lobby Error"
      fallbackMessage="The examination lobby could not render. Review the error details, then try again or go back to the dashboard."
      showErrorDetails
      onReset={async () => {
        const destination = await resolveProctorDestination(profile, 'leave');
        router.replace(destination.route as any);
      }}
    >
      <ProctorLobbyContent />
    </ErrorBoundary>
  );
}

function DetailRow({ label, value }: { label: string; value: string }) {
  const { colors: themeColors } = useAppTheme();
  return (
    <View style={[styles.detailRow, { borderBottomColor: themeColors.cardBorder }]}>
      <Text style={[styles.detailLabel, { color: themeColors.textMuted }]}>{label}</Text>
      <Text style={[styles.detailValue, { color: themeColors.textPrimary }]}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: LOBBY.background },

  // HEADER — 42dp circles, centered title
  navBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    backgroundColor: LOBBY.background,
  },
  batteryWarningBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    marginHorizontal: 14,
    marginBottom: 8,
    padding: 11,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: LOBBY.gold,
    backgroundColor: LOBBY.card,
  },
  batteryWarningText: {
    flex: 1,
    minWidth: 0,
    color: LOBBY.ink,
    fontSize: 12,
    lineHeight: 17,
    fontWeight: '500',
  },
  batteryWarningButton: {
    minHeight: 36,
    minWidth: 54,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 11,
    borderRadius: 9,
    backgroundColor: LOBBY.maroon,
    overflow: 'hidden',
  },
  batteryWarningButtonText: {
    color: LOBBY.onMaroon,
    fontSize: 12,
    lineHeight: 16,
    fontWeight: '700',
  },
  navCircleBtn: {
    width: 42,
    height: 42,
    minWidth: 42,
    borderRadius: 21,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: LOBBY.card,
    borderWidth: 1,
    borderColor: LOBBY.border,
  },
  loadingMonitoringLabel: {
    color: LOBBY.ink,
    fontSize: 14,
    fontWeight: '700',
  },
  navActionSpacer: { width: 42, height: 42 },
  navCenterBlock: {
    flex: 1,
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
  },
  navTitleText: {
    fontSize: 17,
    fontWeight: '700',
    color: LOBBY.ink,
    textAlign: 'center',
  },
  navSubtitleText: {
    fontSize: 13,
    color: LOBBY.muted,
    fontWeight: '500',
    textAlign: 'center',
  },

  // CURRENT SCHEDULE HERO — solid maroon, gold accents
  scheduleHeroCard: {
    backgroundColor: LOBBY.maroon,
    borderRadius: 20,
    padding: 16,
    gap: 0,
    marginTop: 14,
  },
  scheduleHeroTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  scheduleHeroEyebrow: {
    flexShrink: 1,
    fontSize: 13,
    fontWeight: '700',
    color: LOBBY.gold,
  },
  scheduleHeroLivePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 11,
    paddingVertical: 5,
    borderRadius: 999,
    backgroundColor: LOBBY.gold,
  },
  scheduleHeroLiveText: {
    fontSize: 12,
    fontWeight: '700',
    color: LOBBY.maroon,
  },
  scheduleHeroDate: {
    fontSize: 30,
    lineHeight: 35,
    fontWeight: '700',
    color: LOBBY.onMaroon,
    marginTop: 10,
    marginBottom: 2,
  },
  scheduleHeroTimeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    minHeight: 24,
  },
  scheduleHeroTimeText: {
    flexShrink: 1,
    fontSize: 16,
    fontWeight: '600',
    color: LOBBY.onMaroon,
  },
  scheduleHeroChipsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 7,
    marginTop: 14,
  },
  scheduleHeroChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    backgroundColor: 'rgba(255,255,255,0.14)',
  },
  scheduleHeroChipText: {
    fontSize: 13,
    fontWeight: '600',
    color: LOBBY.onMaroon,
  },

  // EXAMINATION ACCESS PASS CARD
  accessPassCard: {
    backgroundColor: LOBBY.card,
    borderColor: LOBBY.border,
    borderRadius: 20,
    borderWidth: 1,
    padding: 14,
    gap: 12,
    marginTop: 12,
  },
  passHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    flexWrap: 'wrap',
  },
  passHeaderTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: LOBBY.ink,
    flexShrink: 1,
  },
  passHeaderHint: {
    fontSize: 13,
    color: LOBBY.muted,
    fontWeight: '500',
  },
  qrWhiteFrame: {
    backgroundColor: '#FFFFFF',
    borderRadius: 18,
    padding: 14,
    alignSelf: 'center',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: LOBBY.border,
  },
  qrUnavailable: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
    paddingHorizontal: 20,
  },
  qrUnavailableText: {
    color: LOBBY.muted,
    fontSize: 13,
    lineHeight: 19,
    textAlign: 'center',
  },
  qrHint: {
    fontSize: 13,
    lineHeight: 19,
    color: LOBBY.muted,
    textAlign: 'center',
  },
  accessCodeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    marginTop: 2,
  },
  accessCodeValue: {
    flexShrink: 1,
    fontSize: 30,
    fontWeight: '700',
    letterSpacing: 3,
    color: LOBBY.maroon,
  },
  accessCodeHint: {
    fontSize: 13,
    color: LOBBY.muted,
    textAlign: 'center',
  },
  recoveryActionBox: {
    marginTop: 12,
    padding: 12,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: LOBBY.softBorder,
    backgroundColor: LOBBY.softFill,
    gap: 8,
  },
  recoveryActionText: {
    fontSize: 12,
    lineHeight: 17,
    color: LOBBY.muted,
    textAlign: 'center',
  },
  codeSquareBtn: {
    width: 42,
    height: 42,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: LOBBY.softFill,
  },
  passActionsRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 4,
  },
  passActionBtn: {
    flex: 1,
    borderRadius: 14,
  },

  // 'SWAP TOKENS INSTANTLY' → SWITCH ACTIVE ROOM MODAL
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.75)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 18,
  },
  swapModalCard: {
    width: '100%',
    maxWidth: 420,
    backgroundColor: '#141414',
    borderColor: '#262626',
    borderWidth: 1,
    borderRadius: 22,
    padding: 22,
    gap: 14,
  },
  swapModalHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  swapModalTitle: {
    fontSize: 18,
    fontWeight: '900',
    color: '#FFFFFF',
  },
  swapModalSub: {
    fontSize: 12,
    color: '#A1A1AA',
    fontWeight: '500',
    lineHeight: 18,
  },
  swapCard: {
    backgroundColor: '#1A1A1A',
    borderRadius: 14,
    padding: 14,
    borderWidth: 1,
    borderColor: '#262626',
    gap: 6,
  },
  swapCardTag: {
    fontSize: 10,
    fontWeight: '800',
    color: '#7A1F2B',
    letterSpacing: 0.5,
  },
  swapCardMain: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  swapCardTitle: {
    fontSize: 16,
    fontWeight: '800',
    color: '#FFFFFF',
  },
  swapCardMeta: {
    fontSize: 12,
    color: '#A1A1AA',
    fontWeight: '500',
    marginTop: 2,
  },
  swapActiveBadge: {
    backgroundColor: '#142918',
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 8,
  },
  swapActiveBadgeText: {
    fontSize: 11,
    fontWeight: '800',
    color: '#22C55E',
  },
  swapCircleWrapper: {
    alignItems: 'center',
    marginVertical: -6,
    zIndex: 2,
  },
  swapCircle: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: '#7A1F2B',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 3,
    borderColor: '#141414',
  },
  roomSelectGrid: {
    gap: 8,
    marginTop: 4,
  },
  roomSelectOption: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#141414',
    borderWidth: 1,
    borderColor: '#2E2E2E',
    borderRadius: 10,
    padding: 10,
  },
  roomSelectOptionActive: {
    borderColor: '#7A1F2B',
    backgroundColor: '#201313',
  },
  roomOptionName: {
    fontSize: 13,
    fontWeight: '700',
    color: '#D4D4D8',
  },
  roomOptionNameActive: {
    color: '#FFFFFF',
  },
  roomOptionCap: {
    fontSize: 11,
    color: '#71717A',
    fontWeight: '500',
    marginTop: 2,
  },
  roomCheckBadge: {
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: '#7A1F2B',
    alignItems: 'center',
    justifyContent: 'center',
  },
  swapDetailNotice: {
    backgroundColor: '#1E1E1E',
    padding: 10,
    borderRadius: 10,
  },
  swapNoticeText: {
    fontSize: 11,
    color: '#A1A1AA',
    lineHeight: 16,
    fontWeight: '500',
  },

  // 'SEND TOKENS' → ROOM ACCESS CODE MODAL
  codeModalCard: {
    width: '100%',
    maxWidth: 400,
    backgroundColor: '#141414',
    borderColor: '#262626',
    borderWidth: 1,
    borderRadius: 22,
    padding: 22,
    gap: 14,
  },
  keypadDisplayContainer: {
    backgroundColor: '#1A1A1A',
    borderRadius: 16,
    paddingVertical: 18,
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    borderColor: '#262626',
  },
  keypadDigitsRow: {
    flexDirection: 'row',
    gap: 10,
  },
  keypadDigitBox: {
    width: 48,
    height: 56,
    borderRadius: 12,
    borderWidth: 1.5,
    borderColor: '#333333',
    backgroundColor: '#141414',
    alignItems: 'center',
    justifyContent: 'center',
  },
  keypadDigitBoxActive: {
    borderColor: '#7A1F2B',
  },
  keypadDigitBoxFilled: {
    borderColor: '#7A1F2B',
    backgroundColor: '#201313',
  },
  keypadDigitText: {
    fontSize: 24,
    fontWeight: '900',
    color: '#FFFFFF',
  },
  keypadDisplayHint: {
    fontSize: 11,
    color: '#71717A',
    fontWeight: '600',
  },
  keypadGrid: {
    gap: 8,
    marginTop: 4,
  },
  keypadRow: {
    flexDirection: 'row',
    gap: 10,
    justifyContent: 'center',
  },
  keypadBtn: {
    flex: 1,
    height: 46,
    borderRadius: 12,
    backgroundColor: '#1E1E1E',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: '#2A2A2A',
  },
  keypadBtnText: {
    fontSize: 18,
    fontWeight: '800',
    color: '#FFFFFF',
  },
  keypadSpecialBtnText: {
    fontSize: 15,
    color: '#7A1F2B',
    fontWeight: '900',
  },

  loadingLobbyContent: { padding: 20, gap: 16, paddingBottom: 24 },
  loadingError: { gap: 8, padding: 14, borderRadius: 12, backgroundColor: LOBBY.card },
  loadingMonitoring: { gap: 14 },
  loadingMonitoringGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
  },
  loadingMonitoringTile: {
    flexBasis: '48%',
    flexGrow: 0,
    minWidth: 0,
    minHeight: 110,
    borderRadius: 16,
    padding: 12,
    gap: 10,
    justifyContent: 'center',
    backgroundColor: LOBBY.card,
    borderWidth: 1,
    borderColor: LOBBY.border,
  },
  loadingStudentRows: { gap: 8 },
  loadingQrPlaceholder: {
    color: LOBBY.muted,
    fontSize: 14,
    fontWeight: '600',
    textAlign: 'center',
    paddingHorizontal: 24,
  },
  loadingStudentRow: {
    minHeight: 66,
    padding: 12,
    borderRadius: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: LOBBY.card,
    borderWidth: 1,
    borderColor: LOBBY.border,
  },
  loadingStudentDetails: { flex: 1, gap: 8 },
  list: { padding: 14, gap: 0, paddingBottom: 16 },
  headerBlock: { gap: 0, marginBottom: 8 },
  examHead: { flexDirection: 'row', gap: 12, alignItems: 'flex-start' },
  examName: { fontSize: 18, fontWeight: '700', color: colors.ink, marginBottom: 8 },
  line: { fontSize: 13, color: colors.inkSecondary, marginBottom: 4, fontWeight: '500' },
  infoLine: { fontSize: 14, color: colors.ink, marginBottom: 4, fontWeight: '800' },
  codeBlock: {
    marginTop: 16,
    alignItems: 'center',
    gap: 6,
    paddingTop: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
  },
  codeLabel: {
    fontSize: 11,
    fontWeight: '800',
    color: colors.inkMuted,
    textTransform: 'uppercase',
    letterSpacing: 0.6,
  },
  codeValue: {
    fontSize: 28,
    fontWeight: '800',
    color: colors.primary,
    letterSpacing: 2,
  },
  codeHint: {
    fontSize: 12,
    color: colors.inkSecondary,
    fontWeight: '500',
    textAlign: 'center',
    paddingHorizontal: 8,
  },
  peerBanner: {
    backgroundColor: '#071A0E',
    borderRadius: 14,
    padding: 14,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: '#166534',
    gap: 8,
  },
  peerTitleRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  peerTitle: { fontSize: 14, fontWeight: '800', color: colors.success },
  peerBody: { fontSize: 12, lineHeight: 18, color: colors.inkSecondary, fontWeight: '500' },
  peerNetworkRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 4 },
  peerNetwork: { fontSize: 11, fontWeight: '700', color: colors.success, textTransform: 'uppercase' },
  checklist: { paddingVertical: 4, gap: 2 },
  checkItem: { fontSize: 11, color: colors.success, fontWeight: '600' },
  liveIndicator: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  liveDot: { width: 6, height: 6, borderRadius: 3 },
  liveText: { fontSize: 9, fontWeight: '900', color: colors.success },
  timerCard: {
    backgroundColor: LOBBY.card,
    borderColor: LOBBY.border,
    borderWidth: 1,
    borderRadius: 20,
    marginTop: 12,
    gap: 4,
  },
  timerCardTitle: {
    fontSize: 13,
    fontWeight: '600',
    color: LOBBY.muted,
  },
  timerCardValue: {
    fontSize: 32,
    fontWeight: '700',
    color: LOBBY.maroon,
    fontVariant: ['tabular-nums'],
  },
  endedBanner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
    backgroundColor: '#ECFDF5',
    borderColor: colors.success,
  },
  endedTitle: {
    fontSize: 16,
    fontWeight: '800',
    color: colors.success,
    marginBottom: 4,
  },
  endedBody: {
    fontSize: 13,
    lineHeight: 18,
    color: colors.inkSecondary,
    fontWeight: '500',
  },
  ownerHint: {
    fontSize: 12,
    color: colors.warning,
    fontWeight: '600',
    textAlign: 'center',
    marginTop: 4,
  },
  actions: { gap: 10 },
  statsGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    alignItems: 'stretch',
  },
  statsRow: { flexDirection: 'row', gap: 8, flexWrap: 'wrap' },
  section: {
    fontSize: 12,
    fontWeight: '800',
    color: colors.inkMuted,
    textTransform: 'uppercase',
    letterSpacing: 0.8,
    marginTop: 18,
    marginBottom: 4,
  },
  sectionHint: {
    fontSize: 12,
    color: colors.inkSecondary,
    fontWeight: '500',
    lineHeight: 18,
    marginBottom: 10,
  },
  historyTitle: {
    fontSize: 14,
    fontWeight: '800',
    color: colors.ink,
    marginBottom: 8,
  },
  historyEmpty: { fontSize: 13, color: colors.inkMuted, fontWeight: '500' },
  historyRow: {
    flexDirection: 'row',
    gap: 10,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  historyKind: {
    fontSize: 11,
    fontWeight: '800',
    color: colors.success,
    width: 72,
    marginTop: 2,
  },
  historyDisconnect: { color: colors.danger },
  historyBody: { fontSize: 13, color: colors.ink, fontWeight: '600', lineHeight: 18 },
  historyTime: { fontSize: 11, color: colors.inkMuted, marginTop: 2, fontWeight: '500' },
  empty: {
    textAlign: 'center',
    color: colors.inkMuted,
    fontSize: 13,
    paddingVertical: 20,
  },
  errorWrap: {
    flex: 1,
    padding: 24,
    justifyContent: 'center',
    gap: 12,
  },
  errorTitle: {
    fontSize: 18,
    fontWeight: '800',
    color: colors.ink,
  },
  errorBody: {
    fontSize: 14,
    color: colors.inkSecondary,
    lineHeight: 21,
    marginBottom: 8,
  },
  detailOverlay: {
    flex: 1,
    backgroundColor: colors.overlay,
    justifyContent: 'flex-end',
  },
  detailSheet: {
    backgroundColor: colors.surface,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    padding: 22,
    gap: 10,
    maxHeight: '85%',
  },
  floatingModalCard: {
    width: '100%',
    maxWidth: 420,
    maxHeight: '90%',
    borderRadius: 24,
    padding: 22,
    borderWidth: 1,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.2,
    shadowRadius: 24,
    elevation: 10,
  },
  detailHeader: { flexDirection: 'row', alignItems: 'flex-start', gap: 12, marginBottom: 4 },
  detailTitle: { fontSize: 20, fontWeight: '800', color: colors.ink },
  detailSubtitle: { fontSize: 13, lineHeight: 19, marginTop: 4 },
  detailRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 12,
    paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
  detailLabel: { fontSize: 12, fontWeight: '700', color: colors.inkMuted, flex: 1 },
  detailValue: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.ink,
    flex: 1.4,
    textAlign: 'right',
    textTransform: 'capitalize',
  },
  reconnectBox: {
    marginTop: 8,
    padding: 16,
    borderRadius: 14,
    backgroundColor: '#F0D9DC',
    alignItems: 'center',
    gap: 6,
  },
  reconnectLabel: {
    fontSize: 11,
    fontWeight: '800',
    color: colors.inkMuted,
    textTransform: 'uppercase',
    letterSpacing: 0.6,
  },
  reconnectCode: {
    fontSize: 32,
    fontWeight: '800',
    color: colors.primary,
    letterSpacing: 4,
  },
  reconnectHint: {
    fontSize: 12,
    color: colors.inkSecondary,
    fontWeight: '500',
    textAlign: 'center',
  },
  detailActions: { gap: 10, marginTop: 8 },
  menuBtn: {
    width: 40,
    height: 40,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  // MONITORING — equal-width 2×2 tiles + selected-status roster
  monitoringSection: {
    backgroundColor: LOBBY.card,
    borderColor: LOBBY.border,
    borderWidth: 1,
    borderRadius: 20,
    padding: 14,
    marginTop: 12,
  },
  monitoringHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    flexWrap: 'wrap',
  },
  monitoringSectionTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: LOBBY.ink,
  },
  monitoringSectionSubtitle: {
    fontSize: 13,
    fontWeight: '500',
    color: LOBBY.muted,
    flexShrink: 1,
  },
  statusCardsGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
    marginTop: 12,
  },
  incidentCard: {
    marginTop: 14,
    padding: 12,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#E8C8C8',
    backgroundColor: '#FFF8F7',
    gap: 8,
  },
  incidentHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  incidentTitle: {
    flex: 1,
    color: LOBBY.danger,
    fontSize: 14,
    fontWeight: '700',
  },
  incidentNote: {
    color: LOBBY.muted,
    fontSize: 11,
    lineHeight: 15,
  },
  incidentRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 10,
    paddingTop: 7,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: '#E8C8C8',
  },
  incidentText: {
    flex: 1,
    gap: 2,
  },
  incidentStudent: {
    color: LOBBY.ink,
    fontSize: 12,
    fontWeight: '700',
    textTransform: 'capitalize',
  },
  incidentMessage: {
    color: LOBBY.muted,
    fontSize: 11,
    lineHeight: 15,
  },
  incidentTime: {
    color: LOBBY.muted,
    fontSize: 10,
  },
  incidentEmpty: {
    color: LOBBY.muted,
    fontSize: 12,
    paddingVertical: 6,
  },
  statusCard: {
    // Two equal columns with enough width to stay side by side at 320dp.
    flexBasis: '48%',
    flexGrow: 0,
    minWidth: 0,
    minHeight: 110,
    borderRadius: 16,
    borderWidth: 1,
    padding: 12,
    alignItems: 'flex-start',
    justifyContent: 'flex-start',
  },
  cardCountText: {
    fontSize: 28,
    lineHeight: 31,
    fontWeight: '700',
    marginTop: 8,
  },
  cardLabelText: {
    fontSize: 14,
    fontWeight: '700',
  },
  cardSubtitleText: {
    fontSize: 12,
    fontWeight: '500',
    opacity: 0.85,
  },
  statusListBlock: {
    marginTop: 16,
    gap: 2,
  },
  statusListHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    flexWrap: 'wrap',
    paddingBottom: 6,
  },
  statusListTitle: {
    fontSize: 15,
    fontWeight: '700',
  },
  statusListMeta: {
    fontSize: 13,
    fontWeight: '500',
    color: LOBBY.muted,
    flexShrink: 1,
  },
  statusListEmpty: {
    fontSize: 13,
    lineHeight: 19,
    fontWeight: '500',
    color: LOBBY.muted,
    paddingVertical: 14,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 11,
    minHeight: 58,
    paddingVertical: 10,
    borderTopWidth: 1,
    borderTopColor: LOBBY.divider,
  },
  statusRowAvatar: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
  },
  statusRowAvatarText: {
    fontSize: 13,
    fontWeight: '700',
  },
  statusRowInfo: {
    flex: 1,
    minWidth: 0,
    gap: 1,
  },
  statusRowName: {
    fontSize: 14,
    fontWeight: '700',
    color: LOBBY.ink,
  },
  statusRowId: {
    fontSize: 12,
    fontWeight: '500',
    color: LOBBY.muted,
  },
  statusRowIdLine: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
    marginTop: 2,
  },
  examSetChip: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 6,
  },
  examSetChipText: {
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.3,
  },
  statusRowPill: {
    maxWidth: '46%',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
  },
  statusRowPillText: {
    fontSize: 12,
    fontWeight: '700',
  },

  examSetDirectoryButton: {
    minHeight: 64,
    borderRadius: 16,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginBottom: 12,
  },
  examSetDirectoryText: { flex: 1, gap: 2 },
  examSetDirectoryTitle: { fontSize: 14, fontWeight: '800' },
  examSetDirectorySubtitle: { fontSize: 11, fontWeight: '500' },
  pendingApprovalBadge: {
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  pendingApprovalBadgeText: { fontSize: 10, fontWeight: '800' },
  directoryOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.45)',
    justifyContent: 'flex-end',
  },
  directorySheet: {
    maxHeight: '82%',
    minHeight: '48%',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    padding: 18,
    gap: 12,
  },
  directoryHeader: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  directoryTitle: { fontSize: 18, fontWeight: '800' },
  directorySubtitle: { fontSize: 12, marginTop: 2 },
  directorySearch: {
    minHeight: 46,
    borderRadius: 13,
    borderWidth: 1,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  directorySearchInput: { flex: 1, fontSize: 13, paddingVertical: 0 },
  directoryList: { flex: 1 },
  directoryListContent: { gap: 8, paddingBottom: 24 },
  directoryRow: {
    minHeight: 68,
    borderWidth: 1,
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 9,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  directoryRowMain: { flex: 1, minWidth: 0, gap: 3 },
  directoryRowName: { fontSize: 13, fontWeight: '800' },
  directoryRowId: { fontSize: 11, fontWeight: '500' },
  directoryRowMeta: { alignItems: 'flex-end', gap: 3 },
  directoryAdmission: { fontSize: 10, fontWeight: '800' },
  directoryStatus: { fontSize: 10, fontWeight: '600' },
  directoryEmpty: { textAlign: 'center', paddingVertical: 28, fontSize: 13 },
  deviceTransferredBadge: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
    alignSelf: 'flex-start',
    marginVertical: 4,
  },
  deviceTransferredBadgeText: {
    fontSize: 12,
    fontWeight: '700',
  },
  deviceTransferredRowBadge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    borderWidth: 1,
    alignSelf: 'flex-start',
    marginTop: 4,
  },
  deviceTransferredRowBadgeText: {
    fontSize: 11,
    fontWeight: '700',
  },
  countdownText: {
    fontSize: 14,
    fontWeight: '700',
    marginTop: 2,
  },

  closeFooter: {
    paddingTop: 12,
    paddingHorizontal: 14,
    backgroundColor: LOBBY.background,
    borderTopWidth: 1,
    borderTopColor: LOBBY.divider,
  },
  // CLOSE LOBBY — fixed outlined danger button
  closeLobbyBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    width: '100%',
    minHeight: 52,
    marginTop: 0,
    borderRadius: 16,
    backgroundColor: LOBBY.card,
    borderWidth: 2,
    borderColor: LOBBY.danger,
    overflow: 'hidden',
  },
  closeLobbyBtnDisabled: {
    opacity: 0.55,
  },
  closeLobbyBtnText: {
    fontSize: 16,
    fontWeight: '700',
    color: LOBBY.danger,
    textAlign: 'center',
  },
  reconnectToastBanner: {
    marginHorizontal: 16,
    marginBottom: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    backgroundColor: '#DCFCE7',
    borderWidth: 1,
    borderColor: '#86EFAC',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  reconnectToastText: {
    flex: 1,
    fontSize: 13,
    fontFamily: 'Poppins_600SemiBold',
    color: '#166534',
  },
  moreWaitingText: {
    marginTop: 4,
    fontSize: 12,
    fontFamily: 'Poppins_600SemiBold',
  },
});
