export const VIOLATION_SUBMIT_RETRY_DELAY_MS = 2000;

type RetryTimer = ReturnType<typeof setTimeout> | number;

/** Keeps a max-violation submission attempt alive until local finalization succeeds. */
export function createViolationLimitSubmitRetry(options?: {
  schedule?: (callback: () => void, delayMs: number) => RetryTimer;
  cancel?: (timer: RetryTimer) => void;
  onRetry?: (error: unknown) => void;
}) {
  const schedule = options?.schedule ?? setTimeout;
  const cancel = options?.cancel ?? clearTimeout;
  let active = false;
  let inFlight = false;
  let timer: RetryTimer | null = null;
  let operation: (() => Promise<void>) | null = null;

  const run = async () => {
    if (!active || inFlight || !operation) return;
    inFlight = true;
    try {
      await operation();
      active = false;
      operation = null;
    } catch (error) {
      options?.onRetry?.(error);
      inFlight = false;
      timer = schedule(() => {
        timer = null;
        void run();
      }, VIOLATION_SUBMIT_RETRY_DELAY_MS);
      return;
    }
    inFlight = false;
  };

  return {
    start(nextOperation: () => Promise<void>): void {
      if (active) return;
      active = true;
      operation = nextOperation;
      void run();
    },
    cancel(): void {
      active = false;
      inFlight = false;
      operation = null;
      if (timer) cancel(timer);
      timer = null;
    },
    isActive(): boolean {
      return active;
    },
    isInFlight(): boolean {
      return inFlight;
    },
  };
}
