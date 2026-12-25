import type { AdminMetricResponse, ID, Paged } from './types'
import type { AdminOperator } from './types'

/**
 * API configuration for the dedicated dashboard backend.
 *
 * The frontend never talks to Rayern's database, Rayern's server internals, or
 * Resend directly — everything goes through the dashboard backend, whose base
 * URL is provided via VITE_ADMIN_API_URL. No secrets belong in frontend env.
 */

const env = import.meta.env

export const API_BASE_URL: string = (env.VITE_ADMIN_API_URL as string | undefined)?.trim() || ''

export const USE_DEMO_DATA: boolean =
  API_BASE_URL === '' || (env.VITE_ADMIN_USE_DEMO_DATA as string | undefined) === '1'

export const DEMO_MODE = USE_DEMO_DATA

/** Administrative sender identity for dashboard-sent emails (backend enforces). */
export const DEFAULT_FROM = 'Rayern <support@rayern.com.ng>'

export interface ApiError {
  status?: number
  message: string
}

/**
 * Error carrying everything the server told us about a failed request so the
 * UI can show *why* it failed instead of a generic message:
 *  - `status`        — HTTP status code (401, 429, 500, …)
 *  - `code`          — server error code from the response envelope, when present
 *                      (e.g. `UNAUTHENTICATED`, `REAUTH_REQUIRED`)
 *  - `retryAfterSec` — seconds until a retry may be appropriate, parsed from
 *                      `Retry-After` / `X-RateLimit-Reset` on 429/503 responses
 */
export class HttpError extends Error {
  status?: number
  code?: string
  retryAfterSec?: number

  constructor(message: string, status?: number, details: { code?: string; retryAfterSec?: number } = {}) {
    super(message)
    this.name = 'HttpError'
    this.status = status
    this.code = details.code
    this.retryAfterSec = details.retryAfterSec
  }
}

/**
 * Parses rate-limit retry information from a response:
 *  - `Retry-After`        — delta-seconds or an HTTP date (RFC 9110)
 *  - `X-RateLimit-Reset`  — epoch seconds (or ms) at which the window resets
 * Returns whole seconds until the retry, or null when absent/invalid — a
 * missing header is never turned into an invented wait time.
 */
export function parseRetryAfter(res: Response, now = Date.now()): number | null {
  const retryAfter = res.headers.get('retry-after')
  if (retryAfter) {
    const secs = Number(retryAfter)
    if (Number.isFinite(secs) && secs >= 0) return Math.ceil(secs)
    const dateMs = Date.parse(retryAfter)
    if (!Number.isNaN(dateMs)) return Math.max(0, Math.ceil((dateMs - now) / 1000))
  }
  const reset = res.headers.get('x-ratelimit-reset')
  if (reset) {
    const value = Number(reset)
    if (Number.isFinite(value) && value > 0) {
      // Accept both seconds and milliseconds since epoch.
      const resetMs = value < 1e12 ? value * 1000 : value
      return Math.max(0, Math.ceil((resetMs - now) / 1000))
    }
  }
  return null
}

/* ------------------------------ Admin session ------------------------------ */

/**
 * The admin session lives in an httpOnly cookie set by the backend; JavaScript
 * never sees the token and nothing is kept in localStorage. Only the operator
 * display identity is cached in memory for the current page load.
 */
let currentOperator: AdminOperator | null = null

export const session = {
  operator(): AdminOperator | null {
    return currentOperator
  },
  setOperator(operator: AdminOperator | null): void {
    currentOperator = operator
  },
  clear(): void {
    currentOperator = null
  },
}

/** Fired when the backend rejects the admin session (401) so the app can re-auth. */
export const AUTH_EVENT = 'rayern:auth-expired'

export interface LoginResponse {
  totpRequired?: boolean
  operator?: AdminOperator
  expiresAt?: string
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  body?: unknown
  signal?: AbortSignal
  headers?: Record<string, string>
}

/* ------------------------- Re-auth password prompt ------------------------ */

type ReauthHandler = () => Promise<boolean>
let reauthHandler: ReauthHandler | null = null

/** The shell registers a password prompt; apiRequest uses it on REAUTH_REQUIRED. */
export function setReauthHandler(handler: ReauthHandler | null): void {
  reauthHandler = handler
}

/** POST /auth/reauth — confirm the operator's password for sensitive actions. */
export async function reauth(password: string): Promise<void> {
  if (!API_BASE_URL) throw new HttpError('Dashboard API is not configured.', undefined)
  const res = await fetch(`${API_BASE_URL.replace(/\/$/, '')}/auth/reauth`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
    credentials: 'include',
  })
  if (!res.ok) {
    let message = `Password confirmation failed (${res.status})`
    try {
      const payload = (await res.json()) as { error?: string | { message?: string } }
      if (typeof payload.error === 'string') message = payload.error
      else if (payload.error && typeof payload.error.message === 'string') message = payload.error.message
    } catch {
      // keep default
    }
    throw new HttpError(message, res.status)
  }
}

/**
 * In-flight GETs, keyed by URL. Concurrent identical reads (a StrictMode
 * double-mounted effect, two cards asking for the same endpoint, an Update
 * click landing while a first request is still out) share one network request
 * instead of issuing duplicates. Only settled requests are shared — nothing is
 * cached, so an Update always fetches anew.
 */
const inflightGet = new Map<string, Promise<unknown>>()

/**
 * Single place where the app talks to the dashboard backend.
 * The httpOnly session cookie travels automatically (credentials: 'include').
 */
export async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  if (!API_BASE_URL) {
    throw new HttpError('Dashboard API is not configured (VITE_ADMIN_API_URL is not set).', undefined)
  }

  const method = options.method ?? 'GET'
  const url = `${API_BASE_URL.replace(/\/$/, '')}${path}`

  // Share only fire-and-forget GETs: an aborted request would cancel its
  // other readers, and non-GETs must never be collapsed together.
  const shareKey = method === 'GET' && options.signal === undefined ? url : null
  if (shareKey !== null) {
    const pending = inflightGet.get(shareKey)
    if (pending) return pending as Promise<T>
  }

  const request = executeWithReauth<T>(url, method, options)
  if (shareKey !== null) {
    inflightGet.set(shareKey, request)
    void request
      .catch(() => undefined)
      .then(() => {
        if (inflightGet.get(shareKey) === request) inflightGet.delete(shareKey)
      })
  }
  return request
}

/**
 * Runs a request; if the server answers 403 REAUTH_REQUIRED, asks the operator
 * for their password through the shell's prompt, confirms it with the server
 * and retries the original request once.
 */
async function executeWithReauth<T>(
  url: string,
  method: NonNullable<RequestOptions['method']>,
  options: RequestOptions,
): Promise<T> {
  try {
    return await executeRequest<T>(url, method, options)
  } catch (err) {
    if (err instanceof HttpError && err.status === 403 && err.code === 'REAUTH_REQUIRED' && reauthHandler) {
      const confirmed = await reauthHandler()
      if (confirmed) {
        return executeRequest<T>(url, method, options)
      }
    }
    throw err
  }
}

let requestSeq = 0
function nextCorrelationId(): string {
  requestSeq = (requestSeq + 1) % 1_000_000
  return `web-${Date.now().toString(36)}-${requestSeq.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

async function executeRequest<T>(
  url: string,
  method: NonNullable<RequestOptions['method']>,
  options: RequestOptions,
): Promise<T> {
  const correlationId = options.headers?.['x-correlation-id'] ?? nextCorrelationId()
  const res = await fetch(url, {
    method,
    headers: {
      Accept: 'application/json',
      'x-correlation-id': correlationId,
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers ?? {}),
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: options.signal,
    credentials: 'include',
  })

  if (!res.ok) {
    let message = `Request failed with status ${res.status}`
    let code: string | undefined
    try {
      const payload = (await res.json()) as {
        message?: string
        code?: string
        error?: string | { code?: string; message?: string }
      }
      if (typeof payload.message === 'string' && payload.message) {
        message = payload.message
      } else if (typeof payload.error === 'string' && payload.error) {
        message = payload.error
      } else if (payload.error && typeof payload.error === 'object' && typeof payload.error.message === 'string') {
        // Rayern/dashboard error envelope: { success: false, error: { code, message } }
        message = payload.error.message
      }
      if (typeof payload.code === 'string' && payload.code) {
        code = payload.code
      } else if (payload.error && typeof payload.error === 'object' && typeof payload.error.code === 'string') {
        code = payload.error.code
      }
    } catch {
      // keep default message
    }
    const retryAfterSec = parseRetryAfter(res)
    // Only the dashboard's OWN session guard may end the session: it answers
    // 401 with code UNAUTHENTICATED. A 401 from anywhere else (a proxied
    // upstream, a Rayern service-account failure) is a failed request, not an
    // expired login — treating every 401 as expiry signed the operator out of
    // pages whose data is proxied while their session was perfectly valid.
    if (res.status === 401 && code === 'UNAUTHENTICATED') {
      window.dispatchEvent(new Event(AUTH_EVENT))
    }
    throw new HttpError(message, res.status, {
      code,
      retryAfterSec: retryAfterSec ?? undefined,
    })
  }

  if (res.status === 204) return undefined as T
  return (await res.json()) as T
}

/**
 * `GET /auth/me` — confirms the session cookie is still accepted by the
 * dashboard backend and returns the operator it belongs to. Used once at
 * startup so a protected route cannot be entered (by URL or by reload) on the
 * strength of a revoked or expired session.
 */
export async function me(signal?: AbortSignal): Promise<AdminOperator> {
  const body = await apiRequest<{ operator?: AdminOperator } | AdminOperator>('/auth/me', { signal })
  const operator = (body as { operator?: AdminOperator }).operator ?? (body as AdminOperator)
  session.setOperator(operator)
  return operator
}

/** POST /auth/login against the dashboard backend (sets the session cookie). */
export async function login(email: string, password: string, totp?: string): Promise<LoginResponse> {
  if (!API_BASE_URL) {
    throw new HttpError('Dashboard API is not configured (VITE_ADMIN_API_URL is not set).', undefined)
  }
  const res = await fetch(`${API_BASE_URL.replace(/\/$/, '')}/auth/login`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, ...(totp ? { totp } : {}) }),
    credentials: 'include',
  })
  if (!res.ok) {
    let message = `Login failed (${res.status})`
    let code: string | undefined
    try {
      const payload = (await res.json()) as { error?: string; code?: string }
      message = payload.error ?? message
      code = payload.code
    } catch {
      // keep default
    }
    throw new HttpError(message, res.status, { code })
  }
  const body = (await res.json()) as LoginResponse
  if (body.operator) session.setOperator(body.operator)
  return body
}

/** POST /auth/logout — revokes the server-side session and clears the cookie. */
export async function logout(): Promise<void> {
  try {
    if (API_BASE_URL) {
      await fetch(`${API_BASE_URL.replace(/\/$/, '')}/auth/logout`, {
        method: 'POST',
        headers: { Accept: 'application/json' },
        credentials: 'include',
      })
    }
  } finally {
    session.clear()
  }
}

/** POST /auth/logout-all — revokes every session for this operator. */
export async function logoutAll(): Promise<void> {
  try {
    await apiRequest('/auth/logout-all', { method: 'POST' })
  } finally {
    session.clear()
  }
}

/**
 * `GET /api/v1/admin/metrics` — authoritative Rayern metrics (contract §2.1)
 * served by the dashboard backend from the pull-sync state. The billing block
 * inside `data` is Rayern's; the dashboard never recalculates it.
 */
export async function adminMetrics(signal?: AbortSignal): Promise<AdminMetricResponse> {
  return apiRequest<AdminMetricResponse>('/api/v1/admin/metrics', { signal })
}

/** Builds a querystring from defined params, skipping empty values. */
export function buildQuery(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === '') continue
    search.set(key, String(value))
  }
  const qs = search.toString()
  return qs ? `?${qs}` : ''
}

/** Small helper for paged service responses. */
export function makePaged<T>(items: T[], total: number, page: number, pageSize: number): Paged<T> {
  return { items, total, page, pageSize }
}

export type { ID }
