import { STORAGE_KEYS } from '@/shared/constants';
import {
  assertSecureApiBase,
  isLoopbackApiHost,
  requiresLanApiHost,
} from '@/shared/services/apiReachability';
import { appStorage } from '@/shared/services/storage';
import { authStorageKeys, isLocalApiMode } from '@/features/local-testing/localMode';
import { localApiRequest } from '@/features/local-testing/localApiTransport';
import { debugEvent } from '@/shared/utils/debugDiagnostics';

const DEFAULT_API_URL = 'https://api.masterexam.pro/api/v1';

/** In-memory cache of LAN API override (exam-day campus server). */
let lanApiOverride: string | null | undefined;

function normalizeBase(url: string): string {
  let value = url.trim().replace(/\/$/, '');
  // Guard against .env typos like "10.x.x.x:8000/api/v1" (missing scheme).
  if (value && !/^https?:\/\//i.test(value)) {
    value = `http://${value}`;
  }
  return value;
}

function diagnosticPath(path: string): string {
  return path
    .split('?')[0]
    .replace(/\/(?:\d+|[0-9a-f]{8}-[0-9a-f-]{27}|[A-Za-z0-9]{8,})(?=\/|$)/gi, '/:redacted');
}

/**
 * Exam / lobby traffic:
 * - EXPO_PUBLIC_API_URL = default API (prefer cloud so login works without campus Wi‑Fi)
 * - Optional runtime LAN override via setLanApiUrl (proctor Find servers on exam day)
 */
export function getApiBaseUrl(): string {
  if (lanApiOverride) {
    return normalizeBase(lanApiOverride);
  }
  const fromEnv = process.env.EXPO_PUBLIC_API_URL?.trim();
  return normalizeBase(fromEnv || DEFAULT_API_URL);
}

/** Cloud / internet API for auth + pack download (does not require campus exam Wi‑Fi). */
export function getCloudApiBaseUrl(): string | null {
  const cloud = process.env.EXPO_PUBLIC_CLOUD_API_URL?.trim();
  const fallback = process.env.EXPO_PUBLIC_API_URL?.trim();
  const value = cloud || fallback || DEFAULT_API_URL;
  return value ? normalizeBase(value) : null;
}

/**
 * Sign-in always uses the cloud/internet API so a stale campus LAN override
 * (or a phone pointing at 127.0.0.1) cannot block proctor login on mobile data.
 */
export function getAuthApiBaseUrl(): string {
  return getCloudApiBaseUrl() || getApiBaseUrl();
}

/** Call once on app start so SecureStore override is applied. */
export async function hydrateApiBaseUrl(): Promise<string> {
  const fromEnv = process.env.EXPO_PUBLIC_API_URL?.trim() || DEFAULT_API_URL;
  if (fromEnv.startsWith('https://')) {
    await appStorage.deleteItem(STORAGE_KEYS.lanApiUrl);
    lanApiOverride = null;
  } else {
    const stored = await appStorage.getItem(STORAGE_KEYS.lanApiUrl);
    lanApiOverride = stored && stored.trim() ? normalizeBase(stored) : null;
  }
  return getApiBaseUrl();
}

export async function setLanApiUrl(url: string): Promise<string> {
  const normalized = normalizeBase(url);
  if (!/^https?:\/\//i.test(normalized)) {
    throw new Error('URL must start with http:// or https://');
  }
  await appStorage.setItem(STORAGE_KEYS.lanApiUrl, normalized);
  lanApiOverride = normalized;
  return normalized;
}

export async function clearLanApiUrl(): Promise<void> {
  await appStorage.deleteItem(STORAGE_KEYS.lanApiUrl);
  lanApiOverride = null;
}

export function hasLanApiOverride(): boolean {
  return Boolean(lanApiOverride);
}

export class ApiError extends Error {
  status: number;
  payload: unknown;

  constructor(message: string, status: number, payload?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.payload = payload;
  }
}

type RequestOptions = {
  method?: string;
  body?: unknown;
  token?: string | null;
  auth?: boolean;
  headers?: Record<string, string>;
  /** Override base URL (e.g. cloud for login). */
  baseUrl?: string;
  timeoutMs?: number;
};

export const PROCTOR_SESSION_EXPIRED_MESSAGE = 'Your session expired. Please sign in again.';

type ProctorUnauthorizedHandler = () => void | Promise<void>;
let proctorUnauthorizedHandler: ProctorUnauthorizedHandler | null = null;

export function registerProctorUnauthorizedHandler(handler: ProctorUnauthorizedHandler | null): void {
  proctorUnauthorizedHandler = handler;
}

function isProctorAuthenticatedPath(path: string, useAuth: boolean): boolean {
  if (!useAuth) return false;
  const cleanPath = path.split('?')[0];
  return cleanPath !== '/proctor/login' && cleanPath !== '/proctor/logout';
}

async function notifyProctorUnauthorized(): Promise<void> {
  if (proctorUnauthorizedHandler) {
    await Promise.resolve(proctorUnauthorizedHandler()).catch(() => undefined);
    return;
  }
  try {
    const { handleProctorSessionExpired } = await import(
      '@/features/authentication/services/proctorSessionExpiry'
    );
    await handleProctorSessionExpired();
  } catch {
    // Ignore handler errors so the 401 ApiError still propagates.
  }
}

async function readToken(): Promise<string | null> {
  return appStorage.getItem(authStorageKeys().token);
}

export async function apiRequest<T = unknown>(
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const method = options.method ?? (options.body !== undefined ? 'POST' : 'GET');
  const useAuth = options.auth !== false;
  const isProctorAuth = isProctorAuthenticatedPath(path, useAuth);
  const token = options.token ?? (useAuth ? await readToken() : null);
  if (isLocalApiMode()) {
    const result = await localApiRequest({ path, method, body: options.body, token });
    if (result.status >= 400) {
      if (result.status === 401 && isProctorAuth) {
        await notifyProctorUnauthorized();
        throw new ApiError(PROCTOR_SESSION_EXPIRED_MESSAGE, 401, result.body);
      }
      throw new ApiError(result.body?.message || `Request failed (${result.status}).`, result.status, result.body);
    }
    return result.body as T;
  }
  const base = normalizeBase(options.baseUrl || getApiBaseUrl());
  assertSecureApiBase(base);
  const url = `${base}${path.startsWith('/') ? path : `/${path}`}`;
  const requestStartedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? 5000;
  debugEvent('api.request.start', {
    url: `${new URL(base).origin}${path.startsWith('/') ? diagnosticPath(path) : `/${diagnosticPath(path)}`}`,
    method,
    timeoutMs,
  });
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(options.headers ?? {}),
  };

  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  if (useAuth && !token) {
    if (isProctorAuth) {
      await notifyProctorUnauthorized();
    }
    throw new ApiError(PROCTOR_SESSION_EXPIRED_MESSAGE, 401);
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  let response: Response;
  let text: string;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    response = await fetch(url, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });
    text = await response.text();
    debugEvent('api.request.response', {
      url: `${new URL(base).origin}${path.startsWith('/') ? diagnosticPath(path) : `/${diagnosticPath(path)}`}`,
      httpStatus: response.status,
      elapsedMs: Date.now() - requestStartedAt,
    });
  } catch {
    debugEvent('api.request.error', {
      url: `${new URL(base).origin}${path.startsWith('/') ? diagnosticPath(path) : `/${diagnosticPath(path)}`}`,
      elapsedMs: Date.now() - requestStartedAt,
      errorName: controller.signal.aborted ? 'AbortError' : 'NetworkError',
    });
    const hint = lanApiOverride
      ? ' / campus Wi‑Fi and LAN IP'
      : isLoopbackApiHost(base) && requiresLanApiHost()
        ? ' — on a phone use your PC Wi‑Fi IP, not 127.0.0.1'
        : '';
    throw new ApiError(
      `Network error or request timed out. Cannot reach server at ${base}. Check your connection${hint}.`,
      0,
    );
  } finally {
    clearTimeout(timeout);
  }

  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }

  if (!response.ok) {
    if (response.status === 401 && isProctorAuth) {
      await notifyProctorUnauthorized();
      throw new ApiError(PROCTOR_SESSION_EXPIRED_MESSAGE, 401, json ?? text);
    }
    const contentType = response.headers.get('content-type') ?? '';
    const looksLikeHtml =
      contentType.includes('text/html') ||
      (typeof text === 'string' &&
        /checking your browser|hcdn-cgi\/jschallenge|cf-browser-verification|just a moment/i.test(
          text,
        ));
    const message = looksLikeHtml
      ? 'Sign-in server is blocked by CDN bot protection (403). Disable Hostinger/hCDN JS challenge for metccapi.repohive.com API paths, then try again.'
      : json?.message ||
        (response.status === 401
          ? PROCTOR_SESSION_EXPIRED_MESSAGE
          : response.status === 403
            ? 'Access denied (403). Check that this account is an active proctor and the API is reachable.'
            : `Request failed (${response.status}).`);
    throw new ApiError(message, response.status, json ?? text);
  }

  return json as T;
}
