/**
 * Unsubscribe links — signed, per-recipient, one-time tokens.
 *
 * TOKEN FORMAT (documented in docs/UNSUBSCRIBE_CONTRACT.md):
 *
 *   u1.<payload>.<signature>
 *
 *   payload   = base64url(JSON { v: 1, e: "<lowercased address>", p: "unsubscribe", exp: <unix seconds> })
 *   signature = base64url(HMAC-SHA256(secret, payload))
 *
 * The address and the purpose tag are INSIDE the signed payload, so a token
 * cannot be edited to unsubscribe another address, and a token signed for
 * another purpose cannot be replayed here. The secret is
 * UNSUBSCRIBE_TOKEN_SECRET, falling back to the dashboard's ADMIN_JWT_SECRET.
 *
 * A token is consumed exactly once: its SHA-256 hash is stored in
 * `email_unsubscribes` with a UNIQUE constraint. The raw token is never stored.
 *
 * A confirmed unsubscribe writes the address to `email_suppressions`
 * immediately. Every send path screens recipients against that list, so a
 * local unsubscribe always wins — even when a later Rayern snapshot row says
 * `subscribed: true`.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { config } from './config'
import { query, withTransaction } from './db'

export const UNSUBSCRIBE_PURPOSE = 'unsubscribe'
const TOKEN_VERSION = 1
const TOKEN_PREFIX = 'u1'
const MAX_TOKEN_LENGTH = 2048
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** HMAC secret. Falls back to the dashboard JWT secret so dev works unset. */
function tokenSecret(): string {
  return config.unsubscribe.secret || config.jwtSecret
}

function base64url(value: Buffer | string): string {
  return Buffer.from(value).toString('base64url')
}

function signPayload(payload: string): string {
  return base64url(createHmac('sha256', tokenSecret()).update(payload).digest())
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export interface UnsubscribeTokenOptions {
  /** Override the expiry (tests, and any future short-lived links). */
  expiresAt?: Date
  now?: Date
}

/**
 * Signs one token for one address. The default expiry is
 * UNSUBSCRIBE_TOKEN_TTL_DAYS (365 days) so a link in an old email still works.
 */
export function signUnsubscribeToken(email: string, options: UnsubscribeTokenOptions = {}): string {
  const address = email.trim().toLowerCase()
  if (!EMAIL_RE.test(address)) {
    throw new Error('Cannot sign an unsubscribe token for an invalid address')
  }
  const now = options.now ?? new Date()
  const expiresAt =
    options.expiresAt ?? new Date(now.getTime() + config.unsubscribe.tokenTtlDays * 24 * 60 * 60 * 1000)
  const payload = base64url(
    JSON.stringify({
      v: TOKEN_VERSION,
      e: address,
      p: UNSUBSCRIBE_PURPOSE,
      exp: Math.floor(expiresAt.getTime() / 1000),
    }),
  )
  return `${TOKEN_PREFIX}.${payload}.${signPayload(payload)}`
}

export type UnsubscribeTokenCheck =
  | { valid: true; email: string; expiresAt: Date }
  | { valid: false; reason: 'malformed' | 'signature' | 'purpose' | 'expired' }

/** Verifies shape, signature, purpose and expiry. Never throws. */
export function verifyUnsubscribeToken(token: string, now: Date = new Date()): UnsubscribeTokenCheck {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
    return { valid: false, reason: 'malformed' }
  }
  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) {
    return { valid: false, reason: 'malformed' }
  }
  const [, payload, signature] = parts
  if (!payload || !signature) return { valid: false, reason: 'malformed' }

  const expected = Buffer.from(signPayload(payload))
  const given = Buffer.from(signature)
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return { valid: false, reason: 'signature' }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    return { valid: false, reason: 'malformed' }
  }
  if (typeof parsed !== 'object' || parsed === null) return { valid: false, reason: 'malformed' }
  const data = parsed as { v?: unknown; e?: unknown; p?: unknown; exp?: unknown }
  if (data.v !== TOKEN_VERSION) return { valid: false, reason: 'malformed' }
  if (data.p !== UNSUBSCRIBE_PURPOSE) return { valid: false, reason: 'purpose' }
  if (typeof data.e !== 'string' || !EMAIL_RE.test(data.e)) return { valid: false, reason: 'malformed' }
  if (typeof data.exp !== 'number' || !Number.isFinite(data.exp)) return { valid: false, reason: 'malformed' }

  const expiresAt = new Date(data.exp * 1000)
  if (expiresAt.getTime() <= now.getTime()) return { valid: false, reason: 'expired' }
  return { valid: true, email: data.e, expiresAt }
}

/* -------------------------------- URL + headers ---------------------------- */

/**
 * Absolute base URL for links in email. The explicit DASHBOARD_PUBLIC_URL wins;
 * otherwise the request origin is used, so a local run still produces a link.
 * Returns '' when neither is available (the footer is then omitted).
 */
export function unsubscribeBaseUrl(req?: {
  protocol?: string
  get?: (name: string) => string | undefined
}): string {
  const configured = config.unsubscribe.publicBaseUrl.replace(/\/+$/, '')
  if (configured) return configured
  const host = req?.get?.('host')
  if (!host) return ''
  return `${req?.protocol ?? 'https'}://${host}`
}

export function unsubscribeUrl(baseUrl: string, email: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/unsubscribe/${encodeURIComponent(signUnsubscribeToken(email))}`
}

/** RFC 8058 one-click headers for a single-recipient message. */
export function unsubscribeHeaders(baseUrl: string, email: string): Record<string, string> {
  const url = unsubscribeUrl(baseUrl, email)
  return {
    'List-Unsubscribe': `<${url}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  }
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/**
 * Appends an unsubscribe footer to a body. One link per recipient, each with
 * its own signed token. For a single-recipient message (every campaign
 * message) this is one plain link.
 */
export function appendUnsubscribeFooter(
  body: string,
  bodyType: 'text' | 'html',
  baseUrl: string,
  recipients: string[],
): string {
  const unique = [...new Set(recipients.map((r) => r.trim().toLowerCase()).filter(Boolean))]
  if (!baseUrl || unique.length === 0) return body
  const links = unique.map((email) => ({ email, url: unsubscribeUrl(baseUrl, email) }))

  if (bodyType === 'html') {
    const target =
      links.length === 1
        ? `<a href="${links[0].url}" style="color:#8a6d3b">Unsubscribe</a>`
        : `Unsubscribe: ${links
            .map((l) => `<a href="${l.url}" style="color:#8a6d3b">${escapeHtml(l.email)}</a>`)
            .join(' &middot; ')}`
    const footer =
      '<p style="margin:24px 0 0;padding-top:12px;border-top:1px solid #e5e2dc;' +
      'font-size:12px;line-height:1.6;color:#6b6a66">' +
      `You received this email from Rayern. ${target} to stop receiving these emails.` +
      '</p>'
    return /<\/body>/i.test(body) ? body.replace(/<\/body>/i, `${footer}</body>`) : `${body}${footer}`
  }

  const lines = links.map((l) =>
    links.length === 1 ? `Unsubscribe: ${l.url}` : `Unsubscribe (${l.email}): ${l.url}`,
  )
  return `${body}\n\n--\n${lines.join('\n')}\n`
}

/* --------------------------- Confirmation + audit -------------------------- */

export type UnsubscribeState =
  | { state: 'valid'; email: string; alreadySuppressed: boolean }
  | { state: 'invalid'; reason: 'malformed' | 'signature' | 'purpose' | 'expired' | 'used' }

/** Read-only state for the public page. A used token is reported invalid. */
export async function unsubscribeTokenState(
  token: string,
  now: Date = new Date(),
): Promise<UnsubscribeState> {
  const check = verifyUnsubscribeToken(token, now)
  if (!check.valid) return { state: 'invalid', reason: check.reason }
  const used = await query<{ id: string }>(
    'SELECT id FROM email_unsubscribes WHERE token_hash = $1 LIMIT 1',
    [hashToken(token)],
  )
  if (used.length > 0) return { state: 'invalid', reason: 'used' }
  const suppressed = await query<{ email: string }>(
    'SELECT email FROM email_suppressions WHERE email = $1 LIMIT 1',
    [check.email],
  )
  return { state: 'valid', email: check.email, alreadySuppressed: suppressed.length > 0 }
}

export type UnsubscribeConfirmation =
  | { status: 'invalid'; reason: 'malformed' | 'signature' | 'purpose' | 'expired' | 'used' }
  | { status: 'unsubscribed'; email: string; alreadySuppressed: boolean }

/**
 * Consumes the token and suppresses the address in ONE transaction.
 *
 *  - The token hash has a UNIQUE constraint: a second confirm of the same
 *    token inserts nothing and is reported invalid (works only once).
 *  - The suppression row is written immediately, with reason and time.
 *  - An address already suppressed by another route still records the token
 *    as used (audit) and returns success without a duplicate suppression row.
 */
export async function confirmUnsubscribe(
  token: string,
  now: Date = new Date(),
): Promise<UnsubscribeConfirmation> {
  const check = verifyUnsubscribeToken(token, now)
  if (!check.valid) return { status: 'invalid', reason: check.reason }

  return withTransaction(async (tx) => {
    const inserted = await tx.query<{ id: string }>(
      `INSERT INTO email_unsubscribes (email, token_hash, reason, source)
       VALUES ($1, $2, 'unsubscribe', 'email-link')
       ON CONFLICT (token_hash) DO NOTHING
       RETURNING id`,
      [check.email, hashToken(token)],
    )
    if (inserted.length === 0) return { status: 'invalid', reason: 'used' }

    const existing = await tx.query<{ email: string }>(
      'SELECT email FROM email_suppressions WHERE email = $1 LIMIT 1',
      [check.email],
    )
    const alreadySuppressed = existing.length > 0
    if (!alreadySuppressed) {
      await tx.query(
        `INSERT INTO email_suppressions (email, reason, source)
         VALUES ($1, 'unsubscribe', 'email-link')
         ON CONFLICT (email) DO NOTHING`,
        [check.email],
      )
    }
    return { status: 'unsubscribed', email: check.email, alreadySuppressed }
  })
}

export interface UnsubscribeAudit {
  /** Total confirmed unsubscribe events ever recorded. */
  total: number
  /** Confirmed events in the last 24 hours — a spike means a mass unsubscribe. */
  last24h: number
  /** Most recent events, newest first. Small and bounded. */
  recent: Array<{ email: string; reason: string; source: string; createdAt: string }>
}

/** Small audit read for the dashboard (`GET /marketing/unsubscribes`). */
export async function readUnsubscribeAudit(limit = 50): Promise<UnsubscribeAudit> {
  const bounded = Math.min(Math.max(Math.trunc(limit), 1), 200)
  const [totals, recent] = await Promise.all([
    query<{ total: string; last24h: string }>(
      `SELECT COUNT(*)::text AS total,
              COUNT(*) FILTER (WHERE created_at >= now() - interval '24 hours')::text AS last24h
       FROM email_unsubscribes`,
    ),
    query<{ email: string; reason: string; source: string; created_at: Date }>(
      `SELECT email, reason, source, created_at
       FROM email_unsubscribes ORDER BY created_at DESC LIMIT $1`,
      [bounded],
    ),
  ])
  return {
    total: Number(totals[0]?.total ?? 0),
    last24h: Number(totals[0]?.last24h ?? 0),
    recent: recent.map((r) => ({
      email: r.email,
      reason: r.reason,
      source: r.source,
      createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    })),
  }
}
