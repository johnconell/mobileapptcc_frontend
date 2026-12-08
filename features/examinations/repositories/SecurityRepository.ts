import * as FileSystem from 'expo-file-system/legacy';
import * as Crypto from 'expo-crypto';
import type {
  ExamTerminationReason,
  SecurityViolation,
  SecurityViolationType,
} from '@/shared/types';
import { PeerExamClient } from '@/features/examinations/services/peerExamClient';
import { useExamStore } from '@/features/examinations/stores/examStore';
import { DeviceService } from '@/shared/services/DeviceService';
import { appStorage } from '@/shared/services/storage';
import { apiRequest } from '@/shared/services/api';
import { STORAGE_KEYS } from '@/shared/constants';
import {
  clampViolationLimit,
  persistViolationLimit,
  resolveViolationLimit,
} from '@/shared/utils/violationLimit';
import { useLobbyStore } from '@/features/lobby/stores/lobbyStore';
import {
  readEncryptedFile,
  StorageFileNotFoundError,
  writeEncryptedFile,
} from '@/shared/services/encryptedStorage';

const INCIDENT_FILE = `${FileSystem.documentDirectory ?? ''}metcc-security-incidents.enc`;
const INCIDENT_WEB_KEY = 'tcc.security.incidents.enc';
const LEGACY_INCIDENT_KEY = 'tcc.exam.guidedAccessIncidents';
const VIOLATION_COUNT_CACHE_KEY = 'tcc.security.violation-counts.v1';
const MAX_LOCAL_INCIDENTS = 1000;
const COUNTED_VIOLATION_TYPES = new Set(['UNPINNED', 'EXIT_EXAMINATION']);

type StoredIncident = SecurityViolation & {
  attemptRef?: string | null;
  deviceId?: string | null;
  serverAcknowledgedAt?: string | null;
};

type IncidentAcknowledgement = {
  acknowledged?: boolean;
  violation_count?: number;
  data?: { acknowledged?: boolean; violation_count?: number };
};

type ViolationCountCache = Record<string, number>;

let violationCountCacheWrite: Promise<void> = Promise.resolve();

function isCountableIncident(incident: Pick<StoredIncident, 'type'>): boolean {
  return COUNTED_VIOLATION_TYPES.has(incident.type as string);
}

function violationCountCacheId(sessionId: string, studentId: string): string {
  return JSON.stringify([sessionId, studentId]);
}

async function readViolationCountCache(): Promise<ViolationCountCache> {
  await violationCountCacheWrite;
  try {
    const raw = await appStorage.getItem(VIOLATION_COUNT_CACHE_KEY);
    const parsed = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    return Object.fromEntries(
      Object.entries(parsed).filter(([, value]) => Number.isInteger(value) && Number(value) >= 0),
    ) as ViolationCountCache;
  } catch {
    return {};
  }
}

async function rememberViolationCountFloor(
  sessionId: string,
  studentId: string,
  count: number,
): Promise<number> {
  const id = violationCountCacheId(sessionId, studentId);
  let savedCount = 0;
  const operation = violationCountCacheWrite.then(async () => {
    let cache: ViolationCountCache = {};
    try {
      const raw = await appStorage.getItem(VIOLATION_COUNT_CACHE_KEY);
      cache = raw ? JSON.parse(raw) as ViolationCountCache : {};
    } catch {
      cache = {};
    }
    savedCount = Math.max(Number(cache[id]) || 0, Math.max(0, Math.floor(count)));
    await appStorage.setItem(
      VIOLATION_COUNT_CACHE_KEY,
      JSON.stringify({ ...cache, [id]: savedCount }),
    );
  });
  violationCountCacheWrite = operation.then(() => undefined, () => undefined);
  await operation;
  return savedCount;
}

let incidentWrite: Promise<void> = Promise.resolve();
let activeFlush: Promise<void> | null = null;
let violationRecordWrite: Promise<void> = Promise.resolve();

async function loadIncidents(): Promise<StoredIncident[]> {
  try {
    const stored = await readEncryptedFile<StoredIncident[]>(INCIDENT_FILE, INCIDENT_WEB_KEY, {
      legacyWebKey: LEGACY_INCIDENT_KEY,
      type: 'security_incidents',
    });
    return Array.isArray(stored.data) ? stored.data : [];
  } catch (error) {
    if (!(error instanceof StorageFileNotFoundError)) throw error;
    const legacy = await appStorage.getItem(LEGACY_INCIDENT_KEY);
    if (!legacy) return [];
    try {
      const parsed = JSON.parse(legacy) as SecurityViolation[];
      return Array.isArray(parsed) ? parsed : [];
    } catch (parseError) {
      throw new Error('Stored security incident history is corrupted.', { cause: parseError });
    }
  }
}

async function saveIncidents(incidents: StoredIncident[]): Promise<void> {
  const pending = incidents.filter((incident) => !incident.serverAcknowledgedAt);
  const maxAcknowledged = Math.max(0, MAX_LOCAL_INCIDENTS - pending.length);
  const acknowledged = maxAcknowledged
    ? incidents.filter((incident) => incident.serverAcknowledgedAt).slice(-maxAcknowledged)
    : [];
  await writeEncryptedFile(INCIDENT_FILE, INCIDENT_WEB_KEY, [...acknowledged, ...pending], {
    meta: { type: 'security_incidents' },
  });
  await appStorage.deleteItem(LEGACY_INCIDENT_KEY);
}

async function updateIncidents(
  update: (incidents: StoredIncident[]) => StoredIncident[],
): Promise<StoredIncident[]> {
  const operation = incidentWrite.then(async () => {
    const saved = update(await loadIncidents());
    await saveIncidents(saved);
    return saved;
  });
  incidentWrite = operation.then(() => undefined, () => undefined);
  return operation;
}

async function eventContext(): Promise<{
  deviceId: string | null;
  attemptRef: string | null;
}> {
  let deviceId: string | null = null;
  try {
    deviceId = await DeviceService.getDeviceId();
  } catch (error) {
    console.warn('[SECURITY INCIDENT] Device attribution is unavailable.', error);
  }
  const attemptId = useExamStore.getState().attemptId;
  let attemptRef: string | null = null;
  if (attemptId) {
    try {
      attemptRef = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, attemptId);
    } catch (error) {
      console.warn('[SECURITY INCIDENT] Attempt attribution could not be hashed.', error);
    }
  }
  return { deviceId, attemptRef };
}

async function deliverPendingIncidents(): Promise<void> {
  if (activeFlush) return activeFlush;
  activeFlush = (async () => {
    const token = await appStorage.getItem(STORAGE_KEYS.participationToken);
    if (!token) return;

    // Discard non-counting incident types queued by older app versions.
    const queuedIncidents = await loadIncidents();
    if (queuedIncidents.some((incident) => !isCountableIncident(incident))) {
      await updateIncidents((incidents) => incidents.filter(isCountableIncident));
    }

    while (true) {
      await incidentWrite;
      const pending = (await loadIncidents()).filter((incident) => !incident.serverAcknowledgedAt);
      const incident = pending[0];
      if (!incident) return;

      const payload = {
        participation_token: token,
        local_event_id: incident.id,
        type: incident.type,
        occurred_at: incident.createdAt,
        message: incident.message,
        attempt_ref: incident.attemptRef ?? null,
        device_id: incident.deviceId ?? null,
      };
      let acknowledgement: IncidentAcknowledgement;
      try {
        if (await PeerExamClient.isActive()) {
          acknowledgement = await PeerExamClient.request<IncidentAcknowledgement>('/violation', {
            method: 'POST',
            body: payload,
            timeoutMs: 4000,
          });
        } else {
          acknowledgement = await apiRequest<IncidentAcknowledgement>('/exam/violation', {
            method: 'POST',
            auth: false,
            body: payload,
            timeoutMs: 4000,
          });
        }
      } catch (error) {
        if (
          (error as any)?.code === 'DEVICE_TRANSFERRED' ||
          (error as any)?.error_code === 'DEVICE_TRANSFERRED' ||
          (error instanceof Error && error.message.includes('moved to another device'))
        ) {
          await updateIncidents(() => []).catch(() => undefined);
          return;
        }
        console.warn('[SECURITY INCIDENT] Delivery deferred; incident remains queued.', error);
        return;
      }

      const acknowledged =
        acknowledgement?.acknowledged === true ||
        acknowledgement?.data?.acknowledged === true;
      if (!acknowledged) {
        console.warn('[SECURITY INCIDENT] Server did not acknowledge incident delivery.');
        return;
      }

      const serverViolationCount = Number(
        acknowledgement.data?.violation_count ?? acknowledgement.violation_count,
      );
      if (Number.isInteger(serverViolationCount) && serverViolationCount >= 0) {
        await rememberViolationCountFloor(
          incident.sessionId,
          incident.studentId,
          serverViolationCount,
        ).catch((error) =>
          console.warn('[SECURITY INCIDENT] Could not cache the server violation count.', error),
        );
      }

      await updateIncidents((incidents) =>
        incidents.map((item) =>
          item.id === incident.id
            ? { ...item, serverAcknowledgedAt: new Date().toISOString() }
            : item,
        ),
      );
    }
  })().finally(() => {
    activeFlush = null;
  });
  return activeFlush;
}

/**
 * Stores incident evidence locally before attempting delivery. Reports are
 * evidence for proctor review; they never automatically terminate an attempt.
 */
export const SecurityRepository = {
  async getMaxViolations(): Promise<number> {
    const roomSnapshotLimit = useLobbyStore.getState().snapshot?.violationLimit;
    if (roomSnapshotLimit !== undefined && roomSnapshotLimit !== null) {
      return clampViolationLimit(roomSnapshotLimit);
    }
    return resolveViolationLimit();
  },

  async getViolationCount(sessionId: string, studentId: string): Promise<number> {
    const incidents = await this.getViolations(sessionId);
    const localCount = incidents.filter((item) => item.studentId === studentId).length;
    const cachedCount = Number(
      (await readViolationCountCache())[violationCountCacheId(sessionId, studentId)] ?? 0,
    );
    return Math.max(localCount, Number.isInteger(cachedCount) ? cachedCount : 0);
  },

  async syncViolationCount(
    sessionId: string,
    studentId: string,
    serverCount: number,
    serverLimit?: number,
  ): Promise<number> {
    if (serverLimit != null) {
      const violationLimit = clampViolationLimit(serverLimit);
      await persistViolationLimit(violationLimit);
      const snapshot = useLobbyStore.getState().snapshot;
      if (snapshot) {
        useLobbyStore.getState().setSnapshot({ ...snapshot, violationLimit });
      }
    }
    const storedCount = await rememberViolationCountFloor(sessionId, studentId, serverCount);
    const incidents = await this.getViolations(sessionId);
    const localCount = incidents.filter((item) => item.studentId === studentId).length;
    return Math.max(localCount, storedCount);
  },

  async recordViolation(input: {
    sessionId: string;
    studentId: string;
    studentName: string;
    type: SecurityViolationType;
    message: string;
  }): Promise<{
    violation: SecurityViolation;
    violationCount: number;
    maxViolations: number;
    terminated: boolean;
  }> {
    const maxViolations = await this.getMaxViolations();
    const context = await eventContext();
    const violation: StoredIncident = {
      id: Crypto.randomUUID(),
      sessionId: input.sessionId,
      studentId: input.studentId,
      studentName: input.studentName,
      type: input.type,
      message: input.message.slice(0, 500),
      createdAt: new Date().toISOString(),
      resolved: false,
      attemptRef: context.attemptRef,
      deviceId: context.deviceId,
    };
    const operation = violationRecordWrite.then(async () => {
      // Compute the optimistic count before delivery can update the cached
      // server count. Otherwise the acknowledgement for this same event would
      // be mistaken for a previous count and incremented twice.
      const countBefore = await this.getViolationCount(input.sessionId, input.studentId);
      const saved = await updateIncidents((incidents) => [...incidents, violation]);
      const localCount = saved.filter(
        (item) =>
          isCountableIncident(item) &&
          item.sessionId === input.sessionId &&
          item.studentId === input.studentId,
      ).length;
      const violationCount = Math.max(localCount, countBefore + 1);
      await rememberViolationCountFloor(input.sessionId, input.studentId, violationCount).catch((error) =>
        console.warn('[SECURITY INCIDENT] Could not persist the violation count floor.', error),
      );
      void deliverPendingIncidents().catch((error) =>
        console.error('[SECURITY INCIDENT] Could not deliver queued incidents.', error),
      );
      return { violation, violationCount, maxViolations, terminated: false };
    });
    violationRecordWrite = operation.then(() => undefined, () => undefined);
    return operation;
  },

  async flushPending(): Promise<void> {
    await incidentWrite;
    await deliverPendingIncidents();
  },

  async getViolations(sessionId?: string): Promise<SecurityViolation[]> {
    await incidentWrite;
    const stored = await loadIncidents();
    const countable = stored.filter(isCountableIncident);
    return sessionId ? countable.filter((item) => item.sessionId === sessionId) : countable;
  },

  async getStudentViolations(studentId: string): Promise<SecurityViolation[]> {
    await incidentWrite;
    return (await loadIncidents()).filter(
      (item) => isCountableIncident(item) && item.studentId === studentId,
    );
  },

  async resolveViolation(violationId: string): Promise<void> {
    await updateIncidents((incidents) =>
      incidents.map((item) =>
        item.id === violationId ? { ...item, resolved: true } : item,
      ),
    );
  },

  async clearSession(sessionId: string): Promise<void> {
    await updateIncidents((incidents) =>
      incidents.filter((item) => item.sessionId !== sessionId),
    );
  },
};

export type { ExamTerminationReason };
