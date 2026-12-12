import React, { useEffect, useMemo, useState } from 'react';
import { Text, View, StyleSheet, Alert, ScrollView } from 'react-native';
import { useLocalSearchParams, useRootNavigation, useRouter } from 'expo-router';
import { useQueryClient } from '@tanstack/react-query';
import { DoorOpen, Users, UserRound, BookCheck } from 'lucide-react-native';
import { Button } from '@/shared/components/ui/Button';
import { Card } from '@/shared/components/ui/Card';
import { Header } from '@/shared/components/ui/Header';
import { SkeletonDetail } from '@/shared/components/ui/Skeleton';
import { useSkeletonLoadingTimeout } from '@/components/skeleton';
import { StatusChip } from '@/shared/components/ui/StatusChip';
import { useRooms, useSchedules, useSessions } from '@/features/schedules/hooks/useSchedules';
import { LobbyRepository } from '@/features/lobby/repositories/LobbyRepository';
import { confirmProctorLogout, resetProctorNavigationToLogin } from '@/features/authentication/utils/confirmProctorLogout';
import { QUERY_KEYS, STATUS_LABELS } from '@/shared/constants';
import { useProctorStore } from '@/features/proctors/stores/proctorStore';
import { Breadcrumbs } from '@/shared/components/ui/Breadcrumbs';
import { colors } from '@/shared/theme';
import { safeBack } from '@/shared/utils';
import { userFacingError } from '@/shared/utils/userFacingError';
import { assertCampusWifiForJoin } from '@/features/monitoring/services/campusWifiGate';
import { OfflineStore } from '@/features/synchronization/services/offlineStore';
import { sortStudentsAlphabetical } from '@/features/synchronization/utils/studentNameOrder';
import { type AppThemeColors, useAppTheme } from '@/shared/hooks/useAppTheme';

function statusLabel(status: string) {
  if (status === 'idle') return 'Closed';
  return STATUS_LABELS[status as keyof typeof STATUS_LABELS] ?? status;
}

function statusTone(status: string): 'default' | 'success' | 'warning' | 'danger' | 'info' | 'primary' {
  if (status === 'lobby_open') return 'warning';
  if (status === 'in_progress') return 'success';
  if (status === 'ended') return 'danger';
  return 'default';
}

function roomAccent(status: string, theme: AppThemeColors) {
  if (status === 'lobby_open') return theme.warning;
  if (status === 'in_progress') return theme.success;
  if (status === 'ended') return theme.danger;
  return theme.textMuted;
}

export default function RoomDetailScreen() {
  const { colors: themeColors, isDark } = useAppTheme();
  const router = useRouter();
  const rootNavigation = useRootNavigation();
  const queryClient = useQueryClient();
  const { sessionId, roomId, scheduleId } = useLocalSearchParams<{
    sessionId: string;
    roomId: string;
    scheduleId?: string;
  }>();
  const selectedSession = useProctorStore((s) => s.selectedSession);
  const selectedSchedule = useProctorStore((s) => s.selectedSchedule);
  const schedulesQuery = useSchedules();
  const sessionsQuery = useSessions(selectedSession?.scheduleId);
  const roomsQuery = useRooms(sessionId, Boolean(sessionId));
  const [busy, setBusy] = useState(false);
  const [retryAttempt, setRetryAttempt] = useState(0);

  const session =
    selectedSession ??
    sessionsQuery.data?.find((item) => item.id === sessionId) ??
    null;

  const room = useMemo(
    () => roomsQuery.data?.find((item) => item.id === roomId) ?? null,
    [roomsQuery.data, roomId],
  );

  const [examinees, setExaminees] = useState<
    Array<{
      id: number;
      applicantId: string;
      name: string;
      lastName?: string | null;
      firstName?: string | null;
      roomName: string;
      examSet: string;
      status: string;
    }>
  >([]);

  useEffect(() => {
    let isMounted = true;
    async function loadExaminees() {
      try {
        const pack = await OfflineStore.getPack();
        if (!pack) return;

        const targetRoomId = Number(room?.id ?? roomId);
        const targetSchedId = Number(session?.scheduleId ?? scheduleId);

        const roomRegs = (pack.registrations ?? []).filter((r) => {
          const matchRoom = Number(r.assigned_room_id) === targetRoomId;
          const matchSched =
            !targetSchedId || Number(r.examination_schedule_id) === targetSchedId;
          return matchRoom && matchSched;
        });

        const applicantMap = new Map((pack.applicants ?? []).map((a) => [Number(a.id), a]));
        const list = roomRegs.map((reg) => {
          const app = applicantMap.get(Number(reg.applicant_id));
          return {
            id: reg.id,
            applicantId: app?.applicant_code || String(reg.applicant_id),
            name: app?.name || 'Applicant',
            lastName: app?.last_name,
            firstName: app?.first_name,
            roomName: room?.roomName || 'Room',
            examSet: reg.exam_set || 'Set 1',
            status: reg.attendance_status
              ? reg.attendance_status.charAt(0).toUpperCase() + reg.attendance_status.slice(1)
              : 'Assigned',
          };
        });

        const sorted = sortStudentsAlphabetical(list);
        if (isMounted) setExaminees(sorted);
      } catch (e) {
        console.warn('Failed to load room examinees', e);
      }
    }
    loadExaminees();
    return () => {
      isMounted = false;
    };
  }, [room?.id, room?.roomName, roomId, session?.scheduleId, scheduleId]);
  const roomLoadingTimedOut = useSkeletonLoadingTimeout(
    roomsQuery.isLoading && !room,
    10_000,
    retryAttempt,
  );

  if (roomsQuery.isLoading && !room && !roomLoadingTimedOut) {
    return (
      <View style={[styles.screen, { backgroundColor: themeColors.background }]}>
        <Header
          title="Room"
          subtitle={session?.timeLabel ?? 'Loading…'}
          onBack={() =>
            safeBack(router, {
              pathname: '/(proctor)/rooms' as any,
              params: { sessionId: sessionId ?? '' },
            })
          }
        />
        <SkeletonDetail />
      </View>
    );
  }

  if ((roomsQuery.isError || roomLoadingTimedOut) && !room) {
    return (
      <View style={[styles.screen, { backgroundColor: themeColors.background }]}>
        <Header
          title="Room"
          subtitle={session?.timeLabel ?? 'Available Room'}
          onBack={() =>
            safeBack(router, {
              pathname: '/(proctor)/rooms' as any,
              params: { sessionId: sessionId ?? '' },
            })
          }
        />
        <View style={styles.empty}>
          <Text style={[styles.emptyTitle, { color: themeColors.textPrimary }]}>
            {roomLoadingTimedOut
              ? 'Loading this room took too long.'
              : 'Unable to load this room.'}
          </Text>
          <Button
            title="Retry"
            onPress={() => {
              setRetryAttempt((attempt) => attempt + 1);
              void roomsQuery.refetch();
            }}
          />
        </View>
      </View>
    );
  }

  if (!room) {
    return (
      <View style={[styles.screen, { backgroundColor: themeColors.background }]}>
        <Header
          title="Room"
          onBack={() =>
            safeBack(router, {
              pathname: '/(proctor)/rooms' as any,
              params: { sessionId: sessionId ?? '' },
            })
          }
        />
        <View style={styles.empty}>
          <Text style={[styles.emptyTitle, { color: themeColors.textPrimary }]}>Room not found</Text>
          <Button
            title="Back to rooms"
            onPress={() =>
              router.replace({
                pathname: '/(proctor)/rooms' as any,
                params: { sessionId: sessionId ?? '' },
              })
            }
          />
        </View>
      </View>
    );
  }

  const accent = roomAccent(room.status, themeColors);
  const isOpen = room.status === 'lobby_open' || room.status === 'in_progress';
  // Only truly ended sessions show "View results & sync".
  // Do not treat canReopen===false alone as ended (idle rooms must stay openable).
  const isEnded = room.status === 'ended';

  const openOrEnter = async () => {
    console.log('RoomDetailScreen: Enter Lobby pressed', {
      sessionId,
      roomId,
      room,
      isOpen,
      isEnded,
    });

    if (!sessionId || !roomId) {
      Alert.alert('Unable to open lobby', 'Missing session or room identifier.');
      return;
    }

    const query = new URLSearchParams({
      sessionId,
      roomId,
      roomName: room.roomName,
      roomCode: room.examinationCode ?? '',
      roomStatus: room.status,
      ...(room.examSessionId != null ? { examSessionId: String(room.examSessionId) } : {}),
    }).toString();

    const targetRoute = `/(proctor)/lobby?${query}`;
    console.log('RoomDetailScreen: Enter Lobby pressed', {
      sessionId,
      roomId,
      roomStatus: room.status,
      roomCode: room.examinationCode,
      isOpen,
      isEnded,
      targetRoute,
    });

    if (isEnded) {
      Alert.alert(
        'Examination Room Locked',
        'This examination room has already ended and is locked. It cannot be opened again.',
      );
      return;
    }

    // Already open: always leave Room Details immediately.
    if (isOpen) {
      console.log('RoomDetailScreen: navigating to lobby', targetRoute);
      router.replace(targetRoute as any);
      return;
    }

    setBusy(true);
    try {
        // Ensure required exam data is present and up-to-date on this device.
        try {
          const { OfflineStore } = await import('@/features/synchronization/services/offlineStore');
          const pack = await OfflineStore.getPack();
          const missing: string[] = [];
          if (!pack) {
            missing.push('Offline Exam Pack');
          } else {
            // Check question banks
            const hasQuestions = (pack.question_banks ?? []).some((b) => (b.subjects ?? []).some((s) => (s.questions ?? []).length > 0));
            if (!hasQuestions) missing.push('Question Bank');

            // Only block on critical missing data.
            const sid = session?.scheduleId ?? null;
            let scheduleExists = false;
            if (sid && String(sid).startsWith('date-')) {
              const d = String(sid).substring(5, 15);
              const t = String(sid).substring(16).replace(/-/g, ' ');
              scheduleExists = (pack.schedules ?? []).some((s) =>
                (s.exam_date || '') === d && (s.title || 'Entrance Examination') === t
              );
            } else if (sid) {
              const sidClean = String(sid).replace(/^offline-/, '');
              scheduleExists = (pack.schedules ?? []).some((s) => String(s.id) === sidClean);
            }

            if (!scheduleExists && sid) missing.push('Schedule');
          }
          if (missing.length) {
            Alert.alert(
              'System Update Required',
              `The following items are outdated or missing:\n\n• ${missing.join('\n• ')}\n\nPlease synchronize before starting the examination.`,
            );
            return;
          }
        } catch {
          // If the store read fails, fallback to network checks below.
        }

        // Validate Wi‑Fi / LAN server before changing any lobby state.
        // Explicitly set isProctor: true so student peer targets are NEVER pinged for Proctor room actions.
        const { OfflineStore } = await import('@/features/synchronization/services/offlineStore');
        const { PeerExamClient } = await import('@/features/examinations/services/peerExamClient');
        await PeerExamClient.clear(); // Clear any leftover student peer target on Proctor action

        const hasPack = await OfflineStore.hasPack();
        const wifiCheck = await assertCampusWifiForJoin({ requireServer: !hasPack, isProctor: true });

        if (!wifiCheck.ok) {
          // Present a clear, actionable message and DO NOT change room state.
          Alert.alert(
            'Unable to Open Lobby',
            wifiCheck.message ?? 'This phone has no Wi‑Fi connection. Connect to the examination Wi‑Fi or enable hotspot and try again.',
          );
          return;
        }
      // Always ensureLobby so offline peer HTTP (re)starts even if the room
      // was already marked lobby_open after a previous download / app restart.
      const snapshot = await LobbyRepository.ensureLobby(sessionId, undefined, roomId);
      console.log('RoomDetailScreen: ensureLobby succeeded', snapshot);
      await queryClient.invalidateQueries({ queryKey: QUERY_KEYS.rooms(sessionId) });
      console.log('RoomDetailScreen: navigating to lobby', targetRoute);
      router.push(targetRoute as any);
    } catch (error) {
      console.warn('RoomDetailScreen: ensureLobby failed:', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      Alert.alert(
        'Unable to open lobby',
        userFacingError(error, 'Unable to open this examination room. Check the room data and local Wi-Fi, then try again.'),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={[styles.screen, { backgroundColor: themeColors.background }]}>
      <Header
        title={room.roomName}
        subtitle={session?.timeLabel ?? 'Room details'}
        right={
          <Button
            title="Logout"
            variant="ghost"
            size="sm"
            onPress={() => confirmProctorLogout(undefined, undefined, undefined, () =>
              resetProctorNavigationToLogin(rootNavigation, () =>
                router.replace('/(proctor)/login'),
              ),
            )}
          />
        }
        onBack={() =>
          safeBack(router, {
            pathname: '/(proctor)/rooms' as any,
            params: { sessionId: sessionId ?? '', scheduleId: scheduleId ?? '' },
          })
        }
      />

      <Breadcrumbs
        segments={[
          { label: 'Examination', onPress: () => router.replace('/(proctor)/(tabs)/examination') },
          {
            label: (selectedSchedule ?? schedulesQuery.data?.find((s) => s.id === (scheduleId ?? session?.scheduleId)))?.name ?? 'Schedule',
            onPress: () => router.replace('/(proctor)/(tabs)/examination'),
          },
          {
            label: session?.timeLabel ?? 'Time Slot',
            onPress: () => safeBack(router, { pathname: '/(proctor)/rooms', params: { sessionId: sessionId ?? '', scheduleId: scheduleId ?? '' } } as any),
          },
          { label: room.roomName },
        ]}
      />

      <ScrollView contentContainerStyle={styles.content}>
        <Card style={{ ...styles.hero, backgroundColor: themeColors.card, borderColor: accent }}>
          <View style={[styles.accentBar, { backgroundColor: accent }]} />
          <View style={styles.heroBody}>
            <View style={styles.titleRow}>
              <DoorOpen size={22} color={accent} />
              <Text style={[styles.roomName, { color: themeColors.textPrimary }]}>{room.roomName}</Text>
            </View>
            <StatusChip label={statusLabel(room.status)} tone={statusTone(room.status)} />

            <View style={styles.metaBlock}>
              <View style={styles.line}>
                <Users size={15} color={themeColors.accent} />
                <Text style={[styles.lineText, { color: themeColors.textSecondary }]}>
                  Capacity {room.capacity}
                  {room.connectedCount > 0
                    ? ` · ${room.connectedCount} student${room.connectedCount === 1 ? '' : 's'} connected`
                    : ''}
                </Text>
              </View>

              {room.proctorName ? (
                <View style={styles.line}>
                  <UserRound size={15} color={themeColors.accent} />
                  <Text style={[styles.lineText, { color: themeColors.textSecondary }]}>Proctored by: {room.proctorName}</Text>
                </View>
              ) : (
                <Text style={[styles.hint, { color: themeColors.textMuted }]}>
                  {isEnded && !isOpen
                    ? 'Examination ended. You can still view the student list and sync results to Admin.'
                    : isOpen
                      ? room.status === 'lobby_open'
                        ? 'Lobby is open. Close the lobby before starting if you need to reopen this room later.'
                        : 'Examination in progress.'
                      : 'This room is closed. Open the lobby when you are ready to start.'}
                </Text>
              )}

              {room.examinationCode ? (
                <Text style={[styles.code, { color: themeColors.textPrimary }]}>Code: {room.examinationCode}</Text>
              ) : null}
            </View>
          </View>
        </Card>

        <Text style={[styles.help, { color: themeColors.textSecondary }]}>
          {isEnded && !isOpen
            ? 'This room cannot start a new lobby. Open results to review who took the exam and sync to Admin if you have not yet.'
            : 'Students assigned to this time slot may scan this room’s QR code. Opening the lobby marks the room as open for all connected proctors.'}
        </Text>

        <Button
          title={
            isEnded && !isOpen
              ? 'View results & sync'
              : isOpen
                ? 'Enter Lobby'
                : isEnded
                  ? 'Ended — Locked'
                  : 'Open Lobby'
          }
          size="lg"
          fullWidth
          disabled={isEnded && !isOpen}
          loading={busy}
          onPress={openOrEnter}
        />

        {room.status === 'in_progress' ? (
          <Text style={[styles.examLive, { color: themeColors.success }]}>Examination in progress in this room.</Text>
        ) : null}
        {isEnded && !isOpen ? (
          <Text style={[styles.examLive, { color: themeColors.success }]}>
            Session closed — view students anytime and sync when you have internet.
          </Text>
        ) : null}

        {/* Assigned Examinees Roster Card */}
        <Card style={[styles.rosterCard, { backgroundColor: themeColors.card, borderColor: themeColors.cardBorder }]}>
          <View style={styles.rosterHeader}>
            <View style={styles.rosterTitleRow}>
              <Users size={18} color={themeColors.accent} />
              <Text style={[styles.rosterTitle, { color: themeColors.textPrimary }]}>Assigned Examinees</Text>
            </View>
            <View style={[styles.rosterCountBadge, { backgroundColor: themeColors.cardMuted }]}>
              <Text style={[styles.rosterCountText, { color: themeColors.textSecondary }]}>
                {examinees.length} Examinee{examinees.length === 1 ? '' : 's'}
              </Text>
            </View>
          </View>
          <Text style={[styles.rosterSubtitle, { color: themeColors.textMuted }]}>
            Alphabetical roster (surname-first). Examination sets are pre-assigned and locked.
          </Text>

          {examinees.length === 0 ? (
            <Text style={[styles.rosterEmptyText, { color: themeColors.textMuted }]}>
              No examinees currently cached in offline examination pack for this room.
            </Text>
          ) : (
            <View style={styles.rosterList}>
              {examinees.map((st, index) => (
                <View key={st.id} style={[styles.rosterRow, { backgroundColor: isDark ? themeColors.cardMuted : themeColors.card, borderColor: themeColors.cardBorder }]}>
                  <View style={[styles.rosterIndexBox, { backgroundColor: isDark ? themeColors.background : themeColors.cardMuted }]}>
                    <Text style={[styles.rosterIndexText, { color: themeColors.textSecondary }]}>{index + 1}</Text>
                  </View>
                  <View style={styles.rosterInfo}>
                    <Text style={[styles.rosterName, { color: themeColors.textPrimary }]} numberOfLines={1}>
                      {st.name}
                    </Text>
                    <Text style={[styles.rosterMeta, { color: themeColors.textMuted }]}>
                      ID: {st.applicantId} · Room: {st.roomName}
                    </Text>
                  </View>
                  <View style={styles.rosterRight}>
                    <View style={[styles.examSetBadge, { backgroundColor: themeColors.accent }]}>
                      <Text style={[styles.examSetBadgeText, { color: isDark ? themeColors.card : '#FFFFFF' }]}>{st.examSet || 'Set 1'}</Text>
                    </View>
                    <Text style={[styles.rosterStatus, { color: themeColors.textSecondary }]}>{st.status}</Text>
                  </View>
                </View>
              ))}
            </View>
          )}
        </Card>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
  content: { padding: 20, gap: 16 },
  hero: { padding: 0, overflow: 'hidden', borderWidth: 2 },
  accentBar: { height: 6, width: '100%' },
  heroBody: { padding: 18, gap: 12 },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  roomName: { fontSize: 22, fontWeight: '800', color: colors.ink },
  metaBlock: { gap: 10, marginTop: 4 },
  line: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  lineText: { fontSize: 14, color: colors.inkSecondary, fontWeight: '600', flex: 1 },
  hint: { fontSize: 13, color: colors.inkMuted, lineHeight: 19 },
  code: { fontSize: 14, fontWeight: '700', color: colors.ink, letterSpacing: 0.4 },
  help: { fontSize: 13, color: colors.inkSecondary, lineHeight: 20 },
  examLive: {
    textAlign: 'center',
    fontSize: 13,
    fontWeight: '700',
    color: colors.success,
  },
  empty: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 24 },
  emptyTitle: { fontSize: 16, fontWeight: '700', color: colors.ink },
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
  rosterCard: {
    padding: 16,
    gap: 12,
    marginTop: 8,
    borderRadius: 16,
  },
  rosterHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  rosterTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  rosterTitle: {
    fontSize: 16,
    fontWeight: '800',
    color: colors.ink,
  },
  rosterCountBadge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    backgroundColor: colors.surfaceMuted,
  },
  rosterCountText: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.inkSecondary,
  },
  rosterSubtitle: {
    fontSize: 12,
    color: colors.inkMuted,
    lineHeight: 17,
  },
  rosterEmptyText: {
    fontSize: 13,
    color: colors.inkMuted,
    textAlign: 'center',
    paddingVertical: 16,
  },
  rosterList: {
    gap: 8,
    marginTop: 4,
  },
  rosterRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 10,
    borderRadius: 12,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  rosterIndexBox: {
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surfaceMuted,
  },
  rosterIndexText: {
    fontSize: 11,
    fontWeight: '700',
    color: colors.inkSecondary,
  },
  rosterInfo: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  rosterName: {
    fontSize: 14,
    fontWeight: '700',
    color: colors.ink,
  },
  rosterMeta: {
    fontSize: 11,
    fontWeight: '500',
    color: colors.inkMuted,
  },
  rosterRight: {
    alignItems: 'flex-end',
    gap: 4,
  },
  examSetBadge: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 6,
  },
  examSetBadgeText: {
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 0.4,
  },
  rosterStatus: {
    fontSize: 10,
    fontWeight: '600',
    color: colors.inkSecondary,
  },
});
