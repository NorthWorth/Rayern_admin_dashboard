/**
 * Waitlist subscribers — the snapshot segment Rayern pushes with the founder
 * snapshot.
 *
 * Contract (fixed with the Rayern backend):
 *
 *   waitlistSubscribers: [{ email, name|null, source, joinedAt, subscribed, unsubscribedAt }]
 *   waitlistSummary:     { total, subscribed, unsubscribed }
 *
 * Rules enforced here:
 *  1. Every field except `email` and `subscribed` is optional, so an older or
 *     partial snapshot never breaks intake.
 *  2. A bad row is dropped and counted. It can never fail the whole snapshot.
 *  3. A snapshot that OMITS the segment keeps the last-known-good copy: the
 *     rows and the state row are only replaced when `waitlistSubscribers` is
 *     an array. An explicitly empty array is a real "no subscribers" answer.
 *  4. Stored counts are computed from the rows that were actually stored, so
 *     the counts and the list always stay in step. The declared
 *     `waitlistSummary` is kept beside them for comparison.
 *  5. `subscribed: false` (or an `unsubscribedAt`) is never mailable.
 *  6. The existing suppression rules of this dashboard still apply at resolve
 *     time: an opted-out local account, or a synchronized audience record that
 *     is not opted in, is excluded even when the snapshot said subscribed.
 */
import { z } from 'zod'
import { query, type SqlExecutor } from './db'

export const WAITLIST_SOURCES = [
  'x',
  'whatsapp',
  'facebook',
  'instagram',
  'linkedin',
  'search',
  'referral',
  'direct',
  'other',
] as const

export type WaitlistSource = (typeof WAITLIST_SOURCES)[number]

export interface WaitlistSubscriber {
  email: string
  name: string | null
  source: WaitlistSource
  joinedAt: string | null
  subscribed: boolean
  unsubscribedAt: string | null
}

export interface WaitlistCounts {
  total: number
  subscribed: number
  unsubscribed: number
}

export interface WaitlistSegment {
  /** False when the snapshot did not contain `waitlistSubscribers` at all. */
  present: boolean
  rows: WaitlistSubscriber[]
  /** Computed from `rows` — never copied from the producer's summary. */
  summary: WaitlistCounts
  /** Rows that could not be stored (invalid shape/identity). */
  dropped: number
  /** Rows dropped only because the same email appeared more than once. */
  duplicates: number
  /** Sanitized reasons for the first few dropped rows (never full payloads). */
  droppedReasons: string[]
  /** The producer's own `waitlistSummary`, when it was valid. */
  declared: WaitlistCounts | null
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Unknown/missing sources are stored as `other`, never used to drop a row. */
function normalizeSource(value: unknown): WaitlistSource {
  return typeof value === 'string' && (WAITLIST_SOURCES as readonly string[]).includes(value)
    ? (value as WaitlistSource)
    : 'other'
}

/** Accepts any parseable date and stores it as an ISO string; null otherwise. */
function normalizeIso(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

const SubscriberSchema = z.object({
  email: z.preprocess(
    (v) => (typeof v === 'string' ? v.trim().toLowerCase() : v),
    z.string().email().max(254),
  ),
  name: z.preprocess((v) => {
    if (typeof v !== 'string') return null
    const trimmed = v.trim()
    return trimmed === '' ? null : trimmed
  }, z.string().max(200).nullable()),
  source: z.preprocess(normalizeSource, z.enum(WAITLIST_SOURCES)),
  joinedAt: z.preprocess(normalizeIso, z.string().datetime().nullable()),
  subscribed: z.boolean(),
  unsubscribedAt: z.preprocess(normalizeIso, z.string().datetime().nullable()),
})

const summaryCount = z.number().int().min(0)

const DeclaredSummarySchema = z.object({
  total: summaryCount.optional(),
  subscribed: summaryCount.optional(),
  unsubscribed: summaryCount.optional(),
})

function counts(rows: WaitlistSubscriber[]): WaitlistCounts {
  const subscribed = rows.filter((r) => r.subscribed && r.unsubscribedAt === null).length
  return {
    total: rows.length,
    subscribed,
    unsubscribed: rows.length - subscribed,
  }
}

function parseDeclaredSummary(raw: unknown): WaitlistCounts | null {
  if (!isObject(raw)) return null
  const parsed = DeclaredSummarySchema.safeParse(raw)
  if (!parsed.success) return null
  const total = parsed.data.total
  const subscribed = parsed.data.subscribed
  const unsubscribed = parsed.data.unsubscribed
  if (total === undefined && subscribed === undefined && unsubscribed === undefined) return null
  return {
    total: total ?? (subscribed ?? 0) + (unsubscribed ?? 0),
    subscribed: subscribed ?? Math.max(0, (total ?? 0) - (unsubscribed ?? 0)),
    unsubscribed: unsubscribed ?? Math.max(0, (total ?? 0) - (subscribed ?? 0)),
  }
}

/**
 * Validates the segment without any database work. Exported so the guard rails
 * can be tested directly.
 */
export function parseWaitlistSegment(raw: unknown): WaitlistSegment {
  const empty: WaitlistSegment = {
    present: false,
    rows: [],
    summary: { total: 0, subscribed: 0, unsubscribed: 0 },
    dropped: 0,
    duplicates: 0,
    droppedReasons: [],
    declared: null,
  }

  if (!isObject(raw)) return empty
  if (!Array.isArray(raw.waitlistSubscribers)) {
    // Missing or malformed segment: keep the last-known-good copy. A malformed
    // array is treated exactly like an omission, never as "everyone removed".
    return empty
  }

  const byEmail = new Map<string, WaitlistSubscriber>()
  const reasons: string[] = []
  let dropped = 0
  let duplicates = 0

  for (let index = 0; index < raw.waitlistSubscribers.length; index++) {
    const parsed = SubscriberSchema.safeParse(raw.waitlistSubscribers[index])
    if (!parsed.success) {
      dropped++
      const issue = parsed.error.issues[0]
      if (reasons.length < 5) {
        reasons.push(`waitlistSubscribers.${index}${issue ? `: ${issue.message}` : ''}`)
      }
      continue
    }
    const row = parsed.data
    if (byEmail.has(row.email)) {
      dropped++
      duplicates++
      if (reasons.length < 5) reasons.push(`waitlistSubscribers.${index}: duplicate email`)
      byEmail.delete(row.email)
    }
    // Last record for an email wins, matching the audience ingestion rule.
    byEmail.set(row.email, row)
  }

  const rows = [...byEmail.values()]
  return {
    present: true,
    rows,
    summary: counts(rows),
    dropped,
    duplicates,
    droppedReasons: reasons,
    declared: parseDeclaredSummary(raw.waitlistSummary),
  }
}

const INSERT_SQL = `INSERT INTO rayern_waitlist_subscribers
  (email, name, source, joined_at, subscribed, unsubscribed_at, synced_at)
  VALUES ($1,$2,$3,$4,$5,$6,now())`

/**
 * Replaces the stored segment with this snapshot's rows in ONE transaction, so
 * the list, the counts and the snapshot stamp can never disagree. Only called
 * when the segment was present in the snapshot.
 */
export async function storeWaitlistSegment(
  segment: WaitlistSegment,
  snapshotId: string | null,
  generatedAt: string | null,
  exec: SqlExecutor,
): Promise<{ records: number }> {
  await exec.query('DELETE FROM rayern_waitlist_subscribers')
  for (const row of segment.rows) {
    await exec.query(INSERT_SQL, [
      row.email,
      row.name,
      row.source,
      row.joinedAt ? new Date(row.joinedAt) : null,
      row.subscribed,
      row.unsubscribedAt ? new Date(row.unsubscribedAt) : null,
    ])
  }
  await exec.query(
    `INSERT INTO rayern_waitlist_state
       (id, snapshot_id, generated_at, received_at, total, subscribed, unsubscribed, dropped, declared, updated_at)
     VALUES (1, $1, $2, now(), $3, $4, $5, $6, $7, now())
     ON CONFLICT (id) DO UPDATE SET
       snapshot_id = EXCLUDED.snapshot_id,
       generated_at = EXCLUDED.generated_at,
       received_at = now(),
       total = EXCLUDED.total,
       subscribed = EXCLUDED.subscribed,
       unsubscribed = EXCLUDED.unsubscribed,
       dropped = EXCLUDED.dropped,
       declared = EXCLUDED.declared,
       updated_at = now()`,
    [
      snapshotId,
      generatedAt,
      segment.summary.total,
      segment.summary.subscribed,
      segment.summary.unsubscribed,
      segment.dropped,
      segment.declared === null ? null : JSON.stringify(segment.declared),
    ],
  )
  return { records: segment.rows.length }
}

export interface WaitlistStatus {
  /** False = the segment has never been measured. Counts are null, never 0. */
  measured: boolean
  summary: WaitlistCounts | null
  dropped: number | null
  declared: WaitlistCounts | null
  snapshot: { snapshotId: string | null; generatedAt: string | null; receivedAt: string | null } | null
}

export async function readWaitlistStatus(): Promise<WaitlistStatus> {
  try {
    const rows = await query<{
      snapshot_id: string | null
      generated_at: string | null
      received_at: Date | null
      total: number
      subscribed: number
      unsubscribed: number
      dropped: number
      declared: unknown
    }>(
      `SELECT snapshot_id, generated_at, received_at, total, subscribed, unsubscribed, dropped, declared
       FROM rayern_waitlist_state WHERE id = 1`,
    )
    const row = rows[0]
    if (!row) {
      return { measured: false, summary: null, dropped: null, declared: null, snapshot: null }
    }
    return {
      measured: true,
      summary: {
        total: row.total,
        subscribed: row.subscribed,
        unsubscribed: row.unsubscribed,
      },
      dropped: row.dropped,
      declared: parseDeclaredSummary(row.declared),
      snapshot: {
        snapshotId: row.snapshot_id,
        generatedAt: row.generated_at,
        receivedAt: row.received_at instanceof Date ? row.received_at.toISOString() : null,
      },
    }
  } catch {
    return { measured: false, summary: null, dropped: null, declared: null, snapshot: null }
  }
}

export interface WaitlistFilters {
  sources?: WaitlistSource[]
  /** ISO date (YYYY-MM-DD) or datetime; inclusive. */
  joinedFrom?: string
  joinedTo?: string
  search?: string
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`)
}

/** Date-only bounds cover the whole UTC day; datetime bounds are exact. */
function dateBound(value: string | undefined, endOfDay: boolean): Date | null {
  if (!value) return null
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value)
  const date = new Date(dateOnly ? `${value}T00:00:00.000Z` : value)
  if (Number.isNaN(date.getTime())) return null
  if (dateOnly && endOfDay) date.setUTCHours(23, 59, 59, 999)
  return date
}

/** Rows matching the filters, both subscribed and not (for honest counts). */
export async function listWaitlistSubscribers(filters: WaitlistFilters = {}): Promise<WaitlistSubscriber[]> {
  const sources = filters.sources && filters.sources.length > 0 ? filters.sources : null
  const from = dateBound(filters.joinedFrom, false)
  const to = dateBound(filters.joinedTo, true)
  const search = filters.search?.trim() ? `%${escapeLike(filters.search.trim())}%` : null

  const rows = await query<{
    email: string
    name: string | null
    source: string
    joined_at: Date | null
    subscribed: boolean
    unsubscribed_at: Date | null
  }>(
    `SELECT email, name, source, joined_at, subscribed, unsubscribed_at
     FROM rayern_waitlist_subscribers
     WHERE ($1::text[] IS NULL OR source = ANY($1::text[]))
       AND ($2::timestamptz IS NULL OR joined_at >= $2::timestamptz)
       AND ($3::timestamptz IS NULL OR joined_at <= $3::timestamptz)
       AND ($4::text IS NULL OR email ILIKE $4 ESCAPE '\\' OR name ILIKE $4 ESCAPE '\\')
     ORDER BY joined_at DESC NULLS LAST, email`,
    [sources, from, to, search],
  )

  return rows.map((r) => ({
    email: r.email,
    name: r.name,
    source: normalizeSource(r.source),
    joinedAt: r.joined_at instanceof Date ? r.joined_at.toISOString() : null,
    subscribed: r.subscribed,
    unsubscribedAt: r.unsubscribed_at instanceof Date ? r.unsubscribed_at.toISOString() : null,
  }))
}

/**
 * The dashboard's suppression rules: the hard suppression list (local
 * unsubscribes), an explicitly opted-out local account, or a synchronized
 * audience record that is not opted in. Read fresh at send time, so an
 * unsubscribe that happened after the snapshot still stops the send — and a
 * later snapshot row that says `subscribed: true` can never re-subscribe
 * someone who unsubscribed locally.
 */
export async function suppressedEmails(): Promise<Set<string>> {
  const rows = await query<{ email: string }>(
    `SELECT lower(email) AS email
       FROM email_suppressions
     UNION
     SELECT lower(a.email) AS email
       FROM accounts a
       JOIN marketing_consent mc ON mc.account_id = a.id
      WHERE mc.status = 'opted_out'
     UNION
     SELECT lower(email) AS email
       FROM rayern_audience
      WHERE consent_opted_in = false`,
  )
  return new Set(rows.map((r) => r.email))
}

export interface ResolvedWaitlistAudience {
  rows: WaitlistSubscriber[]
  /** Emails that may receive the email (subscribed, not unsubscribed, not suppressed). */
  eligible: string[]
  excluded: {
    /** `subscribed: false` or an `unsubscribedAt` in the snapshot. */
    unsubscribed: number
    /** Blocked by the dashboard's suppression rules (checked at resolve time). */
    suppressed: number
  }
}

export async function resolveWaitlistAudience(filters: WaitlistFilters = {}): Promise<ResolvedWaitlistAudience> {
  const [rows, suppressed] = await Promise.all([listWaitlistSubscribers(filters), suppressedEmails()])
  const eligible: string[] = []
  const seen = new Set<string>()
  let unsubscribed = 0
  let blocked = 0

  for (const row of rows) {
    if (!row.subscribed || row.unsubscribedAt !== null) {
      unsubscribed++
      continue
    }
    if (suppressed.has(row.email.toLowerCase())) {
      blocked++
      continue
    }
    if (seen.has(row.email.toLowerCase())) continue
    seen.add(row.email.toLowerCase())
    eligible.push(row.email)
  }

  return { rows, eligible, excluded: { unsubscribed, suppressed: blocked } }
}
