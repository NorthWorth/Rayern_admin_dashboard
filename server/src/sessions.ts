/**
 * Server-side dashboard operator sessions.
 *
 * Every admin login creates a row here. The issued JWT carries the session id
 * (`sid`), and every authenticated request checks the row: a revoked, expired
 * or disabled-admin session is rejected at once, without waiting for the JWT
 * to expire.
 */
import crypto from 'node:crypto'
import { query } from './db'

/** Session lifetime: 4 hours. */
export const SESSION_TTL_MS = 4 * 60 * 60 * 1000
/** Sensitive actions need a password confirmation within this window. */
export const REAUTH_WINDOW_MS = 5 * 60 * 1000

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface AdminSession {
  id: string
  adminId: string
  email: string
  name: string
  role: string
  totpEnabled: boolean
  expiresAt: Date
  revokedAt: Date | null
  reauthAt: Date | null
}

export async function createAdminSession(
  adminId: string,
  meta: { ip?: string; userAgent?: string } = {},
): Promise<{ id: string; expiresAt: Date }> {
  const id = crypto.randomUUID()
  const rows = await query<{ expires_at: Date }>(
    `INSERT INTO admin_sessions (id, admin_id, expires_at, ip, user_agent)
     VALUES ($1, $2, now() + ($3 * interval '1 millisecond'), $4, $5)
     RETURNING expires_at`,
    [id, adminId, SESSION_TTL_MS, (meta.ip ?? '').slice(0, 200), (meta.userAgent ?? '').slice(0, 500)],
  )
  return { id, expiresAt: rows[0]?.expires_at ?? new Date(Date.now() + SESSION_TTL_MS) }
}

/**
 * Returns the live session for `sessionId`, or null when it is unknown,
 * revoked, expired, or its admin is disabled. One query joins the admin row
 * so a disabled admin can never keep using a session.
 */
export async function getActiveSession(sessionId: string): Promise<AdminSession | null> {
  if (!sessionId || !UUID_RE.test(sessionId)) return null
  const rows = await query<{
    id: string
    admin_id: string
    email: string
    name: string
    role: string
    totp_enabled: boolean
    expires_at: Date
    revoked_at: Date | null
    reauth_at: Date | null
    disabled_at: Date | null
  }>(
    `SELECT s.id, s.admin_id, a.email, a.name, a.role, a.totp_enabled,
            s.expires_at, s.revoked_at, s.reauth_at, a.disabled_at
     FROM admin_sessions s
     JOIN admin_users a ON a.id = s.admin_id
     WHERE s.id = $1
     LIMIT 1`,
    [sessionId],
  )
  const row = rows[0]
  if (!row) return null
  if (row.revoked_at) return null
  if (row.disabled_at) return null
  if (new Date(row.expires_at).getTime() <= Date.now()) return null
  return {
    id: row.id,
    adminId: row.admin_id,
    email: row.email,
    name: row.name,
    role: row.role,
    totpEnabled: row.totp_enabled === true,
    expiresAt: new Date(row.expires_at),
    revokedAt: row.revoked_at ? new Date(row.revoked_at) : null,
    reauthAt: row.reauth_at ? new Date(row.reauth_at) : null,
  }
}

export async function revokeSession(sessionId: string): Promise<boolean> {
  if (!sessionId || !UUID_RE.test(sessionId)) return false
  const rows = await query<{ id: string }>(
    `UPDATE admin_sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING id`,
    [sessionId],
  )
  return rows.length > 0
}

/** Revokes every active session for one admin. Returns how many were revoked. */
export async function revokeAllSessions(adminId: string): Promise<number> {
  if (!adminId || !UUID_RE.test(adminId)) return 0
  const rows = await query<{ id: string }>(
    `UPDATE admin_sessions SET revoked_at = now()
     WHERE admin_id = $1 AND revoked_at IS NULL AND expires_at > now()
     RETURNING id`,
    [adminId],
  )
  return rows.length
}

export async function markReauthenticated(sessionId: string): Promise<void> {
  if (!sessionId || !UUID_RE.test(sessionId)) return
  await query(`UPDATE admin_sessions SET reauth_at = now() WHERE id = $1`, [sessionId])
}
