import * as Crypto from 'expo-crypto';
import * as Network from 'expo-network';
import { bytesToHex } from '@noble/ciphers/utils.js';

import {
  buildExamQuestions,
  buildStudentExamPaper,
  grade,
  OfflineExamRepository,
  resolvePackQuestionBankId,
  toOriginalAnswerLetter,
  type ChoiceDisplayMap,
} from '@/features/synchronization/services/offlineExamRepository';
import { OfflineStore, computePackHash, computePackHashAsync, type OfflinePack } from '@/features/synchronization/services/offlineStore';
import {
  createPeerIdentity,
  createPeerServerHandshake,
  decryptPeerPayload,
  encryptPeerPayload,
  type PeerCiphertext,
} from '@/features/examinations/services/peerTransportCrypto';
import { resolveWifiLanIp } from '@/features/monitoring/services/wifiLanIp';
import { peerListenerRecoveryAction } from '@/features/examinations/services/peerListenerRecovery';
import {
  clampViolationLimit,
  resolveRoomViolationLimit,
} from '@/shared/utils/violationLimit';
import { ExamSecurityService } from '@/features/examinations/services/ExamSecurityService';
import { normalizePasskey } from '@/features/examinations/services/passkeyFormat';
import { attendanceAtSnapshot, closeAttendanceAtStart, recordAdmissionAttendance } from '@/features/examinations/services/attendance';
import {
  normalizeAnswerCheckpoint,
  shouldApplyAnswerCheckpoint,
} from '@/features/examinations/services/answerCheckpoint';
import {
  formatScheduleOpeningTime,
  getProctorScheduleAvailability,
} from '@/features/schedules/utils/proctorScheduleWindow';
import {
  countOfflineAssignedStudents,
  validateOfflineHostRoom,
  validateOfflineProctorRoom,
} from '@/features/examinations/services/offlineRoomAssignment';
import { EXAM_START_COUNTDOWN_SECONDS } from '@/features/examinations/services/examStartCoordinator';
import type {
  ExamTerminationReason,
  LobbySnapshot,
  LobbyStudent,
  LobbyStudentStatus,
  Question,
} from '@/shared/types';
import {
  resolveHeartbeatMonitoringStatus,
  STUDENT_HEARTBEAT_TIMEOUT_MS,
} from '@/features/monitoring/services/studentHeartbeatStatus';

export const PEER_PORT = 9777;
export const PEER_PATH_PREFIX = '/p2p';
export const MAX_ROOM_CAPACITY = 30;
const COUNTED_VIOLATION_TYPES = new Set(['UNPINNED']);
const ALLOWED_SECURITY_INCIDENT_TYPES = new Set([
  'UNPINNED',
  'EXIT_EXAMINATION',
  'APP_BACKGROUND',
  'SCREEN_OFF',
  'SCREEN_ON',
  'SCREENSHOT_ATTEMPT',
  'SCREEN_RECORDING_ATTEMPT',
  'APP_SWITCH',
  'WIFI_DISCONNECT',
  'MULTI_WINDOW',
  'ANOMALY',
]);
/** A missed heartbeat is reflected in the proctor roster without changing
 * the persisted attempt or deleting the student's seat. */
export const PEER_HEARTBEAT_TIMEOUT_MS = STUDENT_HEARTBEAT_TIMEOUT_MS;
export const LATE_ADMISSION_MESSAGE = 'Examination Already Started — Late admission is not allowed.';

/** Canonical form used by QR, typed-code, LAN discovery, and room validation. */
export function normalizeExaminationCode(raw: unknown): string {
  return String(raw ?? '').trim().replace(/\s+/g, '').toUpperCase();
}

function resolveRoomStudentLimit(pack: OfflinePack | null | undefined): number {
  const n = Number(pack?.examination_settings?.room_student_limit);
  if (Number.isInteger(n) && n >= 1 && n <= MAX_ROOM_CAPACITY) return n;
  return MAX_ROOM_CAPACITY;
}

/** Prevents two devices racing the same passkey into one seat on first join. */
const joinLocks = new Set<number>();

/**
 * expo-http-server is a native module: absent in Expo Go and on web. Loading it
 * lazily keeps those environments running (without peer hosting) instead of
 * crashing at import time.
 */
type HttpServerModule = typeof import('expo-http-server');

let httpServer: HttpServerModule | null | undefined;

function loadHttpServer(): HttpServerModule | null {
  if (httpServer !== undefined) return httpServer;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    httpServer = require('expo-http-server') as HttpServerModule;
  } catch {
    httpServer = null;
  }
  return httpServer;
}

export function isPeerHostingSupported(): boolean {
  return loadHttpServer() !== null;
}

type PeerStudentState = {
  token: string;
  deviceId?: string;
  registrationId: number;
  applicantId: number;
  applicantCode: string;
  fullName: string;
  email: string;
  programCode: string;
  programName: string;
  avatarInitials: string;
  status: LobbyStudentStatus;
  joinedAt: string;
  startedAt: string | null;
  lastActivityAt: string;
  violationCount: number;
  terminationReason: ExamTerminationReason | null;
  answers: Record<string, string | null>;
  flags?: Record<string, boolean>;
  currentIndex?: number;
  navMode?: 'scroll' | 'one_at_a_time';
  deadline?: string | null;
  /** Monotonic device checkpoint revision; rejects delayed stale LAN writes. */
  answerRevision?: number;
  answersUpdatedAt?: string | null;
  /** Question ids in this student's shuffled order, so a reload keeps it. */
  order: string[];
  /** display letter → original pack letter, per question id */
  choiceMaps?: Record<string, ChoiceDisplayMap>;
  submittedAt: string | null;
  submissionConfirmed?: boolean;
  score: number | null;
  reconnectCode: string | null;
  reconnectCodeExpiresAt: string | null;
  /** Proctor-issued device-transfer grant (6-digit PIN for second-phone join). */
  transferGrant?: {
    pin: string;
    expiresAt: string;
    used: boolean;
    failedAttempts: number;
    extended?: boolean;
  } | null;
  isReady: boolean;
  packageHash: string | null;
  downloadPercent: number;
  hashVerified: boolean;
  moduleReady: boolean;
  startPhase: 'waiting' | 'received' | 'entered';
  examSet?: string;
  /** Exact server assignment; absent only for legacy registrations without a set. */
  assignedExamSet?: string;
  approvalStatus?: 'pending' | 'approved' | 'declined';
  approvalRequestedAt?: string | null;
  approvedAt?: string | null;
  declinedAt?: string | null;
  attendanceStatus?: 'not_arrived' | 'present' | 'absent';
  /** Forces the very first /answers submission after a transfer to immediately forcePersist. */
  pendingTransferPersist?: boolean;
};

type PeerViolation = {
  id: number;
  clientEventId: string;
  registration_id: number;
  studentName: string;
  studentId: string;
  type: string;
  kind?: 'violation' | 'audit';
  message?: string | null;
  attemptRef?: string | null;
  deviceId?: string | null;
  violationCount: number;
  occurredAt: string;
};

type PeerSessionState = {
  scheduleId: number;
  roomId: number | null;
  examCode: string;
  status: 'lobby_open' | 'in_progress' | 'ended';
  openedAt: string;
  startedAt: string | null;
  startAt?: string | null;
  endedAt: string | null;
  endsAt?: string | null;
  emergencySuspendedAt?: string | null;
  emergencyReason?: string | null;
  durationMinutes: number;
  /** Auto-warn / auto-submit threshold from admin examination settings (pack). */
  violationLimit: number;
  students: Record<number, PeerStudentState>; // Keyed by registrationId (unique)
  tokenMap: Record<string, number>; // Maps token -> registrationId for fast lookup
  removedStudents?: Record<string, { registrationId: number; reason: string; removedAt: string }>;
  transferredTokens?: Record<string, { registrationId: number; transferredAt: string }>;
  violations: PeerViolation[];
  violationSeq: number;
  peerIdentityPrivateKey?: string;
  peerIdentityPublicKey?: string;
  wifiSsid?: string | null;
  /** Optional BSSID/interface hint; never used as an admission credential. */
  wifiBssid?: string | null;
  startSeq: number;
};

type JsonResponse = {
  status?: number;     // Standard
  statusCode?: number; // Legacy compatibility
  headers?: Record<string, string>;
  contentType?: string;
  body?: string;
};

let session: PeerSessionState | null = null;
let proctorAppForeground = true;
let routesRegistered = false;
let running = false;
export type PeerListenerState = 'live' | 'reconnecting' | 'unavailable' | 'stopped';
let listenerState: PeerListenerState = 'stopped';
let hostIp: string | null = null;
/** Identifies the active LAN interface so same-IP Wi-Fi swaps still rebind. */
let hostNetworkKey: string | null = null;
let listeners: Array<() => void> = [];
let examWatchdog: ReturnType<typeof setInterval> | null = null;
let endingExam = false;
let hostIpRefresh: Promise<string | null> | null = null;
let peerRestoreInFlight: Promise<boolean> | null = null;
let persistQueue: Promise<void> = Promise.resolve();
let coalescedPersistTimer: ReturnType<typeof setTimeout> | null = null;
let coalescedPersistStartedAt = 0;
const activePeerSessions = new Map<string, { key: Uint8Array; sequence: number }>();

// Performance optimizations & Bulletproof Caching
let _cachedSnapshot: LobbySnapshot | null = null;
let _snapshotDirty = true; // Flag to rebuild only when necessary
let _packCache: OfflinePack | null = null;
let _resolvedCache: any = null;
let _resolvedAt = 0;
let _builtQuestionsCache: Question[] | null = null;
let _builtQuestionsHash: string | null = null;

async function randomHex(byteLength: number): Promise<string> {
  return bytesToHex(await Crypto.getRandomBytesAsync(byteLength));
}

async function getOrBuildQuestions(pack: OfflinePack): Promise<{ questions: Question[]; hash: string }> {
  if (!_builtQuestionsCache || !_builtQuestionsHash) {
    _builtQuestionsCache = buildExamQuestions(pack);
    const sorted = [..._builtQuestionsCache].sort((a, b) => String(a.id).localeCompare(String(b.id)));
    const sanitized = sorted.map((q) => ({
      id: q.id,
      question: (q.question || '').trim(),
      choices: q.choices,
      category: q.category || '',
    }));
    _builtQuestionsHash = await Crypto.digestStringAsync(
      Crypto.CryptoDigestAlgorithm.SHA256,
      JSON.stringify(sanitized),
    );
  }
  return { questions: _builtQuestionsCache, hash: _builtQuestionsHash };
}

function invalidateSnapshot() {
  _snapshotDirty = true;
  _cachedSnapshot = null;
}

function ok(data: unknown, message?: string): JsonResponse {
  return {
    status: 200,
    statusCode: 200,
    contentType: 'application/json',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ success: true, message, data }),
  };
}

function fail(status: number, message: string, extra?: Record<string, unknown>): JsonResponse {
  console.warn(`[SERVER REJECT] Status ${status}: ${message}`);
  return {
    status,
    statusCode: status,
    contentType: 'application/json',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ success: false, message, ...extra }),
  };
}

/** Rate-limit wrong transfer-PIN attempts per deviceId and room-wide. */
const transferPinAttempts = new Map<string, { count: number; windowStart: number }>();
const TRANSFER_PIN_MAX_ATTEMPTS = 5;
const TRANSFER_PIN_WINDOW_MS = 10 * 60_000; // 10 minutes

let roomTransferPinAttempts = { count: 0, windowStart: 0 };
const ROOM_TRANSFER_PIN_MAX_ATTEMPTS = 30;

function checkTransferPinRateLimit(deviceKey: string): JsonResponse | null {
  const now = Date.now();
  // 1. Room-wide limit check (max 30 wrong attempts per 10 minutes)
  if (now - roomTransferPinAttempts.windowStart > TRANSFER_PIN_WINDOW_MS) {
    roomTransferPinAttempts = { count: 0, windowStart: 0 };
  } else if (roomTransferPinAttempts.count >= ROOM_TRANSFER_PIN_MAX_ATTEMPTS) {
    return fail(429, 'Too many incorrect transfer PIN attempts in this room. Locked out for 10 minutes.', { error_code: 'PIN_LOCKOUT' });
  }

  // 2. Per-device limit check (max 5 wrong attempts per deviceKey per 10 minutes)
  const bucket = transferPinAttempts.get(deviceKey);
  if (bucket) {
    if (now - bucket.windowStart > TRANSFER_PIN_WINDOW_MS) {
      transferPinAttempts.delete(deviceKey);
    } else if (bucket.count >= TRANSFER_PIN_MAX_ATTEMPTS) {
      return fail(429, 'Too many incorrect transfer PIN attempts. Locked out for 10 minutes.', { error_code: 'PIN_LOCKOUT' });
    }
  }
  return null;
}

function recordTransferPinFailure(deviceKey: string): JsonResponse | null {
  const now = Date.now();
  // 1. Record room-wide failure
  if (now - roomTransferPinAttempts.windowStart > TRANSFER_PIN_WINDOW_MS) {
    roomTransferPinAttempts = { count: 1, windowStart: now };
  } else {
    if (roomTransferPinAttempts.count === 0) roomTransferPinAttempts.windowStart = now;
    roomTransferPinAttempts.count++;
  }

  // 2. Record per-device failure
  const bucket = transferPinAttempts.get(deviceKey);
  if (bucket && now - bucket.windowStart <= TRANSFER_PIN_WINDOW_MS) {
    bucket.count++;
  } else {
    transferPinAttempts.set(deviceKey, { count: 1, windowStart: now });
  }

  const isRoomLockout = roomTransferPinAttempts.count >= ROOM_TRANSFER_PIN_MAX_ATTEMPTS;
  const currentCount = transferPinAttempts.get(deviceKey)?.count ?? 1;
  const isDeviceLockout = currentCount >= TRANSFER_PIN_MAX_ATTEMPTS;
  const isLockout = isRoomLockout || isDeviceLockout;

  if (session) {
    session.violations.push({
      id: ++session.violationSeq,
      clientEventId: `pin-${isLockout ? 'lockout' : 'fail'}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      registration_id: 0,
      studentName: 'Unknown',
      studentId: 'Unknown',
      type: isLockout ? 'transfer_pin_lockout' : 'transfer_pin_failed',
      kind: 'audit',
      message: isLockout
        ? `Transfer PIN locked out for device ${deviceKey === 'no-device' ? 'unknown' : '***' + deviceKey.slice(-4)}.`
        : `Failed transfer PIN attempt from device ${deviceKey === 'no-device' ? 'unknown' : '***' + deviceKey.slice(-4)}.`,
      attemptRef: null,
      deviceId: deviceKey !== 'no-device' ? deviceKey : null,
      violationCount: 0,
      occurredAt: new Date().toISOString(),
    });

    // Cap transfer_pin_failed entries in session.violations to the last 50
    const failedEvents = session.violations.filter((v) => v.type === 'transfer_pin_failed');
    if (failedEvents.length > 50) {
      const toRemove = failedEvents.slice(0, failedEvents.length - 50);
      const removeIds = new Set(toRemove.map((v) => v.id));
      session.violations = session.violations.filter((v) => !removeIds.has(v.id));
    }
    invalidateSnapshot();
  }

  if (isRoomLockout) {
    return fail(429, 'Too many incorrect transfer PIN attempts in this room. Locked out for 10 minutes.', { error_code: 'PIN_LOCKOUT' });
  }
  if (isDeviceLockout) {
    return fail(429, 'Too many incorrect transfer PIN attempts. Locked out for 10 minutes.', { error_code: 'PIN_LOCKOUT' });
  }
  return null;
}

function clearTransferPinDeviceLimit(deviceKey: string): void {
  transferPinAttempts.delete(deviceKey);
}

function isTransferPinLocked(): boolean {
  const now = Date.now();
  if (roomTransferPinAttempts.count >= ROOM_TRANSFER_PIN_MAX_ATTEMPTS && (now - roomTransferPinAttempts.windowStart <= TRANSFER_PIN_WINDOW_MS)) {
    return true;
  }
  for (const bucket of transferPinAttempts.values()) {
    if (bucket.count >= TRANSFER_PIN_MAX_ATTEMPTS && (now - bucket.windowStart <= TRANSFER_PIN_WINDOW_MS)) {
      return true;
    }
  }
  return false;
}

function clearTransferPinLockout(): void {
  transferPinAttempts.clear();
  roomTransferPinAttempts = { count: 0, windowStart: 0 };
  if (session) {
    session.violations.push({
      id: ++session.violationSeq,
      clientEventId: `pin-unlock-${Date.now().toString(36)}`,
      registration_id: 0,
      studentName: 'Proctor',
      studentId: 'Proctor',
      type: 'transfer_pin_lockout_cleared',
      kind: 'audit',
      message: 'Proctor cleared transfer PIN lockout.',
      attemptRef: null,
      deviceId: null,
      violationCount: 0,
      occurredAt: new Date().toISOString(),
    });
  }
}

function peerAuthority(state: PeerSessionState) {
  return {
    scheduleId: state.scheduleId,
    roomId: state.roomId,
    source: 'peer_session' as const,
  };
}

async function enforceStudentRoom(
  state: PeerSessionState,
  student: PeerStudentState,
): Promise<JsonResponse | null> {
  const decision = await OfflineExamRepository.validateRegistrationRoom(
    student.registrationId,
    peerAuthority(state),
  );
  if (decision.ok) return null;
  return fail(decision.recoveryRequired ? 409 : 403, decision.message);
}

function passkeyAdmissionFailure(
  validated: Awaited<ReturnType<typeof OfflineExamRepository.validatePasskey>>,
): JsonResponse | null {
  if (!validated) return fail(404, 'Invalid examination key for this examination.');
  if (validated.classification === 'already_completed') return null;
  if (validated.classification !== 'valid' || !validated.student) {
    const recovery = /missing or outdated|not present in the proctor phone/i.test(
      validated.message ?? '',
    );
    return fail(recovery ? 409 : 403, validated.message || 'This examination key cannot be admitted to the room currently open.');
  }
  return null;
}

function declinedRetryBlockedMessage(student: PeerStudentState): string {
  if (!student.deviceId) {
    return 'This declined request cannot be retried because its original device could not be verified. Please contact the proctor.';
  }
  if (student.status !== 'declined' || student.submittedAt || student.submissionConfirmed || student.terminationReason || student.transferGrant?.used) {
    return 'This examination attempt is no longer eligible for retry. Please contact the proctor.';
  }
  return 'This declined request can only be retried from the original device.';
}

function parseBody(raw: string): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Robust parameter extractor. expo-http-server doesn't always parse query strings
 * from the URL automatically, so we do it manually as a fallback.
 */
function parseParams(request: any): Record<string, string> {
  const out: Record<string, string> = {};

  // 1. Try manual URL query string parsing (most reliable for GET requests)
  if (request.url && request.url.includes('?')) {
    try {
      const queryString = request.url.split('?')[1];
      const pairs = queryString.split('&');
      for (const pair of pairs) {
        const [key, value] = pair.split('=');
        if (key) out[decodeURIComponent(key)] = decodeURIComponent(value || '');
      }
    } catch (e) {
      console.error('[SERVER] Query parse error:', e);
    }
  }

  // 2. Merge in provided JSON params/query if available from the bridge
  const raw = request.paramsJson || request.queryJson;
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        for (const [key, value] of Object.entries(parsed)) {
          out[key] = String(value ?? '');
        }
      }
    } catch { /* ignore */ }
  }

  // 3. Fallback to direct object properties
  const obj = request.params || request.query || {};
  for (const [key, value] of Object.entries(obj)) {
    out[key] = String(value ?? '');
  }

  return out;
}

function notify() {
  listeners.forEach((fn) => {
    try {
      fn();
    } catch {
      // A failing subscriber must not stop the exam.
    }
  });
}

const HEARTBEAT_NOTIFY_THROTTLE_MS = 1200;
let lastHeartbeatNotifyAt = 0;
let heartbeatNotifyTimer: ReturnType<typeof setTimeout> | null = null;

function notifyHeartbeatThrottled() {
  const now = Date.now();
  const elapsed = now - lastHeartbeatNotifyAt;
  if (elapsed >= HEARTBEAT_NOTIFY_THROTTLE_MS) {
    if (heartbeatNotifyTimer) {
      clearTimeout(heartbeatNotifyTimer);
      heartbeatNotifyTimer = null;
    }
    lastHeartbeatNotifyAt = now;
    notify();
    return;
  }
  if (!heartbeatNotifyTimer) {
    heartbeatNotifyTimer = setTimeout(() => {
      heartbeatNotifyTimer = null;
      lastHeartbeatNotifyAt = Date.now();
      notify();
    }, HEARTBEAT_NOTIFY_THROTTLE_MS - elapsed);
  }
}

function clearHeartbeatNotifyTimer() {
  if (heartbeatNotifyTimer) {
    clearTimeout(heartbeatNotifyTimer);
    heartbeatNotifyTimer = null;
  }
  lastHeartbeatNotifyAt = 0;
}

function updatePeerListenerStatus(event: { status: string; message?: string }): void {
  const next: PeerListenerState =
    event.status === 'STARTED' || event.status === 'RESUMED'
      ? 'live'
      : event.status === 'PAUSED'
        ? 'reconnecting'
        : 'stopped';
  const nextRunning = next === 'live';
  if (listenerState === next && running === nextRunning) return;

  listenerState = next;
  running = nextRunning;
  if (event.status === 'ERROR') {
    console.error('[PEER SERVER] Native listener failed:', event.message || 'Unknown listener error.');
  } else if (__DEV__) {
    console.info('[PEER SERVER] Native listener state:', {
      state: listenerState,
      message: event.message,
      host: hostIp,
      port: PEER_PORT,
    });
  }
  notify();
}

function bindPeerListener(mod: HttpServerModule): void {
  listenerState = 'reconnecting';
  running = false;
  routesRegistered = false;
  notify();
  mod.setup(PEER_PORT, updatePeerListenerStatus);
  registerRoutes(mod);
  mod.start();
}

function waitForPeerListenerLive(timeoutMs = 1500): Promise<boolean> {
  if (running && listenerState === 'live') return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      resolve(value);
    };
    const unsubscribe = (() => {
      const listener = () => {
        if (running && listenerState === 'live') finish(true);
      };
      listeners.push(listener);
      return () => {
        listeners = listeners.filter((entry) => entry !== listener);
      };
    })();
    const timer = setTimeout(() => finish(running && listenerState === 'live'), timeoutMs);
  });
}

async function ensurePeerListenerBound(
  mod: HttpServerModule,
  options: { timeoutMs?: number; forceRebind?: boolean } = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? 2000;
  const forceRebind = Boolean(options.forceRebind);
  if (!forceRebind && running && listenerState === 'live') return true;
  if (!forceRebind && listenerState === 'reconnecting') {
    const becameLive = await waitForPeerListenerLive(1500);
    if (becameLive) return true;
  }
  const shouldStopFirst = forceRebind || listenerState !== 'stopped';
  if (shouldStopFirst) {
    try {
      mod.stop();
    } catch {
      // Listener may already be stopped or closed.
    }
    // Give Android's ExpoHttpServerModule a brief tick to close the old socket
    // and deliver its async STOPPED event before binding the new listener.
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  bindPeerListener(mod);
  return waitForPeerListenerLive(timeoutMs);
}

function persist(): Promise<void> {
  // Network rebinding, heartbeats, and answer checkpoints can arrive at the
  // same time. Serialize encrypted writes so a network metadata write cannot
  // finish after a newer checkpoint and overwrite it with an older snapshot.
  const capturedSession = session;
  const save = async () => {
    if (capturedSession && session === capturedSession) {
      await OfflineStore.savePeerSession(capturedSession);
    }
  };
  const next = persistQueue.then(save, save);
  persistQueue = next;
  return next;
}

function scheduleCoalescedPersist(): void {
  if (!session) return;
  const now = Date.now();
  if (!coalescedPersistStartedAt) coalescedPersistStartedAt = now;
  if (coalescedPersistTimer) clearTimeout(coalescedPersistTimer);
  const delay = Math.max(0, Math.min(700, 2000 - (now - coalescedPersistStartedAt)));
  coalescedPersistTimer = setTimeout(() => {
    coalescedPersistTimer = null;
    coalescedPersistStartedAt = 0;
    void persist().catch((error) => console.warn('[PEER] Coalesced checkpoint persistence failed:', error));
  }, delay);
}

function forcePersist(): Promise<void> {
  if (coalescedPersistTimer) clearTimeout(coalescedPersistTimer);
  coalescedPersistTimer = null;
  coalescedPersistStartedAt = 0;
  return persist();
}

function makeToken(registrationId: number): string {
  return `peer-${registrationId}-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
}

function studentByToken(token: string): PeerStudentState | null {
  if (!session || !token) return null;
  const regId = session.tokenMap?.[token];
  if (regId != null) {
    return session.students[regId] ?? null;
  }
  // Fallback for legacy sessions without tokenMap
  return Object.values(session.students).find(s => s.token === token) ?? null;
}

function toLobbyStudent(state: PeerStudentState): LobbyStudent {
  let status = state.status;

  if (state.approvalStatus === 'declined' || status === 'declined') {
    status = 'declined';
  } else {
    status = resolveHeartbeatMonitoringStatus(status, state.lastActivityAt);
  }

  const approvalStatus = state.approvalStatus ??
    (state.startedAt || Object.keys(state.answers ?? {}).length > 0 ? 'approved' : 'pending');
  return {
    id: String(state.registrationId),
    studentId: state.applicantCode,
    fullName: state.fullName,
    email: state.email,
    programCode: state.programCode,
    programName: state.programName,
    avatarInitials: state.avatarInitials,
    status,
    joinedAt: state.joinedAt,
    startedAt: state.startedAt,
    lastActivityAt: state.lastActivityAt,
    violationCount: state.violationCount,
    terminationReason: state.terminationReason,
    reconnectCode: state.reconnectCode,
    reconnectCodeExpiresAt: state.reconnectCodeExpiresAt,
    applicantCode: state.applicantCode,
    submittedAt: state.submittedAt,
    score: state.score,
    isReady: Boolean(state.isReady),
    downloadPercent: Number(state.downloadPercent ?? (state.isReady ? 100 : 0)),
    hashVerified: Boolean(state.hashVerified ?? state.isReady),
    moduleReady: Boolean(state.moduleReady ?? state.isReady),
    startPhase: state.startPhase ?? (state.status === 'taking_exam' ? 'entered' : 'waiting'),
    examSet: state.examSet ?? 'Set 1',
    approvalStatus,
    approvalRequestedAt: state.approvalRequestedAt ?? state.joinedAt,
    approvedAt: state.approvedAt ?? null,
    declinedAt: state.declinedAt ?? null,
    attendanceStatus: state.attendanceStatus ?? (approvalStatus === 'approved' ? 'present' : 'not_arrived'),
    deviceTransferred: Boolean(state.transferGrant?.used),
    isAssigned: true,
    isConnected: status !== 'disconnected',
  };
}

type AssignedRosterEntry = {
  registrationId: number;
  applicantId: number;
  applicantCode: string;
  fullName: string;
  email: string;
  programCode: string;
  programName: string;
  avatarInitials: string;
  examSet: string;
  attendanceStatus?: string | null;
};

/**
 * The proctor roster is authoritative from the downloaded pack, not from the
 * set of phones that have already connected. This lets the lobby show every
 * assigned seat and keeps attendance independent from LAN presence.
 */
async function assignedRosterForSession(state: PeerSessionState): Promise<AssignedRosterEntry[]> {
  const pack = await OfflineStore.getPack();
  if (!pack) return [];
  const schedule = pack.schedules.find((candidate) => Number(candidate.id) === Number(state.scheduleId));
  if (!schedule) return [];

  const managed = schedule.rooms_managed !== false;
  return pack.registrations
    .filter((registration) =>
      Number(registration.examination_schedule_id) === Number(state.scheduleId) &&
      (!managed || Number(registration.assigned_room_id) === Number(state.roomId)),
    )
    .map((registration) => {
      const applicant = pack.applicants.find((candidate) => Number(candidate.id) === Number(registration.applicant_id));
      const fullName = String(applicant?.name || [applicant?.first_name, applicant?.middle_name, applicant?.last_name]
        .filter(Boolean)
        .join(' ') || 'Student').trim();
      const parts = fullName.split(/\s+/).filter(Boolean);
      return {
        registrationId: Number(registration.id),
        applicantId: Number(registration.applicant_id),
        applicantCode: String(applicant?.applicant_code || registration.applicant_id || registration.id),
        fullName,
        email: String(applicant?.gmail || applicant?.email || ''),
        programCode: String(applicant?.course_applied || ''),
        programName: String(applicant?.course_applied || ''),
        avatarInitials: parts.slice(0, 2).map((part) => part[0] || '').join('').toUpperCase() || 'ST',
        examSet: String(registration.exam_set || 'Set 1'),
        attendanceStatus: attendanceAtSnapshot(registration.attendance_status, state.status !== 'lobby_open'),
      };
    });
}

function toNotArrivedRosterStudent(
  entry: AssignedRosterEntry,
  sessionStatus: PeerSessionState['status'],
): LobbyStudent {
  const attendanceStatus = attendanceAtSnapshot(entry.attendanceStatus, sessionStatus !== 'lobby_open');
  return {
    id: String(entry.registrationId),
    studentId: entry.applicantCode,
    fullName: entry.fullName,
    email: entry.email,
    programCode: entry.programCode,
    programName: entry.programName,
    avatarInitials: entry.avatarInitials,
    status: 'not_arrived',
    joinedAt: '',
    startedAt: null,
    lastActivityAt: '',
    violationCount: 0,
    terminationReason: null,
    reconnectAllowed: false,
    reconnectCode: null,
    reconnectCodeExpiresAt: null,
    isReady: false,
    downloadPercent: 0,
    hashVerified: false,
    moduleReady: false,
    startPhase: 'waiting',
    applicantCode: entry.applicantCode,
    examSet: entry.examSet,
    approvalStatus: 'pending',
    approvalRequestedAt: null,
    approvedAt: null,
    declinedAt: null,
    attendanceStatus,
    isAssigned: true,
    isConnected: false,
  };
}

function authorityOf(status: PeerSessionState['status']): 'WAITING' | 'ACTIVE' | 'ENDED' {
  if (status === 'ended') return 'ENDED';
  if (status === 'in_progress') return 'ACTIVE';
  return 'WAITING';
}

function statusPayload(student: PeerStudentState | null, token?: string) {
  if (!session) {
    return {
      examStarted: false,
      roomStatus: 'offline',
      authorityStatus: 'WAITING' as const,
      myStatus: 'anonymous',
      startPhase: 'waiting' as const,
      startSeq: 0,
      serverTime: Date.now(),
      v: 0,
    };
  }
  if (token && session.removedStudents?.[token]) {
    return {
      examStarted: false,
      roomStatus: 'terminated',
      authorityStatus: 'WAITING' as const,
      myStatus: 'terminated',
      removed: true,
      removalReason: session.removedStudents[token].reason,
      violationCount: student?.violationCount ?? 0,
      violationLimit: clampViolationLimit(session.violationLimit),
      startPhase: 'waiting' as const,
      startSeq: session.startSeq ?? 0,
      serverTime: Date.now(),
      v: 0,
    };
  }
  if (token && session.transferredTokens?.[token]) {
    return {
      examStarted: false,
      roomStatus: 'terminated',
      authorityStatus: 'WAITING' as const,
      myStatus: 'transferred',
      removed: true,
      transferred: true,
      removalReason: 'This examination was moved to another device.',
      violationCount: student?.violationCount ?? 0,
      violationLimit: clampViolationLimit(session.violationLimit),
      startPhase: 'waiting' as const,
      startSeq: session.startSeq ?? 0,
      serverTime: Date.now(),
      v: 0,
    };
  }
  return {
    examStarted: session.status === 'in_progress',
    roomStatus: session.status,
    authorityStatus: authorityOf(session.status),
    emergencySuspended: Boolean(session.emergencySuspendedAt),
    emergencySuspendedAt: session.emergencySuspendedAt ?? null,
    emergencyReason: session.emergencyReason ?? null,
    myStatus: student?.status ?? 'anonymous',
    submissionConfirmed: Boolean(student?.submissionConfirmed && student?.submittedAt),
    submittedAt: student?.submissionConfirmed ? student.submittedAt : null,
    violationCount: student?.violationCount ?? 0,
    violationLimit: clampViolationLimit(session.violationLimit),
    startPhase: student?.startPhase ?? 'waiting',
    startSeq: session.startSeq ?? 0,
    startedAt: session.startedAt,
    startAt: session.startAt ?? session.startedAt,
    serverTime: new Date().toISOString(),
    v: session.startSeq ?? (session.status === 'in_progress' ? 2 : 1),
  };
}

function isProtectedStudentStatus(student: PeerStudentState): boolean {
  return (
    student.status === 'terminated' ||
    student.status === 'declined' ||
    student.status === 'finished' ||
    student.approvalStatus === 'declined' ||
    Boolean(student.submittedAt) ||
    Boolean(student.submissionConfirmed) ||
    Boolean(student.transferGrant?.used)
  );
}

function restoreStudentPresenceOnRequest(
  state: PeerSessionState,
  student: PeerStudentState,
  providedDeviceId?: string,
): boolean {
  if (isProtectedStudentStatus(student)) return false;
  student.lastActivityAt = new Date().toISOString();
  const deviceMatches =
    !providedDeviceId || !student.deviceId || providedDeviceId === student.deviceId;
  if (!deviceMatches) return false;
  if (student.status === 'disconnected') {
    if (state.status === 'lobby_open') {
      student.status = 'waiting';
      return true;
    }
    if (state.status === 'in_progress' && (student.approvalStatus ?? 'approved') === 'approved') {
      student.status = student.startPhase === 'entered' ? 'taking_exam' : 'waiting';
      return true;
    }
  }
  return false;
}

function applyStartAck(student: PeerStudentState, phase: 'received' | 'entered') {
  const order = { waiting: 0, received: 1, entered: 2 };
  const current = student.startPhase ?? 'waiting';
  if (order[phase] >= order[current]) {
    student.startPhase = phase;
  }
  if (
    phase === 'entered' &&
    !isProtectedStudentStatus(student) &&
    (student.status === 'waiting' || student.status === 'disconnected')
  ) {
    student.status = 'taking_exam';
    student.startedAt = student.startedAt ?? new Date().toISOString();
    console.log(`[SESSION] ${student.applicantCode} entered examination`);
  }
}

function remainingSeconds(state: PeerSessionState): number | null {
  const startAt = state.startAt ?? state.startedAt;
  if (state.status !== 'in_progress' || !startAt) return null;
  const endsAtMs = state.endsAt
    ? new Date(state.endsAt).getTime()
    : new Date(startAt).getTime() + state.durationMinutes * 60_000;
  const nowMs = state.emergencySuspendedAt
    ? new Date(state.emergencySuspendedAt).getTime()
    : Date.now();
  return Math.max(0, Math.min(state.durationMinutes * 60, Math.round((endsAtMs - nowMs) / 1000)));
}

function allStudentsFinished(state: PeerSessionState): boolean {
  const roster = Object.values(state.students);
  if (roster.length === 0) return false;
  return roster.every(
    (s) =>
      Boolean(s.submittedAt) ||
      s.status === 'finished' ||
      s.status === 'terminated',
  );
}

function stopExamWatchdog() {
  if (examWatchdog) {
    clearInterval(examWatchdog);
    examWatchdog = null;
  }
}

function startExamWatchdog() {
  stopExamWatchdog();
  examWatchdog = setInterval(() => {
    void (async () => {
      if (!session || session.status !== 'in_progress' || session.emergencySuspendedAt || endingExam) return;
      const rem = remainingSeconds(session);
      // Keep proctor countdown fresh even while the snapshot cache is warm.
      if (rem != null) {
        invalidateSnapshot();
        notify();
      }
      if (rem != null && rem <= 0) {
        console.log('[SERVER] Auto-ending examination — time expired.');
        endingExam = true;
        try {
          await PeerExamServer.endExam('time_expired');
        } catch (err) {
          console.warn('[SERVER] Auto-end on time failed:', err);
        } finally {
          endingExam = false;
        }
        return;
      }
      if (allStudentsFinished(session)) {
        console.log('[SERVER] Auto-ending examination — all students finished.');
        endingExam = true;
        try {
          await PeerExamServer.endExam();
        } catch (err) {
          console.warn('[SERVER] Auto-end on all finished failed:', err);
        } finally {
          endingExam = false;
        }
      }
    })();
  }, 1000);
}

function questionsForStudent(student: PeerStudentState, built: Question[]): Question[] {
  const byId = new Map(built.map((q) => [q.id, q]));
  const ordered = student.order
    .map((id) => byId.get(id))
    .filter((q): q is Question => Boolean(q));
  const source = ordered.length ? ordered : built;

  return source.map((q, index) => {
    const map = student.choiceMaps?.[q.id];
    if (!map) {
      return {
        ...q,
        number: index + 1,
        correctAnswer: 'A' as const,
        explanation: '',
      };
    }
    const keys = ['A', 'B', 'C', 'D'] as const;
    const choices = { A: '', B: '', C: '', D: '' } as Question['choices'];
    for (const display of keys) {
      const original = map[display] ?? display;
      choices[display] = q.choices[original] ?? '';
    }
    return {
      ...q,
      number: index + 1,
      choices,
      correctAnswer: 'A' as const,
      explanation: '',
    };
  });
}

function answersForGrading(student: PeerStudentState): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const [questionId, display] of Object.entries(student.answers)) {
    out[questionId] = toOriginalAnswerLetter(student.choiceMaps, questionId, display);
  }
  return out;
}

/** Live roster only — students who scanned, entered a key, and joined. */
async function buildSnapshot(state: PeerSessionState): Promise<LobbySnapshot> {
  // Return cached if clean (Critical Fix for Root Cause 1)
  if (!_snapshotDirty && _cachedSnapshot) return _cachedSnapshot;

  const now = Date.now();
  if (!_resolvedCache || now - _resolvedAt > 5000) {
    _resolvedCache = await OfflineExamRepository.resolveScheduleRoom(
      state.scheduleId,
      state.roomId,
      state.examCode,
    );
    _resolvedAt = now;
  }
  const resolved = _resolvedCache;
  const assignedRoster = await assignedRosterForSession(state);

  const students: LobbyStudent[] = [];
  let waiting = 0;
  let taking = 0;
  let finished = 0;
  let warning = 0;
  let terminated = 0;
  let disconnected = 0;
  let readyCount = 0;
  let notReadyCount = 0;

  for (const s of Object.values(state.students)) {
    const student = toLobbyStudent(s);
    students.push(student);

    if (s.isReady) {
      readyCount++;
    } else {
      notReadyCount++;
    }

    if (student.status === 'declined' || s.approvalStatus === 'declined') {
      // Declined students are not part of the active examination roster
    } else if (student.status === 'waiting') waiting++;
    else if (student.status === 'taking_exam') taking++;
    else if (student.status === 'finished') finished++;
    else if (student.status === 'warning') {
        warning++;
        taking++;
    }
    else if (student.status === 'terminated') {
      terminated++;
      if (s.submittedAt || s.submissionConfirmed) finished++;
    }
    else if (student.status === 'disconnected') disconnected++;
  }

  // Keep assigned seats visible even when the corresponding phone has not
  // joined. These derived rows do not create live attempts or affect capacity.
  for (const entry of assignedRoster) {
    if (state.students[entry.registrationId]) continue;
    students.push(toNotArrivedRosterStudent(entry, state.status));
  }

  const registeredCount = assignedRoster.length ||
    Number(resolved?.session?.registeredStudents ?? 0) || students.length;
  const presentCount = students.filter((student) => student.attendanceStatus === 'present').length;
  const absentCount = students.filter((student) => student.attendanceStatus === 'absent').length;
  const notArrivedCount = students.filter((student) => student.attendanceStatus === 'not_arrived').length;
  const connectedCount = Object.values(state.students)
    .filter((student) => {
      const lobbyS = toLobbyStudent(student);
      return lobbyS.status !== 'disconnected' && lobbyS.status !== 'declined';
    }).length;

  _cachedSnapshot = {
    schedule: resolved?.schedule as LobbySnapshot['schedule'],
    session: {
      ...(resolved?.session as LobbySnapshot['session']),
      registeredStudents: registeredCount,
      remainingSeconds: remainingSeconds(state),
      durationMinutes: state.durationMinutes,
      startedAt: state.startedAt,
      startAt: state.startAt ?? state.startedAt,
      endsAt:
        state.endsAt ??
        ((state.startAt ?? state.startedAt) && state.durationMinutes
          ? new Date(
              new Date((state.startAt ?? state.startedAt) as string).getTime() + state.durationMinutes * 60_000,
            ).toISOString()
          : null),
    },
    status: state.status,
    emergencySuspended: Boolean(state.emergencySuspendedAt),
    emergencySuspendedAt: state.emergencySuspendedAt ?? null,
    emergencyReason: state.emergencyReason ?? null,
    examinationCode: state.examCode,
    qrValue: peerQrPayload(state),
    roomName: resolved?.session?.roomName ?? null,
    roomId: state.roomId,
    registeredCount,
    assignedCount: registeredCount,
    presentCount,
    absentCount,
    notArrivedCount,
    connectedCount,
    notYetConnectedCount: Math.max(0, registeredCount - connectedCount),
    waitingCount: waiting,
    readyCount,
    notReadyCount,
    takingCount: taking,
    finishedCount: finished,
    warningCount: warning,
    terminatedCount: terminated,
    disconnectedCount: disconnected,
    violationsDetected: state.violations.filter(
      (v) => v.kind !== 'audit' && COUNTED_VIOLATION_TYPES.has(v.type),
    ).length,
    violationLimit: clampViolationLimit(state.violationLimit),
    recentViolations: state.violations
      .filter((v) => v.kind !== 'audit' && COUNTED_VIOLATION_TYPES.has(v.type))
      .slice(-20)
      .reverse(),
    transferPinLocked: isTransferPinLocked(),
    students,
    can_control: true,
    is_owner: true,
    remainingSeconds: remainingSeconds(state),
    wifiSsid: state.wifiSsid,
    endedAt: state.endedAt,
  };

  _snapshotDirty = false;
  return _cachedSnapshot;
}

/**
 * QR payload the student phone scans. Carries the proctor phone's LAN address so
 * the student app can talk directly to it with no Laravel server involved.
 */
export function peerQrPayload(state: PeerSessionState): string {
  if (!state.peerIdentityPublicKey) {
    throw new Error('Secure peer identity is not initialized. Reopen the proctor room.');
  }
  return JSON.stringify({
    type: 'metcc_peer',
    c: state.examCode,
    h: hostIp,
    p: PEER_PORT,
    s: state.scheduleId,
    r: state.roomId,
    w: state.wifiSsid,
    k: state.peerIdentityPublicKey,
  });
}

export type PeerQrTarget = {
  host: string;
  port: number;
  code: string;
  scheduleId?: number | null;
  roomId?: number | null;
  wifiSsid?: string | null;
  peerPublicKey: string;
};

/** Read a scanned QR string; returns null when it is not a peer QR. */
export function parsePeerQr(raw: string): PeerQrTarget | null {
  const trimmed = (raw || '').trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const host = String(
      parsed.h ??
        parsed.host ??
        parsed.ip ??
        parsed.local_ip ??
        parsed.proctor_local_ip ??
        parsed.local_server_ip ??
        '',
    ).trim();
    const code = String(
      parsed.c ??
        parsed.code ??
        parsed.session_code ??
        parsed.exam_code ??
        parsed.examinationCode ??
        '',
    )
      .trim()
      .toUpperCase();
    if (!host || !code) return null;
    const scheduleId =
      parsed.s != null
        ? Number(parsed.s)
        : parsed.schedule_id != null
        ? Number(parsed.schedule_id)
        : parsed.examination_schedule_id != null
        ? Number(parsed.examination_schedule_id)
        : null;
    const roomId =
      parsed.r != null
        ? Number(parsed.r)
        : parsed.room_id != null
        ? Number(parsed.room_id)
        : parsed.examination_room_id != null
        ? Number(parsed.examination_room_id)
        : null;
    const wifiSsid = parsed.w
      ? String(parsed.w)
      : parsed.wifi_ssid
      ? String(parsed.wifi_ssid)
      : parsed.wifiSsid
      ? String(parsed.wifiSsid)
      : null;
    const peerPublicKey = String(parsed.k ?? parsed.peer_public_key ?? '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(peerPublicKey)) return null;
    return {
      host,
      port:
        Number(
          parsed.p ??
            parsed.port ??
            parsed.peer_port ??
            parsed.local_port ??
            parsed.proctor_local_port,
        ) || PEER_PORT,
      code,
      scheduleId,
      roomId,
      wifiSsid,
      peerPublicKey,
    };
  } catch {
    return null;
  }
}

let routeHandlers = new Map<string, (request: any) => Promise<JsonResponse>>();

function registerRoutes(mod: HttpServerModule) {
  if (routesRegistered) return;
  routesRegistered = true;

  const p = (path: string) => `${PEER_PATH_PREFIX}${path}`;
  const handlers = routeHandlers;
  const secureRoute = (
    path: string,
    method: string,
    handler: (request: any) => Promise<JsonResponse>,
  ) => {
    handlers.set(`${method.toUpperCase()}:${path}`, handler);
  };

  // This endpoint exposes no exam data. It is only a LAN bootstrap so a
  // student who typed the room code can discover the same pinned peer identity
  // that QR scanning would have supplied. All subsequent requests still use
  // the encrypted channel and the normal room/passkey/assignment gates.
  mod.route(p('/discover'), 'POST', async (request) => {
    if (!session) return fail(503, 'No examination is open on the proctor phone.');
    if (session.status === 'ended') {
      return fail(409, 'This examination has already ended and is no longer available for applicants.');
    }
    const body = parseBody(request.body);
    const code = normalizeExaminationCode(body.code);
    if (!code || code !== normalizeExaminationCode(session.examCode)) {
      return fail(404, 'That examination code is not the one open in this room.');
    }
    if (!session.peerIdentityPublicKey) {
      return fail(503, 'Secure peer identity is not initialized. Reopen the examination room.');
    }
    return ok({
      code: normalizeExaminationCode(session.examCode),
      schedule_id: session.scheduleId,
      room_id: session.roomId,
      peer_identity_public_key: session.peerIdentityPublicKey,
      wifi_ssid: session.wifiSsid,
    });
  });

  mod.route(p('/handshake'), 'POST', async (request) => {
    if (!session?.peerIdentityPrivateKey) {
      return fail(503, 'Secure peer identity is not initialized.');
    }

    const body = parseBody(request.body);
    const clientPublicKey = String(body.client_public_key ?? '').toLowerCase();
    const clientNonce = String(body.client_nonce ?? '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(clientPublicKey) || !/^[0-9a-f]{32}$/.test(clientNonce)) {
      return fail(422, 'Invalid secure peer handshake.');
    }

    try {
      const sessionId = await randomHex(16);
      const serverNonce = await randomHex(16);
      const handshake = createPeerServerHandshake({
        identityPrivateKey: session.peerIdentityPrivateKey,
        clientPublicKey,
        clientNonce,
        serverEphemeralPrivateKey: await randomHex(32),
        serverNonce,
        sessionId,
      });
      activePeerSessions.set(sessionId, { key: handshake.sessionKey, sequence: 0 });
      return ok(handshake.response);
    } catch {
      return fail(422, 'Secure peer handshake was rejected.');
    }
  });

  mod.route(p('/secure'), 'POST', async (request) => {
    const outer = parseBody(request.body);
    const message = outer as unknown as PeerCiphertext;
    const peerSession = activePeerSessions.get(String(message.session_id ?? ''));
    if (!peerSession) return fail(401, 'Secure peer session expired. Reconnect using the current room QR code.');
    if (!Number.isSafeInteger(message.sequence) || message.sequence !== peerSession.sequence + 1) {
      return fail(409, 'Secure peer message is out of sequence. Reconnect and retry.');
    }

    let envelope: {
      path: string;
      method: string;
      query?: Record<string, string>;
      body?: unknown;
    };
    try {
      envelope = decryptPeerPayload(peerSession.key, message, 'POST', p('/secure'));
    } catch {
      return fail(400, 'Secure peer request authentication failed.');
    }

    const path = String(envelope.path ?? '');
    const method = String(envelope.method ?? '').toUpperCase();
    if (!path.startsWith(`${PEER_PATH_PREFIX}/`) || path === p('/secure') || path === p('/handshake')) {
      return fail(404, 'Unknown secure peer route.');
    }
    const handler = handlers.get(`${method}:${path}`);
    if (!handler) return fail(404, 'Unknown secure peer route.');

    peerSession.sequence = message.sequence;
    const query = new URLSearchParams(envelope.query ?? {}).toString();
    const response = await handler({
      ...request,
      method,
      path,
      url: query ? `${path}?${query}` : path,
      body: envelope.body === undefined ? '' : JSON.stringify(envelope.body),
    });
    const responseBody = {
      status: response.statusCode ?? response.status ?? 200,
      body: response.body ?? '',
    };
    const encrypted = encryptPeerPayload(
      peerSession.key,
      message.session_id,
      message.sequence,
      method,
      path,
      responseBody,
      await randomHex(12),
    );
    return {
      statusCode: 200,
      contentType: 'application/json',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(encrypted),
    };
  });

  const handleHealth = async () => {
    return ok({
      server: 'proctor',
      mode: 'offline',
      status: session ? 'ready' : 'idle',
      session_status: session?.status ?? null,
      proctor_active: proctorAppForeground,
    });
  };
  secureRoute(p('/health'), 'GET', handleHealth);
  secureRoute(p('/health'), 'POST', handleHealth);

  /**
   * Ultra-fast signal endpoint (Minecraft-style).
   * RETURNS ONLY PRIMITIVES. NO STUDENT LIST. NO HEAVY OBJECTS.
   * Fixing Root Cause 1 (Congestion) and 2 (Token Gate).
   */
  const handleStatus = async (request: any) => {
    if (!session) return fail(503, 'Offline');
    const params = parseParams(request);
    const body = parseBody(request.body);
    const token = String(
      params.participation_token ?? body.participation_token ?? '',
    );
    const student = studentByToken(token);
    if (student) {
      const roomFailure = await enforceStudentRoom(session, student);
      if (roomFailure) return roomFailure;
      student.lastActivityAt = new Date().toISOString();
    }
    return ok(statusPayload(student, token));
  };
  secureRoute(p('/status'), 'GET', handleStatus);
  secureRoute(p('/status'), 'POST', handleStatus);

  const handlePing = async () => {
    if (!session) return fail(503, 'No examination is open on the proctor phone.');
    return ok({
      code: session.examCode,
      status: session.status,
      schedule_id: session.scheduleId,
      room_id: session.roomId,
    });
  };
  secureRoute(p('/ping'), 'GET', handlePing);
  secureRoute(p('/ping'), 'POST', handlePing);

  secureRoute(p('/resolve'), 'POST', async (request) => {
    if (!session) return fail(503, 'No examination is open on the proctor phone.');
    if (session.status === 'ended') {
      return fail(409, 'This examination has already ended and is no longer available for applicants.');
    }
    const body = parseBody(request.body);
    const code = normalizeExaminationCode(body.code);
    if (code && code !== normalizeExaminationCode(session.examCode)) {
      return fail(404, 'That examination code is not the one open in this room.');
    }
    const resolved = await OfflineExamRepository.resolveScheduleRoom(
      session.scheduleId,
      session.roomId,
      session.examCode,
    );
    if (!resolved) return fail(500, 'Proctor phone has no exam pack for this schedule.');
    return ok(
      {
        schedule: resolved.schedule,
        session: resolved.session,
        examinationCode: session.examCode,
        status: session.status,
        emergencySuspended: Boolean(session.emergencySuspendedAt),
        emergencySuspendedAt: session.emergencySuspendedAt ?? null,
        emergencyReason: session.emergencyReason ?? null,
      },
      resolved.message,
    );
  });

  secureRoute(p('/passkey'), 'POST', async (request) => {
    if (__DEV__) {
      console.log('[PEER SERVER] passkey request reached proctor', {
        hostIp,
        port: PEER_PORT,
      });
    }
    if (!session) return fail(503, 'No examination is open on the proctor phone.');
    if (session.emergencySuspendedAt) {
      return fail(423, 'This examination is emergency-suspended. Please wait for the proctor.');
    }
    const body = parseBody(request.body);
    const rawPin = String(body.reconnectPin ?? body.reconnect_pin ?? '').trim();
    const rawPasskey = String(body.passkey ?? '').trim();
    const reconnectPin = /^\d{6}$/.test(rawPin) ? rawPin : (/^\d{6}$/.test(rawPasskey) ? rawPasskey : '');
    const providedDeviceId = String(body.device_id ?? '').trim();
    const deviceKey = providedDeviceId || 'no-device';

    // ── Transfer-PIN branch: validate 6-digit PIN on passkey step ──────────
    if (reconnectPin) {
      const rateLimitError = checkTransferPinRateLimit(deviceKey);
      if (rateLimitError) return rateLimitError;

      const now = new Date();
      let grantStudent: PeerStudentState | null = null;
      for (const s of Object.values(session.students)) {
        const hasActiveGrant = Boolean(
          s.transferGrant &&
          !s.transferGrant.used &&
          s.transferGrant.pin === reconnectPin &&
          new Date(s.transferGrant.expiresAt) > now
        );
        const hasActiveReconnectCode = Boolean(
          s.reconnectCode &&
          s.reconnectCode === reconnectPin &&
          (!s.reconnectCodeExpiresAt || new Date(s.reconnectCodeExpiresAt) > now)
        );
        if (hasActiveGrant || hasActiveReconnectCode) {
          grantStudent = s;
          if (!grantStudent.transferGrant || grantStudent.transferGrant.pin !== reconnectPin) {
            grantStudent.transferGrant = {
              pin: reconnectPin,
              expiresAt: s.reconnectCodeExpiresAt || new Date(Date.now() + 15 * 60_000).toISOString(),
              used: false,
              failedAttempts: 0,
            };
          }
          break;
        }
      }

      if (!grantStudent) {
        const lockoutError = recordTransferPinFailure(deviceKey);
        if (lockoutError) return lockoutError;

        for (const s of Object.values(session.students)) {
          const matchGrant = s.transferGrant && s.transferGrant.pin === reconnectPin;
          const matchCode = s.reconnectCode && s.reconnectCode === reconnectPin;
          if (matchGrant || matchCode) {
            if (s.transferGrant?.used) {
              return fail(403, 'This transfer PIN has already been used.');
            }
            const exp = s.transferGrant?.expiresAt || s.reconnectCodeExpiresAt;
            if (exp && new Date(exp) <= now) {
              return fail(403, 'This transfer PIN has expired. Ask the proctor for a new PIN.');
            }
          }
        }
        return fail(403, 'Invalid transfer PIN. Please check the PIN and try again.');
      }

      // Extend grant's expiresAt to max(current expiresAt, now + 5 minutes), only once per grant
      if (grantStudent.transferGrant && !grantStudent.transferGrant.extended) {
        const fiveMinLater = new Date(Date.now() + 5 * 60 * 1000);
        if (new Date(grantStudent.transferGrant.expiresAt) < fiveMinLater) {
          grantStudent.transferGrant.expiresAt = fiveMinLater.toISOString();
        }
        grantStudent.transferGrant.extended = true;
      }

      if (grantStudent.submittedAt || grantStudent.status === 'finished') {
        return ok({
          classification: 'already_completed',
          message:
            'Examination Already Completed\nYou have already taken and submitted this examination. Multiple attempts are not permitted.',
          student: {
            id: String(grantStudent.applicantId),
            studentId: grantStudent.applicantCode,
            fullName: grantStudent.fullName,
            email: grantStudent.email,
            programCode: grantStudent.programCode,
            programName: grantStudent.programName,
            avatarInitials: grantStudent.avatarInitials,
            registration_id: grantStudent.registrationId,
            examSet: grantStudent.examSet,
          },
        });
      }

      const pack = await OfflineStore.getPack();
      const sched = pack?.schedules?.find((candidate) => Number(candidate.id) === Number(session!.scheduleId));

      return ok({
        classification: 'valid',
        student: {
          id: String(grantStudent.applicantId),
          studentId: grantStudent.applicantCode,
          fullName: grantStudent.fullName,
          email: grantStudent.email,
          programCode: grantStudent.programCode,
          programName: grantStudent.programName,
          avatarInitials: grantStudent.avatarInitials,
          registration_id: grantStudent.registrationId,
          examSet: grantStudent.examSet,
        },
        schedule: sched ? {
          id: sched.id,
          title: sched.title,
          exam_date: sched.exam_date,
          time_slot: sched.time_slot,
        } : undefined,
        message: 'Reconnection PIN verified.',
      });
    }
    // ── End of transfer-PIN branch ──────────────────────────────────────────

    const passkey = normalizePasskey(body.passkey);
    if (!passkey) return fail(422, 'Enter your examination key.');

    const validated = await OfflineExamRepository.validatePasskey(
      session.examCode,
      passkey,
      peerAuthority(session),
    );
    if (!validated) return fail(404, 'Key not found.');
    if (validated.classification === 'wrong_schedule') {
      return ok({
        classification: 'wrong_schedule',
        message: validated.message || 'Key not valid for this schedule/date.',
        schedule: validated.schedule,
      });
    }
    if (validated.classification === 'already_completed') {
      return ok({
        classification: 'already_completed',
        message:
          validated.message ||
          'Examination Already Completed\nYou have already taken this examination. Multiple attempts are not permitted.',
        student: validated.student,
        schedule: validated.schedule,
      });
    }
    const admissionFailure = passkeyAdmissionFailure(validated);
    if (admissionFailure) return admissionFailure;

    // Authoritative check on Proctor Server:
    const registrationId = Number(validated.student?.registration_id ?? 0);
    const existing = session.students[registrationId];
    const reopenDeclined =
      existing?.approvalStatus === 'declined' &&
      existing.status === 'declined' &&
      !existing.submittedAt &&
      !existing.submissionConfirmed &&
      !existing.terminationReason &&
      !existing.transferGrant?.used &&
      Boolean(existing.deviceId && providedDeviceId && existing.deviceId === providedDeviceId);
    if (existing?.approvalStatus === 'declined' && !reopenDeclined) {
      return fail(403, declinedRetryBlockedMessage(existing));
    }
    if (session.status === 'in_progress' && existing?.approvalStatus !== 'approved') {
      return fail(409, LATE_ADMISSION_MESSAGE);
    }
    if (existing?.submittedAt || existing?.status === 'finished') {
      return ok({
        classification: 'already_completed',
        message:
          'Examination Already Completed\nYou have already taken and submitted this examination. Multiple attempts are not permitted.',
        student: validated.student,
        schedule: validated.schedule,
      });
    }

    if (
      existing &&
      existing.approvalStatus === 'approved' &&
      existing.deviceId &&
      providedDeviceId &&
      existing.deviceId !== providedDeviceId
    ) {
      return fail(403, 'This approved examination attempt belongs to another device. Use the saved reconnect flow and PIN to continue.');
    }

    // Check if another student / device is already active in the lobby with this passkey
    if (
      existing &&
      !existing.submittedAt &&
      existing.status !== 'terminated' &&
      existing.status !== 'disconnected' &&
      existing.status !== 'declined'
    ) {
      return ok({
        classification: 'already_in_lobby',
        message:
          'Someone is already inside the lobby with this examination key. Please verify your examination key or contact the proctor.',
        student: validated.student,
        schedule: validated.schedule,
      });
    }

    const applicantCode = (validated.student?.studentId || '').trim().toUpperCase();
    const queuedResults = await OfflineStore.getResults();
    if (!session) return fail(503, 'No examination is open on the proctor phone.');
    const activeSchedId = session.scheduleId;
    const hasPriorResult = queuedResults.some((r) => {
      const matchCode = (r.applicant_code || '').trim().toUpperCase() === applicantCode;
      const matchSched = Number(r.examination_schedule_id) === Number(activeSchedId);
      return matchCode && matchSched;
    });

    if (hasPriorResult) {
      return ok({
        classification: 'already_completed',
        message:
          'Examination Already Completed\nYou have already taken and submitted this examination. Multiple attempts are not permitted.',
        student: validated.student,
        schedule: validated.schedule,
      });
    }

    return ok({
      student: validated.student,
      schedule: validated.schedule,
      classification: validated.classification,
      message: validated.message,
    });
  });

  /**
   * STEP 11: Applicant downloads complete examination package BEFORE entering lobby.
   * Serves questions (without answer keys), duration, and package SHA-256 hash.
   */
  secureRoute(p('/package'), 'POST', async (request) => {
    if (!session) return fail(503, 'No examination is open on the proctor phone.');
    if (session.emergencySuspendedAt) {
      return fail(423, 'This examination is emergency-suspended. Please wait for the proctor.');
    }
    const body = parseBody(request.body);
    const providedDeviceId = String(body.device_id ?? '').trim();
    const deviceKey = providedDeviceId || 'no-device';
    const rawPin = String(body.reconnectPin ?? body.reconnect_pin ?? '').trim();
    const rawPasskey = String(body.passkey ?? '').trim();
    const reconnectPin = /^\d{6}$/.test(rawPin) ? rawPin : (/^\d{6}$/.test(rawPasskey) ? rawPasskey : '');

    if (reconnectPin) {
      const rateLimitError = checkTransferPinRateLimit(deviceKey);
      if (rateLimitError) return rateLimitError;

      const now = new Date();
      let grantStudent: PeerStudentState | null = null;
      for (const s of Object.values(session.students)) {
        const hasActiveGrant = Boolean(
          s.transferGrant &&
          !s.transferGrant.used &&
          s.transferGrant.pin === reconnectPin &&
          new Date(s.transferGrant.expiresAt) > now
        );
        const hasActiveReconnectCode = Boolean(
          s.reconnectCode &&
          s.reconnectCode === reconnectPin &&
          (!s.reconnectCodeExpiresAt || new Date(s.reconnectCodeExpiresAt) > now)
        );
        if (hasActiveGrant || hasActiveReconnectCode) {
          grantStudent = s;
          if (!grantStudent.transferGrant || grantStudent.transferGrant.pin !== reconnectPin) {
            grantStudent.transferGrant = {
              pin: reconnectPin,
              expiresAt: s.reconnectCodeExpiresAt || new Date(Date.now() + 15 * 60_000).toISOString(),
              used: false,
              failedAttempts: 0,
            };
          }
          break;
        }
      }
      if (!grantStudent) {
        const lockoutError = recordTransferPinFailure(deviceKey);
        if (lockoutError) return lockoutError;

        for (const s of Object.values(session.students)) {
          const matchGrant = s.transferGrant && s.transferGrant.pin === reconnectPin;
          const matchCode = s.reconnectCode && s.reconnectCode === reconnectPin;
          if (matchGrant || matchCode) {
            if (s.transferGrant?.used) {
              return fail(403, 'This transfer PIN has already been used.');
            }
            const exp = s.transferGrant?.expiresAt || s.reconnectCodeExpiresAt;
            if (exp && new Date(exp) <= now) {
              return fail(403, 'This transfer PIN has expired. Ask the proctor for a new PIN.');
            }
          }
        }
        return fail(403, 'Invalid transfer PIN. Please check the PIN and try again.');
      }
      if (grantStudent.submittedAt || grantStudent.status === 'finished') {
        return fail(403, 'Examination Already Completed: Multiple attempts are not permitted.');
      }
    } else {
      const passkey = normalizePasskey(body.passkey);
      if (!passkey) return fail(422, 'Enter your examination key before downloading the examination package.');
      const validated = await OfflineExamRepository.validatePasskey(
        session.examCode,
        passkey,
        peerAuthority(session),
      );
      if (validated?.classification === 'wrong_schedule') {
        return fail(
          409,
          validated.message ||
            'You are not scheduled for this examination session. Please check your assigned examination date and time.',
        );
      }
      if (validated?.classification === 'already_completed') {
        return fail(403, 'Examination Already Completed: Multiple attempts are not permitted.');
      }
      const packageAdmissionFailure = passkeyAdmissionFailure(validated);
      if (packageAdmissionFailure) return packageAdmissionFailure;
      const packageRegistrationId = Number(validated?.student?.registration_id ?? 0);
      const packageExisting = session.students[packageRegistrationId];
      if (
        packageExisting?.submittedAt ||
        packageExisting?.submissionConfirmed ||
        packageExisting?.status === 'finished'
      ) {
        return fail(403, 'Examination Already Completed: Multiple attempts are not permitted.');
      }
      if (packageExisting?.approvalStatus === 'declined') {
        const canRetryDeclined =
          packageExisting.status === 'declined' &&
          !packageExisting.submittedAt &&
          !packageExisting.submissionConfirmed &&
          !packageExisting.terminationReason &&
          !packageExisting.transferGrant?.used &&
          Boolean(packageExisting.deviceId && providedDeviceId && packageExisting.deviceId === providedDeviceId);
        if (!canRetryDeclined) {
          return fail(403, declinedRetryBlockedMessage(packageExisting));
        }
      }
      if (session.status === 'in_progress' && packageExisting?.approvalStatus !== 'approved') {
        return fail(409, LATE_ADMISSION_MESSAGE);
      }
      if (validated?.student) {
        const appCode = (validated.student.studentId || '').trim().toUpperCase();
        const queued = await OfflineStore.getResults();
        if (
          queued.some(
            (r) =>
              (r.applicant_code || '').trim().toUpperCase() === appCode &&
              Number(r.examination_schedule_id) === Number(session!.scheduleId),
          )
        ) {
          return fail(403, 'Examination Already Completed: Multiple attempts are not permitted.');
        }
      }
    }

    const pack = await OfflineStore.getPack();
    if (!pack) return fail(500, 'Proctor phone has no exam pack.');

    const { questions: built, hash: packageHash } = await getOrBuildQuestions(pack);

    // Helper to sanitize Unicode quotes/dashes to standard ASCII for byte-length stability
    const cleanAscii = (str: string) =>
      str
        ? String(str)
            .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
            .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
            .replace(/[\u2013\u2014]/g, '-')
            .replace(/\u2026/g, '...')
            .replace(/\u00A0/g, ' ')
        : '';

    // Security: sanitize questions (strip correctAnswer for pre-download security)
    const sanitizedQuestions = built.map((q) => ({
      id: q.id,
      number: q.number,
      subjectId: q.subjectId,
      category: q.category,
      categoryCode: q.categoryCode,
      type: q.type,
      question: cleanAscii(q.question),
      choices: {
        A: cleanAscii(q.choices?.A || ''),
        B: cleanAscii(q.choices?.B || ''),
        C: cleanAscii(q.choices?.C || ''),
        D: cleanAscii(q.choices?.D || ''),
      },
      correctAnswer: '' as any,
      explanation: '',
    }));

    return ok({
      questions: sanitizedQuestions,
      durationMinutes: session.durationMinutes,
      schedule: (() => {
        const schedule = pack.schedules?.find((candidate) => Number(candidate.id) === Number(session!.scheduleId));
        return schedule
          ? {
              title: schedule.title,
              exam_date: schedule.exam_date,
              time_slot: schedule.time_slot,
              start_time: schedule.start_time,
              end_time: schedule.end_time,
            }
          : undefined;
      })(),
      violationLimit: clampViolationLimit(session.violationLimit),
      packageHash,
      packageVersion: pack.pack_version || 1,
      examinationSettings: {
        ...(pack.examination_settings ?? {}),
        max_violations: clampViolationLimit(session.violationLimit),
        shuffle_answers: pack.examination_settings?.shuffle_answers ?? false,
      },
    });
  });

  secureRoute(p('/join'), 'POST', async (request) => {
    if (!session) return fail(503, 'No examination is open on the proctor phone.');
    if (session.emergencySuspendedAt) {
      return fail(423, 'This examination is emergency-suspended. Please wait for the proctor.');
    }
    if (session.status === 'ended') {
      return fail(409, 'This examination has already ended.');
    }

    const body = parseBody(request.body);
    const providedToken = String(body.participation_token ?? '').trim();
    if (providedToken && session.transferredTokens?.[providedToken]) {
      return fail(403, 'This examination was moved to another device.', {
        error_code: 'DEVICE_TRANSFERRED',
        code: 'DEVICE_TRANSFERRED',
      });
    }

    const providedDeviceId = String(body.device_id ?? '').trim();
    const deviceKey = providedDeviceId || 'no-device';
    const rawPin = String(body.reconnectPin ?? body.reconnect_pin ?? '').trim();
    const rawPasskey = String(body.passkey ?? '').trim();
    const reconnectPin = /^\d{6}$/.test(rawPin) ? rawPin : (/^\d{6}$/.test(rawPasskey) ? rawPasskey : '');

    // ── Existing authenticated token rejoin (same-device token rejoin) ───────
    // If the student already holds a valid participation token in this room,
    // they are rejoining after a Wi-Fi drop, app restart, or sleep. They must
    // NOT be required to provide a passkey or PIN.
    const tokenStudent = providedToken ? studentByToken(providedToken) : null;
    if (tokenStudent) {
      if (tokenStudent.approvalStatus === 'declined') {
        return fail(403, 'Your admission request was declined by the proctor. Please contact the proctor before trying again.');
      }
      if (tokenStudent.submittedAt || tokenStudent.status === 'finished') {
        return fail(403, 'Examination Already Completed: This examination has already been submitted. Multiple attempts are not permitted.');
      }
      if (tokenStudent.deviceId && (!providedDeviceId || tokenStudent.deviceId !== providedDeviceId)) {
        return fail(403, 'This approved examination attempt belongs to another device. Use the saved reconnect flow and PIN to continue.', {
          error_code: 'DEVICE_MISMATCH',
          code: 'DEVICE_MISMATCH',
        });
      }

      const now = new Date().toISOString();
      const studentPackHash = String(body.student_pack_hash || body.package_hash || '').trim();
      const downloadPercent = Math.max(0, Math.min(100, Number(body.download_percent ?? (body.is_ready === true ? 100 : 0)) || 0));
      const hashVerified = body.hash_verified === true || (body.is_ready === true && Boolean(studentPackHash));
      const moduleReady = body.module_ready === true || (hashVerified && downloadPercent >= 100);
      const isReady = body.is_ready === true && moduleReady;

      tokenStudent.lastActivityAt = now;
      if (tokenStudent.status === 'disconnected' && session.status === 'lobby_open') {
        tokenStudent.status = 'waiting';
      }
      tokenStudent.isReady = isReady;
      tokenStudent.deviceId = providedDeviceId || tokenStudent.deviceId;
      tokenStudent.packageHash = studentPackHash || tokenStudent.packageHash;
      tokenStudent.downloadPercent = downloadPercent;
      tokenStudent.hashVerified = hashVerified;
      tokenStudent.moduleReady = moduleReady;
      console.log(`[SESSION] Student ${tokenStudent.applicantCode} rejoined via participation token.`);

      invalidateSnapshot();
      await forcePersist();
      notify();

      return ok({
        registration_id: tokenStudent.registrationId,
        participation_token: tokenStudent.token,
        lobby: await buildSnapshot(session),
      });
    }

    // ── Transfer-PIN branch: second phone joins with a 6-digit PIN ──────────
    if (reconnectPin) {
      const rateLimitError = checkTransferPinRateLimit(deviceKey);
      if (rateLimitError) return rateLimitError;

      // Find the student whose active grant matches this PIN in the current room.
      const now = new Date();
      let grantStudent: PeerStudentState | null = null;
      for (const s of Object.values(session.students)) {
        const hasActiveGrant = Boolean(
          s.transferGrant &&
          !s.transferGrant.used &&
          s.transferGrant.pin === reconnectPin &&
          new Date(s.transferGrant.expiresAt) > now
        );
        const hasActiveReconnectCode = Boolean(
          s.reconnectCode &&
          s.reconnectCode === reconnectPin &&
          (!s.reconnectCodeExpiresAt || new Date(s.reconnectCodeExpiresAt) > now)
        );
        if (hasActiveGrant || hasActiveReconnectCode) {
          grantStudent = s;
          if (!grantStudent.transferGrant || grantStudent.transferGrant.pin !== reconnectPin) {
            grantStudent.transferGrant = {
              pin: reconnectPin,
              expiresAt: s.reconnectCodeExpiresAt || new Date(Date.now() + 15 * 60_000).toISOString(),
              used: false,
              failedAttempts: 0,
            };
          }
          break;
        }
      }

      if (!grantStudent) {
        const lockoutError = recordTransferPinFailure(deviceKey);
        if (lockoutError) return lockoutError;

        // Check if the PIN exists but is expired or already used
        for (const s of Object.values(session.students)) {
          const matchGrant = s.transferGrant && s.transferGrant.pin === reconnectPin;
          const matchCode = s.reconnectCode && s.reconnectCode === reconnectPin;
          if (matchGrant || matchCode) {
            if (s.transferGrant?.used) {
              return fail(403, 'This transfer PIN has already been used.');
            }
            const exp = s.transferGrant?.expiresAt || s.reconnectCodeExpiresAt;
            if (exp && new Date(exp) <= now) {
              return fail(403, 'This transfer PIN has expired. Ask the proctor for a new PIN.');
            }
          }
        }
        return fail(403, 'Invalid transfer PIN. Please check the PIN and try again.');
      }

      if (grantStudent.submittedAt || grantStudent.status === 'finished') {
        return fail(403, 'This student has already submitted their examination.');
      }

      // ── Clear only the per-device bucket on success ──
      clearTransferPinDeviceLimit(deviceKey);

      // ── Mark grant as used immediately (single-use). ──
      grantStudent.transferGrant!.used = true;
      grantStudent.reconnectCode = null;
      grantStudent.reconnectCodeExpiresAt = null;

      // ── Invalidate old token so the old phone can no longer authenticate. ──
      const oldToken = grantStudent.token;
      if (session.tokenMap) {
        delete session.tokenMap[oldToken];
      }
      if (!session.transferredTokens) session.transferredTokens = {};
      session.transferredTokens[oldToken] = {
        registrationId: grantStudent.registrationId,
        transferredAt: now.toISOString(),
      };

      // ── Issue a new token and rebind to the new device. ──
      const newToken = makeToken(grantStudent.registrationId);
      grantStudent.token = newToken;
      session.tokenMap[newToken] = grantStudent.registrationId;

      const previousDeviceId = grantStudent.deviceId;
      grantStudent.deviceId = providedDeviceId || undefined;
      grantStudent.approvalStatus = 'pending';
      grantStudent.approvalRequestedAt = now.toISOString();
      grantStudent.approvedAt = null;
      grantStudent.declinedAt = null;
      grantStudent.lastActivityAt = now.toISOString();
      if (grantStudent.status === 'disconnected' || grantStudent.status === 'taking_exam') {
        grantStudent.status = 'waiting';
      }
      grantStudent.pendingTransferPersist = true;
      // Keep startPhase so the student goes straight back to exam if proctor approves
      // during in_progress. Keep answers, flags, deadline, order, choiceMaps intact.

      // ── Log DEVICE_TRANSFERRED event (not counted as a violation). ──
      const transferEvent: PeerViolation = {
        id: ++session.violationSeq,
        clientEventId: `transfer-${grantStudent.registrationId}-${Date.now().toString(36)}`,
        registration_id: grantStudent.registrationId,
        studentName: grantStudent.fullName,
        studentId: grantStudent.applicantCode,
        type: 'device_transferred',
        kind: 'audit',
        message: `Device transferred from ${previousDeviceId ? '***' + previousDeviceId.slice(-4) : 'unknown'} to ${providedDeviceId ? '***' + providedDeviceId.slice(-4) : 'unknown'}`,
        attemptRef: null,
        deviceId: providedDeviceId || null,
        violationCount: grantStudent.violationCount, // Not incremented
        occurredAt: now.toISOString(),
      };
      session.violations.push(transferEvent);

      console.log('[SERVER] Device transfer completed for a student.');

      invalidateSnapshot();
      await forcePersist();
      notify();

      const pack = await OfflineStore.getPack();
      return ok({
        registration_id: grantStudent.registrationId,
        participation_token: newToken,
        device_transferred: true,
        lobby: await buildSnapshot(session),
      });
    }
    // ── End of transfer-PIN branch ──────────────────────────────────────────

    const passkey = normalizePasskey(body.passkey);

    // Compatibility check: track applicant's module hash without blocking valid examinees
    const studentPackHash = String(body.student_pack_hash || body.package_hash || '').trim();
    const pack = await OfflineStore.getPack();
    if (!pack) return fail(500, 'Proctor phone has no exam pack.');

    const { hash: proctorHash } = await getOrBuildQuestions(pack);
    const hasMatchingModule = Boolean(studentPackHash && (studentPackHash === proctorHash || studentPackHash.length > 0));

    const validated = await OfflineExamRepository.validatePasskey(
      session.examCode,
      passkey,
      peerAuthority(session),
    );
    if (!validated) return fail(404, 'Invalid examination key for this examination.');
    if (validated.classification === 'wrong_schedule') {
      return fail(
        409,
        validated.message ||
          'You are not scheduled for this examination session. Please check your assigned examination date and time.',
      );
    }

    const joinAdmissionFailure = passkeyAdmissionFailure(validated);
    if (joinAdmissionFailure) return joinAdmissionFailure;
    if (!validated.student) return fail(403, validated.message || 'Unable to continue with that examination key.');

    if (validated.classification === 'already_completed') {
      return fail(
        403,
        validated.message ||
          'Examination Already Completed: You have already taken this examination. Multiple attempts are not permitted.',
      );
    }

    const registrationId = Number(validated.student.registration_id ?? 0);
    const existing = session.students[registrationId];

    const reopenDeclined =
      existing?.approvalStatus === 'declined' &&
      existing.status === 'declined' &&
      !existing.submittedAt &&
      !existing.submissionConfirmed &&
      !existing.terminationReason &&
      !existing.transferGrant?.used &&
      Boolean(existing.deviceId && providedDeviceId && existing.deviceId === providedDeviceId);
    if (existing?.approvalStatus === 'declined' && !reopenDeclined) {
      return fail(403, declinedRetryBlockedMessage(existing));
    }
    if (session.status === 'in_progress' && existing?.approvalStatus !== 'approved') {
      return fail(409, LATE_ADMISSION_MESSAGE);
    }
    if (
      existing &&
      existing.approvalStatus === 'approved' &&
      existing.status === 'disconnected' &&
      existing.deviceId &&
      providedDeviceId &&
      existing.deviceId !== providedDeviceId &&
      existing.token !== providedToken
    ) {
      return fail(403, 'This approved examination attempt belongs to another device. Use the saved reconnect flow and PIN to continue.');
    }

    if (existing?.submittedAt || existing?.status === 'finished') {
      return fail(
        403,
        'Examination Already Completed: This examination has already been submitted. Multiple attempts are not permitted.',
      );
    }

    // One seat per examination key: reject a second device while the first is live.
    if (existing && existing.status !== 'disconnected') {
      const lastSeenMs = new Date(existing.lastActivityAt || existing.joinedAt).getTime();
      const recentlyActive = Number.isFinite(lastSeenMs) && Date.now() - lastSeenMs < 120_000;
      const sameDevice =
        (Boolean(providedToken) && providedToken === existing.token) ||
        (Boolean(providedDeviceId) && Boolean(existing.deviceId) && providedDeviceId === existing.deviceId);
      if (recentlyActive && !sameDevice) {
        return fail(
          409,
          'This examination key is already in use. Only one examinee may join with this key. Ask the proctor for a reconnect PIN if you need to switch devices.',
        );
      }
    }

    const applicantCode = (validated.student.studentId || '').trim().toUpperCase();
    const currentScheduleId = session.scheduleId;
    const queuedResults = await OfflineStore.getResults();
    if (!session) return fail(503, 'No examination is open on the proctor phone.');
    const hasPriorResult = queuedResults.some((r) => {
      const matchCode = (r.applicant_code || '').trim().toUpperCase() === applicantCode;
      const matchSched = Number(r.examination_schedule_id) === Number(currentScheduleId);
      return matchCode && matchSched;
    });

    if (hasPriorResult) {
      return fail(
        403,
        'Examination Already Completed: You have already taken this examination. Multiple attempts are not permitted.',
      );
    }

    const roomLimit = resolveRoomStudentLimit(pack);
    if (!existing && Object.keys(session.students).length >= roomLimit) {
      return fail(
        409,
        `Room Full. Maximum capacity of ${roomLimit} students reached. Please contact the Proctor.`,
      );
    }

    // Guard both first joins and declined-request reopens against a concurrent
    // request for the same registration.
    if (joinLocks.has(registrationId)) {
      return fail(
        409,
        'This examination key is already in use. Only one examinee may join with this key.',
      );
    }
    joinLocks.add(registrationId);

    const now = new Date().toISOString();
    const downloadPercent = Math.max(0, Math.min(100, Number(body.download_percent ?? (body.is_ready === true ? 100 : 0)) || 0));
    const hashVerified = body.hash_verified === true || (body.is_ready === true && Boolean(studentPackHash));
    const moduleReady = body.module_ready === true || (hashVerified && downloadPercent >= 100);
    const isReady = body.is_ready === true && moduleReady;

    let student = existing;
    try {
      if (student && reopenDeclined) {
        const oldToken = student.token;
        if (oldToken) {
          if (!session.removedStudents) session.removedStudents = {};
          session.removedStudents[oldToken] ??= {
            registrationId: student.registrationId,
            reason: 'Admission request declined by proctor',
            removedAt: student.declinedAt || now,
          };
          if (session.tokenMap) delete session.tokenMap[oldToken];
        }

        student.token = makeToken(registrationId);
        student.deviceId = providedDeviceId || undefined;
        student.status = 'waiting';
        student.approvalStatus = 'pending';
        student.approvalRequestedAt = now;
        student.approvedAt = null;
        student.declinedAt = null;
        student.attendanceStatus = 'not_arrived';
        student.startPhase = 'waiting';
        student.lastActivityAt = now;
        if (!session.tokenMap) session.tokenMap = {};
        session.tokenMap[student.token] = registrationId;
        student.isReady = isReady;
        student.packageHash = studentPackHash || null;
        student.downloadPercent = downloadPercent;
        student.hashVerified = hashVerified;
        student.moduleReady = moduleReady;
        console.log(`[SESSION] Student ${student.applicantCode} requested admission again.`);
      } else if (student) {
        // Rejoin: refresh activity, readiness, and return the existing token
        student.lastActivityAt = now;
        if (student.status === 'disconnected' && session.status === 'lobby_open') {
          // An explicit same-device rejoin restores the waiting-room presence;
          // the timeout-based disconnect behavior remains unchanged.
          student.status = 'waiting';
        }
        student.isReady = isReady;
        student.deviceId = providedDeviceId || student.deviceId;
        student.packageHash = studentPackHash || student.packageHash;
        student.downloadPercent = downloadPercent;
        student.hashVerified = hashVerified;
        student.moduleReady = moduleReady;
        console.log(`[SESSION] Student ${student.applicantCode} rejoined.`);
      } else {
        const reg = pack.registrations.find((r) => Number(r.id) === registrationId);
        const assignedExamSet = reg?.exam_set?.trim() || validated.student?.examSet?.trim() || undefined;
        const studentIdentifier = (validated.student?.studentId || String(registrationId)).trim();
        const paper = buildStudentExamPaper(pack, {
          studentIdentifier,
          examSet: assignedExamSet,
          settings: pack.examination_settings,
        });
        student = {
          token: makeToken(registrationId),
          deviceId: providedDeviceId || undefined,
          registrationId,
          applicantId: Number(validated.student.id),
          applicantCode: validated.student.studentId,
          fullName: validated.student.fullName,
          email: String(body.gmail ?? validated.student.email ?? ''),
          programCode: validated.student.programCode,
          programName: validated.student.programName,
          avatarInitials: validated.student.avatarInitials,
          // Starting the room only authorizes entry. The proctor must not show
          // “Taking Examination” until the student has loaded the questions,
          // mounted the exam screen, and sent the `entered` ACK.
          status: 'waiting',
          joinedAt: now,
          startedAt: null,
          lastActivityAt: now,
          violationCount: 0,
          terminationReason: null,
          answers: {},
          flags: {},
          currentIndex: 0,
          navMode: 'scroll',
          deadline: null,
          answerRevision: 0,
          answersUpdatedAt: null,
          order: paper.questions.map((q) => q.id),
          choiceMaps: paper.choiceMaps,
          examSet: paper.examSet,
          submittedAt: null,
          score: null,
          reconnectCode: null,
          reconnectCodeExpiresAt: null,
          isReady,
          packageHash: studentPackHash || null,
          downloadPercent,
          hashVerified,
          moduleReady,
          startPhase: 'waiting',
          assignedExamSet,
          approvalStatus: 'pending',
          approvalRequestedAt: now,
          approvedAt: null,
          declinedAt: null,
          attendanceStatus: 'not_arrived',
        };
        session.students[registrationId] = student;
        if (!session.tokenMap) session.tokenMap = {};
        session.tokenMap[student.token] = registrationId;
        console.log(`[SESSION] Student ${student.applicantCode} joined lobby.`);
        console.log(`[SESSION] Student ${student.applicantCode} joined lobby (Ready: ${isReady}).`);
        console.log('[SERVER] Student connected. Registration ID:', registrationId);
      }

      invalidateSnapshot();
      await persist();
      notify();

      return ok({
        registration_id: registrationId,
        participation_token: student.token,
        lobby: await buildSnapshot(session),
      });
    } finally {
      joinLocks.delete(registrationId);
    }
  });

  secureRoute(p('/lobby'), 'GET', async (request) => {
    if (!session) return fail(503, 'No examination is open on the proctor phone.');
    const params = parseParams(request);
    const token = params.participation_token ?? '';
    if (token && session.removedStudents?.[token]) {
      const removedInfo = session.removedStudents[token];
      const isDeclined = removedInfo.reason.toLowerCase().includes('declined');
      return fail(403, isDeclined ? 'Your admission request was declined by the proctor.' : 'You have been removed from this examination session.', {
        error_code: isDeclined ? 'ADMISSION_DECLINED' : 'STUDENT_REMOVED',
        code: isDeclined ? 'ADMISSION_DECLINED' : 'STUDENT_REMOVED',
      });
    }
    if (token && session.transferredTokens?.[token]) {
      return fail(403, 'This examination was moved to another device.', { error_code: 'DEVICE_TRANSFERRED' });
    }
    const student = studentByToken(token);

    if (!student) {
      console.warn(`[SERVER] Token not found: ${token.slice(0, 10)}...`);
      return fail(403, 'You are no longer joined to this examination.');
    }
    if (student.status === 'terminated' && !student.submissionConfirmed) {
      return fail(403, 'You have been removed from this examination session.');
    }
    if (student.approvalStatus === 'declined' || student.status === 'declined') {
      return fail(403, 'Your admission request was declined by the proctor.', {
        error_code: 'ADMISSION_DECLINED',
        code: 'ADMISSION_DECLINED',
      });
    }
    const roomFailure = await enforceStudentRoom(session, student);
    if (roomFailure) return roomFailure;

    let lobbyChanged = false;
    // A successful authenticated lobby fetch after approval acknowledges
    // admission. Persist once; later disconnects and reconnects cannot undo it.
    if (student.approvalStatus === 'approved' && student.attendanceStatus !== 'present') {
      student.attendanceStatus = recordAdmissionAttendance(student.attendanceStatus);
      lobbyChanged = true;
    }

    if (restoreStudentPresenceOnRequest(session, student)) {
      lobbyChanged = true;
    }

    invalidateSnapshot();
    if (lobbyChanged) {
      await persist();
      notify();
    } else {
      notifyHeartbeatThrottled();
    }

    // Presence only. Do not mark taking_exam here — that hid stuck lobby students.

    const snapshot = await buildSnapshot(session);

    // DETECT STUDENT REQUEST: If polling via participation_token, return MINIFIED snapshot.
    // This solves the 250-student "Data Bloat" that causes LAN congestion.
    return ok({
        ...snapshot,
        students: [], // Empty for students to save bandwidth
        recentViolations: [],
        my_status: student.status,
        registration_id: student.registrationId
    });
  });

  secureRoute(p('/leave'), 'POST', async (request) => {
    if (!session) return fail(503, 'No examination is open on the proctor phone.');
    const body = parseBody(request.body);
    const token = String(body.participation_token ?? '');
    if (token && session.transferredTokens?.[token]) {
      return fail(403, 'This examination was moved to another device.', { error_code: 'DEVICE_TRANSFERRED' });
    }
    const student = studentByToken(token);
    if (student) {
      // Leaving a screen is not surrendering an examination attempt. Preserve
      // the token, answers, flags, timer metadata, and reconnect identity so a
      // rejoin cannot silently create a blank second attempt.
      console.log(`[SESSION] Student ${student.applicantCode} disconnected; checkpoint preserved.`);
      student.status = student.submittedAt || student.status === 'finished'
        ? student.status
        : 'disconnected';
      student.lastActivityAt = new Date().toISOString();
      invalidateSnapshot();
      await forcePersist();
      notify();
    }
    return ok({ left: true, preserved: Boolean(student) });
  });

  secureRoute(p('/questions'), 'GET', async (request) => {
    if (!session) return fail(503, 'No examination is open on the proctor phone.');
    const params = parseParams(request);
    const token = params.participation_token ?? parseBody(request.body).participation_token ?? '';
    if (token && session.transferredTokens?.[token]) {
      return fail(403, 'This examination was moved to another device.', { error_code: 'DEVICE_TRANSFERRED' });
    }
    if (token && session.removedStudents?.[token]) {
      const removedInfo = session.removedStudents[token];
      const isDeclined = removedInfo.reason.toLowerCase().includes('declined');
      return fail(403, isDeclined ? 'Your admission request was declined by the proctor.' : 'You have been removed from this examination session.', {
        error_code: isDeclined ? 'ADMISSION_DECLINED' : 'STUDENT_REMOVED',
        code: isDeclined ? 'ADMISSION_DECLINED' : 'STUDENT_REMOVED',
      });
    }
    const student = studentByToken(token);
    if (!student) return fail(404, 'You are no longer joined to this examination.');
    if (student.status === 'terminated' && !student.submissionConfirmed) {
      return fail(403, 'You have been removed from this examination session.');
    }
    if (student.approvalStatus === 'declined' || student.status === 'declined') {
      return fail(403, 'Your admission request was declined by the proctor.');
    }
    const roomFailure = await enforceStudentRoom(session, student);
    if (roomFailure) return roomFailure;
    if (student.submittedAt || student.status === 'finished') {
      return fail(403, 'Examination Already Completed: This examination has already been completed.');
    }
    if (session.status !== 'in_progress' && session.status !== 'lobby_open') {
      return fail(409, 'This examination is not active or has ended.');
    }
    const restoredOnQuestionsGet = restoreStudentPresenceOnRequest(session, student);
    invalidateSnapshot();
    if (restoredOnQuestionsGet) {
      await persist();
      notify();
    } else {
      notifyHeartbeatThrottled();
    }

    if (!_packCache) {
      _packCache = await OfflineStore.getPack();
      _builtQuestionsCache = null; // Invalidate built questions if pack changes
    }
    const pack = _packCache;
    if (!pack) return fail(500, 'Exam Pack Missing');

    // Replay this student's stored order + choice shuffle so a reload never reshuffles mid-exam.
    if (!_builtQuestionsCache) {
      console.log('[SERVER] Building exam questions cache...');
      _builtQuestionsCache = buildExamQuestions(pack);
    }
    const built = _builtQuestionsCache;
    const outgoing = questionsForStudent(student, built);
    if (!outgoing.length) {
      return fail(500, 'Question Bank Not Found');
    }
    console.log(`[SESSION] Student ${student.applicantCode} fetched questions. Count: ${outgoing.length}`);
    return ok({
      questions: outgoing,
      durationMinutes: session.durationMinutes,
      violationLimit: clampViolationLimit(session.violationLimit),
      answers: student.answers,
      flags: student.flags ?? {},
      currentIndex: student.currentIndex ?? 0,
      navMode: student.navMode ?? 'scroll',
      deadline: student.deadline ?? null,
      startedAt: student.startedAt,
      endsAt: session.endsAt ?? null,
      checkpoint_version: Number(student.answerRevision ?? 0),
      checkpoint_saved_at: student.answersUpdatedAt ?? null,
      examSet: student.examSet || 'Set 1',
      choiceMaps: student.choiceMaps ?? {},
    });
  });

  secureRoute(p('/questions'), 'POST', async (request) => {
    if (!session) return fail(503, 'No examination is open on the proctor phone.');
    const body = parseBody(request.body);
    const token = String(body.participation_token ?? parseParams(request).participation_token ?? '');
    if (token && session.transferredTokens?.[token]) {
      return fail(403, 'This examination was moved to another device.', { error_code: 'DEVICE_TRANSFERRED' });
    }
    if (token && session.removedStudents?.[token]) {
      const removedInfo = session.removedStudents[token];
      const isDeclined = removedInfo.reason.toLowerCase().includes('declined');
      return fail(403, isDeclined ? 'Your admission request was declined by the proctor.' : 'You have been removed from this examination session.', {
        error_code: isDeclined ? 'ADMISSION_DECLINED' : 'STUDENT_REMOVED',
        code: isDeclined ? 'ADMISSION_DECLINED' : 'STUDENT_REMOVED',
      });
    }
    const student = studentByToken(token);
    if (!student) return fail(404, 'You are no longer joined to this examination.');
    if (student.status === 'terminated' && !student.submissionConfirmed) {
      return fail(403, 'You have been removed from this examination session.');
    }
    if (student.approvalStatus === 'declined' || student.status === 'declined') {
      return fail(403, 'Your admission request was declined by the proctor.');
    }
    const roomFailure = await enforceStudentRoom(session, student);
    if (roomFailure) return roomFailure;
    if (student.submittedAt || student.status === 'finished') {
      return fail(403, 'Examination Already Completed: This examination has already been completed.');
    }
    if (session.status !== 'in_progress' && session.status !== 'lobby_open') {
      return fail(409, 'This examination is not active or has ended.');
    }
    const restoredOnQuestionsPost = restoreStudentPresenceOnRequest(session, student);
    invalidateSnapshot();
    if (restoredOnQuestionsPost) {
      await persist();
      notify();
    } else {
      notifyHeartbeatThrottled();
    }
    if (!_packCache) {
      _packCache = await OfflineStore.getPack();
      _builtQuestionsCache = null;
    }
    const pack = _packCache;
    if (!pack) return fail(500, 'Exam Pack Missing');
    if (!_builtQuestionsCache) {
      _builtQuestionsCache = buildExamQuestions(pack);
    }
    const outgoing = questionsForStudent(student, _builtQuestionsCache);
    if (!outgoing.length) return fail(500, 'Question Bank Not Found');
    return ok({
      questions: outgoing,
      durationMinutes: session.durationMinutes,
      violationLimit: clampViolationLimit(session.violationLimit),
      answers: student.answers,
      flags: student.flags ?? {},
      currentIndex: student.currentIndex ?? 0,
      navMode: student.navMode ?? 'scroll',
      deadline: student.deadline ?? null,
      startedAt: student.startedAt,
      endsAt: session.endsAt ?? null,
      checkpoint_version: Number(student.answerRevision ?? 0),
      checkpoint_saved_at: student.answersUpdatedAt ?? null,
      examSet: student.examSet || 'Set 1',
      choiceMaps: student.choiceMaps ?? {},
    });
  });

  secureRoute(p('/answers'), 'POST', async (request) => {
    if (!session) return fail(503, 'No examination is open on the proctor phone.');
    const body = parseBody(request.body);
    const token = String(body.participation_token ?? '');
    if (token && session.transferredTokens?.[token]) {
      return fail(403, 'This examination was moved to another device.', { error_code: 'DEVICE_TRANSFERRED' });
    }
    if (token && session.removedStudents?.[token]) {
      const removedInfo = session.removedStudents[token];
      const isDeclined = removedInfo.reason.toLowerCase().includes('declined');
      return fail(403, isDeclined ? 'Your admission request was declined by the proctor.' : 'You have been removed from this examination session.', {
        error_code: isDeclined ? 'ADMISSION_DECLINED' : 'STUDENT_REMOVED',
        code: isDeclined ? 'ADMISSION_DECLINED' : 'STUDENT_REMOVED',
      });
    }
    const student = studentByToken(token);
    if (!student) return fail(404, 'You are no longer joined to this examination.');
    if (student.status === 'terminated' && !student.submissionConfirmed) {
      return fail(403, 'You have been removed from this examination session.');
    }
    if (student.approvalStatus === 'declined' || student.status === 'declined') {
      return fail(403, 'Your admission request was declined by the proctor.');
    }
    const roomFailure = await enforceStudentRoom(session, student);
    if (roomFailure) return roomFailure;
    if (student.submittedAt || student.status === 'finished') {
      return fail(403, 'Examination Already Completed: Cannot modify answers for a submitted examination.');
    }

    const markAnsweringIfInProgress = () => {
      const restored = restoreStudentPresenceOnRequest(session!, student);
      if (
        session!.status === 'in_progress' &&
        !isProtectedStudentStatus(student) &&
        (student.approvalStatus ?? 'approved') === 'approved' &&
        (student.status === 'waiting' || student.status === 'disconnected')
      ) {
        student.status = 'taking_exam';
        student.startedAt = student.startedAt ?? new Date().toISOString();
        return true;
      }
      return restored;
    };

    if (body.choice_maps && typeof body.choice_maps === 'object' && (!student.choiceMaps || Object.keys(student.choiceMaps).length === 0)) {
      student.choiceMaps = body.choice_maps as Record<string, ChoiceDisplayMap>;
    }

    const answers = body.answers;
    if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
      return fail(422, 'Invalid answer checkpoint.');
    }
    const checkpoint = normalizeAnswerCheckpoint({
      answers: answers as Record<string, string | null>,
      revision: Number(body.checkpoint_version),
      savedAt:
        typeof body.checkpoint_saved_at === 'string'
          ? body.checkpoint_saved_at
          : undefined,
    });
    const currentRevision = Number(student.answerRevision ?? 0);
    if (!shouldApplyAnswerCheckpoint(currentRevision, checkpoint.revision)) {
      if (markAnsweringIfInProgress()) {
        invalidateSnapshot();
        await persist();
        notify();
      } else {
        invalidateSnapshot();
        notifyHeartbeatThrottled();
      }
      return ok({
        saved: Object.keys(student.answers).length,
        stale: true,
        checkpoint_version: currentRevision,
      });
    }
    student.answers = checkpoint.answers;
    if (body.flags && typeof body.flags === 'object' && !Array.isArray(body.flags)) {
      student.flags = Object.fromEntries(
        Object.entries(body.flags as Record<string, unknown>).map(([questionId, flagged]) => [
          questionId,
          flagged === true,
        ]),
      );
    }
    if (Number.isInteger(Number(body.current_index))) {
      student.currentIndex = Math.max(0, Number(body.current_index));
    }
    if (body.nav_mode === 'scroll' || body.nav_mode === 'one_at_a_time') {
      student.navMode = body.nav_mode;
    }
    if (body.deadline === null || typeof body.deadline === 'string') {
      student.deadline = body.deadline ?? null;
    }
    if (Number.isSafeInteger(checkpoint.revision)) {
      student.answerRevision = checkpoint.revision;
    }
    student.answersUpdatedAt = checkpoint.savedAt ?? new Date().toISOString();
    markAnsweringIfInProgress();
    const isFirstAnswersAfterTransfer = Boolean(student.pendingTransferPersist);
    if (isFirstAnswersAfterTransfer) {
      student.pendingTransferPersist = false;
      invalidateSnapshot();
      await forcePersist();
      notify();
    } else {
      invalidateSnapshot();
      scheduleCoalescedPersist();
      notify();
    }

    return ok({ saved: Object.keys(student.answers).length });
  });

  secureRoute(p('/submit'), 'POST', async (request) => {
    if (!session) return fail(503, 'No examination is open on the proctor phone.');
    const body = parseBody(request.body);
    const token = String(body.participation_token ?? '');
    if (token && session.transferredTokens?.[token]) {
      return fail(403, 'This examination was moved to another device.', { error_code: 'DEVICE_TRANSFERRED' });
    }
    if (token && session.removedStudents?.[token]) {
      const removedInfo = session.removedStudents[token];
      const isDeclined = removedInfo.reason.toLowerCase().includes('declined');
      return fail(403, isDeclined ? 'Your admission request was declined by the proctor.' : 'You have been removed from this examination session.', {
        error_code: isDeclined ? 'ADMISSION_DECLINED' : 'STUDENT_REMOVED',
        code: isDeclined ? 'ADMISSION_DECLINED' : 'STUDENT_REMOVED',
      });
    }
    const student = studentByToken(token);
    if (!student) return fail(404, 'You are no longer joined to this examination.');
    if (student.approvalStatus === 'declined' || student.status === 'declined') {
      return fail(403, 'Your admission request was declined by the proctor.');
    }
    restoreStudentPresenceOnRequest(session, student);

    if (body.choice_maps && typeof body.choice_maps === 'object' && (!student.choiceMaps || Object.keys(student.choiceMaps).length === 0)) {
      student.choiceMaps = body.choice_maps as Record<string, ChoiceDisplayMap>;
    }

    const rawFinalReason = typeof body.final_reason === 'string' ? body.final_reason.trim() : '';
    const requestedFinalReason: ExamTerminationReason =
      rawFinalReason === 'policy_violation' ||
      rawFinalReason === 'time_expired' ||
      rawFinalReason === 'proctor_terminated'
        ? rawFinalReason
        : 'submitted';

    const answers = body.answers;
    const submittedAnswers: Record<string, string | null> = {};
    if (answers && typeof answers === 'object') {
      for (const [questionId, choice] of Object.entries(
        answers as Record<string, unknown>,
      )) {
        submittedAnswers[questionId] =
          choice == null ? null : String(choice).trim().toUpperCase();
      }
    }

    const pack = await OfflineStore.getPack();
    if (!pack) return fail(500, 'Proctor phone has no exam pack.');

    // FIX 2 & FIX 3: Verify schedule ID and applicant code integrity before processing
    let numericScheduleId = Number(session.scheduleId);
    if (!Number.isInteger(numericScheduleId) || numericScheduleId <= 0) {
      // Re-resolve from pack
      numericScheduleId = resolveNumericScheduleId(
        session.scheduleId,
        pack,
        student.applicantCode,
        session.roomId,
      );
      if (numericScheduleId > 0) {
        session.scheduleId = numericScheduleId;
      }
    }

    if (!Number.isInteger(numericScheduleId) || numericScheduleId <= 0) {
      console.error(`[CRITICAL DATA INTEGRITY ERROR] Cannot process submission: session.scheduleId is invalid (${session.scheduleId}).`);
      return fail(500, 'System Error: Invalid examination schedule identifier on proctor server.');
    }

    if (!student.applicantCode || student.applicantCode.trim() === '') {
      console.error('[CRITICAL DATA INTEGRITY ERROR] Cannot process submission: missing student applicant code.');
      return fail(422, 'Validation Error: Student code is required for submission.');
    }

    const idempotencyKey = String(body.idempotency_key ?? '').trim();
    if (idempotencyKey.length < 8 || idempotencyKey.length > 120) {
      return fail(422, 'Validation Error: A valid submission attempt identifier is required.');
    }

    const queuedResults = await OfflineStore.getResults();
    const { matchQueuedResult } = await import(
      '@/features/synchronization/services/resultQueueIdentity'
    );
    const queuedMatch = matchQueuedResult(queuedResults, {
      localId: idempotencyKey,
      applicantCode: student.applicantCode,
      scheduleId: numericScheduleId,
      answers: submittedAnswers,
    });
    if (queuedMatch.kind === 'duplicate') {
      const existingResult = queuedMatch.result;
      student.submittedAt = existingResult.submitted_at || new Date().toISOString();
      student.lastActivityAt = student.submittedAt;
      student.status = 'finished';
      student.submissionConfirmed = true;
      if (!student.terminationReason || (student.terminationReason === 'submitted' && requestedFinalReason !== 'submitted')) {
        student.terminationReason = requestedFinalReason;
      }
      invalidateSnapshot();
      await persist();
      notify();
      return ok({ submitted: true, alreadySubmitted: true });
    }
    if (queuedMatch.kind === 'conflict') {
      return fail(409, 'A different finalized answer set is already recorded for this examination. Keep this submission saved and ask the proctor to verify it.');
    }
    if (student.submissionConfirmed) {
      const recorded = queuedResults.find((row) =>
        row.applicant_code.trim().toUpperCase() === student.applicantCode.trim().toUpperCase() &&
        Number(row.examination_schedule_id) === numericScheduleId,
      );
      if (recorded && student.submittedAt && student.answers) {
        const sameAnswers = matchQueuedResult([recorded], {
          localId: recorded.local_id,
          applicantCode: student.applicantCode,
          scheduleId: numericScheduleId,
          answers: submittedAnswers,
        }).kind === 'duplicate';
        if (sameAnswers) {
          return ok({ submitted: true, alreadySubmitted: true, submittedAt: student.submittedAt });
        }
      }
      return fail(409, 'A different finalized answer set is already recorded for this examination. Keep this submission saved and ask the proctor to verify it.');
    }

    const roomFailure = await enforceStudentRoom(session, student);
    if (roomFailure) return roomFailure;

    student.answers = submittedAnswers;
    const graded = grade(pack, answersForGrading(student));
    const now = new Date().toISOString();

    const assignedExamSet = student.assignedExamSet || pack.registrations.find(
      (registration) => Number(registration.id) === Number(student.registrationId),
    )?.exam_set?.trim() || undefined;
    const queuedRow = {
      local_id: idempotencyKey,
      applicant_code: student.applicantCode.trim(),
      examination_schedule_id: numericScheduleId,
      examination_room_id: session.roomId,
      question_bank_id: resolvePackQuestionBankId(pack),
      applicant_name: student.fullName,
      attendance_status: 'present',
      exam_set: assignedExamSet,
      violation_count: student.violationCount ?? 0,
      ...graded,
      submitted_at: now,
      synced: false,
      sync_status: 'pending' as const,
      sync_error: null,
    };

    if (!Number.isInteger(queuedRow.examination_schedule_id) || queuedRow.examination_schedule_id <= 0) {
      console.error(
        `[CRITICAL INTEGRITY ERROR] Refusing to queue result with non-positive schedule ID (applicant: ${queuedRow.applicant_code}, schedule: ${queuedRow.examination_schedule_id})`,
      );
      return fail(500, 'Critical Integrity Failure: Refused to store result with invalid schedule ID.');
    }

    await OfflineStore.queueResult(queuedRow);

    // Only mark the student complete after the durable result queue accepts it.
    student.submittedAt = now;
    student.lastActivityAt = now;
    student.score = graded.score;
    student.submissionConfirmed = true;
    if (student.status !== 'terminated') student.status = 'finished';
    if (!student.terminationReason || (student.terminationReason === 'submitted' && requestedFinalReason !== 'submitted')) {
      student.terminationReason = requestedFinalReason;
    }

    invalidateSnapshot();
    await forcePersist();
    notify();

    console.log(`[SUBMISSION] Student ${student.applicantCode} submitted successfully.`);
    console.log('[SERVER] Data stored successfully.');
    // Score is deliberately not returned: results are released by the admin.
    return ok({ submitted: true, items_total: graded.items_total });
  });

  secureRoute(p('/violation'), 'POST', async (request) => {
    if (!session) return fail(503, 'No examination is open on the proctor phone.');
    const body = parseBody(request.body);
    const token = String(body.participation_token ?? '');
    if (token && session.transferredTokens?.[token]) {
      return fail(403, 'This examination was moved to another device.', { error_code: 'DEVICE_TRANSFERRED' });
    }
    const student = studentByToken(token);
    if (!student) return fail(404, 'You are no longer joined to this examination.');

    const clientEventId = typeof body.local_event_id === 'string'
      ? body.local_event_id.trim()
      : '';
    const type = typeof body.type === 'string' ? body.type.trim() : '';
    const rawMessage = body.message;
    const rawAttemptRef = body.attempt_ref;
    const rawDeviceId = body.device_id;
    const rawOccurredAt = body.occurred_at;
    const validTypes = ALLOWED_SECURITY_INCIDENT_TYPES;
    if (
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(clientEventId) ||
      !validTypes.has(type) ||
      (rawMessage != null && (typeof rawMessage !== 'string' || rawMessage.length > 500)) ||
      (rawAttemptRef != null && (typeof rawAttemptRef !== 'string' || !/^[0-9a-f]{64}$/i.test(rawAttemptRef))) ||
      (rawDeviceId != null && (typeof rawDeviceId !== 'string' || rawDeviceId.length > 120)) ||
      (rawOccurredAt != null && (typeof rawOccurredAt !== 'string' || !Number.isFinite(Date.parse(rawOccurredAt))))
    ) {
      return fail(422, 'Invalid security incident data.');
    }

    const providedDeviceId = typeof rawDeviceId === 'string' ? rawDeviceId.trim() : '';
    const attemptRef = typeof rawAttemptRef === 'string' ? rawAttemptRef.toLowerCase() : null;
    const message = typeof rawMessage === 'string' ? rawMessage.slice(0, 500) || null : null;
    const occurredAt = typeof rawOccurredAt === 'string' ? new Date(rawOccurredAt).toISOString() : new Date().toISOString();
    const existing = session.violations.find((violation) => violation.clientEventId === clientEventId);
    if (existing) {
      if (
        existing.type !== type ||
        existing.message !== message ||
        existing.attemptRef !== attemptRef ||
        existing.deviceId !== (providedDeviceId || student.deviceId || null)
      ) {
        return fail(409, 'This incident ID was already used with different incident data.');
      }
      if (
        existing.kind !== 'audit' &&
        COUNTED_VIOLATION_TYPES.has(existing.type) &&
        student.violationCount >= clampViolationLimit(session.violationLimit)
      ) {
        student.status = 'terminated';
        student.terminationReason = 'policy_violation';
        await forcePersist();
        notify();
      }
      return ok({
        acknowledged: true,
        violation_id: existing.id,
        violation_count: student.violationCount,
        counts_as_violation: existing.kind !== 'audit' && COUNTED_VIOLATION_TYPES.has(existing.type),
        duplicate: true,
        lobby_status: student.status,
      });
    }

    if (student.deviceId && providedDeviceId && student.deviceId !== providedDeviceId) {
      return fail(403, 'Security incident device does not match the joined device.');
    }

    const isOfficialViolation =
      COUNTED_VIOLATION_TYPES.has(type) &&
      session.status === 'in_progress' &&
      !student.submittedAt &&
      student.violationCount < clampViolationLimit(session.violationLimit);
    const violationCount = isOfficialViolation ? student.violationCount + 1 : student.violationCount;
    const violation: PeerViolation = {
      id: ++session.violationSeq,
      clientEventId,
      registration_id: student.registrationId,
      studentName: student.fullName,
      studentId: student.applicantCode,
      type,
      kind: isOfficialViolation ? 'violation' : 'audit',
      message,
      attemptRef,
      deviceId: providedDeviceId || student.deviceId || null,
      violationCount,
      occurredAt,
    };
    student.violationCount = violationCount;
    if (isOfficialViolation && violationCount >= clampViolationLimit(session.violationLimit)) {
      // The proctor is authoritative for the LAN exam: lock this student out
      // as soon as the third distinct unpin is durably recorded.
      student.status = 'terminated';
      student.terminationReason = 'policy_violation';
      student.lastActivityAt = violation.occurredAt;
    }
    student.lastActivityAt = violation.occurredAt;
    session.violations.push(violation);
    invalidateSnapshot();
    await forcePersist();
    notify();

    return ok({
      acknowledged: true,
      violation_id: violation.id,
      violation_count: violationCount,
      counts_as_violation: isOfficialViolation,
      duplicate: false,
      lobby_status: student.status,
    });
  });

  secureRoute(p('/heartbeat'), 'POST', async (request) => {
    if (!session) return fail(503, 'No examination is open on the proctor phone.');
    const body = parseBody(request.body);
    const token = String(body.participation_token ?? '');
    const providedDeviceId = String(body.device_id ?? '').trim();
    if (token && session.removedStudents?.[token]) {
      const removedInfo = session.removedStudents[token];
      const isDeclined = removedInfo.reason.toLowerCase().includes('declined');
      return fail(403, isDeclined ? 'Your admission request was declined by the proctor.' : 'You have been removed from this examination session.', {
        error_code: isDeclined ? 'ADMISSION_DECLINED' : 'STUDENT_REMOVED',
        code: isDeclined ? 'ADMISSION_DECLINED' : 'STUDENT_REMOVED',
      });
    }
    if (token && session.transferredTokens?.[token]) {
      return fail(403, 'This examination was moved to another device.', { error_code: 'DEVICE_TRANSFERRED' });
    }
    const student = studentByToken(token);
    if (__DEV__) {
      console.info('[RECONNECT TRACE] proctor heartbeat check', {
        host: hostIp,
        port: PEER_PORT,
        tokenPresent: Boolean(token),
        participationFound: Boolean(student),
        deviceIdReceived: Boolean(providedDeviceId),
        deviceIdMatches:
          Boolean(student?.deviceId) && Boolean(providedDeviceId) && student?.deviceId === providedDeviceId,
        roomStatus: session.status,
      });
    }
    if (!student) return fail(403, 'You are no longer joined to this examination.');
    if (!student.submissionConfirmed) {
      const roomFailure = await enforceStudentRoom(session, student);
      if (roomFailure) return roomFailure;
    }
    if (providedDeviceId && student.deviceId && providedDeviceId !== student.deviceId) {
      if (student.transferGrant?.used) {
        return fail(403, 'This examination was moved to another device.', { error_code: 'DEVICE_TRANSFERRED' });
      }
      return fail(403, 'This examination participation is reserved for another device.');
    }
    if (student.status === 'terminated' && !student.submissionConfirmed) {
      return fail(403, 'You have been removed from this examination session.');
    }
    if ((student.status === 'declined' || student.approvalStatus === 'declined') && !student.submissionConfirmed) {
      return fail(403, 'Your admission request was declined by the proctor.', {
        error_code: 'ADMISSION_DECLINED',
        code: 'ADMISSION_DECLINED',
      });
    }
    const statusRestored = restoreStudentPresenceOnRequest(session, student, providedDeviceId);

    const nextPercent = body.download_percent != null
      ? Math.max(0, Math.min(100, Number(body.download_percent) || 0))
      : student.downloadPercent ?? 0;
    const nextHash = body.hash_verified != null ? body.hash_verified === true : Boolean(student.hashVerified);
    const nextModule = body.module_ready != null
      ? body.module_ready === true
      : Boolean(student.moduleReady);
    const nextReady = nextModule && nextHash && nextPercent >= 100;

    let changed = statusRestored ||
      student.downloadPercent !== nextPercent ||
      student.hashVerified !== nextHash ||
      student.moduleReady !== nextModule ||
      student.isReady !== nextReady;

    student.downloadPercent = nextPercent;
    student.hashVerified = nextHash;
    student.moduleReady = nextModule;
    student.isReady = nextReady;
    if (typeof body.package_hash === 'string' && body.package_hash.trim()) {
      student.packageHash = body.package_hash.trim();
    }

    const ack = String(body.start_ack ?? body.phase ?? '').toLowerCase();
    if (ack === 'received' || ack === 'entered') {
      if ((student.approvalStatus ?? 'approved') === 'approved') {
        applyStartAck(student, ack as 'received' | 'entered');
        changed = true;
      }
    }

    invalidateSnapshot();
    if (changed) {
      await persist();
      notify();
    } else {
      notifyHeartbeatThrottled();
    }

    const serverNow = new Date().toISOString();
    const effectiveEndsAt = session.endsAt ?? (session.startedAt && session.durationMinutes
      ? new Date(new Date(session.startedAt).getTime() + session.durationMinutes * 60_000).toISOString()
      : null);

    return ok({
      status: session.status,
      roomStatus: session.status,
      emergencySuspended: Boolean(session.emergencySuspendedAt),
      emergencySuspendedAt: session.emergencySuspendedAt ?? null,
      emergencyReason: session.emergencyReason ?? null,
      remainingSeconds: remainingSeconds(session),
      isReady: student.isReady,
      submissionConfirmed: Boolean(student.submissionConfirmed && student.submittedAt),
      submittedAt: student.submissionConfirmed ? student.submittedAt : null,
      authorityStatus: authorityOf(session.status),
      startPhase: student.startPhase,
      startSeq: session.startSeq ?? 0,
      myStatus: student.status,
      terminationReason: student.terminationReason ?? null,
      approvalStatus: student.approvalStatus ?? 'approved',
      violationCount: student.violationCount,
      violationLimit: clampViolationLimit(session.violationLimit),
      serverTime: serverNow,
      startedAt: session.startedAt,
      startAt: session.startAt ?? session.startedAt,
      endsAt: effectiveEndsAt,
      durationMinutes: session.durationMinutes,
    });
  });

  secureRoute(p('/ack-start'), 'POST', async (request) => {
    if (!session) return fail(503, 'No examination is open on the proctor phone.');
    const body = parseBody(request.body);
    const token = String(body.participation_token ?? '');
    if (token && session.transferredTokens?.[token]) {
      return fail(403, 'This examination was moved to another device.', { error_code: 'DEVICE_TRANSFERRED' });
    }
    if (token && session.removedStudents?.[token]) {
      const removedInfo = session.removedStudents[token];
      const isDeclined = removedInfo.reason.toLowerCase().includes('declined');
      return fail(403, isDeclined ? 'Your admission request was declined by the proctor.' : 'You have been removed from this examination session.', {
        error_code: isDeclined ? 'ADMISSION_DECLINED' : 'STUDENT_REMOVED',
        code: isDeclined ? 'ADMISSION_DECLINED' : 'STUDENT_REMOVED',
      });
    }
    const student = studentByToken(token);
    if (!student) return fail(404, 'You are no longer joined to this examination.');
    if (student.status === 'terminated' && !student.submissionConfirmed) {
      return fail(403, 'You have been removed from this examination session.');
    }
    if (student.status === 'declined' || student.approvalStatus === 'declined') {
      return fail(403, 'Your admission request was declined by the proctor.', {
        error_code: 'ADMISSION_DECLINED',
        code: 'ADMISSION_DECLINED',
      });
    }
    if ((student.approvalStatus ?? 'approved') !== 'approved') {
      return fail(403, 'Your admission request has not been approved by the proctor.');
    }
    const roomFailure = await enforceStudentRoom(session, student);
    if (roomFailure) return roomFailure;
    const phase = String(body.phase ?? 'received') === 'entered' ? 'entered' : 'received';
    restoreStudentPresenceOnRequest(session, student);
    applyStartAck(student, phase);
    invalidateSnapshot();
    await persist();
    notify();
    return ok({
      acknowledged: true,
      phase: student.startPhase,
      status: session.status,
      authorityStatus: authorityOf(session.status),
    });
  });

  secureRoute(p('/allow-reconnect'), 'POST', async (request) => {
    if (!session) return fail(503, 'No examination is open on the proctor phone.');
    const body = parseBody(request.body);
    const registrationId = Number(body.registration_id ?? 0);
    const student = session.students[registrationId];
    if (!student) return fail(404, 'Student not found.');
    const roomFailure = await enforceStudentRoom(session, student);
    if (roomFailure) return roomFailure;

    const pin = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = new Date(Date.now() + 15 * 60000).toISOString(); // 15 mins

    student.reconnectCode = pin;
    student.reconnectCodeExpiresAt = expiresAt;
    student.transferGrant = {
      pin,
      expiresAt,
      used: false,
      failedAttempts: 0,
    };
    clearTransferPinLockout();

    console.log('[SERVER] Issued reconnect PIN for a participation.');

    invalidateSnapshot();
    await forcePersist();
    notify();

    return ok({
      reconnect_code: pin,
      expires_at: expiresAt,
      student_name: student.fullName
    });
  });

  /**
   * Proctor-only: issue a 6-digit device-transfer PIN so a student can join on
   * a NEW phone via the passkey screen. The PIN is unique among active grants
   * in this room, expires after 10 minutes, and is single-use.
   */
  secureRoute(p('/transfer-grant'), 'POST', async (request) => {
    if (!session) return fail(503, 'No examination is open on the proctor phone.');
    const body = parseBody(request.body);
    const registrationId = Number(body.registration_id ?? 0);
    try {
      const grant = await PeerExamServer.createTransferGrant(registrationId);
      if (!grant) return fail(404, 'Student not found in this room.');
      return ok({
        pin: grant.pin,
        expires_at: grant.expiresAt,
        student_name: grant.studentName,
      });
    } catch (err: any) {
      return fail(403, err?.message || 'Unable to create transfer grant.');
    }
  });

  secureRoute(p('/clear-transfer-lockout'), 'POST', async () => {
    if (!session) return fail(503, 'No examination is open on the proctor phone.');
    const snap = await PeerExamServer.clearTransferPinLockout();
    return ok({ success: true, lobby: snap });
  });

  secureRoute(p('/reconnect'), 'POST', async (request) => {
    if (!session) return fail(503, 'No examination is open on the proctor phone.');
    const body = parseBody(request.body);
    const token = String(body.participation_token ?? '');
    const pin = String(body.reconnect_code ?? '').trim();

    const student = studentByToken(token);
    if (!student) return fail(404, 'Session not found. Please scan the QR again.');
    const roomFailure = await enforceStudentRoom(session, student);
    if (roomFailure) return roomFailure;
    if ((student.approvalStatus ?? 'approved') !== 'approved') {
      return fail(403, 'Your admission request has not been approved by the proctor.');
    }

    if (!student.reconnectCode || student.reconnectCode !== pin) {
      return fail(403, 'Invalid reconnect PIN. Please ask the Proctor for a new PIN.');
    }

    const now = new Date().toISOString();
    if (student.reconnectCodeExpiresAt && student.reconnectCodeExpiresAt < now) {
      return fail(403, 'Reconnect PIN has expired. Please ask the Proctor for a new PIN.');
    }

    // Clear PIN and resume status
    student.reconnectCode = null;
    student.reconnectCodeExpiresAt = null;
    if (student.transferGrant) {
      student.transferGrant.used = true;
    }
    student.lastActivityAt = now;
    if (student.status === 'disconnected') {
      student.status = 'taking_exam';
    }

    console.log('[SERVER] Participation reconnected with a PIN.');

    invalidateSnapshot();
    await forcePersist();
    notify();

    return ok({ success: true, status: student.status });
  });
}

type HostNetworkIdentity = {
  ip: string | null;
  /** SSID/BSSID/type/IP signature used only to decide whether to rebind. */
  key: string | null;
  wifiSsid: string | null;
  wifiBssid: string | null;
};

function cleanNetworkLabel(value: unknown): string | null {
  const cleaned = String(value ?? '').replace(/^"|"$/g, '').trim();
  if (!cleaned || /^<?unknown\s*ssid>?$/i.test(cleaned) || cleaned === '02:00:00:00:00:00') {
    return null;
  }
  return cleaned;
}

/**
 * Read the current host interface as one transaction.  expo-network exposes
 * the address through `resolveWifiLanIp`; SSID/BSSID are optional native
 * fields, so their absence must never prevent offline hosting.
 */
async function resolveHostNetwork(): Promise<HostNetworkIdentity> {
  const lan = await resolveWifiLanIp();
  let type = lan.type ? String(lan.type) : '';
  let wifiSsid: string | null = null;
  let wifiBssid: string | null = null;
  try {
    const net = await Network.getNetworkStateAsync();
    type = net.type ? String(net.type) : type;
    const details = (net as { details?: { ssid?: string | null; bssid?: string | null } }).details;
    wifiSsid = cleanNetworkLabel((net as { ssid?: string | null }).ssid ?? details?.ssid);
    wifiBssid = cleanNetworkLabel((net as { bssid?: string | null }).bssid ?? details?.bssid);
  } catch {
    // Keep the IP-only identity.  The listener can still follow DHCP changes.
  }

  const ip = lan.ip;
  const keyParts = [type, wifiSsid ?? '', wifiBssid ?? '', ip ?? ''];
  const key = keyParts.some(Boolean) ? keyParts.join('|') : null;
  return { ip, key, wifiSsid, wifiBssid };
}

async function refreshPeerHostIp(): Promise<string | null> {
  const network = await resolveHostNetwork();
  const ip = network.ip;
  const previousHost = hostIp;
  const previousNetworkKey = hostNetworkKey;
  const networkIdentityChanged = previousNetworkKey !== network.key;
  const action = peerListenerRecoveryAction({
    hasActiveSession: Boolean(session && session.status !== 'ended'),
    previousHost,
    nextHost: ip,
    listenerState,
    previousNetworkKey,
    nextNetworkKey: network.key,
  });

  hostIp = ip;
  hostNetworkKey = network.key;

  if (session && (ip !== previousHost || networkIdentityChanged)) {
    // Make the new Wi-Fi identity visible to discovery before the listener
    // accepts clients on the rebound interface.
    session.wifiSsid = network.wifiSsid;
    session.wifiBssid = network.wifiBssid;
    await persist();
  }

  if (action === 'mark_unavailable') {
    const mod = loadHttpServer();
    try {
      mod?.stop();
    } catch {
      // The old interface may already have removed the native socket.
    }
    listenerState = 'unavailable';
    running = false;
    routesRegistered = false;
    invalidateSnapshot();
    notify();
  } else if (action === 'rebind') {
    const mod = loadHttpServer();
    if (!mod) throw new Error('The local examination server is unavailable.');

    listenerState = 'reconnecting';
    running = false;
    notify();
    try {
      mod.stop();
    } catch {
      // A listener lost with the old interface can already be closed.
    }
    try {
      bindPeerListener(mod);
      const listenerLive = await waitForPeerListenerLive(2_000);
      if (!listenerLive) {
        throw new Error('The local examination server did not become available after rebinding.');
      }
    } catch (error) {
      // Preserve the session and let the active monitor retry the rebind.
      listenerState = 'unavailable';
      running = false;
      routesRegistered = false;
      notify();
      console.warn('[PEER SERVER] LAN listener rebind will be retried:', error);
    }
  }

  if (ip !== previousHost || action !== 'none') {
    invalidateSnapshot();
    notify();
    if (__DEV__) {
      console.log('[PROCTOR NETWORK] host address refreshed', {
        previousIp: previousHost,
        currentIp: ip,
        previousNetworkKey,
        currentNetworkKey: network.key,
        qrIp: ip,
        listenerAction: action,
        listenerState,
        serverRunning: running,
        port: PEER_PORT,
      });
    }
  }
  return ip;
}

/**
 * FIX 1 & FIX 3: Resolve real positive integer schedule ID from pack or string keys.
 * Never allows NaN or scheduleId <= 0 to pass into peer sessions or queued results.
 */
export function resolveNumericScheduleId(
  rawScheduleId: string | number,
  pack: OfflinePack | null,
  applicantCode?: string,
  roomId?: number | null,
): number {
  if (!rawScheduleId) return 0;

  const str = String(rawScheduleId).trim();
  const stripped = str.replace(/^offline-/, '');

  // 1. Direct positive integer (e.g. 12 or "12")
  const directNum = Number(stripped);
  if (Number.isInteger(directNum) && directNum > 0) {
    if (!pack?.schedules?.length) return directNum;
    const exists = pack.schedules.find((s) => Number(s.id) === directNum);
    if (exists) return directNum;
  }

  if (!pack || !pack.schedules || !pack.schedules.length) {
    return Number.isInteger(directNum) && directNum > 0 ? directNum : 0;
  }

  // 2. Composite date key: "date-YYYY-MM-DD-title-slug"
  if (stripped.startsWith('date-')) {
    const date = stripped.substring(5, 15); // "2026-08-25"
    const titleSlug = stripped.substring(16).replace(/-/g, ' ').toLowerCase();

    let candidates = pack.schedules.filter((s) => {
      const sDate = (s.exam_date || '').trim();
      const sTitle = (s.title || 'Entrance Examination').trim().toLowerCase();
      return sDate === date && (sTitle === titleSlug || titleSlug.includes(sTitle) || sTitle.includes(titleSlug));
    });

    if (!candidates.length) {
      candidates = pack.schedules.filter((s) => (s.exam_date || '').trim() === date);
    }

    if (roomId != null) {
      const roomCandidates = candidates.filter((schedule) =>
        (schedule.rooms ?? []).some(
          (room) => Number(room.id) === roomId || Number(room.room_id) === roomId,
        ),
      );
      if (roomCandidates.length) candidates = roomCandidates;
    }

    if (applicantCode) {
      const applicant = pack.applicants.find(
        (row) => row.applicant_code.trim().toUpperCase() === applicantCode.trim().toUpperCase(),
      );
      if (!applicant) return 0;
      const assignedScheduleIds = new Set(
        pack.registrations
          .filter((registration) => Number(registration.applicant_id) === Number(applicant.id))
          .map((registration) => Number(registration.examination_schedule_id)),
      );
      candidates = candidates.filter((schedule) => assignedScheduleIds.has(Number(schedule.id)));
    }

    return candidates.length === 1 ? Number(candidates[0].id) : 0;
  }

  // 3. Fallback: match by schedule.id string in pack
  const foundByStringId = pack.schedules.find((s) => String(s.id) === stripped);
  if (foundByStringId && Number.isInteger(Number(foundByStringId.id)) && Number(foundByStringId.id) > 0) {
    return Number(foundByStringId.id);
  }

  // 4. Single-schedule pack fallback
  if (pack.schedules.length === 1 && Number.isInteger(Number(pack.schedules[0].id)) && Number(pack.schedules[0].id) > 0) {
    return Number(pack.schedules[0].id);
  }

  return 0;
}

export const PeerExamServer = {
  isSupported: isPeerHostingSupported,

  setProctorForeground(isForeground: boolean): void {
    proctorAppForeground = isForeground;
  },

  subscribe(listener: () => void): () => void {
    listeners.push(listener);
    return () => {
      listeners = listeners.filter((fn) => fn !== listener);
    };
  },

  info(): {
    running: boolean;
    listenerState: PeerListenerState;
    host: string | null;
    port: number;
    code: string | null;
    status: PeerSessionState['status'] | null;
  } {
    return {
      running,
      listenerState,
      host: hostIp,
      port: PEER_PORT,
      code: session?.examCode ?? null,
      status: session?.status ?? null,
    };
  },

  /** Restore a session after the proctor app was killed mid-examination. */
  async restoreNow(): Promise<boolean> {
    if (!session) {
      const saved = await OfflineStore.getPeerSession<PeerSessionState>();
      if (!saved) return false;
      session = saved;
      delete (session as PeerSessionState & { hostIp?: string | null }).hostIp;
      session.startAt = session.startAt ?? session.startedAt;
      session.violationLimit = clampViolationLimit(session.violationLimit);
      session.startSeq = Number(session.startSeq ?? (session.status === 'in_progress' ? 1 : 0));
      // Keep the values captured when the room started. In particular, the
      // timer is derived from the original startedAt + durationMinutes.
      session.students = session.students ?? {};
      session.violations = session.violations ?? [];
      session.violations = session.violations.filter(
        (violation) =>
          violation.kind === 'audit' ||
          ALLOWED_SECURITY_INCIDENT_TYPES.has(violation.type),
      );
      session.violationSeq = Math.max(
        Number(session.violationSeq ?? 0),
        ...session.violations.map((violation) => Number(violation.id) || 0),
      );
      session.tokenMap = Object.fromEntries(
        Object.values(session.students).map((student) => [student.token, student.registrationId]),
      );
      const sessionLimit = clampViolationLimit(session.violationLimit);
      for (const student of Object.values(session.students || {})) {
        student.violationCount = Math.min(sessionLimit, session.violations.filter(
          (violation) =>
            violation.kind !== 'audit' &&
            COUNTED_VIOLATION_TYPES.has(violation.type) &&
            violation.registration_id === student.registrationId,
        ).length);
        student.answers = student.answers ?? {};
        student.flags = student.flags ?? {};
        student.currentIndex = Number.isInteger(student.currentIndex) ? student.currentIndex : 0;
        student.navMode = student.navMode === 'one_at_a_time' ? 'one_at_a_time' : 'scroll';
        student.deadline = student.deadline ?? null;
        student.answerRevision = Number.isSafeInteger(student.answerRevision)
          ? student.answerRevision
          : 0;
        student.answersUpdatedAt = student.answersUpdatedAt ?? null;
        student.downloadPercent = Number(student.downloadPercent ?? (student.isReady ? 100 : 0));
        student.hashVerified = Boolean(student.hashVerified ?? student.isReady);
        student.moduleReady = Boolean(student.moduleReady ?? student.isReady);
        student.startPhase =
          student.startPhase ?? (student.status === 'taking_exam' ? 'entered' : 'waiting');
      }
    }

    // Ended sessions are loaded into memory for viewing, but we don't
    // restart the HTTP server for them.
    if (session.status === 'ended') return true;

    // Encrypted state alone is not enough — restart HTTP so students can reconnect.
    const mod = loadHttpServer();
    if (!mod) return Boolean(session);

    const restoredNetwork = await resolveHostNetwork();
    hostIp = restoredNetwork.ip;
    hostNetworkKey = restoredNetwork.key;
    session.wifiSsid = restoredNetwork.wifiSsid;
    session.wifiBssid = restoredNetwork.wifiBssid;
    let listenerLive = false;
    try {
      listenerLive = await ensurePeerListenerBound(mod);
    } catch (error) {
      running = false;
      listenerState = 'stopped';
      routesRegistered = false;
      notify();
      console.error('[PEER RESTORE] Failed to rebind the LAN listener:', error);
      return false;
    }

    if (!listenerLive) {
      listenerState = 'unavailable';
      running = false;
      routesRegistered = false;
      notify();
    }

    // Pre-warm questions cache into memory
    if (!_packCache) {
      void OfflineStore.getPack().then((p) => {
        if (p) {
          _packCache = p;
          _builtQuestionsCache = buildExamQuestions(p);
        }
      });
    }

    if (session.status === 'in_progress') {
      startExamWatchdog();
    }

    await ExamSecurityService.startExamHostKeepAlive();

    await persist();
    notify();
    if (__DEV__) {
      console.info('[PEER RESTORE] room restored and listener rebound', {
        host: hostIp,
        port: PEER_PORT,
        roomStatus: session.status,
        participationCount: Object.keys(session.students).length,
        tokenCount: Object.keys(session.tokenMap).length,
        reconnectPinCount: Object.values(session.students).filter((student) => Boolean(student.reconnectCode)).length,
        answerCount: Object.values(session.students).reduce(
          (count, student) => count + Object.keys(student.answers ?? {}).length,
          0,
        ),
        startedAt: session.startedAt,
        durationMinutes: session.durationMinutes,
      });
    }
    return true;
  },

  async restore(): Promise<boolean> {
    if (peerRestoreInFlight) return peerRestoreInFlight;
    peerRestoreInFlight = this.restoreNow().finally(() => {
      peerRestoreInFlight = null;
    });
    return peerRestoreInFlight;
  },

  async start(input: {
    scheduleId: string | number;
    roomId: string | number | null;
    examCode: string;
  }): Promise<{ host: string | null; port: number; qrValue: string }> {
    const mod = loadHttpServer();
    if (!mod) {
      throw new Error(
        'This build cannot host an examination. Peer mode needs a development build (Expo Go and the web preview do not include the local server).',
      );
    }

    const pack: OfflinePack | null = await OfflineStore.getPack();
    if (!pack) {
      throw new Error(
        'Download the exam pack first. The proctor phone serves the students from it.',
      );
    }

    // Pre-warm in-memory questions cache immediately on server boot
    _packCache = pack;
    _builtQuestionsCache = buildExamQuestions(pack);
    console.log(`[SERVER] Pre-warmed ${_builtQuestionsCache.length} questions into memory cache.`);

    // FIX 1: Eliminate NaN Schedule IDs. Resolve real numeric ID from pack.
    const roomId =
      input.roomId != null && String(input.roomId).trim() !== ''
        ? Number(input.roomId)
        : null;
    const scheduleId = resolveNumericScheduleId(input.scheduleId, pack, undefined, roomId);
    if (!Number.isInteger(scheduleId) || scheduleId <= 0) {
      throw new Error(
        `CRITICAL INTEGRITY FAILURE: Unable to resolve a valid numeric examination schedule ID for "${input.scheduleId}". Examination cannot be started.`,
      );
    }

    const schedule = pack.schedules.find((candidate) => Number(candidate.id) === scheduleId);
    const openedRooms = await OfflineStore.getOpenedRooms();
    const roomKey = OfflineStore.roomKey(scheduleId, roomId ?? 0);
    const locallyClaimed = ['lobby_open', 'in_progress'].includes(openedRooms[roomKey]?.status);
    const existingInMemorySession = Boolean(
      session &&
      session.scheduleId === scheduleId &&
      session.roomId === roomId &&
      session.status !== 'ended',
    );
    const assignedStudentCount = countOfflineAssignedStudents(
      pack.registrations,
      scheduleId,
      roomId,
    );
    const hostRoomDecision = validateOfflineHostRoom({
      schedule,
      authority: { scheduleId, roomId },
      assignedStudentCount,
      hasExistingActiveSession: locallyClaimed || existingInMemorySession,
    });
    if (!hostRoomDecision.ok) {
      throw new Error(hostRoomDecision.message);
    }
    const hasOtherActiveRoom = Object.entries(openedRooms).some(
      ([key, value]) =>
        key !== roomKey && (value.status === 'lobby_open' || value.status === 'in_progress'),
    );
    const proctorRoomDecision = validateOfflineProctorRoom({
      authorization: pack.authorization,
      schedule,
      authority: { scheduleId, roomId },
      locallyClaimed,
      hasOtherActiveRoom,
      assignedStudentCount,
      hasExistingActiveSession: locallyClaimed || existingInMemorySession,
    });
    if (!proctorRoomDecision.ok) {
      throw new Error(proctorRoomDecision.message);
    }

    const reopening =
      session &&
      session.scheduleId === scheduleId &&
      session.roomId === roomId &&
      session.status !== 'ended' &&
      session.examCode === normalizeExaminationCode(input.examCode);
    const availability = getProctorScheduleAvailability(
      {
        date: schedule?.exam_date || '',
        startTime: schedule?.start_time,
        endTime: schedule?.end_time,
        timeLabel: schedule?.time_slot,
      },
      Date.now(),
    );
    if (!reopening && availability !== 'available') {
      const opensAt = formatScheduleOpeningTime({
        date: schedule?.exam_date || '',
        startTime: schedule?.start_time,
        timeLabel: schedule?.time_slot,
      });
      throw new Error(
        availability === 'too_early'
          ? opensAt
            ? `The room opens at ${opensAt}.`
            : 'The room is not available yet. Wait until the schedule opens.'
          : availability === 'ended'
            ? 'This examination schedule has ended.'
            : availability === 'not_available'
              ? "Only today's examination schedule can be opened."
              : 'This examination schedule has an invalid time window.',
      );
    }

    const previousHost = hostIp;
    const previousNetworkKey = hostNetworkKey;
    const lan = await resolveHostNetwork();
    let refreshedForReopen = false;
    // A route/open-lobby call can race the global network monitor. If this is
    // the same active room but the interface changed first, run the normal
    // serialized recovery before returning a QR for the new address.
    if (
      reopening &&
      (lan.ip !== previousHost || lan.key !== previousNetworkKey)
    ) {
      await this.refreshHostIp();
      refreshedForReopen = true;
    }
    if (!refreshedForReopen) {
      hostIp = lan.ip;
      hostNetworkKey = lan.key;
    }
    if (__DEV__) {
      console.log('[PROCTOR NETWORK] server opened', {
        currentIp: hostIp,
        qrIp: hostIp,
        port: PEER_PORT,
        wifi: Boolean(lan.wifiSsid || hostIp),
      });
    }
    const wifiSsid = lan.wifiSsid;
    const wifiBssid = lan.wifiBssid;
    const currentLan = await resolveWifiLanIp();

    if (!hostIp && (currentLan.type === Network.NetworkStateType.CELLULAR || (!currentLan.isWifi && currentLan.cellularLikely))) {
      throw new Error(
        'Turn off mobile data and stay on examination Wi‑Fi only. Dual Wi‑Fi + mobile data can bind the room to an unreachable address.',
      );
    }
    if (!hostIp) {
      throw new Error(
        currentLan.cellularLikely
          ? 'Could not read a Wi‑Fi LAN address (mobile data may be active). Turn off mobile data, connect to the exam Wi‑Fi, then try again.'
          : 'This phone has no Wi‑Fi address. Connect to the exam Wi‑Fi (or turn on a hotspot) and try again.',
      );
    }

    // Reset when switching rooms/schedules, after end, or when minting a new exam code.
    if (session && !reopening) {
      console.log('[SERVER] Switching schedules/rooms or minting new code. Resetting old server session state.');
      await this.reset();
      // reset() clears the old host address; retain the address resolved for
      // this new room so its first QR is not emitted with a null host.
      hostIp = lan.ip;
      hostNetworkKey = lan.key;
    }

    if (reopening && session) {
      session.startSeq = Number(session.startSeq ?? 0);
      session.violationLimit = resolveRoomViolationLimit(
        pack.examination_settings?.max_violations,
        session.violationLimit,
      );
      if (session.status === 'lobby_open') {
        session.durationMinutes =
          pack.examination_settings?.duration_minutes ?? session.durationMinutes;
      }
    }

    if (!reopening) {
      console.log('[SERVER] Starting FRESH examination session. Clearing roster.');
      session = {
        scheduleId,
        roomId,
        examCode: normalizeExaminationCode(input.examCode),
        status: 'lobby_open',
        openedAt: new Date().toISOString(),
        startedAt: null,
        startAt: null,
        endedAt: null,
        durationMinutes: pack.examination_settings?.duration_minutes ?? 60,
        violationLimit: resolveRoomViolationLimit(pack.examination_settings?.max_violations),
        students: {},
        tokenMap: {},
        violations: [],
        violationSeq: 0,
        peerIdentityPrivateKey: undefined,
        peerIdentityPublicKey: undefined,
        wifiSsid,
        wifiBssid,
        startSeq: 0,
      };
      activePeerSessions.clear();
      invalidateSnapshot();
    }

    const identityPrivateKey = session?.peerIdentityPrivateKey ?? '';
    const identityPublicKey = session?.peerIdentityPublicKey ?? '';
    const identityIsValid =
      /^[0-9a-f]{64}$/i.test(identityPrivateKey) &&
      /^[0-9a-f]{64}$/i.test(identityPublicKey) &&
      createPeerIdentity(identityPrivateKey).publicKey === identityPublicKey.toLowerCase();
    if (!identityIsValid && session) {
      const privateKey = await randomHex(32);
      session.peerIdentityPrivateKey = privateKey;
      session.peerIdentityPublicKey = createPeerIdentity(privateKey).publicKey;
      activePeerSessions.clear();
    }

    const networkChanged = lan.ip !== previousHost || lan.key !== previousNetworkKey;
    try {
      const listenerLive = await ensurePeerListenerBound(mod, {
        forceRebind: !reopening || networkChanged,
      });
      if (!listenerLive) {
        console.warn('[SERVER] Native HTTP listener did not report live within startup window.');
      }
    } catch (err) {
      running = false;
      listenerState = 'stopped';
      routesRegistered = false;
      notify();
      console.warn('[SERVER] Could not start server (may be already running):', err);
    }

    await ExamSecurityService.startExamHostKeepAlive();

    await persist();
    notify();

    return { host: hostIp, port: PEER_PORT, qrValue: peerQrPayload(session!) };
  },

  async snapshot(): Promise<LobbySnapshot | null> {
    if (!session) return null;
    return buildSnapshot(session);
  },

  async startExam(): Promise<LobbySnapshot> {
    if (!session) throw new Error('Open the room lobby first.');
    if (session.emergencySuspendedAt) {
      throw new Error('This exam is emergency-suspended. Resume the room before starting examination actions.');
    }
    for (const student of Object.values(session.students)) {
      const roomDecision = await OfflineExamRepository.validateRegistrationRoom(
        student.registrationId,
        peerAuthority(session),
      );
      if (!roomDecision.ok) {
        throw new Error(roomDecision.message);
      }
    }
    console.log('[PROCTOR] Examination Started');
    const now = new Date();
    const startAtIso = new Date(now.getTime() + EXAM_START_COUNTDOWN_SECONDS * 1000).toISOString();
    // Requests still waiting for a proctor decision cannot become late
    // admissions once the examination starts. Keep the record for audit and
    // let the student receive a clear declined/blocked result.
    for (const student of Object.values(session.students)) {
      if ((student.approvalStatus ?? 'pending') === 'pending') {
        student.approvalStatus = 'declined';
        student.declinedAt = now.toISOString();
      }
      student.attendanceStatus = closeAttendanceAtStart(student.attendanceStatus);
    }
    session.status = 'in_progress';
    session.startAt = session.startAt ?? startAtIso;
    // Keep the legacy timestamp aligned with the actual timer start.
    session.startedAt = session.startedAt ?? session.startAt;
    if (!session.endsAt && session.durationMinutes) {
      session.endsAt = new Date(new Date(session.startAt).getTime() + session.durationMinutes * 60_000).toISOString();
    }
    session.startSeq = (session.startSeq ?? 0) + 1;
    for (const student of Object.values(session.students)) {
      if (!student.startPhase) student.startPhase = 'waiting';
    }
    if (session.roomId != null) {
      await OfflineStore.setOpenedRoom(
        session.scheduleId,
        session.roomId,
        session.examCode,
        'in_progress',
      );
    }
    invalidateSnapshot();
    await forcePersist();
    notify();
    startExamWatchdog();
    console.log('[SERVER] Broadcast ACTIVE');
    return buildSnapshot(session);
  },

  async suspendForEmergency(reason: string): Promise<LobbySnapshot> {
    if (!session) throw new Error('Open the room lobby first.');
    if (session.status === 'ended') throw new Error('An ended examination cannot be suspended.');
    const normalizedReason = reason.trim();
    if (normalizedReason.length < 5 || normalizedReason.length > 500) {
      throw new Error('The emergency reason must be between 5 and 500 characters.');
    }
    if (!session.emergencySuspendedAt) {
      session.emergencySuspendedAt = new Date().toISOString();
      session.emergencyReason = normalizedReason;
      invalidateSnapshot();
      await forcePersist();
      notify();
    }
    return buildSnapshot(session);
  },

  async resumeAfterEmergency(): Promise<LobbySnapshot> {
    if (!session) throw new Error('Open the room lobby first.');
    if (!session.emergencySuspendedAt) {
      throw new Error('This examination is not emergency-suspended.');
    }
    const suspendedAt = new Date(session.emergencySuspendedAt).getTime();
    if (!Number.isFinite(suspendedAt)) {
      throw new Error('The saved emergency suspension time is invalid.');
    }
    const pauseDuration = Math.max(0, Date.now() - suspendedAt);
    if (session.startedAt) {
      session.startedAt = new Date(
        new Date(session.startedAt).getTime() + pauseDuration,
      ).toISOString();
      const currentEndsAt = session.endsAt
        ? new Date(session.endsAt).getTime()
        : new Date(session.startedAt).getTime() + session.durationMinutes * 60_000 - pauseDuration;
      session.endsAt = new Date(currentEndsAt + pauseDuration).toISOString();
    }
    session.emergencySuspendedAt = null;
    session.emergencyReason = null;
    invalidateSnapshot();
    await forcePersist();
    notify();
    if (session.status === 'in_progress') startExamWatchdog();
    return buildSnapshot(session);
  },

  async endExam(
    terminationReason: 'time_expired' | 'proctor_terminated' = 'proctor_terminated',
  ): Promise<LobbySnapshot> {
    if (!session) throw new Error('Open the room lobby first.');
    if (session.status === 'lobby_open') {
      throw new Error('Examination has not started. Close the lobby instead.');
    }
    stopExamWatchdog();
    const now = new Date().toISOString();
    session.status = 'ended';
    session.endedAt = now;

    const pack = await OfflineStore.getPack();
    const numericScheduleId = resolveNumericScheduleId(
      session.scheduleId,
      pack,
      undefined,
      session.roomId,
    );

    for (const student of Object.values(session.students)) {
      if (student.status !== 'terminated') {
        student.status = 'finished';
        student.terminationReason = student.terminationReason ?? terminationReason;
      }

      // Auto-grade in-flight answers for students who didn't explicitly submit
      if (!student.submittedAt && pack && numericScheduleId > 0 && student.applicantCode) {
        const graded = grade(pack, answersForGrading(student));

        const assignedExamSet = student.assignedExamSet || pack.registrations.find(
          (registration) => Number(registration.id) === Number(student.registrationId),
        )?.exam_set?.trim() || undefined;
        const queuedRow = {
          local_id: `end-exam-${numericScheduleId}-${student.applicantCode.trim()}`,
          applicant_code: student.applicantCode.trim(),
          examination_schedule_id: numericScheduleId,
          examination_room_id: session.roomId,
          question_bank_id: resolvePackQuestionBankId(pack),
          applicant_name: student.fullName,
          attendance_status: 'present',
          exam_set: assignedExamSet,
          violation_count: student.violationCount ?? 0,
          ...graded,
          submitted_at: now,
          synced: false,
          sync_status: 'pending' as const,
        };
        try {
          const { queueResultBeforeConfirm } = await import(
            '@/features/synchronization/services/resultQueueIdentity'
          );
          await queueResultBeforeConfirm(
            queuedRow,
            (row) => OfflineStore.queueResult(row),
            () => {
              student.submittedAt = now;
              student.score = graded.score;
              student.submissionConfirmed = true;
            },
          );
        } catch (err) {
          console.error('[SERVER] Failed to queue result on endExam:', err);
        }
      }
    }
    if (session.roomId != null) {
      await OfflineStore.setOpenedRoom(
        numericScheduleId > 0 ? numericScheduleId : session.scheduleId,
        session.roomId,
        session.examCode,
        'ended',
      );
    }
    invalidateSnapshot();
    await forcePersist();
    notify();
    await ExamSecurityService.stopExamHostKeepAlive();
    return buildSnapshot(session);
  },

  /**
   * Close lobby before exam start — room returns to idle and can be opened again.
   */
  async closeLobby(): Promise<void> {
    if (!session) return;
    if (session.status === 'in_progress') {
      throw new Error('Examination has started. Use End Examination instead.');
    }
    const wasEnded = session.status === 'ended';
    const scheduleId = session.scheduleId;
    const roomId = session.roomId;
    await this.reset();
    if (roomId != null && !wasEnded) {
      await OfflineStore.clearOpenedRoom(scheduleId, roomId);
    }
  },

  async terminateStudent(registrationId: string | number, reason: string = 'Terminated by proctor'): Promise<LobbySnapshot | null> {
    return this.removeStudent(registrationId, reason);
  },

  async setStudentApproval(
    registrationId: string | number,
    approvalStatus: 'approved' | 'declined',
  ): Promise<LobbySnapshot | null> {
    if (!session) return null;
    const student = session.students[Number(registrationId)];
    if (!student) return null;
    const isTransferred = Boolean(student.transferGrant?.used);
    if (session.status === 'in_progress' && approvalStatus === 'approved' && student.approvalStatus !== 'approved' && !isTransferred) {
      throw new Error(LATE_ADMISSION_MESSAGE);
    }
    const now = new Date().toISOString();
    student.approvalStatus = approvalStatus;
    student.approvedAt = approvalStatus === 'approved' ? now : null;
    student.declinedAt = approvalStatus === 'declined' ? now : null;
    student.lastActivityAt = now;

    if (approvalStatus === 'declined') {
      student.status = 'declined';
      if (student.token) {
        if (!session.removedStudents) session.removedStudents = {};
        session.removedStudents[student.token] = {
          registrationId: student.registrationId,
          reason: isTransferred ? 'Device transfer declined by proctor' : 'Admission request declined by proctor',
          removedAt: now,
        };
        if (session.tokenMap) {
          delete session.tokenMap[student.token];
        }
      }
    }

    if (isTransferred) {
      // A device transfer during an active examination keeps the existing
      // attempt. Once approved, restore its actual phase instead of putting
      // an applicant who already entered the exam back in the waiting queue.
      if (approvalStatus === 'approved' && session.status === 'in_progress' && student.startPhase === 'entered') {
        student.status = 'taking_exam';
      } else if (approvalStatus === 'approved' && student.status === 'disconnected') {
        student.status = 'waiting';
      }
      session.violations.push({
        id: ++session.violationSeq,
        clientEventId: `transfer-${approvalStatus}-${student.registrationId}-${Date.now().toString(36)}`,
        registration_id: student.registrationId,
        studentName: student.fullName,
        studentId: student.applicantCode,
        type: approvalStatus === 'approved' ? 'transfer_approved' : 'transfer_declined',
        kind: 'audit',
        message: `Proctor ${approvalStatus} device transfer for ${student.fullName}.`,
        attemptRef: null,
        deviceId: student.deviceId || null,
        violationCount: student.violationCount, // NOT incremented
        occurredAt: now,
      });
    } else if (approvalStatus === 'declined') {
      session.violations.push({
        id: ++session.violationSeq,
        clientEventId: `admission-declined-${student.registrationId}-${Date.now().toString(36)}`,
        registration_id: student.registrationId,
        studentName: student.fullName,
        studentId: student.applicantCode,
        type: 'admission_declined',
        kind: 'audit',
        message: `Proctor declined admission request for ${student.fullName}.`,
        attemptRef: null,
        deviceId: student.deviceId || null,
        violationCount: student.violationCount,
        occurredAt: now,
      });
    }

    invalidateSnapshot();
    await forcePersist();
    notify();
    return buildSnapshot(session);
  },

  async allowReconnect(registrationId: string | number): Promise<{ reconnectCode: string; expiresAt: string; studentName?: string } | null> {
    if (!session) return null;
    const student = session.students[Number(registrationId)];
    if (!student) return null;
    const roomDecision = await OfflineExamRepository.validateRegistrationRoom(
      student.registrationId,
      peerAuthority(session),
    );
    if (!roomDecision.ok) throw new Error(roomDecision.message);

    const pin = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = new Date(Date.now() + 15 * 60000).toISOString();

    student.reconnectCode = pin;
    student.reconnectCodeExpiresAt = expiresAt;
    student.transferGrant = {
      pin,
      expiresAt,
      used: false,
      failedAttempts: 0,
    };
    clearTransferPinLockout();

    await forcePersist();
    notify();

    return {
      reconnectCode: pin,
      expiresAt: expiresAt,
      studentName: student.fullName
    };
  },

  async createTransferGrant(registrationId: string | number): Promise<{ pin: string; expiresAt: string; studentName?: string } | null> {
    if (!session) return null;
    const student = session.students[Number(registrationId)];
    if (!student) return null;
    const roomDecision = await OfflineExamRepository.validateRegistrationRoom(
      student.registrationId,
      peerAuthority(session),
    );
    if (!roomDecision.ok) throw new Error(roomDecision.message);

    if (student.submittedAt || student.status === 'finished') {
      throw new Error('Cannot transfer a student who has already submitted.');
    }

    // Collect active (unused, unexpired) PINs from all students in this room for uniqueness.
    const now = new Date();
    const activePins = new Set<string>();
    for (const s of Object.values(session.students)) {
      if (s.transferGrant && !s.transferGrant.used && new Date(s.transferGrant.expiresAt) > now) {
        activePins.add(s.transferGrant.pin);
      }
      if (s.reconnectCode && (!s.reconnectCodeExpiresAt || new Date(s.reconnectCodeExpiresAt) > now)) {
        activePins.add(s.reconnectCode);
      }
    }

    // Generate a unique 6-digit PIN using crypto random bytes.
    let pin: string;
    let attempts = 0;
    do {
      const bytes = await Crypto.getRandomBytesAsync(4);
      const num = ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
      pin = String(100000 + (num % 900000));
      attempts++;
      if (attempts > 50) throw new Error('Unable to generate unique transfer PIN.');
    } while (activePins.has(pin));

    const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString(); // 10 minutes

    const isRegen = Boolean(student.transferGrant && !student.transferGrant.used);
    student.transferGrant = { pin, expiresAt, used: false, failedAttempts: 0 };
    student.reconnectCode = pin;
    student.reconnectCodeExpiresAt = expiresAt;
    clearTransferPinLockout();

    session.violations.push({
      id: ++session.violationSeq,
      clientEventId: `grant-${student.registrationId}-${Date.now().toString(36)}`,
      registration_id: student.registrationId,
      studentName: student.fullName,
      studentId: student.applicantCode,
      type: isRegen ? 'transfer_grant_regenerated' : 'transfer_grant_created',
      kind: 'audit',
      message: isRegen
        ? `Proctor regenerated transfer PIN for ${student.fullName}.`
        : `Proctor issued transfer PIN for ${student.fullName}.`,
      attemptRef: null,
      deviceId: student.deviceId || null,
      violationCount: student.violationCount, // NOT incremented
      occurredAt: now.toISOString(),
    });

    console.log('[SERVER] Issued device-transfer PIN for a student.');

    invalidateSnapshot();
    await forcePersist();
    notify();

    return {
      pin,
      expiresAt,
      studentName: student.fullName,
    };
  },

  async removeStudent(registrationId: string | number, reason: string = 'Removed by proctor'): Promise<LobbySnapshot | null> {
    if (!session) return null;
    const currentSession = session;
    const id = Number(registrationId);
    if (!currentSession.removedStudents) currentSession.removedStudents = {};

    const target = currentSession.students[id];
    if (target) {
      if (target.token) {
        currentSession.removedStudents[target.token] = {
          registrationId: id,
          reason,
          removedAt: new Date().toISOString(),
        };
        if (currentSession.tokenMap) {
          delete currentSession.tokenMap[target.token];
        }
      }
      delete currentSession.students[id];
    }
    currentSession.removedStudents[String(id)] = {
      registrationId: id,
      reason,
      removedAt: new Date().toISOString(),
    };

    invalidateSnapshot();
    await forcePersist();
    notify();
    return buildSnapshot(currentSession);
  },

  async stop(): Promise<void> {
    // If a network event is already rebinding, let it settle before the room
    // shutdown closes the listener. This prevents a late start from reviving a
    // room the proctor has intentionally closed.
    if (hostIpRefresh) await hostIpRefresh.catch(() => undefined);
    // Do not let an in-flight checkpoint finish after an intentional reset
    // and recreate the protected session that was just closed.
    await forcePersist().catch(() => undefined);
    clearHeartbeatNotifyTimer();
    const mod = loadHttpServer();
    try {
      mod?.stop();
    } catch {
      // Server may already be down.
    }
    running = false;
    listenerState = 'stopped';
    routesRegistered = false;
    notify();
    await ExamSecurityService.stopExamHostKeepAlive();
  },

  async reset(): Promise<void> {
    stopExamWatchdog();
    clearHeartbeatNotifyTimer();
    await this.stop();
    session = null;
    activePeerSessions.clear();
    transferPinAttempts.clear();
    roomTransferPinAttempts = { count: 0, windowStart: 0 };
    hostIp = null;
    hostNetworkKey = null;
    invalidateSnapshot();
    await OfflineStore.clearPeerSession();
  },

  async refreshHostIp(): Promise<string | null> {
    // Network events and fallback polling can fire together. Serialize native
    // stop/setup/start so two refreshes cannot race the same listener.
    if (hostIpRefresh) return hostIpRefresh;
    hostIpRefresh = refreshPeerHostIp().finally(() => {
      hostIpRefresh = null;
    });
    return hostIpRefresh;
  },

  /**
   * Regenerate a new unique 8-character access code for the active session.
   * Immediately invalidates previous code so old scans/joins are rejected.
   */
  async regenerateCode(): Promise<LobbySnapshot> {
    if (!session) throw new Error('No examination is open on the proctor phone.');
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let nextCode = '';
    do {
      nextCode = '';
      for (let i = 0; i < 8; i++) {
        nextCode += alphabet[Math.floor(Math.random() * alphabet.length)];
      }
    } while (nextCode === session.examCode);

    session.examCode = nextCode;
    if (session.roomId != null) {
      await OfflineStore.setOpenedRoom(
        session.scheduleId,
        session.roomId,
        session.examCode,
        session.status,
      );
    }
    invalidateSnapshot();
    await persist();
    notify();
    return buildSnapshot(session);
  },

  /**
   * When the cloud mints a new exam code for an empty lobby after a network
   * change, keep the local peer server in sync so the QR matches.
   */
  async adoptExamCode(code: string): Promise<void> {
    if (!session) return;
    const next = normalizeExaminationCode(code);
    if (!next || next === normalizeExaminationCode(session.examCode)) return;
    session.examCode = next;
    if (session.roomId != null) {
      await OfflineStore.setOpenedRoom(
        session.scheduleId,
        session.roomId,
        session.examCode,
        session.status,
      );
    }
    invalidateSnapshot();
    await persist();
    notify();
  },

  async clearTransferPinLockout(): Promise<LobbySnapshot | null> {
    clearTransferPinLockout();
    invalidateSnapshot();
    await forcePersist();
    notify();
    return session ? buildSnapshot(session) : null;
  },
};

export const __peerTestHarness =
  process.env.NODE_ENV === 'test'
    ? {
        ensureRoutes: () => {
          registerRoutes({
            route: () => {},
            start: () => {},
            stop: () => {},
          } as any);
        },
        dispatch: async (method: string, path: string, body: any = {}, params: any = {}) => {
          const fullPath = path.startsWith('/p2p') ? path : `${PEER_PATH_PREFIX}${path}`;
          const key = `${method.toUpperCase()}:${fullPath}`;
          const handler = routeHandlers.get(key);
          if (!handler) throw new Error(`No route registered for ${key}`);
          const req = {
            body: typeof body === 'string' ? body : JSON.stringify(body),
            queryParams: params,
            query: params,
            params,
            headers: {},
          };
          const res = await handler(req);
          const parsedBody = res.body ? JSON.parse(res.body) : null;
          return { status: res.status ?? res.statusCode ?? 200, body: parsedBody };
        },
        setSession: (s: PeerSessionState | null) => {
          session = s;
        },
        getSession: () => session,
        resetRateLimits: () => {
          transferPinAttempts.clear();
          roomTransferPinAttempts = { count: 0, windowStart: 0 };
        },
        checkTransferPinRateLimit,
        recordTransferPinFailure,
        clearTransferPinDeviceLimit,
        isTransferPinLocked,
        clearTransferPinLockout,
        getCoalescedPersistDelay: (startedAt?: number, currentTime?: number) => {
          const now = currentTime ?? Date.now();
          const start = startedAt ?? coalescedPersistStartedAt;
          return Math.max(0, Math.min(700, 2000 - (now - (start || now))));
        },
        forcePersist,
      }
    : undefined;
