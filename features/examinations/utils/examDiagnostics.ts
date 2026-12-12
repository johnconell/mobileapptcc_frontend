// TEMPORARY DEBUG-ONLY INSTRUMENTATION: set EXPO_PUBLIC_EXAM_DIAGNOSTICS=true
// for a diagnostic build, then remove this module and its call sites.
export const EXAM_DIAGNOSTICS_ENABLED =
  (typeof __DEV__ !== 'undefined' && __DEV__) ||
  process.env.EXPO_PUBLIC_EXAM_DIAGNOSTICS === 'true';

import { ErrorUtils, NativeModules, Platform } from 'react-native';

const RING_BUFFER_MAX = 200;
export type ExamDiagnosticEntry = { seq: number; ts: number; tag: string; data: unknown };
const ringBuffer: ExamDiagnosticEntry[] = [];
let bufferSeq = 0;
let lastPinningState: { pinned: boolean; cause: string } | null = null;
let focusedInputLabel: string | null = null;
let nativeLoggerUnavailableReported = false;

type NativeExamDiagnosticLogger = {
  logExamDiagnostic?: (message: string) => void;
};

export function setDiagnosticFocusedInput(label: string | null): void {
  if (!EXAM_DIAGNOSTICS_ENABLED) return;
  focusedInputLabel = label;
}

export function getDiagnosticFocusedInput(): string | null {
  return EXAM_DIAGNOSTICS_ENABLED ? focusedInputLabel : null;
}

function pushRing(tag: string, data: unknown): void {
  if (!EXAM_DIAGNOSTICS_ENABLED) return;
  bufferSeq += 1;
  const entry = { seq: bufferSeq, ts: Date.now(), tag, data };
  ringBuffer.push(entry);
  if (ringBuffer.length > RING_BUFFER_MAX) {
    ringBuffer.shift();
  }

  if (Platform.OS === 'android') {
    const nativeLogger = NativeModules.ExamKioskModule as NativeExamDiagnosticLogger | undefined;
    if (typeof nativeLogger?.logExamDiagnostic !== 'function') {
      if (!nativeLoggerUnavailableReported) {
        nativeLoggerUnavailableReported = true;
        console.error('[EXAMDIAG] Native logger unavailable; this build needs the diagnostic native module.');
      }
      return;
    }

    try {
      nativeLogger.logExamDiagnostic(JSON.stringify(entry));
    } catch (error) {
      console.error('[EXAMDIAG] Failed to mirror diagnostic entry to logcat:', error);
    }
  }
}

export function getDiagnosticsRingBuffer() {
  return [...ringBuffer];
}

export function dumpDiagnosticsRingBuffer(): ExamDiagnosticEntry[] {
  const entries = getDiagnosticsRingBuffer();
  console.info('[EXAM-DIAGNOSTICS-RING]', JSON.stringify(entries));
  return entries;
}

if (EXAM_DIAGNOSTICS_ENABLED) {
  Object.assign(globalThis, {
    __EXAM_DIAGNOSTICS__: {
      getLogBuffer: getDiagnosticsRingBuffer,
      dumpLogBuffer: dumpDiagnosticsRingBuffer,
    },
  });
}

export function logDiagnostic(tag: string, data: Record<string, unknown> = {}): void {
  if (!EXAM_DIAGNOSTICS_ENABLED) return;
  const payload = { ts: Date.now(), ...data };
  pushRing(tag, payload);
  console.info(`[${tag}]`, payload);
}

export function logUpdatesInfo(info: {
  updateId: string | null;
  channel: string | null;
  runtimeVersion: string | null;
  createdAt: string | null;
  buildTime: string | null;
  nativeBuildVersion: string | null;
  isEmbeddedLaunch: boolean;
}) {
  if (!EXAM_DIAGNOSTICS_ENABLED) return;
  pushRing('EXAM-BUILD-INFO', info);
  console.info('[EXAM-BUILD-INFO]', { ts: Date.now(), ...info });
}

export function logMountedQuestionCount(count: number, mode: 'scroll' | 'one_at_a_time') {
  if (!EXAM_DIAGNOSTICS_ENABLED) return;
  pushRing('EXAM-MOUNTED-COUNT', { count, mode });
  console.info('[EXAM-MOUNTED-COUNT]', { ts: Date.now(), count, mode });
}

type JumpEvent = {
  targetIndex: number;
  questionNumber: number;
  mode: 'scroll' | 'one_at_a_time';
  status: 'tap' | 'executed' | 'superseded' | 'dropped' | 'pending-layout';
  reason?: string;
};

let jumpCounter = 0;

export function logJump(event: Omit<JumpEvent, 'ts'>) {
  if (!EXAM_DIAGNOSTICS_ENABLED) return;
  jumpCounter += 1;
  const payload = { seq: jumpCounter, ts: Date.now(), ...event };
  pushRing('EXAM-JUMP', payload);
  console.info('[EXAM-JUMP]', payload);
}

export function logScrollError(info: {
  index: number;
  total: number;
  error?: string;
  targetOffset?: number;
}) {
  if (!EXAM_DIAGNOSTICS_ENABLED) return;
  const payload = { ts: Date.now(), ...info };
  pushRing('EXAM-SCROLL-ERROR', payload);
  console.warn('[EXAM-SCROLL-ERROR]', payload);
}

let lastSecurityOverlayState: { visible: boolean; reason: string } | null = null;
export function logSecurityOverlay(visible: boolean, reason: string) {
  if (!EXAM_DIAGNOSTICS_ENABLED) return;
  const now = Date.now();
  const prev = lastSecurityOverlayState;
  if (prev && prev.visible === visible && prev.reason === reason) return;
  lastSecurityOverlayState = { visible, reason };
  const payload = { ts: now, visible, reason, previous: prev };
  pushRing('EXAM-SECURITY-OVERLAY', payload);
  console.info('[EXAM-SECURITY-OVERLAY]', payload);
}

export function logHeartbeat(send: number, ack: number | null, ok: boolean, error?: string) {
  if (!EXAM_DIAGNOSTICS_ENABLED) return;
  const payload = { ts: send, send, ack, ok, error };
  pushRing('EXAM-HEARTBEAT', payload);
  console.info('[EXAM-HEARTBEAT]', payload);
}

let lastAppState: string | null = null;
export function logAppState(state: string) {
  if (!EXAM_DIAGNOSTICS_ENABLED) return;
  if (lastAppState === state) return;
  lastAppState = state;
  const payload = { ts: Date.now(), state };
  pushRing('EXAM-APPSTATE', payload);
  console.info('[EXAM-APPSTATE]', payload);
}

export function logPinningState(pinned: boolean, cause: string, initial = false): void {
  if (!EXAM_DIAGNOSTICS_ENABLED) return;
  const previous = lastPinningState;
  if (previous?.pinned === pinned && previous.cause === cause) return;
  lastPinningState = { pinned, cause };
  logDiagnostic('EXAM-PINNING', { pinned, cause, initial, previous });
}

let maxJsThreadDelay = 0;
let lastIntervalTick = 0;
export function startJsThreadDelayMonitor(intervalMs = 100) {
  if (!EXAM_DIAGNOSTICS_ENABLED) return () => {};
  lastIntervalTick = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    const drift = now - lastIntervalTick - intervalMs;
    lastIntervalTick = now;
    if (drift > 300) {
      maxJsThreadDelay = Math.max(maxJsThreadDelay, drift);
      const payload = { driftMs: drift, maxDelayMs: maxJsThreadDelay, at: now };
      pushRing('EXAM-JS-THREAD-DELAY', payload);
      console.warn('[EXAM-JS-THREAD-DELAY]', payload);
    }
  }, intervalMs);
  return () => clearInterval(timer);
}

export function getMaxJsThreadDelay() {
  return maxJsThreadDelay;
}

type UnhandledRejectionEventLike = { reason?: unknown };
type GlobalWithUnhandledRejection = typeof globalThis & {
  onunhandledrejection?: (event: UnhandledRejectionEventLike) => void;
};

let restoreErrorHandlers: (() => void) | null = null;

export function installGlobalErrorHandlers(): () => void {
  if (!EXAM_DIAGNOSTICS_ENABLED) return () => {};
  if (restoreErrorHandlers) return () => {};

  const previousHandler = ErrorUtils.getGlobalHandler();
  const globalHandler = (error: Error, isFatal: boolean | undefined) => {
    const payload = {
      error: error?.message ?? String(error),
      stack: error?.stack,
      isFatal,
      at: Date.now(),
    };
    pushRing('EXAM-GLOBAL-ERROR', payload);
    console.error('[EXAM-GLOBAL-ERROR]', payload);
    previousHandler?.(error, isFatal);
  };
  ErrorUtils.setGlobalHandler(globalHandler);

  // Capture unhandled promise rejections that would otherwise escape silently.
  const globalWithUnhandledRejection = globalThis as GlobalWithUnhandledRejection;
  const originalUnhandledRejection =
    globalWithUnhandledRejection.onunhandledrejection;
  const rejectionHandler = (event: UnhandledRejectionEventLike) => {
    const reason = event?.reason;
    const payload = {
      reason: reason instanceof Error ? reason.message : String(reason),
      stack: reason instanceof Error ? reason.stack : undefined,
      at: Date.now(),
    };
    pushRing('EXAM-UNHANDLED-REJECTION', payload);
    console.error('[EXAM-UNHANDLED-REJECTION]', payload);
    originalUnhandledRejection?.(event);
  };
  globalWithUnhandledRejection.onunhandledrejection = rejectionHandler;

  let active = true;
  const cleanup = () => {
    if (!active) return;
    active = false;
    if (ErrorUtils.getGlobalHandler() === globalHandler) {
      ErrorUtils.setGlobalHandler(previousHandler);
    }
    if (globalWithUnhandledRejection.onunhandledrejection === rejectionHandler) {
      globalWithUnhandledRejection.onunhandledrejection = originalUnhandledRejection;
    }
    restoreErrorHandlers = null;
  };
  restoreErrorHandlers = cleanup;
  return cleanup;
}
