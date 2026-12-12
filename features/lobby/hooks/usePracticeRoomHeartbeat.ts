import { useEffect } from 'react';
import { useStudentStore } from '@/features/applicants/stores/studentStore';
import { useExamStore } from '@/features/examinations/stores/examStore';
import { useExamStartCountdownStore } from '@/features/examinations/stores/examStartCountdownStore';
import {
  parseStartPulse,
  resolveStartSignal,
  STUDENT_MONITOR_INTERVAL_MS,
} from '@/features/examinations/services/examStartCoordinator';
import { LobbyRepository, type StudentHeartbeat } from '@/features/lobby/repositories/LobbyRepository';
import { appStorage } from '@/shared/services/storage';
import { STORAGE_KEYS } from '@/shared/constants';

export type PracticeHeartbeatDeps = {
  sendHeartbeat: () => Promise<StudentHeartbeat>;
  setStartAt: (startAt: string | null, serverTime?: string) => void;
  onStop?: (reason: 'submitted' | 'removed' | 'ended') => void;
};

/**
 * Single heartbeat tick while the student is in Practice Mode (/practice/*).
 * Returns false if the heartbeat loop should stop (submitted, kicked, or ended).
 */
export async function runPracticeHeartbeatTick(
  studentId: string,
  deps: PracticeHeartbeatDeps = {
    sendHeartbeat: () => LobbyRepository.sendHeartbeat(),
    setStartAt: (startAt, serverTime) =>
      useExamStartCountdownStore.getState().setStartAt(startAt, serverTime),
    onStop: async (reason) => {
      if (reason === 'removed') {
        await appStorage.deleteItem(STORAGE_KEYS.participationToken).catch(() => undefined);
        try {
          const { router } = await import('expo-router');
          router.replace('/' as any);
        } catch {
          // Router may be unavailable in unit tests.
        }
      }
    },
  },
): Promise<boolean> {
  const pulse = await deps.sendHeartbeat();
  const parsed = parseStartPulse(pulse);
  console.log('[TRACE]', {
    ts: new Date().toISOString(),
    event: 'practice-heartbeat',
    studentId,
    ok: pulse.ok,
    myStatus: pulse.myStatus ?? null,
    approvalStatus: pulse.approvalStatus ?? null,
    roomStatus: parsed?.roomStatus ?? pulse.roomStatus ?? pulse.status ?? null,
    startAt: parsed?.startAt ?? parsed?.startedAt ?? null,
    serverTime: parsed?.serverTime ?? null,
  });

  if (pulse.submissionConfirmed || pulse.myStatus === 'finished') {
    deps.onStop?.('submitted');
    return false;
  }

  if (
    pulse.transferred ||
    pulse.myStatus === 'transferred' ||
    pulse.isDeclined ||
    pulse.approvalStatus === 'declined' ||
    pulse.myStatus === 'declined' ||
    pulse.removed ||
    pulse.myStatus === 'terminated' ||
    pulse.status === 'terminated' ||
    pulse.roomStatus === 'terminated'
  ) {
    deps.onStop?.('removed');
    return false;
  }

  if (pulse.sessionNotFound || pulse.roomStatus === 'ended' || pulse.status === 'ended') {
    deps.onStop?.('ended');
    return false;
  }

  const approval = pulse.approvalStatus ?? 'approved';
  const startSignal = resolveStartSignal(parsed);
  const scheduledStart = startSignal?.startAt;
  if (
    pulse.ok &&
    parsed &&
    approval === 'approved' &&
    pulse.myStatus !== 'disconnected' &&
    startSignal
  ) {
    deps.setStartAt(startSignal.startAt, startSignal.serverTime);
    console.log('[TRACE]', {
      ts: new Date().toISOString(),
      event: 'practice-heartbeat-set-start',
      studentId,
      startAt: startSignal.startAt,
      serverTime: startSignal.serverTime ?? null,
    });
  } else {
    const reason = !pulse.ok
      ? 'pulse-not-ok'
      : !parsed
        ? 'pulse-unparsed'
        : approval !== 'approved'
          ? 'not-approved'
          : pulse.myStatus === 'disconnected'
            ? 'student-disconnected'
            : !startSignal
              ? 'missing-startAt'
              : 'unknown';
    console.log('[TRACE]', {
      ts: new Date().toISOString(),
      event: 'practice-heartbeat-skip',
      studentId,
      reason,
      ok: pulse.ok,
      approvalStatus: pulse.approvalStatus ?? null,
      myStatus: pulse.myStatus ?? null,
      startAt: scheduledStart ?? null,
      serverTime: parsed?.serverTime ?? null,
    });
  }

  return true;
}

/**
 * Keeps POST /heartbeat alive while the student is on /practice/* so the
 * proctor does not mark them disconnected after 20s in Try Examination.
 * Unmounts automatically when leaving /practice/* so it never overlaps lobby.tsx.
 */
export function usePracticeRoomHeartbeat(enabled = true): void {
  const scannedSessionId = useStudentStore((s) => s.scannedSessionId);
  const verifiedStudent = useStudentStore((s) => s.verifiedStudent);
  const examSessionId = useExamStore((s) => s.sessionId);
  const examSubmittedAt = useExamStore((s) => s.submittedAt);

  const alreadySubmitted = Boolean(
    scannedSessionId && examSessionId === scannedSessionId && examSubmittedAt,
  );

  useEffect(() => {
    if (!enabled || !scannedSessionId || alreadySubmitted) return;

    let cancelled = false;
    let inFlight = false;
    const studentId = String(verifiedStudent?.id ?? verifiedStudent?.studentId ?? scannedSessionId);

    const tick = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        const shouldContinue = await runPracticeHeartbeatTick(studentId);
        if (!shouldContinue) {
          cancelled = true;
        }
      } catch {
        // Transient LAN errors are retried on the next interval.
      } finally {
        inFlight = false;
      }
    };

    void tick();
    const id = setInterval(() => void tick(), STUDENT_MONITOR_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [enabled, scannedSessionId, verifiedStudent?.id, verifiedStudent?.studentId, alreadySubmitted]);
}
