import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  DeviceEventEmitter,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useFocusEffect } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cloud,
  Moon,
  Search,
  Sun,
  X,
  XCircle,
} from 'lucide-react-native';
import { useHardwareBack } from '@/shared/hooks/useHardwareBack';
import { useAppTheme } from '@/shared/hooks/useAppTheme';
import { OfflineStore, RESULTS_CHANGED_EVENT, type OfflinePack, type OfflineQueuedResult } from '@/features/synchronization/services/offlineStore';
import { getPassingPercentage } from '@/features/examinations/utils/grading';
import {
  buildResultsByDay,
  formatDayLabel,
  formatTimeRange,
  localTodayKey,
  passingRate,
  passingRateTone,
  studentPercentage,
  type OpenedRoom,
  type ResultsDay,
  type ResultsSlot,
} from '@/features/results/utils/resultsByDay';

type ResultsLoadedData = {
  pack: OfflinePack | null;
  results: OfflineQueuedResult[];
  openedRooms: Record<string, OpenedRoom>;
};

type StudentFilter = 'all' | 'passed' | 'failed';

function slotCounts(slot: ResultsSlot, passMark: number) {
  const passed = slot.students.filter((student) => studentPercentage(student) >= passMark).length;
  return { examinees: slot.students.length, passed, failed: slot.students.length - passed };
}

function dayCounts(day: ResultsDay, passMark: number) {
  return day.slots.reduce(
    (total, slot) => {
      const counts = slotCounts(slot, passMark);
      total.examinees += counts.examinees;
      total.passed += counts.passed;
      total.failed += counts.failed;
      return total;
    },
    { examinees: 0, passed: 0, failed: 0 },
  );
}

function averageScore(slot: ResultsSlot): number {
  if (!slot.students.length) return 0;
  const total = slot.students.reduce((sum, student) => sum + studentPercentage(student), 0);
  return Math.round(total / slot.students.length);
}

function formatExamSet(value?: string | null): string {
  const set = value?.trim().replace(/^set\s*/i, '') || '1';
  return `Set ${set}`;
}

export default function ResultsByDayScreen() {
  const insets = useSafeAreaInsets();
  const { colors, isDark, setThemeMode } = useAppTheme();
  const [data, setData] = useState<ResultsLoadedData>({
    pack: null,
    results: [],
    openedRooms: {},
  });
  const [refreshing, setRefreshing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retryAttempt, setRetryAttempt] = useState(0);
  const loadedRef = useRef(false);
  const [expandedDays, setExpandedDays] = useState<Record<string, boolean>>({});
  const [selectedSlotId, setSelectedSlotId] = useState<string | null>(null);
  const [studentSearch, setStudentSearch] = useState('');
  const [studentFilter, setStudentFilter] = useState<StudentFilter>('all');
  const scrollRef = useRef<ScrollView>(null);

  const loadData = useCallback(async () => {
    if (!loadedRef.current) setLoading(true);
    setLoadError(null);
    setRefreshing(true);
    try {
      const [pack, results, openedRooms] = await Promise.all([
        OfflineStore.getPack(),
        OfflineStore.getResults(),
        OfflineStore.getOpenedRooms(),
      ]);
      setData({ pack, results, openedRooms });
      loadedRef.current = true;
    } catch (error) {
      console.error('Failed to load examination results:', {
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
      setLoadError('Unable to load examination results. Retry when the local data store is available.');
    } finally {
      setRefreshing(false);
      setLoading(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void loadData();
      const subscription = DeviceEventEmitter.addListener(RESULTS_CHANGED_EVENT, () => {
        void loadData();
      });
      return () => subscription.remove();
    }, [loadData, retryAttempt]),
  );

  useHardwareBack(() => {
    if (!selectedSlotId) return false;
    setSelectedSlotId(null);
    return true;
  });

  useEffect(() => {
    scrollRef.current?.scrollTo({ y: 0, animated: false });
  }, [selectedSlotId]);

  const days = useMemo(
    () => buildResultsByDay(data.pack, data.results, data.openedRooms),
    [data],
  );
  const passMark = getPassingPercentage(data.pack);
  const todayKey = localTodayKey();
  const selectedSlot = useMemo(
    () => days.flatMap((day) => day.slots).find((slot) => slot.id === selectedSlotId) ?? null,
    [days, selectedSlotId],
  );
  const applicantByCode = useMemo(() => {
    const applicants = new Map<string, NonNullable<OfflinePack['applicants']>[number]>();
    for (const applicant of data.pack?.applicants ?? []) {
      applicants.set(applicant.applicant_code.toUpperCase(), applicant);
    }
    return applicants;
  }, [data.pack]);

  const totalCounts = useMemo(
    () =>
      days.reduce(
        (total, day) => {
          const counts = dayCounts(day, passMark);
          total.examinees += counts.examinees;
          total.passed += counts.passed;
          total.failed += counts.failed;
          return total;
        },
        { examinees: 0, passed: 0, failed: 0 },
      ),
    [days, passMark],
  );

  const handleOpenSlot = (slot: ResultsSlot) => {
    setStudentSearch('');
    setStudentFilter('all');
    setSelectedSlotId(slot.id);
  };

  const renderLoadingOrError = () => {
    if (loadError) {
      return (
        <View style={[styles.stateCard, { backgroundColor: colors.card, borderColor: colors.cardBorder }]}>
          <Text style={[styles.stateTitle, { color: colors.textPrimary }]}>Unable to load results</Text>
          <Text style={[styles.stateText, { color: colors.textSecondary }]}>{loadError}</Text>
          <Pressable
            accessibilityRole="button"
            style={[styles.actionButton, { backgroundColor: colors.accent }]}
            onPress={() => setRetryAttempt((attempt) => attempt + 1)}
          >
            <Text style={[styles.actionButtonText, { color: isDark ? colors.card : '#FFFFFF' }]}>Retry</Text>
          </Pressable>
        </View>
      );
    }
    if (loading && !loadedRef.current) {
      return (
        <View style={[styles.stateCard, { backgroundColor: colors.card, borderColor: colors.cardBorder }]}>
          <ActivityIndicator color={colors.accent} />
          <Text style={[styles.stateText, { color: colors.textSecondary }]}>Loading saved results…</Text>
        </View>
      );
    }
    return null;
  };

  const pageBackground = colors.background;
  const onAccent = isDark ? '#13161B' : '#FFFFFF';

  return (
    <View style={[styles.screen, { paddingTop: insets.top, backgroundColor: pageBackground }]}>
      <ScrollView
        ref={scrollRef}
        contentContainerStyle={[styles.scrollContent, { paddingBottom: 132 + insets.bottom }]}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={loadData} tintColor={colors.accent} />
        }
      >
        {selectedSlot ? (
          <>
            <View style={styles.detailNav}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Back to results"
                hitSlop={8}
                style={[styles.roundButton, { backgroundColor: colors.card, borderColor: colors.cardBorder }]}
                onPress={() => setSelectedSlotId(null)}
              >
                <ArrowLeft size={20} color={colors.textPrimary} />
              </Pressable>
              <View style={styles.detailNavText}>
                <Text style={[styles.detailDayTitle, { color: colors.textPrimary }]} numberOfLines={1}>
                  {selectedSlot.dateKey ? formatDayLabel(selectedSlot.dateKey, true) : 'Scheduled date unavailable'}
                </Text>
                <Text style={[styles.subtitle, { color: colors.textSecondary }]} numberOfLines={1}>
                  {selectedSlot.scheduleTitle}
                </Text>
              </View>
            </View>
            {renderLoadingOrError()}
            <DetailContent
              slot={selectedSlot}
              passMark={passMark}
              search={studentSearch}
              filter={studentFilter}
              onSearchChange={setStudentSearch}
              onFilterChange={setStudentFilter}
              applicantByCode={applicantByCode}
              colors={colors}
              isDark={isDark}
              onAccent={onAccent}
            />
          </>
        ) : (
          <>
            <View style={styles.topHeader}>
              <View style={styles.headerCopy}>
                <Text style={[styles.title, { color: colors.textPrimary }]}>Results</Text>
                <Text style={[styles.subtitle, { color: colors.textSecondary }]}>
                  Pick a day, then a time slot
                </Text>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
                hitSlop={8}
                style={[styles.roundButton, { backgroundColor: colors.card, borderColor: colors.cardBorder }]}
                onPress={() => setThemeMode(isDark ? 'light' : 'dark')}
              >
                {isDark ? <Moon size={20} color={colors.accentGold} /> : <Sun size={20} color={colors.accentGold} />}
              </Pressable>
            </View>
            {renderLoadingOrError()}
            {!loading && !loadError && loadedRef.current && days.length === 0 ? (
              <View style={[styles.emptyCard, { backgroundColor: colors.card, borderColor: colors.cardBorder }]}>
                <Text style={[styles.emptyTitle, { color: colors.textPrimary }]}>No results yet</Text>
                <Text style={[styles.emptyText, { color: colors.textSecondary }]}>
                  Results appear here after an examination ends.
                </Text>
              </View>
            ) : null}
            {days.length > 0 ? (
              <>
                <View style={[styles.overallCard, { backgroundColor: colors.accent }]}>
                  <Text style={[styles.overallLabel, { color: onAccent }]}>Overall passing rate</Text>
                  <View style={styles.overallRateRow}>
                    <Text style={[styles.overallRate, { color: onAccent }]}>
                      {passingRate(totalCounts.passed, totalCounts.examinees)}%
                    </Text>
                    <Text style={[styles.overallPassed, { color: onAccent }]}>
                      {totalCounts.passed} of {totalCounts.examinees} examinees passed
                    </Text>
                  </View>
                  <View style={[styles.progressTrack, styles.overallTrack]}>
                    <View
                      style={[
                        styles.progressFill,
                        {
                          width: `${passingRate(totalCounts.passed, totalCounts.examinees)}%`,
                          backgroundColor: onAccent,
                        },
                      ]}
                    />
                  </View>
                  <View style={styles.overallCounts}>
                    {[
                      ['Examinees', totalCounts.examinees],
                      ['Passed', totalCounts.passed],
                      ['Failed', totalCounts.failed],
                    ].map(([label, count]) => (
                      <View key={String(label)} style={[styles.overallCountBox, { backgroundColor: isDark ? 'rgba(0,0,0,0.18)' : 'rgba(0,0,0,0.2)' }]}>
                        <Text style={[styles.overallCount, { color: onAccent }]}>{count}</Text>
                        <Text style={[styles.overallCountLabel, { color: onAccent }]}>{label}</Text>
                      </View>
                    ))}
                  </View>
                </View>
                {days.map((day) => {
                  const key = day.dateKey ?? 'unknown-date';
                  const today = day.dateKey === todayKey;
                  const expanded = expandedDays[key] ?? today;
                  const counts = dayCounts(day, passMark);
                  const rate = passingRate(counts.passed, counts.examinees);
                  return (
                    <View
                      key={key}
                      style={[
                        styles.dayCard,
                        { backgroundColor: colors.card, borderColor: colors.cardBorder },
                      ]}
                    >
                      <Pressable
                        accessibilityRole="button"
                        accessibilityState={{ expanded }}
                        style={styles.dayHeader}
                        onPress={() => setExpandedDays((current) => ({ ...current, [key]: !expanded }))}
                      >
                        <View
                          style={[
                            styles.dateBox,
                            { backgroundColor: today ? colors.accent : colors.cardMuted },
                          ]}
                        >
                          <Text style={[styles.dateNumber, { color: today ? onAccent : colors.textPrimary }]}>
                            {day.dateKey ? Number(day.dateKey.slice(8, 10)) : '—'}
                          </Text>
                          <Text style={[styles.dateWeekday, { color: today ? onAccent : colors.textSecondary }]}>
                            {day.dateKey ? formatDayLabel(day.dateKey).split(',')[0] : 'Date'}
                          </Text>
                        </View>
                        <View style={styles.dayInfo}>
                          <Text style={[styles.dayTitle, { color: colors.textPrimary }]} numberOfLines={1}>
                            {today ? 'Today · ' : ''}{day.dateKey ? formatDayLabel(day.dateKey) : 'Date unavailable'}
                          </Text>
                          <Text style={[styles.daySubtitle, { color: colors.textSecondary }]} numberOfLines={1}>
                            {day.slots.length} time {day.slots.length === 1 ? 'slot' : 'slots'} · {counts.examinees} examinees
                          </Text>
                        </View>
                        <View style={styles.dayRate}>
                          <Text style={[styles.dayRateValue, { color: rateColor(rate, colors) }]}>{rate}%</Text>
                          <Text style={[styles.dayRateLabel, { color: colors.textMuted }]}>passing</Text>
                        </View>
                        <ChevronDown
                          size={20}
                          color={colors.textMuted}
                          style={expanded ? styles.chevronOpen : undefined}
                        />
                      </Pressable>
                      {expanded ? (
                        <View style={styles.slotList}>
                          {day.slots.map((slot) => (
                            <SlotRow
                              key={slot.id}
                              slot={slot}
                              passMark={passMark}
                              colors={colors}
                              onPress={() => handleOpenSlot(slot)}
                            />
                          ))}
                        </View>
                      ) : null}
                    </View>
                  );
                })}
              </>
            ) : null}
          </>
        )}
      </ScrollView>
    </View>
  );
}

function rateColor(
  rate: number,
  colors: ReturnType<typeof useAppTheme>['colors'],
): string {
  const tone = passingRateTone(rate);
  return tone === 'good' ? colors.success : tone === 'gold' ? colors.accentGold : colors.danger;
}

function SlotRow({
  slot,
  passMark,
  colors,
  onPress,
}: {
  slot: ResultsSlot;
  passMark: number;
  colors: ReturnType<typeof useAppTheme>['colors'];
  onPress: () => void;
}) {
  const counts = slotCounts(slot, passMark);
  const rate = passingRate(counts.passed, counts.examinees);
  const synced = slot.students.every((student) => student.synced);
  return (
    <Pressable
      accessibilityRole="button"
      style={[styles.slotRow, { backgroundColor: colors.background, borderColor: colors.cardBorder }]}
      onPress={onPress}
    >
      <View style={styles.slotTimeCopy}>
        <Text style={[styles.slotTime, { color: colors.textPrimary }]} numberOfLines={1}>
          {formatTimeRange(slot.startTime, slot.endTime)}
        </Text>
        <Text style={[styles.slotMeta, { color: colors.textSecondary }]} numberOfLines={1}>
          {slot.roomName} · {counts.passed} of {counts.examinees} passed
        </Text>
      </View>
      <View style={styles.slotStatus}>
        <View style={[styles.ratePill, { backgroundColor: rateBg(rate, colors), borderColor: rateColor(rate, colors) }]}>
          <Text style={[styles.ratePillText, { color: rateColor(rate, colors) }]}>{rate}% passing</Text>
        </View>
        <Text style={[styles.syncLabel, { color: synced ? colors.textSecondary : colors.accentGold }]} numberOfLines={1}>
          {synced ? 'Synced' : 'Not synced'}
        </Text>
      </View>
      <ChevronRight size={18} color={colors.textMuted} />
    </Pressable>
  );
}

function DetailContent({
  slot,
  passMark,
  search,
  filter,
  onSearchChange,
  onFilterChange,
  applicantByCode,
  colors,
  isDark,
  onAccent,
}: {
  slot: ResultsSlot;
  passMark: number;
  search: string;
  filter: StudentFilter;
  onSearchChange: (value: string) => void;
  onFilterChange: (value: StudentFilter) => void;
  applicantByCode: Map<string, NonNullable<OfflinePack['applicants']>[number]>;
  colors: ReturnType<typeof useAppTheme>['colors'];
  isDark: boolean;
  onAccent: string;
}) {
  const counts = slotCounts(slot, passMark);
  const rate = passingRate(counts.passed, counts.examinees);
  const synced = slot.students.every((student) => student.synced);
  const normalizedSearch = search.trim().toLowerCase();
  const students = slot.students.map((result) => {
    const applicant = applicantByCode.get(result.applicant_code.toUpperCase());
    const score = studentPercentage(result);
    return {
      result,
      score,
      passed: score >= passMark,
      name: result.applicant_name || applicant?.name || result.applicant_code,
      course: applicant?.course_applied || 'General Admission',
    };
  });
  const visibleStudents = students.filter((student) => {
    if (filter === 'passed' && !student.passed) return false;
    if (filter === 'failed' && student.passed) return false;
    if (!normalizedSearch) return true;
    return [student.name, student.result.applicant_code, student.course]
      .some((value) => value.toLowerCase().includes(normalizedSearch));
  });
  const onHero = isDark ? '#13161B' : '#FFFFFF';
  const average = averageScore(slot);

  return (
    <>
      <View style={[styles.heroCard, { backgroundColor: colors.accent }]}>
        <View style={styles.heroTopRow}>
          <View style={[styles.statusTag, { backgroundColor: isDark ? 'rgba(0,0,0,0.12)' : 'rgba(0,0,0,0.18)' }]}>
            <Text style={[styles.statusTagText, { color: onHero }]}>
              {slot.status === 'in_progress' ? 'In progress' : 'Ended'}
            </Text>
          </View>
          <View style={[styles.statusTag, { backgroundColor: isDark ? 'rgba(0,0,0,0.12)' : 'rgba(0,0,0,0.18)' }]}>
            <Text style={[styles.statusTagText, { color: onHero }]}>Pass mark {passMark}%</Text>
          </View>
        </View>
        <Text style={[styles.heroTime, { color: onHero }]} numberOfLines={1}>
          {formatTimeRange(slot.startTime, slot.endTime)}
        </Text>
        <Text style={[styles.heroRoom, { color: onHero }]} numberOfLines={1}>{slot.roomName}</Text>
        <View style={[styles.heroStats, { backgroundColor: isDark ? 'rgba(0,0,0,0.16)' : 'rgba(0,0,0,0.2)' }]}>
          {[
            ['Examinees', counts.examinees],
            ['Passed', counts.passed],
            ['Failed', counts.failed],
            ['Average', `${average}%`],
          ].map(([label, value], index) => (
            <View
              key={String(label)}
              style={[
                styles.heroStat,
                index < 3 && { borderRightColor: 'rgba(255,255,255,0.2)', borderRightWidth: StyleSheet.hairlineWidth },
              ]}
            >
              <Text style={[styles.heroStatValue, { color: onHero }]} numberOfLines={1}>{value}</Text>
              <Text style={[styles.heroStatLabel, { color: onHero }]} numberOfLines={1}>{label}</Text>
            </View>
          ))}
        </View>
        <View style={styles.passingProgress}>
          <View style={styles.passingProgressHeader}>
            <Text style={[styles.passingProgressLabel, { color: onHero }]}>Passing rate</Text>
            <Text style={[styles.passingProgressValue, { color: onHero }]}>{rate}%</Text>
          </View>
          <View style={[styles.progressTrack, { backgroundColor: 'rgba(255,255,255,0.25)' }]}>
            <View style={[styles.progressFill, { width: `${rate}%`, backgroundColor: onHero }]} />
          </View>
        </View>
      </View>

      <View style={styles.infoRow}>
        <View style={[styles.infoBox, { backgroundColor: colors.card, borderColor: colors.cardBorder }]}>
          <Text style={[styles.infoLabel, { color: colors.textMuted }]}>Room</Text>
          <Text style={[styles.infoValue, { color: colors.textPrimary }]} numberOfLines={1}>{slot.roomName}</Text>
        </View>
        <View style={[styles.infoBox, { backgroundColor: colors.card, borderColor: colors.cardBorder }]}>
          <Text style={[styles.infoLabel, { color: colors.textMuted }]}>Access code</Text>
          <Text style={[styles.infoValue, { color: colors.textPrimary }]} numberOfLines={1}>{slot.accessCode}</Text>
        </View>
      </View>

      <View style={styles.syncMessage}>
        {synced ? (
          <Cloud size={17} color={colors.success} />
        ) : (
          <Cloud size={17} color={colors.accentGold} />
        )}
        <Text style={[styles.syncMessageText, { color: synced ? colors.success : colors.accentGold }]}>
          {synced
            ? 'All results synced to the server'
            : 'Not synced yet. Tap Sync to upload these results'}
        </Text>
      </View>

      <View style={[styles.searchBox, { backgroundColor: colors.card, borderColor: colors.cardBorder }]}>
        <Search size={18} color={colors.textMuted} />
        <TextInput
          accessibilityLabel="Search by name or application number"
          style={[styles.searchInput, { color: colors.textPrimary }]}
          placeholder="Search name or application no."
          placeholderTextColor={colors.textMuted}
          value={search}
          onChangeText={onSearchChange}
          autoCapitalize="none"
          autoCorrect={false}
        />
        {search.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Clear search"
            hitSlop={8}
            onPress={() => onSearchChange('')}
          >
            <X size={17} color={colors.textMuted} />
          </Pressable>
        ) : null}
      </View>

      <View style={styles.chipRow}>
        {([
          ['all', `All (${counts.examinees})`],
          ['passed', `Passed (${counts.passed})`],
          ['failed', `Failed (${counts.failed})`],
        ] as const).map(([key, label]) => {
          const active = filter === key;
          return (
            <Pressable
              key={key}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              style={[
                styles.filterChip,
                {
                  backgroundColor: active ? colors.accent : colors.card,
                  borderColor: active ? colors.accent : colors.cardBorder,
                },
              ]}
              onPress={() => onFilterChange(key)}
            >
              <Text style={[styles.filterChipText, { color: active ? onAccent : colors.textSecondary }]}>
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {visibleStudents.length === 0 ? (
        <View style={styles.noMatches}>
          <Text style={[styles.noMatchesText, { color: colors.textSecondary }]}>
            No examinees match. Clear the search or pick another filter.
          </Text>
        </View>
      ) : (
        visibleStudents.map((student) => (
          <View
            key={student.result.local_id}
            style={[styles.studentRow, { backgroundColor: colors.card, borderColor: colors.cardBorder }]}
          >
            <View
              style={[
                styles.studentIcon,
                { backgroundColor: student.passed ? colors.successMuted : colors.dangerMuted },
              ]}
            >
              {student.passed ? (
                <CheckCircle2 size={20} color={colors.success} />
              ) : (
                <XCircle size={20} color={colors.danger} />
              )}
            </View>
            <View style={styles.studentInfo}>
              <Text style={[styles.studentName, { color: colors.textPrimary }]} numberOfLines={1}>
                {student.name}
              </Text>
              <View style={styles.studentMetaRow}>
                <Text style={[styles.studentMeta, { color: colors.textSecondary }]} numberOfLines={1}>
                  {student.result.applicant_code} · {student.course}
                </Text>
                <View style={[styles.setTag, { backgroundColor: colors.cardMuted }]}>
                  <Text style={[styles.setTagText, { color: colors.textSecondary }]} numberOfLines={1}>
                  {formatExamSet(student.result.exam_set)}
                  </Text>
                </View>
              </View>
            </View>
            <View style={styles.studentScore}>
              <Text
                style={[
                  styles.studentPercent,
                  { color: student.passed ? colors.success : colors.danger },
                ]}
              >
                {student.score}%
              </Text>
              <Text style={[styles.studentCorrect, { color: colors.textMuted }]} numberOfLines={1}>
                {student.result.items_correct}/{student.result.items_total} correct
              </Text>
            </View>
          </View>
        ))
      )}
    </>
  );
}

function rateBg(
  rate: number,
  colors: ReturnType<typeof useAppTheme>['colors'],
): string {
  const tone = passingRateTone(rate);
  return tone === 'good' ? colors.successMuted : tone === 'gold' ? colors.warningMuted : colors.dangerMuted;
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  scrollContent: { paddingHorizontal: 16, paddingTop: 16 },
  topHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 14,
    gap: 12,
  },
  headerCopy: { flex: 1, minWidth: 0 },
  title: { fontSize: 26, fontWeight: '800', letterSpacing: -0.4 },
  subtitle: { fontSize: 14, marginTop: 2 },
  roundButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  overallCard: { borderRadius: 20, padding: 16, marginBottom: 14 },
  overallLabel: { fontSize: 14, opacity: 0.92 },
  overallRateRow: { flexDirection: 'row', alignItems: 'baseline', gap: 8, marginVertical: 5 },
  overallRate: { fontSize: 44, fontWeight: '800', letterSpacing: -1, lineHeight: 50 },
  overallPassed: { flex: 1, fontSize: 14, opacity: 0.9 },
  progressTrack: { height: 10, borderRadius: 99, overflow: 'hidden' },
  overallTrack: { backgroundColor: 'rgba(255,255,255,0.25)' },
  progressFill: { height: '100%', borderRadius: 99 },
  overallCounts: { flexDirection: 'row', gap: 8, marginTop: 12 },
  overallCountBox: { flex: 1, minWidth: 0, borderRadius: 12, paddingVertical: 8, paddingHorizontal: 10 },
  overallCount: { fontSize: 18, fontWeight: '700' },
  overallCountLabel: { fontSize: 12, opacity: 0.9 },
  dayCard: { borderWidth: 1, borderRadius: 18, marginBottom: 12, overflow: 'hidden' },
  dayHeader: { minHeight: 82, flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12 },
  dateBox: {
    width: 52,
    height: 56,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  dateNumber: { fontSize: 22, lineHeight: 25, fontWeight: '700' },
  dateWeekday: { fontSize: 12, marginTop: 2 },
  dayInfo: { flex: 1, minWidth: 0 },
  dayTitle: { fontSize: 15, fontWeight: '700' },
  daySubtitle: { fontSize: 12, marginTop: 3 },
  dayRate: { minWidth: 48, alignItems: 'center', flexShrink: 0 },
  dayRateValue: { fontSize: 19, lineHeight: 22, fontWeight: '700' },
  dayRateLabel: { fontSize: 10 },
  chevronOpen: { transform: [{ rotate: '180deg' }] },
  slotList: { paddingHorizontal: 10, paddingBottom: 10 },
  slotRow: {
    minHeight: 70,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 10,
    paddingHorizontal: 10,
    borderWidth: 1,
    borderRadius: 14,
    marginTop: 8,
  },
  slotTimeCopy: { flex: 1, minWidth: 0 },
  slotTime: { fontSize: 19, fontWeight: '800', letterSpacing: -0.2 },
  slotMeta: { fontSize: 12, marginTop: 3 },
  slotStatus: { alignItems: 'flex-end', flexShrink: 0, maxWidth: 86 },
  ratePill: { borderWidth: 1, borderRadius: 99, paddingHorizontal: 8, paddingVertical: 4 },
  ratePillText: { fontSize: 11, fontWeight: '700' },
  syncLabel: { fontSize: 11, fontWeight: '700', marginTop: 4 },
  detailNav: { minHeight: 54, flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 14 },
  detailNavText: { flex: 1, minWidth: 0 },
  detailDayTitle: { fontSize: 17, fontWeight: '700' },
  heroCard: { borderRadius: 20, padding: 16 },
  heroTopRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  statusTag: { maxWidth: '55%', borderRadius: 99, paddingHorizontal: 10, paddingVertical: 5 },
  statusTagText: { fontSize: 11, fontWeight: '700' },
  heroTime: { fontSize: 27, fontWeight: '800', letterSpacing: -0.5, marginTop: 12 },
  heroRoom: { fontSize: 14, opacity: 0.9, marginTop: 2 },
  heroStats: { flexDirection: 'row', borderRadius: 14, marginTop: 14, paddingVertical: 10 },
  heroStat: { flex: 1, minWidth: 0, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 2 },
  heroStatValue: { fontSize: 18, fontWeight: '700' },
  heroStatLabel: { fontSize: 10, opacity: 0.9 },
  passingProgress: { marginTop: 12 },
  passingProgressHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 },
  passingProgressLabel: { fontSize: 13 },
  passingProgressValue: { fontSize: 17, fontWeight: '700' },
  infoRow: { flexDirection: 'row', gap: 8, marginTop: 10 },
  infoBox: { flex: 1, minWidth: 0, borderWidth: 1, borderRadius: 14, paddingVertical: 10, paddingHorizontal: 12 },
  infoLabel: { fontSize: 11 },
  infoValue: { fontSize: 14, fontWeight: '700', marginTop: 2 },
  syncMessage: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 8, marginHorizontal: 2 },
  syncMessageText: { flex: 1, fontSize: 12, fontWeight: '600' },
  searchBox: { height: 46, flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1, borderRadius: 14, paddingHorizontal: 12 },
  searchInput: { flex: 1, minWidth: 0, height: '100%', fontSize: 14, paddingVertical: 0 },
  chipRow: { flexDirection: 'row', gap: 8, marginVertical: 12 },
  filterChip: { minHeight: 44, borderWidth: 1, borderRadius: 99, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 13 },
  filterChipText: { fontSize: 13, fontWeight: '600' },
  studentRow: { minHeight: 68, flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1, borderRadius: 14, padding: 10, marginBottom: 8 },
  studentIcon: { width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  studentInfo: { flex: 1, minWidth: 0 },
  studentName: { fontSize: 14, fontWeight: '700' },
  studentMetaRow: { flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 3 },
  studentMeta: { flex: 1, minWidth: 0, fontSize: 10 },
  setTag: { maxWidth: 64, flexShrink: 0, borderRadius: 6, paddingHorizontal: 5, paddingVertical: 2 },
  setTagText: { fontSize: 9, fontWeight: '700' },
  studentScore: { minWidth: 55, alignItems: 'flex-end', flexShrink: 0 },
  studentPercent: { fontSize: 17, fontWeight: '700' },
  studentCorrect: { fontSize: 10, marginTop: 2 },
  noMatches: { paddingVertical: 28, alignItems: 'center' },
  noMatchesText: { textAlign: 'center', fontSize: 14 },
  stateCard: { minHeight: 100, alignItems: 'center', justifyContent: 'center', gap: 8, borderWidth: 1, borderRadius: 16, padding: 16, marginBottom: 12 },
  stateTitle: { fontSize: 16, fontWeight: '700', textAlign: 'center' },
  stateText: { fontSize: 13, textAlign: 'center' },
  actionButton: { minHeight: 44, borderRadius: 12, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 18, marginTop: 4 },
  actionButtonText: { fontSize: 14, fontWeight: '700' },
  emptyCard: { alignItems: 'center', borderWidth: 1, borderRadius: 18, paddingHorizontal: 20, paddingVertical: 28, marginTop: 4 },
  emptyTitle: { fontSize: 18, fontWeight: '700', textAlign: 'center' },
  emptyText: { fontSize: 14, textAlign: 'center', marginTop: 7 },
});
