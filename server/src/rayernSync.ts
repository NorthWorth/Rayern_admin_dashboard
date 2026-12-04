import { z } from 'zod'
import { SpanKind } from '@opentelemetry/api'
import { recordAudit } from './audit'
import { withSpan } from './telemetry'
import {
  classifyFetchError,
  readBodyExcerpt,
  recordSyncDiagnostic,
  sanitizeSourceError,
  type SyncDiagnosticOutcome,
} from './syncDiagnostics'
import { logOutboundRayern } from './requestContext'
import { extractAnalytics, storeAnalytics } from './analytics'

/**
 * Approved aggregate contract for the Rayern pull-sync.
 *
 * IMPORTANT: this schema is the privacy contract with Rayern. Zod strips
 * every field that is not explicitly listed, so unexpected or private fields
 * never reach storage. Unknown top-level keys are still dropped.
 */
const untrackedInt = z.preprocess(
  (v) => (v === null || v === undefined ? 0 : v),
  z.number().int().min(0),
)

const untrackedNum = z.preprocess(
  (v) => (v === null || v === undefined ? 0 : v),
  z.number().min(0),
)

/**
 * A count that may be genuinely unmeasured upstream.
 *
 * `null` / absent → `null` (NOT 0). Rayern does not track deletion accounting,
 * so `deletedAccounts30d` and `deletionRequestsPending` must stay unavailable
 * rather than being reported as a measured zero. A real 0 the producer sends
 * explicitly is preserved as 0.
 */
const nullableCount = z.preprocess(
  (v) => (v === undefined ? null : v),
  z.number().int().min(0).nullable(),
)

const untrackedList = <S extends z.ZodTypeAny>(inner: S, max: number) =>
  z.preprocess(
    (v) => (v === null || v === undefined ? [] : v),
    z.array(inner).max(max),
  )

const AccountPlanBreakdownEntry = z.object({
  plan: z.string().min(1).max(50),
  count: untrackedInt,
})

const MrrByPlanEntry = z.object({
  plan: z.string().min(1).max(50),
  subscriberCount: untrackedInt,
  mrrMinor: z.number().int().min(0),
})

const PlanBreakdownEntry = z.object({
  plan: z.string().min(1).max(50),
  userCount: z.number().int().min(0),
  subscriptionCount: z.number().int().min(0),
  isPaid: z.boolean(),
})

export const SyncPayload = z.object({
  accounts: z
    .object({
      totalAccounts: z.number().int().min(0),
      newAccounts30d: untrackedInt,
      verifiedAccounts: untrackedInt,
      unverifiedAccounts: untrackedInt,
      // Truly optional measurements: null survives to storage and to the API
      // so the UI can say "not measured" instead of inventing a zero.
      deletedAccounts30d: nullableCount,
      deletionRequestsPending: nullableCount,
      registrationsTrend: untrackedList(
        z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), count: untrackedInt }),
        400,
      ),
      planBreakdown: untrackedList(AccountPlanBreakdownEntry, 20),
    })
    .nullable()
    .optional()
    .transform((v) => v ?? undefined),
  workspaces: z
    .object({
      totalWorkspaces: z.number().int().min(0),
      newWorkspaces30d: untrackedInt,
      avgMembersPerWorkspace: untrackedNum,
      planBreakdown: untrackedList(AccountPlanBreakdownEntry, 20),
    })
    .nullable()
    .optional()
    .transform((v) => v ?? undefined),
  billing: z
    .object({
      // Validated ISO-4217 code — Rayern's configured currency, not an assumed
      // one. Amounts are always minor units of THIS currency and are never
      // converted by the dashboard.
      currency: z.preprocess(
        (v) => (typeof v === 'string' ? v.trim().toUpperCase() : v),
        z.string().regex(/^[A-Z]{3}$/, 'currency must be a 3-letter ISO-4217 code'),
      ),
      amountUnit: z.literal('minor_units'),
      generatedAt: z.string().datetime(),
      activePaidSubscribers: z.number().int().min(0),
      freeUsers: z.number().int().min(0),
      totalAccounts: z.number().int().min(0),
      mrr: z.object({
        amountMinor: z.number().int().min(0),
        amountMajor: z.number(),
        byPlan: untrackedList(MrrByPlanEntry, 20),
      }),
      arr: z.object({
        amountMinor: z.number().int().min(0),
        amountMajor: z.number(),
        definition: z.string(),
      }),
      planBreakdown: untrackedList(PlanBreakdownEntry, 20),
      definitions: z.record(z.string(), z.unknown()),
    })
    .nullable()
    .optional()
    .transform((v) => v ?? undefined),
  services: z
    .array(
      z.object({
        service: z.string().min(1).max(100),
        kind: z.enum(['api', 'database', 'cache', 'queue', 'email', 'storage']),
        status: z.enum(['healthy', 'degraded', 'failing']),
        uptimePct30d: z.preprocess(
          (v) => (v === undefined ? null : v),
          z.number().min(0).max(100).nullable(),
        ),
        latencyMsP50: untrackedNum.nullable(),
        latencyMsP95: untrackedNum.nullable(),
        lastIncidentAt: z.string().datetime().nullable().default(null),
      }),
    )
    .max(20)
    .nullable()
    .optional()
    .transform((v) => v ?? undefined),
  telemetry: z
    .record(z.string(), z.unknown())
    .nullable()
    .optional()
    .transform((v) => v ?? undefined),
})

export type SyncPayloadData = z.infer<typeof SyncPayload>

/**
 * Unwrap the Rayern envelope. Rayern wraps successful responses as:
 *
 *   { success: true, data: <payload> }
 *
 * and error responses as:
 *
 *   { success: false, error: { code, message } }
 *
 * Unknown shapes are returned unchanged so a future direct payload still works,
 * but an explicit failure stops the sync without storing anything.
 */
export function unwrapRayernEnvelope(raw: unknown): { ok: true; value: unknown } | { ok: false; error: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: true, value: raw }
  }

  const obj = raw as Record<string, unknown>

  if (typeof obj.success === 'boolean') {
    if (!obj.success) {
      const message =
        typeof obj.error === 'object' &&
        obj.error !== null &&
        'message' in obj.error
          ? String((obj.error as { message?: unknown }).message)
          : 'Rayern reported failure without a message'
      return { ok: false, error: `Rayern metrics request reported success=false: ${message.slice(0, 200)}` }
    }

    return { ok: true, value: obj.data ?? {} }
  }

  return { ok: true, value: raw }
}

/**
 * Persist the validated payload so the dashboard API can serve it later.
 *
 * Storage uses the same `rayern_sync_state` table as the existing sync.
 * Billing is stored under its own key so it can be refreshed independently
 * without disturbing accounts/workspaces.
 */
/** The aggregate sections of a snapshot, each persisted independently. */
export type AggregateSection = 'accounts' | 'workspaces' | 'billing' | 'services' | 'telemetry'

export interface SectionWriteResult {
  /** Rows/records actually written by this section. */
  records: number
  /**
   * Per-row failures that were isolated (currently service_health rows).
   * Empty for section-level success. A non-empty list means the section was
   * written partially: the successful rows are durable, the failed rows kept
   * their last-known-good values.
   */
  rowErrors: string[]
}

async function upsertStateValue(exec: SqlExecutor, key: string, value: unknown): Promise<void> {
  await exec.query(
    `INSERT INTO rayern_sync_state (key, payload, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET payload = EXCLUDED.payload, updated_at = now()`,
    [key, JSON.stringify(value)],
  )
}

/**
 * Persists exactly ONE aggregate section.
 *
 * Services are written row by row behind a SAVEPOINT: a single service row
 * with an unusable measurement can never abort the other rows, the other
 * sections, or the whole snapshot. Failed rows keep their previous values.
 */
export async function storePayloadSection(
  section: AggregateSection,
  data: SyncPayloadData,
  exec: SqlExecutor = db,
  opts: { inTransaction?: boolean } = {},
): Promise<SectionWriteResult> {
  switch (section) {
    case 'accounts':
      if (data.accounts === undefined) return { records: 0, rowErrors: [] }
      await upsertStateValue(exec, 'accounts', data.accounts)
      return { records: 1, rowErrors: [] }
    case 'workspaces':
      if (data.workspaces === undefined) return { records: 0, rowErrors: [] }
      await upsertStateValue(exec, 'workspaces', data.workspaces)
      return { records: 1, rowErrors: [] }
    case 'billing':
      if (data.billing === undefined) return { records: 0, rowErrors: [] }
      await upsertStateValue(exec, 'billing', data.billing)
      return { records: 1, rowErrors: [] }
    case 'telemetry':
      if (data.telemetry === undefined) return { records: 0, rowErrors: [] }
      await upsertStateValue(exec, 'telemetry', data.telemetry)
      return { records: 1, rowErrors: [] }
    case 'services': {
      const services = data.services ?? []
      if (services.length === 0) return { records: 0, rowErrors: [] }
      // Savepoints are only valid inside a transaction. The pull path calls
      // this without one, so it gets its own bounded transaction per section.
      if (!opts.inTransaction) {
        return withTransaction((tx) => storePayloadSection('services', data, tx, { inTransaction: true }))
      }
      let records = 0
      const rowErrors: string[] = []
      for (const s of services) {
        await exec.query('SAVEPOINT service_health_row')
        try {
          await exec.query(
            `INSERT INTO service_health (service, kind, status, uptime_pct_30d, latency_p50, latency_p95, last_incident_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (service, kind) DO UPDATE SET
               status = EXCLUDED.status,
               uptime_pct_30d = EXCLUDED.uptime_pct_30d,
               latency_p50 = EXCLUDED.latency_p50,
               latency_p95 = EXCLUDED.latency_p95,
               last_incident_at = EXCLUDED.last_incident_at`,
            [s.service, s.kind, s.status, s.uptimePct30d, s.latencyMsP50, s.latencyMsP95, s.lastIncidentAt],
          )
          await exec.query('RELEASE SAVEPOINT service_health_row')
          records += 1
        } catch (err) {
          // Isolate the row: undo just this statement, keep the previous value
          // for it, and keep every other service's successful write.
          await exec.query('ROLLBACK TO SAVEPOINT service_health_row')
          await exec.query('RELEASE SAVEPOINT service_health_row')
          rowErrors.push(`${s.service}: ${sanitizeSourceError(err)}`)
        }
      }
      return { records, rowErrors }
    }
  }
}

/**
 * Persists the aggregate sections sequentially. Each section is independent;
 * a failure is reported per section and never rolls back another. Returns the
 * sections that were written plus any sanitized per-section failures.
 */
export async function storePayload(
  data: SyncPayloadData,
  exec: SqlExecutor = db,
): Promise<{ sections: string[]; failures: Array<{ section: AggregateSection; error: string }> }> {
  const sections: string[] = []
  const failures: Array<{ section: AggregateSection; error: string }> = []
  const present: AggregateSection[] = []
  if (data.accounts !== undefined) present.push('accounts')
  if (data.workspaces !== undefined) present.push('workspaces')
  if (data.billing !== undefined) present.push('billing')
  if ((data.services?.length ?? 0) > 0) present.push('services')
  if (data.telemetry !== undefined) present.push('telemetry')

  for (const section of present) {
    try {
      const result = await storePayloadSection(section, data, exec)
      if (result.records > 0) sections.push(section)
      if (result.rowErrors.length > 0) {
        failures.push({
          section,
          error: `${result.rowErrors.length} row(s) could not be persisted: ${result.rowErrors[0]}`,
        })
      }
    } catch (err) {
      failures.push({ section, error: sanitizeSourceError(err) })
    }
  }
  return { sections, failures }
}

/**
 * Read the latest synchronized aggregates from `rayern_sync_state`.
 *
 * Returns whichever sections have been persisted, with a shared
 * `syncedAt` timestamp taken from the most recent write.
 */
export async function readSyncedAggregates(): Promise<{
  accounts: SyncPayloadData['accounts']
  workspaces: SyncPayloadData['workspaces']
  billing: SyncPayloadData['billing']
  services: SyncPayloadData['services']
  telemetry: SyncPayloadData['telemetry']
  syncedAt: string | null
}> {
  const rows = await query<{ key: string; payload: unknown; updated_at: Date }>(
    `SELECT key, payload, updated_at
     FROM rayern_sync_state
     WHERE key IN ('accounts', 'workspaces', 'billing', 'services', 'telemetry')`,
  )

  let accounts: SyncPayloadData['accounts'] = undefined as unknown as SyncPayloadData['accounts']
  let workspaces: SyncPayloadData['workspaces'] = undefined as unknown as SyncPayloadData['workspaces']
  let billing: SyncPayloadData['billing'] = undefined as unknown as SyncPayloadData['billing']
  let services: SyncPayloadData['services'] = undefined as unknown as SyncPayloadData['services']
  let telemetry: SyncPayloadData['telemetry'] = undefined as unknown as SyncPayloadData['telemetry']
  let latest: Date | null = null

  for (const row of rows) {
    if (latest === null || row.updated_at > latest) {
      latest = row.updated_at
    }
    switch (row.key) {
      case 'accounts':
        accounts = row.payload as SyncPayloadData['accounts']
        break
      case 'workspaces':
        workspaces = row.payload as SyncPayloadData['workspaces']
        break
      case 'billing':
        billing = row.payload as SyncPayloadData['billing']
        break
      case 'services':
        services = row.payload as SyncPayloadData['services']
        break
      case 'telemetry':
        telemetry = row.payload as SyncPayloadData['telemetry']
        break
    }
  }

  return {
    accounts,
    workspaces,
    billing,
    services,
    telemetry,
    syncedAt: latest ? latest.toISOString() : null,
  }
}

/* ---------------- Instrumentation & monitoring blocks -------------------- */

/**
 * Rayern's instrumentation/monitoring blocks arrive in the SAME `{ success,
 * data }` envelope as the core aggregates. Per the contract each block is
 * ADDITIVE and computed behind its own guard, so a block may be `null` when
 * that one aggregation failed upstream.
 *
 * Four rules are enforced here:
 *
 *  1. Each block is accepted or rejected on its own. A structurally
 *     unexpected block is dropped with a log line — it can never fail the sync
 *     or invalidate accounts/workspaces/billing.
 *  2. `null` (upstream aggregation failed), "absent" (upstream did not send
 *     it) and a stored value are three distinct states. None of them is ever
 *     written as `{}`, which would later read back as "0 errors", "no traffic"
 *     or "0% conversion".
 *  3. Only this allow-list is persisted — the same strip-unknown privacy
 *     contract the core payload uses.
 *  4. Blocks are stored under their own keys, so a later sync that omits one
 *     keeps the last known-good value (exactly how `billing` already behaves) 
 *     instead of silently blanking it.
 */
export const INSTRUMENTATION_KEYS = [
  'funnel',
  'clientErrors',
  'endpointHealth',
  'dependencyConfig',
  'syntheticMonitoring',
  'productAdoption',
  'moduleAdoption',
  'onboarding',
  'marketingConsent',
  'engagement',
] as const

export type InstrumentationKey = (typeof INSTRUMENTATION_KEYS)[number]
/** A block Rayern sent: an object, or `null` for the explicit upstream guard. */
export type InstrumentationBlock = Record<string, unknown> | null
export type InstrumentationBlocks = Partial<Record<InstrumentationKey, InstrumentationBlock>>

const INSTRUMENTATION_ROW_PREFIX = 'instrumentation:'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Splits instrumentation blocks out of an unwrapped Rayern payload.
 * Never throws; unknown shapes land in `rejected` for operational logging.
 */
export function extractInstrumentation(raw: unknown): {
  blocks: InstrumentationBlocks
  present: InstrumentationKey[]
  rejected: InstrumentationKey[]
} {
  const blocks: InstrumentationBlocks = {}
  const present: InstrumentationKey[] = []
  const rejected: InstrumentationKey[] = []
  if (!isPlainObject(raw)) return { blocks, present, rejected }

  for (const key of INSTRUMENTATION_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue
    const value = raw[key]
    if (value === null) {
      // Explicit upstream "this aggregation failed" sentinel.
      blocks[key] = null
      present.push(key)
      continue
    }
    if (isPlainObject(value)) {
      blocks[key] = value
      present.push(key)
      continue
    }
    rejected.push(key)
  }
  return { blocks, present, rejected }
}

/** Persists instrumentation blocks under their own `rayern_sync_state` keys. */
export async function storeInstrumentation(
  blocks: InstrumentationBlocks,
  exec: SqlExecutor = db,
): Promise<InstrumentationKey[]> {
  const stored: InstrumentationKey[] = []
  for (const key of INSTRUMENTATION_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(blocks, key)) continue
    await exec.query(
      `INSERT INTO rayern_sync_state (key, payload, updated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE SET payload = EXCLUDED.payload, updated_at = now()`,
      [`${INSTRUMENTATION_ROW_PREFIX}${key}`, JSON.stringify(blocks[key] ?? null)],
    )
    stored.push(key)
  }
  return stored
}

/**
 * Reads the latest persisted instrumentation blocks.
 *
 * `blocks` only contains keys that were actually stored: a block that has
 * never been synchronized is ABSENT (undefined), an explicitly-null upstream
 * guard is `null`, and `syncedAt` reports when the newest of them was written
 * so the UI can show data freshness rather than implying live data.
 */
export async function readInstrumentationBlocks(): Promise<{
  blocks: InstrumentationBlocks
  syncedAt: string | null
}> {
  const rows = await query<{ key: string; payload: unknown; updated_at: Date }>(
    `SELECT key, payload, updated_at
     FROM rayern_sync_state
     WHERE key LIKE '${INSTRUMENTATION_ROW_PREFIX}%'`,
  )

  const blocks: InstrumentationBlocks = {}
  let latest: Date | null = null
  for (const row of rows) {
    if (latest === null || row.updated_at > latest) latest = row.updated_at
    const key = row.key.slice(INSTRUMENTATION_ROW_PREFIX.length) as InstrumentationKey
    if (!(INSTRUMENTATION_KEYS as readonly string[]).includes(key)) continue
    // JSONB `null` arrives as JS null; objects arrive as objects. Anything
    // else would be a corruption, so treat it as "not stored".
    blocks[key] = row.payload === null ? null : isPlainObject(row.payload) ? row.payload : undefined
    if (blocks[key] === undefined) delete blocks[key]
  }
  return { blocks, syncedAt: latest ? latest.toISOString() : null }
}

/* ---------------------- Cached Rayern logs (local read) -------------------- */

/**
 * Key for locally cached Rayern server log entries in `rayern_sync_state`.
 * Ordinary dashboard refresh reads this cache and never contacts Rayern; the
 * cache is populated only by scheduled/background refresh or snapshot ingestion.
 */
export const RAYERN_LOGS_CACHE_KEY = 'cache:rayern-logs'

export interface CachedRayernLogs {
  entries: unknown[]
  updatedAt: string | null
  fetchedAt: string | null
  source?: string | null
}

function asLogEntries(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (!isPlainObject(value)) return []
  if (Array.isArray(value.logs)) return value.logs
  if (Array.isArray(value.entries)) return value.entries
  return []
}

export async function readCachedRayernLogs(): Promise<CachedRayernLogs> {
  try {
    const rows = await query<{ payload: unknown; updated_at: Date }>(
      `SELECT payload, updated_at FROM rayern_sync_state WHERE key = $1`,
      [RAYERN_LOGS_CACHE_KEY],
    )
    const row = rows[0]
    if (!row) return { entries: [], updatedAt: null, fetchedAt: null }
    const payload = isPlainObject(row.payload) ? row.payload : null
    const entries = payload ? asLogEntries(payload.entries ?? payload.logs ?? payload) : asLogEntries(row.payload)
    const fetchedAt = payload && typeof payload.fetchedAt === 'string' ? payload.fetchedAt : row.updated_at.toISOString()
    const source = payload && typeof payload.source === 'string' ? payload.source : null
    return { entries, updatedAt: row.updated_at.toISOString(), fetchedAt, source }
  } catch {
    return { entries: [], updatedAt: null, fetchedAt: null }
  }
}

export async function writeCachedRayernLogs(
  entries: unknown[],
  meta?: { fetchedAt?: string | null; source?: string | null },
): Promise<void> {
  const payload = {
    entries: Array.isArray(entries) ? entries.slice(0, 500) : [],
    fetchedAt: meta?.fetchedAt ?? new Date().toISOString(),
    source: meta?.source ?? 'scheduled',
  }
  await query(
    `INSERT INTO rayern_sync_state (key, payload, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET payload = EXCLUDED.payload, updated_at = now()`,
    [RAYERN_LOGS_CACHE_KEY, JSON.stringify(payload)],
  )
}


// Re-export query because this module already owns the persistence helpers.
import { query, db, withTransaction, type SqlExecutor } from './db'
import { config, rayernSyncEnabled } from './config'

/* ------------------- Restored payload/sync observability ------------------ */

/**
 * Describes the SHAPE of a Rayern payload for operational logging: which
 * top-level keys/flags are present. Never logs values, tokens, or any
 * customer/personal data.
 */
export function describeSyncShape(raw: unknown): string {
  if (typeof raw !== 'object' || raw === null) return `root:${typeof raw}`
  const obj = raw as Record<string, unknown>
  const flags: string[] = []
  if (typeof obj.success === 'boolean') flags.push(`success=${obj.success}`)
  const container = unwrapRayernEnvelope(raw)
  const inner = container.ok && typeof container.value === 'object' && container.value !== null ? (container.value as Record<string, unknown>) : {}
  if ('data' in obj) flags.push('hasData=true')
  if (inner.accounts !== undefined) flags.push('accounts=true')
  if (inner.workspaces !== undefined) flags.push('workspaces=true')
  if (Array.isArray(inner.services)) flags.push(`services=${inner.services.length}`)
  const instrumented = extractInstrumentation(inner)
  if (instrumented.present.length > 0) flags.push(`instrumentation=${instrumented.present.length}`)
  if (instrumented.rejected.length > 0) flags.push(`instrumentationRejected=${instrumented.rejected.length}`)
  const analytics = extractAnalytics(inner)
  if (analytics.present.length > 0) flags.push(`analytics=${analytics.present.length}`)
  if (analytics.rejected.length > 0) flags.push(`analyticsRejected=${analytics.rejected.length}`)
  if (Object.keys(inner).length === 0) flags.push('container=empty')
  return flags.join(' ') || 'unrecognized'
}

/**
 * Human-readable interval for the startup log, derived from the ACTUAL
 * configured value so the log can never disagree with the schedule:
 *   1_800_000 → "30m" · 600_000 → "10m" · 4_000 → "4s"
 */
export function formatIntervalMs(ms: number): string {
  const minutes = ms / 60_000
  if (Number.isInteger(minutes) && minutes >= 1) return `${minutes}m`
  const seconds = Math.round(ms / 1000)
  return seconds >= 60 ? `${Math.round(minutes)}m` : `${seconds}s`
}

/* ------------------------------ Sync state I/O ----------------------------- */

interface SyncStatusRow {
  /** Pull-transport columns (legacy/fallback worker). Never the push state. */
  last_attempt_at: Date | null
  last_success_at: Date | null
  pull_last_success_at: Date | null
  last_success_transport: 'pull' | 'push' | null
  last_failure_at: Date | null
  last_error: string | null
  consecutive_failures: number
  enabled: boolean
  last_duration_ms: number | null
  last_http_status: number | null
  /** Push-transport receipt bookkeeping, independent of the pull columns. */
  push_last_attempt_at: Date | null
  push_last_success_at: Date | null
  push_last_failure_at: Date | null
  push_last_error: string | null
  push_consecutive_failures: number
}

async function readSyncStatus(): Promise<SyncStatusRow | null> {
  const rows = await query<SyncStatusRow>(
    `SELECT last_attempt_at, last_success_at, pull_last_success_at, last_success_transport, last_failure_at, last_error, consecutive_failures, enabled,
            last_duration_ms, last_http_status,
            push_last_attempt_at, push_last_success_at, push_last_failure_at, push_last_error, push_consecutive_failures
     FROM sync_status WHERE id = 1`,
  )
  return rows[0] ?? null
}

/** Last observed Rayern HTTP status for the most recent attempt (fallback for
 * reads before the first persisted flush). Only set when an actual HTTP
 * response was received — null means transport failure/timeout. */
let lastHttpStatus: number | null = null
let running = false
let rateLimitedUntil = 0

/* ------------------------- Sync status bookkeeping ------------------------ */

async function markAttempt(): Promise<void> {
  await query(
    `UPDATE sync_status
     SET last_attempt_at = now(), updated_at = now()
     WHERE id = 1`,
  )
}

async function markSuccess(sections: string[], durationMs: number, httpStatus: number | null): Promise<void> {
  await query(
    `UPDATE sync_status
     SET last_success_at = now(), last_success_transport = 'pull', pull_last_success_at = now(),
         last_failure_at = NULL, last_error = NULL,
         consecutive_failures = 0, updated_at = now(),
         last_duration_ms = $1, last_http_status = COALESCE($2, last_http_status)
     WHERE id = 1`,
    [Math.round(durationMs), httpStatus],
  )
  await recordAudit('rayern-sync', 'system', 'sync.completed', 'rayern', { sections: sections.join(', ') })
}

/**
 * Canonical successful PUSH transport bookkeeping. Rayern pushes snapshots and
 * the synchronized audience to the dashboard; a successful push moves the same
 * "last successful sync" timestamp as a successful pull, so the status card
 * never reports a stale pull-only timestamp while pushes are arriving. The
 * pull worker's own failure state is deliberately left untouched: delivering
 * data does not prove the outbound pull is healthy.
 */
export async function markPushSyncSuccess(exec: SqlExecutor = db): Promise<void> {
  await exec.query(
    `UPDATE sync_status
     SET last_success_at = now(),
         last_success_transport = 'push',
         push_last_attempt_at = COALESCE(push_last_attempt_at, now()),
         push_last_success_at = now(),
         push_consecutive_failures = 0,
         push_last_error = NULL,
         updated_at = now()
     WHERE id = 1`,
  )
}

/**
 * Records that a push delivery was attempted (a snapshot authenticated and
 * reached the ingestion route). This is receipt evidence only: it does not
 * claim Rayern generated or delivered the snapshot on its own schedule.
 */
export async function markPushAttempt(): Promise<void> {
  await query(
    `UPDATE sync_status
     SET push_last_attempt_at = now(), updated_at = now()
     WHERE id = 1`,
  )
}

/**
 * Records a failed push receipt (validation, persistence or transport-level
 * rejection). Only the push counters move — the retired pull attempt/failure
 * history is left untouched and is never repurposed as push evidence.
 */
export async function markPushFailure(error: string): Promise<void> {
  await query(
    `UPDATE sync_status
     SET push_last_attempt_at = COALESCE(push_last_attempt_at, now()),
         push_last_failure_at = now(),
         push_last_error = $1,
         push_consecutive_failures = push_consecutive_failures + 1,
         updated_at = now()
     WHERE id = 1`,
    [error.slice(0, 500)],
  )
}

async function markFailure(error: string, durationMs: number | null, httpStatus: number | null): Promise<void> {
  await query(
    `UPDATE sync_status
     SET last_failure_at = now(), last_error = $1,
         consecutive_failures = consecutive_failures + 1, updated_at = now(),
         last_duration_ms = COALESCE($2, last_duration_ms),
         last_http_status = COALESCE($3, last_http_status)
     WHERE id = 1`,
    [error.slice(0, 500), durationMs === null ? null : Math.round(durationMs), httpStatus],
  )
}

/**
 * Records a synchronization failure as an operational error row so it shows up
 * in the Errors/System views. Deduplicated per message (count increments).
 */
async function recordSyncError(message: string, statusCode: number): Promise<void> {
  const endpoint = config.rayern.syncEndpoint.replace(/^https?:\/\/[^/]+/, '') || '/'
  const updated = await query<{ id: string }>(
    `UPDATE errors SET count = count + 1, last_seen_at = now()
     WHERE service = 'Rayern Sync' AND message = $1
     RETURNING id`,
    [message],
  )
  if (updated.length === 0) {
    await query(
      `INSERT INTO errors (severity, service, endpoint, method, status_code, message, trace_id, count)
       VALUES ($1, 'Rayern Sync', $2, 'GET', $3, $4, NULL, 1)`,
      [statusCode >= 500 ? 'high' : 'medium', endpoint, statusCode, message],
    )
  }
}

/* ------------------------------ The worker -------------------------------- */

export interface SyncResult {
  ok: boolean
  skipped?: 'disabled' | 'already-running' | 'rate-limited'
  error?: string
  sections?: string[]
}

export function isSyncRunning(): boolean {
  return running
}

/** Earliest wall-clock time the next pull may run after Rayern sent HTTP 429
 * with a Retry-After header. In-memory only (reset on restart), capped at 1h. */

/** Parses Retry-After: delta-seconds or an HTTP date. Null when absent/invalid. */
function parseRetryAfter(header: string | null): number | null {
  if (!header) return null
  const secs = Number(header)
  if (Number.isFinite(secs) && secs >= 0) return Math.floor(secs)
  const dateMs = Date.parse(header)
  if (!Number.isNaN(dateMs)) return Math.max(0, Math.ceil((dateMs - Date.now()) / 1000))
  return null
}

/** Error carrying the HTTP status so failure recording can classify it. */
function httpError(status: number, detail = ''): Error & { status: number } {
  return Object.assign(new Error(`Rayern API responded with HTTP ${status}${detail}`), { status })
}

/** Host of the configured sync endpoint — safe to export in telemetry. */
function syncEndpointHost(): string {
  try {
    return new URL(config.rayern.syncEndpoint).host
  } catch {
    return 'rayern'
  }
}

/** Pathname only (never a query string) of the configured sync endpoint. */
function syncEndpointPath(): string {
  try {
    return new URL(config.rayern.syncEndpoint).pathname
  } catch {
    return '/internal/dashboard-metrics'
  }
}

/**
 * Records one failed outbound attempt against the configured sync endpoint.
 *
 * Best-effort by design: the recorder swallows storage errors, so diagnostics
 * can never change sync behaviour (no extra throw, no extra retry, no altered
 * last-known-good data). The monitoring token and request headers are never
 * passed in — only the endpoint path/host, HTTP metadata and a bounded,
 * sanitized body excerpt.
 */
async function recordOutboundFailure(input: {
  outcome: SyncDiagnosticOutcome
  status: number | null
  durationMs: number
  errorCode: string
  message: string
  responseBody?: string | null
  responseBodyLimit?: number
  responseHeaders?: Headers | null
  requestId?: string | null
  startedAt?: number | null
  finalUrl?: string | null
}): Promise<void> {
  await recordSyncDiagnostic({
    source: 'sync',
    endpoint: syncEndpointPath(),
    host: syncEndpointHost(),
    method: 'GET',
    outcome: input.outcome,
    status: input.status,
    durationMs: input.durationMs,
    errorCode: input.errorCode,
    message: input.message,
    responseBody: input.responseBody ?? null,
    responseBodyLimit: input.responseBodyLimit,
    responseHeaders: input.responseHeaders ?? null,
    requestId: input.requestId ?? null,
    startedAt: input.startedAt ?? null,
    finalUrl: input.finalUrl ?? null,
  })
}

/** One pull cycle. Safe to call concurrently — overlap is prevented. */
export async function syncOnce(trigger: 'scheduled' | 'manual' | 'boot'): Promise<SyncResult> {
  if (!rayernSyncEnabled()) return { ok: false, skipped: 'disabled' }
  if (running) return { ok: false, skipped: 'already-running' }
  // Rayern told us to back off (HTTP 429 + Retry-After): skip scheduled pulls
  // until the window passes. Nothing is attempted, recorded, or stored here —
  // the previously synced aggregates stay untouched.
  if (Date.now() < rateLimitedUntil) {
    const waitSec = Math.ceil((rateLimitedUntil - Date.now()) / 1000)
    console.log(
      `[dashboard-sync] skipping pull: Rayern rate-limit window still active (${waitSec}s left) — synced aggregates kept`,
    )
    return { ok: false, skipped: 'rate-limited' }
  }

  running = true
  // Observability: duration + HTTP status of THIS attempt (null until a
  // response is received). Used for sync metrics in the System view.
  let attemptDurationMs: number | null = null
  let attemptHttpStatus: number | null = null
  try {
    await markAttempt()
    const pullStartedAt = Date.now()

    // Timeout guard: never let a hanging Rayern hang the worker.
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), config.rayern.timeoutMs)
    const fetchStartedAt = Date.now()
    let res: Response
    try {
      // External HTTP CLIENT span, parented to the rayern.sync span. Only the
      // endpoint host + pathname are recorded — never the monitoring token,
      // headers, query strings, or the response body.
      res = await withSpan(
        {
          name: 'rayern.fetch',
          kind: SpanKind.CLIENT,
          service: 'rayern-sync',
          operation: 'rayern.fetch',
          attributes: {
            'server.address': syncEndpointHost(),
            'url.path': syncEndpointPath(),
            'http.request.method': 'GET',
          },
          statusFrom: (value) => (value as Response).status,
          okFrom: (value) => (value as Response).ok,
        },
        async () =>
          fetch(config.rayern.syncEndpoint, {
            method: 'GET',
            headers: {
              Accept: 'application/json',
              // The monitoring token lives only on this server and is never sent
              // anywhere else — most importantly never to the browser.
              ...(config.rayern.monitoringToken
                ? { Authorization: `Bearer ${config.rayern.monitoringToken}` }
                : {}),
            },
            signal: controller.signal,
          }),
      )
    } catch (fetchErr) {
      // Network failure or timeout: the request never produced a response. The
      // original error is rethrown unchanged so failure handling below (and the
      // worker's backoff) behave exactly as before.
      const info = classifyFetchError(fetchErr, config.rayern.timeoutMs)
      logOutboundRayern({ operation: 'pull-sync', destination: config.rayern.syncEndpoint, method: 'GET', status: null, outcome: info.outcome === 'timeout' ? 'timeout' : 'network_error', error: info.message })
      await recordOutboundFailure({
        outcome: info.outcome,
        status: null,
        durationMs: Date.now() - fetchStartedAt,
        errorCode: info.code,
        message: info.message,
        startedAt: fetchStartedAt,
        finalUrl: null,
      })
      throw fetchErr
    } finally {
      clearTimeout(timer)
    }
    attemptDurationMs = Date.now() - pullStartedAt
    attemptHttpStatus = res.status
    lastHttpStatus = res.status

    if (!res.ok) {
      logOutboundRayern({ operation: 'pull-sync', destination: config.rayern.syncEndpoint, method: 'GET', status: res.status, outcome: 'http_error', error: `HTTP ${res.status}` })
      // Capture what Rayern actually said before the body is discarded: the
      // status, a bounded sanitized excerpt, and the headers that explain the
      // failure (Retry-After, Server, X-*) plus the correlation id.
      const bodyLimit = res.status === 429 ? 50_000 : undefined
      const bodyExcerpt = await readBodyExcerpt(res, bodyLimit)
      const upstreamRequestId = res.headers.get('x-request-id')
      await recordOutboundFailure({
        outcome: 'http_error',
        status: res.status,
        durationMs: attemptDurationMs ?? Date.now() - pullStartedAt,
        errorCode: res.status === 429 ? 'RAYERN_RATE_LIMITED' : `UPSTREAM_${res.status}`,
        message: `Rayern responded with HTTP ${res.status} ${res.statusText || ''}`.trim(),
        responseBody: bodyExcerpt,
        responseBodyLimit: bodyLimit,
        responseHeaders: res.headers,
        requestId: upstreamRequestId,
        startedAt: fetchStartedAt,
        finalUrl: res.url,
      })

      if (res.status === 429) {
        const retryAfterSec = parseRetryAfter(res.headers.get('retry-after'))
        if (retryAfterSec !== null) {
          rateLimitedUntil = Math.max(rateLimitedUntil, Date.now() + Math.min(retryAfterSec, 3_600_000) * 1000)
        }
        console.log(
          `[dashboard-sync] Rayern rate limited (HTTP 429)${retryAfterSec !== null ? `; Retry-After=${retryAfterSec}s` : ''} — failure recorded, previously synced aggregates kept`,
        )
        throw httpError(429, ` (rate limited)${retryAfterSec !== null ? `; retry after ${retryAfterSec}s` : ''}`)
      }
      throw httpError(res.status)
    }

    logOutboundRayern({ operation: 'pull-sync', destination: config.rayern.syncEndpoint, method: 'GET', status: res.status, outcome: 'success' })
    let raw: unknown
    try {
      raw = await res.json()
    } catch {
      // A 2xx with an unreadable body is a failed measurement, not an empty one.
      await recordOutboundFailure({
        outcome: 'invalid_response',
        status: res.status,
        durationMs: attemptDurationMs ?? Date.now() - pullStartedAt,
        errorCode: 'UPSTREAM_INVALID_JSON',
        message: 'Rayern returned a body that could not be parsed as JSON.',
        responseHeaders: res.headers,
        requestId: res.headers.get('x-request-id'),
        startedAt: fetchStartedAt,
        finalUrl: res.url,
      })
      throw new Error('Rayern sync response was not valid JSON; nothing was stored')
    }

    // Structural diagnostics before validation: shape flags only, never values.
    console.log(`[dashboard-sync] Rayern metrics shape: ${describeSyncShape(raw)}`)

    // Rayern wraps payloads in { success, data } — unwrap before validating.
    // A declared failure (success=false) aborts the cycle without storing.
    const unwrapped = unwrapRayernEnvelope(raw)
    if (!unwrapped.ok) {
      await recordOutboundFailure({
        outcome: 'invalid_response',
        status: res.status,
        durationMs: attemptDurationMs ?? Date.now() - pullStartedAt,
        errorCode: 'UPSTREAM_REPORTED_FAILURE',
        message: unwrapped.error,
        responseHeaders: res.headers,
        requestId: res.headers.get('x-request-id'),
        startedAt: fetchStartedAt,
        finalUrl: res.url,
      })
      throw new Error(unwrapped.error)
    }

    const parsed = SyncPayload.safeParse(unwrapped.value)
    if (!parsed.success) {
      // Invalid/unrecognized payload: reject entirely rather than storing a
      // partial trust-boundary violation. Only schema paths of the failing
      // fields are logged (our own field names — never payload values).
      const paths = parsed.error.issues
        .slice(0, 12)
        .map((i) => i.path.join('.') || 'root')
      console.log(
        `[dashboard-sync] validation failed: issues=${parsed.error.issues.length} paths=${paths.join(',')} shape=${describeSyncShape(raw)}`,
      )
      await recordOutboundFailure({
        outcome: 'invalid_response',
        status: res.status,
        durationMs: attemptDurationMs ?? Date.now() - pullStartedAt,
        errorCode: 'UPSTREAM_SCHEMA_REJECTED',
        // Our own field paths only — never payload values.
        message: `Payload failed validation (${parsed.error.issues.length} issue(s); paths: ${paths.join(',') || 'root'})`,
        responseHeaders: res.headers,
        requestId: res.headers.get('x-request-id'),
        startedAt: fetchStartedAt,
        finalUrl: res.url,
      })
      throw new Error(
        `Rayern sync payload failed validation (${parsed.error.issues.length} issue(s), paths: ${paths.join(',')}); nothing was stored`,
      )
    }

    // An empty/sectionless container parses fine (all sections optional) but
    // must NOT be persisted or marked as a healthy sync. Record it as a
    // failure and keep existing data.
    const hasSections =
      parsed.data.accounts !== undefined ||
      parsed.data.workspaces !== undefined ||
      parsed.data.billing !== undefined ||
      (parsed.data.services?.length ?? 0) > 0
    if (!hasSections) {
      throw new Error('Rayern sync payload contained no aggregate sections; nothing was stored')
    }

    // Safe diagnostics: aggregate counts only — never the monitoring token,
    // never any customer/personal data.
    console.log(
      `[dashboard-sync] Rayern metrics received: totalAccounts=${parsed.data.accounts ? parsed.data.accounts.totalAccounts : 'n/a'} billing=${parsed.data.billing ? 'yes' : 'no'}`,
    )

    // Each aggregate section is persisted independently: one section's write
    // failure can never roll back the others or turn a successful pull into a
    // recorded failure. The failed section keeps its last-known-good value.
    const stored = await storePayload(parsed.data)
    const sections = stored.sections
    for (const failure of stored.failures) {
      console.warn(`[dashboard-sync] section ${failure.section} was not persisted: ${failure.error}`)
    }

    // Instrumentation blocks are additive and best-effort: they are validated
    // and persisted separately so a malformed block can never fail a sync that
    // already carried valid core aggregates (and vice versa).
    const { blocks: instrumentation, present, rejected } = extractInstrumentation(unwrapped.value)
    if (rejected.length > 0) {
      // Field names only — never payload values.
      console.log(`[dashboard-sync] instrumentation block(s) dropped (unexpected shape): ${rejected.join(',')}`)
    }
    let instrumentationSections: string[] = []
    if (present.length > 0) {
      try {
        instrumentationSections = await storeInstrumentation(instrumentation)
      } catch (storeErr) {
        // Core aggregates are already durable; a storage hiccup here must not
        // turn a successful pull into a recorded failure. Next sync retries.
        console.error('[dashboard-sync] failed to persist instrumentation blocks:', storeErr)
      }
    }
    sections.push(...instrumentationSections)

    // Extended analytics blocks are additive like instrumentation: each block
    // is validated on its own and stored under its own key, so an invalid or
    // absent block can neither fail the core sync nor erase the last valid one.
    const analytics = extractAnalytics(unwrapped.value)
    if (analytics.rejected.length > 0) {
      // Field paths only — never payload values.
      console.log(
        `[dashboard-sync] analytics block(s) dropped (invalid shape): ${analytics.rejected.map((r) => `${r.key}(${r.reason})`).join(', ')}`,
      )
    }
    if (analytics.present.length > 0) {
      try {
        sections.push(...(await storeAnalytics(analytics)))
      } catch (storeErr) {
        console.error('[dashboard-sync] failed to persist analytics blocks:', storeErr)
      }
    }

    console.log(
      `[dashboard-sync] Rayern metrics persisted: totalAccounts=${parsed.data.accounts ? parsed.data.accounts.totalAccounts : 'n/a'} sections=${sections.join(',') || 'none'}`,
    )
    await markSuccess(sections, attemptDurationMs ?? Date.now() - pullStartedAt, attemptHttpStatus)
    return { ok: true, sections }
  } catch (err) {
    const message =
      err instanceof Error
        ? err.name === 'AbortError'
          ? `Rayern sync timed out after ${config.rayern.timeoutMs}ms`
          : err.message
        : 'Unknown synchronization error'
    try {
      await markFailure(message, attemptDurationMs, attemptHttpStatus)
      const status =
        typeof err === 'object' && err !== null && 'status' in err ? Number((err as { status?: number }).status) : 0
      await recordSyncError(message, Number.isFinite(status) ? status : 0)
      await recordAudit('rayern-sync', 'system', 'sync.failed', 'rayern', { error: message.slice(0, 200) })
    } catch (recordErr) {
      // Recording must never crash the worker.
      console.error('[dashboard-sync] failed to record sync failure:', recordErr)
    }
    console.error(`[dashboard-sync] ${trigger} sync failed: ${message}`)
    return { ok: false, error: message }
  } finally {
    running = false
  }
}

/** Starts the background pull loop. No-op when sync is not configured. */
export function startSyncWorker(): void {
  if (!rayernSyncEnabled()) {
    console.log(
      '[dashboard-sync] RAYERN_SYNC_ENDPOINT not configured — synchronization disabled (aggregate data will be empty until configured)',
    )
    return
  }
  console.log(
    `[dashboard-sync] pull-sync enabled → GET ${config.rayern.syncEndpoint} every ${formatIntervalMs(config.rayern.intervalMs)}`,
  )
  // First run shortly after boot so the dashboard has data quickly, then on
  // the configured interval. syncOnce guards overlap, so a slow boot run and a
  // scheduled tick can never double-run.
  // Each pull attempt runs inside an INTERNAL OpenTelemetry span so the
  // outbound fetch below is a proper child span. Skipped pulls (rate-limit,
  // overlap) are recorded as non-error outcomes; a failed pull marks the span
  // as an error — the failure-recording behavior of syncOnce is unchanged.
  const tracedSync = (trigger: 'boot' | 'scheduled'): Promise<SyncResult> =>
    withSpan(
      {
        name: 'rayern.sync',
        kind: SpanKind.INTERNAL,
        service: 'rayern-sync',
        operation: 'rayern.sync',
        attributes: { 'rayern.trigger': trigger },
        statusFrom: () => 0,
        okFrom: (value) => {
          const result = value as SyncResult
          return result.ok || result.skipped !== undefined
        },
      },
      () => syncOnce(trigger),
    )
  setTimeout(() => void tracedSync('boot'), 5_000).unref()
  setInterval(() => void tracedSync('scheduled'), config.rayern.intervalMs).unref()
}

let triggerRunning = false
let triggerRateLimitedUntil = 0

function syncEndpointHostForTrigger(): string {
  try { return new URL(config.rayern.wakeupEndpoint).host } catch { return 'rayern' }
}
function syncEndpointPathForTrigger(): string {
  try { return new URL(config.rayern.wakeupEndpoint).pathname } catch { return '/internal/dashboard-wakeup' }
}

export async function triggerRayernWake(trigger: 'boot' | 'scheduled' | 'manual'): Promise<SyncResult> {
  if (!config.rayern.wakeupEndpoint) return { ok: false, skipped: 'disabled' }
  if (triggerRunning) return { ok: false, skipped: 'already-running' }
  if (Date.now() < triggerRateLimitedUntil) {
    const waitSec = Math.ceil((triggerRateLimitedUntil - Date.now()) / 1000)
    console.log(`[dashboard-sync] skipping wake trigger: rate-limit window still active (${waitSec}s left)`)
    return { ok: false, skipped: 'rate-limited' }
  }

  triggerRunning = true
  const startedAt = Date.now()
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), config.rayern.triggerTimeoutMs)
    let res: Response
    try {
      logOutboundRayern({ operation: 'wake-trigger', destination: config.rayern.wakeupEndpoint, method: 'POST', status: null, outcome: 'attempt' })
      res = await fetch(config.rayern.wakeupEndpoint, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          ...(config.rayern.monitoringToken ? { Authorization: `Bearer ${config.rayern.monitoringToken}` } : {}),
        },
        signal: controller.signal,
      })
    } catch (fetchErr) {
      clearTimeout(timer)
      const info = classifyFetchError(fetchErr, config.rayern.triggerTimeoutMs)
      logOutboundRayern({ operation: 'wake-trigger', destination: config.rayern.wakeupEndpoint, method: 'POST', status: null, outcome: info.outcome === 'timeout' ? 'timeout' : 'network_error', error: info.message })
      await recordSyncDiagnostic({
        source: 'trigger',
        endpoint: syncEndpointPathForTrigger(),
        host: syncEndpointHostForTrigger(),
        method: 'POST',
        outcome: info.outcome,
        status: null,
        durationMs: Date.now() - startedAt,
        errorCode: info.code,
        message: info.message,
        startedAt,
        finalUrl: null,
      })
      throw fetchErr
    } finally {
      clearTimeout(timer)
    }

    const durationMs = Date.now() - startedAt
    if (!res.ok) {
      logOutboundRayern({ operation: 'wake-trigger', destination: config.rayern.wakeupEndpoint, method: 'POST', status: res.status, outcome: 'http_error', error: `HTTP ${res.status}` })
      const retryAfterSec = parseRetryAfter(res.headers.get('retry-after'))
      if (res.status === 429 && retryAfterSec !== null) {
        triggerRateLimitedUntil = Math.max(triggerRateLimitedUntil, Date.now() + Math.min(retryAfterSec, 3_600_000) * 1000)
      }
      await recordSyncDiagnostic({
        source: 'trigger',
        endpoint: syncEndpointPathForTrigger(),
        host: syncEndpointHostForTrigger(),
        method: 'POST',
        outcome: 'http_error',
        status: res.status,
        durationMs,
        errorCode: res.status === 429 ? 'RAYERN_RATE_LIMITED' : `UPSTREAM_${res.status}`,
        message: `Rayern wake trigger responded with HTTP ${res.status} ${res.statusText || ''}`.trim(),
        responseHeaders: res.headers,
        requestId: res.headers.get('x-request-id'),
        startedAt,
        finalUrl: res.url,
      })
      if (res.status === 429) throw httpError(429, ' (rate limited)')
      throw httpError(res.status)
    }

    logOutboundRayern({ operation: 'wake-trigger', destination: config.rayern.wakeupEndpoint, method: 'POST', status: res.status, outcome: 'success' })
    console.log(`[dashboard-sync] wake trigger sent (${trigger}) — Rayern will push its snapshot`)
    return { ok: true }
  } catch (err) {
    const message = err instanceof Error ? (err.name === 'AbortError' ? `Rayern wake trigger timed out after ${config.rayern.triggerTimeoutMs}ms` : err.message) : 'Unknown trigger error'
    console.error(`[dashboard-sync] ${trigger} wake trigger failed: ${message}`)
    return { ok: false, error: message }
  } finally {
    triggerRunning = false
  }
}

export function startWakeupWorker(): void {
  if (!config.rayern.wakeupEndpoint) {
    console.log('[dashboard-sync] RAYERN_WAKEUP_ENDPOINT not configured — wake/push disabled')
    return
  }
  // The independent scheduler service owns the periodic wake schedule. The
  // in-process loop stays available only as a documented recovery path, and is
  // off by default so two schedules can never fire at Rayern simultaneously.
  if (!config.rayern.wakeupSchedulerEnabled) {
    console.log(
      '[dashboard-sync] periodic wake loop disabled — the independent scheduler owns the schedule (set RAYERN_DASHBOARD_WAKE_SCHEDULER=1 only as a recovery path)',
    )
    return
  }
  console.log(`[dashboard-sync] wake/push enabled → POST ${config.rayern.wakeupEndpoint} every ${formatIntervalMs(config.rayern.wakeupIntervalMs)}`)
  setTimeout(() => void triggerRayernWake('boot'), 10_000).unref()
  setInterval(() => void triggerRayernWake('scheduled'), config.rayern.wakeupIntervalMs).unref()
}

/**
 * One transport's own execution history. `retired` marks a transport that is
 * no longer configured: its history is preserved and displayed as historical
 * evidence, but it can never become the current health signal.
 */
export interface TransportHistory {
  configured: boolean
  retired: boolean
  lastAttemptAt: string | null
  lastSuccessAt: string | null
  lastFailureAt: string | null
  lastError: string | null
  consecutiveFailures: number
  lastHttpStatus: number | null
  lastDurationMs: number | null
}

export type SyncCurrentTransport = 'push' | 'pull' | 'none'

/**
 * Transport-aware sync health.
 *
 * Only the CURRENT transport's evidence can make the integration healthy or
 * failing. Retired pull history is not ignored — it is preserved and returned
 * separately as `pullHistory` — but it never contributes a failure count or
 * "last attempt" to a push deployment.
 */
export function computeSyncHealth(input: {
  enabled: boolean
  currentTransport: SyncCurrentTransport
  lastSuccessAt: string | null
  consecutiveFailures: number
  stale: boolean
}): 'healthy' | 'degraded' | 'failing' | 'unknown' {
  if (!input.enabled) return 'unknown'
  if (input.consecutiveFailures >= 3) return 'failing'
  if (input.stale && input.lastSuccessAt !== null) return 'failing'
  if (input.consecutiveFailures >= 1) return 'degraded'
  if (input.lastSuccessAt === null) return 'degraded'
  if (input.currentTransport === 'none') return 'unknown'
  return 'healthy'
}

/**
 * Shape returned by the /system overview for the sync-status card.
 *
 * Top-level attempt/failure fields describe the CURRENT transport only. The
 * per-transport blocks are always present so the UI can label retired pull
 * evidence as historical instead of implying it is happening now.
 */
export async function getSyncStatus(): Promise<{
  enabled: boolean
  lastAttemptAt: string | null
  lastSuccessAt: string | null
  lastSuccessTransport: 'pull' | 'push' | null
  lastFailureAt: string | null
  lastError: string | null
  consecutiveFailures: number
  stale: boolean
  running: boolean
  lastDurationMs: number | null
  lastHttpStatus: number | null
  dataUpdatedAt: string | null
  intervalMs: number
  rateLimitedUntil: string | null
  /** Which transports are actually configured: pull / push / both / none. */
  transport: 'push' | 'pull' | 'both' | 'none'
  /** The transport whose evidence the top-level fields describe. */
  currentTransport: SyncCurrentTransport
  pullEnabled: boolean
  pushEnabled: boolean
  wakeEnabled: boolean
  /** Window after which the newest successful snapshot counts as stale. */
  freshnessWindowMs: number
  /** Cadence the deployment is expected to deliver data on. */
  expectedIntervalMs: number
  pullHistory: TransportHistory
  pushHistory: TransportHistory
}> {
  let row: SyncStatusRow | null = null
  try {
    row = await readSyncStatus()
  } catch {
    row = null
  }
  // Last timestamp at which valid aggregate data was actually WRITTEN — a
  // failed sync (401/429/timeout/validation) never advances it, so "data age"
  // honestly reflects the last known good state.
  let dataUpdatedAt: string | null = null
  try {
    const rows = await query<{ updated_at: Date }>(
      `SELECT max(updated_at) AS updated_at FROM rayern_sync_state`,
    )
    const at = rows[0]?.updated_at
    if (at instanceof Date && !Number.isNaN(at.getTime())) dataUpdatedAt = at.toISOString()
  } catch {
    dataUpdatedAt = null
  }
  const pushEnabled = Boolean(process.env.RAYERN_SNAPSHOT_TOKEN?.trim())
  const pullEnabled = rayernSyncEnabled()
  const wakeEnabled = Boolean(config.rayern.wakeupEndpoint)
  const enabled = pullEnabled || pushEnabled || wakeEnabled

  // The transport that actually receives snapshots now. Push receipts win
  // whenever push is configured; a pull-only deployment reports pull.
  const currentTransport: SyncCurrentTransport = pushEnabled ? 'push' : pullEnabled ? 'pull' : 'none'

  const isoOrNull = (value: Date | null | undefined): string | null =>
    value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : null

  const pushLastSuccessAt = isoOrNull(
    row?.push_last_success_at ?? (row?.last_success_transport === 'push' ? row?.last_success_at ?? null : null),
  )
  const pullLastSuccessAt = isoOrNull(
    row?.pull_last_success_at ?? (row?.last_success_transport === 'pull' ? row?.last_success_at ?? null : null),
  )

  const pullHistory: TransportHistory = {
    configured: pullEnabled,
    retired: !pullEnabled,
    lastAttemptAt: isoOrNull(row?.last_attempt_at),
    lastSuccessAt: pullLastSuccessAt,
    lastFailureAt: isoOrNull(row?.last_failure_at),
    lastError: row?.last_error ?? null,
    consecutiveFailures: row?.consecutive_failures ?? 0,
    lastHttpStatus: row?.last_http_status ?? null,
    lastDurationMs: row?.last_duration_ms ?? null,
  }

  const pushHistory: TransportHistory = {
    configured: pushEnabled || wakeEnabled,
    retired: !(pushEnabled || wakeEnabled),
    lastAttemptAt: isoOrNull(row?.push_last_attempt_at),
    lastSuccessAt: pushLastSuccessAt,
    lastFailureAt: isoOrNull(row?.push_last_failure_at),
    lastError: row?.push_last_error ?? null,
    consecutiveFailures: row?.push_consecutive_failures ?? 0,
    // Push delivery has no outbound HTTP attempt of its own.
    lastHttpStatus: null,
    lastDurationMs: null,
  }

  // The newest successful receipt from EITHER transport is the honest data
  // timestamp; it says nothing about which transport is healthy today.
  const successCandidates = [pullLastSuccessAt, pushLastSuccessAt].filter((v): v is string => v !== null)
  const lastSuccessAt =
    successCandidates.length === 0
      ? null
      : successCandidates.sort((a, b) => Date.parse(b) - Date.parse(a))[0]

  // A pull deployment is expected every RAYERN_SYNC_INTERVAL_MS; a push/wake
  // deployment is expected every RAYERN_SNAPSHOT_INTERVAL_MS (2h by default).
  const expectedIntervalMs = pullEnabled && !pushEnabled ? config.rayern.intervalMs : config.rayern.snapshotIntervalMs
  const freshnessWindowMs =
    pullEnabled && !pushEnabled ? config.rayern.intervalMs * 2.5 : config.rayern.snapshotStaleMs
  const stale =
    enabled &&
    (lastSuccessAt === null || Date.now() - new Date(lastSuccessAt).getTime() > freshnessWindowMs)
  const transport: 'push' | 'pull' | 'both' | 'none' =
    pullEnabled && (pushEnabled || wakeEnabled)
      ? 'both'
      : pullEnabled
        ? 'pull'
        : pushEnabled || wakeEnabled
          ? 'push'
          : 'none'

  const current: TransportHistory =
    currentTransport === 'push' ? pushHistory : currentTransport === 'pull' ? pullHistory : pushHistory

  return {
    enabled,
    transport,
    currentTransport,
    pullEnabled,
    pushEnabled,
    wakeEnabled,
    freshnessWindowMs,
    expectedIntervalMs,
    // Everything below is scoped to the CURRENT transport. A retired pull
    // attempt/failure can therefore never appear as the current push attempt
    // or as a push failure count.
    lastAttemptAt: current.lastAttemptAt,
    lastSuccessAt,
    lastSuccessTransport: row?.last_success_transport ?? null,
    lastFailureAt: current.lastFailureAt,
    lastError: currentTransport === 'none' ? null : current.lastError,
    consecutiveFailures: currentTransport === 'none' ? 0 : current.consecutiveFailures,
    stale,
    running,
    lastDurationMs: current.lastDurationMs,
    lastHttpStatus: current.lastHttpStatus ?? (currentTransport === 'pull' ? lastHttpStatus : null),
    dataUpdatedAt,
    intervalMs: expectedIntervalMs,
    rateLimitedUntil: rateLimitedUntil > Date.now() ? new Date(rateLimitedUntil).toISOString() : null,
    pullHistory,
    pushHistory,
  }
}
