import { create } from 'zustand';

type ExamStartCountdownState = {
  startAt: string | null;
  clockOffsetMs: number;
  clockOffsetReady: boolean;
  setStartAt: (startAt: string | null, serverTime?: string) => void;
  clear: () => void;
};

export const useExamStartCountdownStore = create<ExamStartCountdownState>((set) => ({
  startAt: null,
  clockOffsetMs: 0,
  clockOffsetReady: false,
  setStartAt: (startAt, serverTime) => set((state) => {
    if (!startAt) return { startAt: null, clockOffsetMs: 0, clockOffsetReady: false };
    const sampledServerTime = serverTime ? Date.parse(serverTime) : Number.NaN;
    const hasSample = Number.isFinite(sampledServerTime);
    const isNewSignal = startAt !== state.startAt;
    return {
      startAt,
      clockOffsetMs: hasSample ? sampledServerTime - Date.now() : isNewSignal ? 0 : state.clockOffsetMs,
      clockOffsetReady: hasSample || (!isNewSignal && state.clockOffsetReady),
    };
  }),
  clear: () => set({ startAt: null, clockOffsetMs: 0, clockOffsetReady: false }),
}));
