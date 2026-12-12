import { create } from 'zustand';
import { recordStudentExamStartStage } from '@/features/examinations/services/studentExamStartTiming';

type ExamStartCountdownState = {
  startAt: string | null;
  clockOffsetMs: number;
  clockOffsetReady: boolean;
  startSequenceActive: boolean;
  handoffPending: boolean;
  setStartAt: (startAt: string | null, serverTime?: string) => void;
  markHandoffPending: () => void;
  completeExamHandoff: () => void;
  clear: () => void;
};

export const useExamStartCountdownStore = create<ExamStartCountdownState>((set) => ({
  startAt: null,
  clockOffsetMs: 0,
  clockOffsetReady: false,
  startSequenceActive: false,
  handoffPending: false,
  setStartAt: (startAt, serverTime) => set((state) => {
    if (!startAt) {
      return {
        startAt: null,
        clockOffsetMs: 0,
        clockOffsetReady: false,
        startSequenceActive: false,
        handoffPending: false,
      };
    }
    const sampledServerTime = serverTime ? Date.parse(serverTime) : Number.NaN;
    const hasSample = Number.isFinite(sampledServerTime);
    if (state.startAt) {
      if (state.startAt !== startAt || state.clockOffsetReady || !hasSample) return state;
      return {
        ...state,
        clockOffsetMs: sampledServerTime - Date.now(),
        clockOffsetReady: true,
        startSequenceActive: true,
      };
    }
    recordStudentExamStartStage(startAt, 'signalReceivedAtMs');
    console.log('[TRACE]', {
      ts: new Date().toISOString(),
      event: 'start-signal-received',
      startAt,
      serverTime: hasSample ? serverTime : null,
      clockOffsetMs: hasSample ? sampledServerTime - Date.now() : null,
    });
    return {
      startAt,
      clockOffsetMs: hasSample ? sampledServerTime - Date.now() : 0,
      clockOffsetReady: hasSample,
      startSequenceActive: true,
    };
  }),
  markHandoffPending: () => set({ startSequenceActive: true, handoffPending: true }),
  completeExamHandoff: () =>
    set({
      startAt: null,
      clockOffsetMs: 0,
      clockOffsetReady: false,
      startSequenceActive: false,
      handoffPending: false,
    }),
  clear: () =>
    set({
      startAt: null,
      clockOffsetMs: 0,
      clockOffsetReady: false,
      startSequenceActive: false,
      handoffPending: false,
    }),
}));
