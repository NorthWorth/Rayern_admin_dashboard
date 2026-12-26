import type { Request, Response, NextFunction } from 'express'
import jwt from 'jsonwebtoken'
import { config } from './config'
import {
  getActiveSession,
  REAUTH_WINDOW_MS,
  SESSION_TTL_MS,
  type AdminSession,
} from './sessions'

export interface AuthenticatedRequest extends Request {
  user?: {
    id: string
    email: string
    role: string
  }
}

/* ------------------------------ Session cookie ---------------------------- */

export const ADMIN_SESSION_COOKIE = 'rayern_admin_session'

function isProduction(): boolean {
  return process.env.NODE_ENV === 'production'
}

function cookieOptions() {
  // In production the dashboard frontend and API are on different sites, so
  // the session cookie must be SameSite=None (with Secure) or the browser will
  // not send it back. Local dev stays SameSite=Lax.
  return {
    httpOnly: true,
    secure: isProduction(),
    sameSite: (isProduction() ? 'none' : 'lax') as 'none' | 'lax',
    path: '/',
  }
}

export function setSessionCookie(res: Response, token: string, maxAgeMs = SESSION_TTL_MS): void {
  res.cookie(ADMIN_SESSION_COOKIE, token, { ...cookieOptions(), maxAge: maxAgeMs })
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(ADMIN_SESSION_COOKIE, cookieOptions())
}

function readCookie(req: Request, name: string): string | null {
  const header = req.headers.cookie ?? ''
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx === -1) continue
    if (part.slice(0, idx).trim() === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim())
      } catch {
        return part.slice(idx + 1).trim()
      }
    }
  }
  return null
}

/** Reads the admin JWT from the Authorization Bearer header or the session cookie. */
export function readAdminToken(req: Request): string | null {
  const header = req.headers.authorization ?? ''
  if (header.startsWith('Bearer ')) {
    const token = header.slice(7).trim()
    if (token) return token
  }
  return readCookie(req, ADMIN_SESSION_COOKIE)
}

/**
 * Parses and verifies the dashboard admin JWT. A missing or invalid token
 * leaves `req.user` / `req.admin` unset so the route guards below can answer
 * 401 — the token is never trusted before this middleware runs. The session id
 * inside the token is checked against the database by requireAuth/requireAdmin.
 */
export function authenticate(req: AuthenticatedRequest, _res: Response, next: NextFunction): void {
  const token = readAdminToken(req)
  if (!token) {
    next()
    return
  }
  try {
    const payload = jwt.verify(token, config.jwtSecret) as AdminTokenPayload
    if (!payload || typeof payload !== 'object' || !payload.sub || !payload.sid) {
      next()
      return
    }
    req.admin = payload
    req.user = { id: payload.sub, email: payload.email, role: payload.role }
  } catch {
    // Invalid/expired token: leave the request unauthenticated (401 downstream).
  }
  next()
}

/** Loads and caches the live session for the token on this request. */
async function attachSession(req: AuthenticatedRequest): Promise<AdminSession | null> {
  if (req.adminSession) return req.adminSession
  const sid = req.admin?.sid
  if (!sid) return null
  const session = await getActiveSession(sid)
  if (!session) return null
  req.adminSession = session
  req.user = { id: session.adminId, email: session.email, role: session.role }
  if (req.admin) {
    req.admin = { ...req.admin, sub: session.adminId, email: session.email, name: session.name, role: session.role }
  }
  return session
}

export function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({
      success: false,
      error: { code: 'UNAUTHENTICATED', message: 'Authentication required' },
    })
    return
  }
  attachSession(req)
    .then((session) => {
      if (!session) {
        res.status(401).json({
          success: false,
          error: { code: 'UNAUTHENTICATED', message: 'Session ended. Sign in again.' },
        })
        return
      }
      next()
    })
    .catch(next)
}

export function requireAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({
      success: false,
      error: { code: 'UNAUTHENTICATED', message: 'Authentication required' },
    })
    return
  }
  attachSession(req)
    .then((session) => {
      if (!session) {
        res.status(401).json({
          success: false,
          error: { code: 'UNAUTHENTICATED', message: 'Session ended. Sign in again.' },
        })
        return
      }
      // Dashboard admins are the `admin_users` rows that carry role 'admin' (the
      // only accounts `POST /auth/login` issues sessions for). When ADMIN_EMAILS
      // is configured it stays an additional allow-list for non-admin roles.
      const allowlisted = config.adminEmails.includes(req.user!.email.toLowerCase())
      if (req.user!.role !== 'admin' && !allowlisted) {
        res.status(403).json({
          success: false,
          error: { code: 'ADMIN_ACCESS_REQUIRED', message: 'Admin access required' },
        })
        return
      }
      next()
    })
    .catch(next)
}

/**
 * Sensitive actions require the operator's password within the last few
 * minutes. The client answers 403 REAUTH_REQUIRED by asking for the password
 * and calling POST /auth/reauth, then retries the action.
 */
export function requireReauth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const session = req.adminSession
  if (!session) {
    res.status(401).json({
      success: false,
      error: { code: 'UNAUTHENTICATED', message: 'Authentication required' },
    })
    return
  }
  if (session.reauthAt && Date.now() - session.reauthAt.getTime() <= REAUTH_WINDOW_MS) {
    next()
    return
  }
  res.status(403).json({
    success: false,
    error: { code: 'REAUTH_REQUIRED', message: 'Confirm your password again to continue.' },
  })
}

/* --------- Restored from the full-backend auth module (still used) -------- */

export interface AdminTokenPayload {
  sub: string
  email: string
  name: string
  role: string
  /** Server-side session row id. Required on every issued token. */
  sid: string
}

declare global {
  namespace Express {
    interface Request {
      admin?: AdminTokenPayload
      adminSession?: AdminSession
    }
  }
}

export function signAdminToken(payload: AdminTokenPayload): string {
  return jwt.sign(payload, config.jwtSecret, { expiresIn: Math.floor(SESSION_TTL_MS / 1000) })
}

/* ------------------------------ Rate limiting ----------------------------- */

interface Bucket {
  count: number
  resetAt: number
}

const buckets = new Map<string, Bucket>()

/**
 * In-memory fixed-window rate limiter, keyed by IP + route group.
 *
 * `exemptPaths` holds EXACT paths that never touch the bucket (contract §7: the
 * two metrics endpoints are polled freely). Express strips the query string
 * from `req.path`, so `/api/v1/admin/metrics?x=1` is exempt while a
 * similarly-named path such as `/api/v1/admin/metrics-extra` is not.
 */
export function rateLimit(opts: {
  windowMs: number
  max: number
  key?: string
  exemptPaths?: readonly string[]
}) {
  const exempt = new Set(opts.exemptPaths ?? [])
  return (req: Request, res: Response, next: NextFunction): void => {
    if (exempt.has(req.path)) {
      next()
      return
    }
    const key = `${opts.key ?? 'global'}:${req.ip ?? 'unknown'}`
    const now = Date.now()
    const bucket = buckets.get(key)

    if (!bucket || bucket.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + opts.windowMs })
      next()
      return
    }

    bucket.count += 1
    if (bucket.count > opts.max) {
      // Informational only: seconds until THIS fixed window resets. The window,
      // the max and the bucket key are untouched — a client only learns when
      // another attempt may be appropriate (RFC 9110 Retry-After).
      const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))
      res.set('Retry-After', String(retryAfterSec))
      res.status(429).json({ error: 'Too many requests. Slow down.' })
      return
    }
    next()
  }
}

// Periodically clear expired buckets to avoid unbounded growth.
setInterval(() => {
  const now = Date.now()
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key)
  }
}, 60_000).unref()
