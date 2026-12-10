import { z } from 'zod'
import { config } from './config'
import { query, db, withTransaction, type SqlExecutor } from './db'
import {
  SyncPayload,
  storePayloadSection,
  storeInstrumentation,
  extractInstrumentation,
  unwrapRayernEnvelope,
  writeCachedRayernLogs,
  markPushSyncSuccess,
  markPushAttempt,
  markPushFailure,
  type SyncPayloadData,
  type InstrumentationBlocks,
  type InstrumentationKey,
} from './rayernSync'
import { extractAnalytics, storeAnalytics, type AnalyticsExtraction } from './analytics'
import {
  isSnapshotSource,
  persistSources,
  readSourceStatuses,
  recordSourceAttempt,
  recordSourceFailure,
  recordSourceSuccess,
  SNAPSHOT_SOURCES,
  type SnapshotSource,
  type SourceOutcome,
  type SourceStatusView,
  type SourceWrite,
} from './rayernSources'
import { sanitizeSourceError } from './syncDiagnostics'
import {
  parseWaitlistSegment,
  storeWaitlistSegment,
  type WaitlistSegment,
} from './waitlistAudience'

export interface IngestionStatus {
  enabled: boolean
  lastSnapshotId: string | null
  lastReceivedAt: string | null
  lastSuccessAt: string | null
  lastFailureAt: string | null
  lastError: string | null
  consecutiveFailures: number
}

export interface IngestionResult {
  ok: boolean
  idempotent?: boolean
  snapshotId?: string
  sections?: string[]
  error?: string
  status?: number
  /**
   * Non-blocking validation diagnostics (e.g. a configured currency
   * expectation that does not match the payload). Never silently dropped.
   */
  warnings?: string[]
  /** Per-source persistence outcomes for this delivery. */
  sources?: SourceOutcome[]
}

const SnapshotPayload = SyncPayload.extend({
  snapshotId: z.string().min(1).max(128),
  generatedAt: z.string().datetime().optional(),
  version: z.string().max(64).optional(),
})

export type SnapshotPayloadData = z.infer<typeof SnapshotPayload>

/** Per-source persistence outcome persisted with the snapshot record. */
export type SnapshotSourceMap = Partial<
  Record<SnapshotSource, { ok: boolean; records: number; error: string | null }>
>

async function readIngestionStatusRow(): Promise<{
  last_snapshot_id: string | null
  last_received_at: Date | null
  last_success_at: Date | null
  last_failure_at: Date | null
  last_error: string | null
  consecutive_failures: number
  enabled: boolean
} | null> {
  try {
    const rows = await query<{
      last_snapshot_id: string | null
      last_received_at: Date | null
      last_success_at: Date | null
      last_failure_at: Date | null
      last_error: string | null
      consecutive_failures: number
      enabled: boolean
    }>(`SELECT last_snapshot_id, last_received_at, last_success_at, last_failure_at, last_error, consecutive_failures, enabled FROM rayern_ingestion_status WHERE id = 1`)
    return rows[0] ?? null
  } catch {
    return null
  }
}

async function markIngestionSuccess(snapshotId: string, exec: SqlExecutor = db): Promise<void> {
  await exec.query(
    `INSERT INTO rayern_ingestion_status (id, last_snapshot_id, last_received_at, last_success_at, last_failure_at, last_error, consecutive_failures, enabled, updated_at)
     VALUES (1, $1, now(), now(), NULL, NULL, 0, true, now())
     ON CONFLICT (id) DO UPDATE SET
       last_snapshot_id = EXCLUDED.last_snapshot_id,
       last_received_at = now(),
       last_success_at = now(),
       last_failure_at = NULL,
       last_error = NULL,
       consecutive_failures = 0,
       enabled = true,
       updated_at = now()`,
    [snapshotId],
  )
  // Push delivery moves the canonical "last successful sync" metadata too.
  await markPushSyncSuccess(exec)
}

async function markIngestionFailure(error: string, snapshotId: string | null = null): Promise<void> {
  await query(
    `INSERT INTO rayern_ingestion_status (id, last_snapshot_id, last_received_at, last_success_at, last_failure_at, last_error, consecutive_failures, enabled, updated_at)
     VALUES (1, $2, now(), NULL, now(), $1, 1, true, now())
     ON CONFLICT (id) DO UPDATE SET
       last_snapshot_id = COALESCE($2, rayern_ingestion_status.last_snapshot_id),
       last_received_at = now(),
       last_failure_at = now(),
       last_error = $1,
       consecutive_failures = rayern_ingestion_status.consecutive_failures + 1,
       updated_at = now()`,
    [error.slice(0, 500), snapshotId],
  )
}

async function readSnapshotRecord(snapshotId: string): Promise<{
  status: 'success' | 'failed' | 'partial'
  sources: SnapshotSourceMap | null
} | null> {
  try {
    const rows = await query<{ status: 'success' | 'failed' | 'partial'; sources: unknown }>(
      `SELECT status, sources FROM rayern_snapshots WHERE snapshot_id = $1`,
      [snapshotId],
    )
    const row = rows[0]
    if (!row) return null
    return {
      status: row.status,
      sources: typeof row.sources === 'object' && row.sources !== null ? (row.sources as SnapshotSourceMap) : null,
    }
  } catch {
    return null
  }
}

async function recordSnapshot(
  snapshotId: string,
  payload: unknown,
  status: 'success' | 'failed' | 'partial',
  error: string | undefined,
  generatedAt: string | undefined,
  sources: SnapshotSourceMap | null,
  exec: SqlExecutor = db,
): Promise<void> {
  await exec.query(
    `INSERT INTO rayern_snapshots (snapshot_id, received_at, payload, status, error, generated_at, sources)
     VALUES ($1, now(), $2, $3, $4, $5, $6)
     ON CONFLICT (snapshot_id) DO UPDATE SET
       received_at = now(),
       payload = EXCLUDED.payload,
       status = EXCLUDED.status,
       error = EXCLUDED.error,
       generated_at = EXCLUDED.generated_at,
       sources = EXCLUDED.sources`,
    [
      snapshotId,
      JSON.stringify(payload),
      status,
      error ?? null,
      generatedAt ?? null,
      sources === null ? null : JSON.stringify(sources),
    ],
  )
}

function toSourceMap(outcomes: SourceOutcome[]): SnapshotSourceMap {
  const map: SnapshotSourceMap = {}
  for (const outcome of outcomes) {
    map[outcome.source] = { ok: outcome.ok, records: outcome.records, error: outcome.error }
  }
  return map
}

/**
 * Builds one independent writer per data source present in this snapshot.
 *
 * Sections are only planned when they are actually present, so an omitted
 * block keeps its previous value and is never reported as "failed".
 */
export function buildSourceWriters(
  data: SyncPayloadData,
  blocks: InstrumentationBlocks,
  present: InstrumentationKey[],
  analytics: Pick<AnalyticsExtraction, 'blocks' | 'meta' | 'metaPresent' | 'present'>,
  waitlist: WaitlistSegment,
  snapshotMeta: { snapshotId: string | null; generatedAt: string | null } = { snapshotId: null, generatedAt: null },
): SourceWrite[] {
  const writers: SourceWrite[] = []

  const aggregate = (section: 'accounts' | 'workspaces' | 'billing' | 'services'): SourceWrite => ({
    source: section,
    write: (tx) => storePayloadSection(section, data, tx, { inTransaction: true }),
  })

  if (data.accounts !== undefined) writers.push(aggregate('accounts'))
  if (data.workspaces !== undefined) writers.push(aggregate('workspaces'))
  if (data.billing !== undefined) writers.push(aggregate('billing'))
  if ((data.services?.length ?? 0) > 0) writers.push(aggregate('services'))

  if (present.length > 0) {
    writers.push({
      source: 'instrumentation',
      write: async (tx) => {
        const stored = await storeInstrumentation(blocks, tx)
        return { records: stored.length, rowErrors: [], sections: stored }
      },
    })
  }

  if (analytics.present.length > 0) {
    writers.push({
      source: 'analytics',
      write: async (tx) => {
        const stored = await storeAnalytics(analytics, tx)
        return { records: stored.length, rowErrors: [], sections: stored }
      },
    })
  }

  // Waitlist rows are valid individually; invalid rows were dropped and
  // counted during parsing, so this source never fails because of one bad row.
  // Only present segments are planned — an omitted one keeps its last copy.
  if (waitlist.present) {
    writers.push({
      source: 'waitlist',
      write: async (tx) => {
        const stored = await storeWaitlistSegment(
          waitlist,
          snapshotMeta.snapshotId,
          snapshotMeta.generatedAt,
          tx,
        )
        return { records: stored.records, rowErrors: [] }
      },
    })
  }

  return writers
}

/**
 * Ingest one Rayern snapshot. Returns a result the route can render.
 * Never throws: storage problems are recorded as failures.
 *
 * Stages, kept distinct:
 *   1. generation  — Rayern's own `generatedAt`; reported, never verified here
 *   2. delivery    — inferred from the receipt; not independently verified
 *   3. receipt     — authenticated delivery reached this route
 *   4. validation  — payload passed the schema
 *   5. persistence — each data source wrote independently
 */
export async function ingestRayernSnapshot(raw: unknown): Promise<IngestionResult> {
  // Attempt evidence for the push transport only. This never touches the
  // retired pull worker's attempt/failure bookkeeping.
  try {
    await markPushAttempt()
  } catch {
    // Best-effort: status bookkeeping must not reject a snapshot.
  }

  const unwrapped = unwrapRayernEnvelope(raw)
  if (!unwrapped.ok) {
    const msg = unwrapped.error
    try {
      await markIngestionFailure(msg)
      await markPushFailure(msg)
    } catch {
      // ignore
    }
    return { ok: false, status: 400, error: msg }
  }

  const parsed = SnapshotPayload.safeParse(unwrapped.value)
  if (!parsed.success) {
    const paths = parsed.error.issues.slice(0, 12).map((i) => i.path.join('.') || 'root')
    const msg = `Snapshot failed validation (${parsed.error.issues.length} issue(s); paths: ${paths.join(',') || 'root'})`
    try {
      await markIngestionFailure(msg)
      await markPushFailure(msg)
    } catch {
      // ignore
    }
    return { ok: false, status: 400, error: msg }
  }

  const data = parsed.data
  const snapshotId = data.snapshotId

  // Idempotency: only a snapshot whose every source persisted is a completed
  // delivery. A partial/failed snapshot can be re-delivered, and the retry
  // re-applies ONLY the sources that have not succeeded for it yet.
  const existing = await readSnapshotRecord(snapshotId)
  if (existing?.status === 'success') {
    return { ok: true, idempotent: true, snapshotId, sections: [] }
  }

  // Out-of-order protection: a snapshot generated before the newest successful
  // one cannot overwrite newer sync metadata. It is accepted as a benign
  // duplicate and ignored.
  if (data.generatedAt) {
    try {
      const latest = await query<{ generated_at: string | null }>(
        `SELECT generated_at FROM rayern_snapshots
         WHERE status = 'success' AND generated_at IS NOT NULL
         ORDER BY generated_at DESC LIMIT 1`,
      )
      const newest = latest[0]?.generated_at ?? null
      if (newest !== null && data.generatedAt < newest) {
        return { ok: true, idempotent: true, snapshotId, sections: [] }
      }
    } catch {
      // fall through
    }
  }

  // Non-blocking currency diagnostic: the dashboard never converts amounts and
  // accepts whatever ISO code Rayern reports, but a configured expectation that
  // does not match is surfaced instead of being silently ignored.
  const warnings: string[] = []
  if (data.billing && config.billing.expectedCurrency && data.billing.currency !== config.billing.expectedCurrency) {
    warnings.push(
      `Currency mismatch: Rayern reported ${data.billing.currency} but the dashboard expects ${config.billing.expectedCurrency} (RAYERN_BILLING_CURRENCY). Values were stored unchanged and NOT converted.`,
    )
    console.warn(`[rayern-ingestion] ${warnings[warnings.length - 1]}`)
  }

  try {
    const { blocks, present, rejected } = extractInstrumentation(unwrapped.value)
    if (rejected.length > 0) {
      console.log(`[rayern-ingestion] instrumentation block(s) dropped: ${rejected.join(',')}`)
    }

    // Extended analytics blocks: validated individually. A block that fails
    // validation is reported and skipped; it never fails the snapshot and never
    // blanks the previously stored value for that block.
    const analytics = extractAnalytics(unwrapped.value)
    if (analytics.rejected.length > 0) {
      console.log(
        `[rayern-ingestion] analytics block(s) dropped (invalid shape): ${analytics.rejected.map((r) => `${r.key}(${r.reason})`).join(', ')}`,
      )
    }

    // The waitlist segment lives at the snapshot root and is read from the raw
    // receipt (the aggregate schema strips unknown keys by design).
    const waitlist = parseWaitlistSegment(unwrapped.value)
    if (waitlist.present) {
      console.log(
        `[rayern-ingestion] waitlist segment: ${waitlist.summary.subscribed} subscribed, ` +
          `${waitlist.summary.unsubscribed} not subscribed, ${waitlist.dropped} row(s) dropped`,
      )
    }

    const allWriters = buildSourceWriters(data, blocks, present, analytics, waitlist, {
      snapshotId,
      generatedAt: data.generatedAt ?? null,
    })
    const alreadyPersisted = new Set(
      Object.entries(existing?.sources ?? {})
        .filter(([, value]) => value?.ok === true)
        .map(([source]) => source),
    )
    const writers = allWriters.filter((writer) => !alreadyPersisted.has(writer.source))

    if (allWriters.length === 0) {
      const msg = 'Snapshot contained no recognized data sources; nothing was stored'
      await recordSnapshot(snapshotId, unwrapped.value, 'failed', msg, data.generatedAt, null)
      await markIngestionFailure(msg, snapshotId)
      await markPushFailure(msg)
      return { ok: false, status: 400, snapshotId, error: msg }
    }

    // Each source is persisted in its own transaction, sequentially. A failure
    // in one never rolls back another and never aborts the remaining sources.
    const outcomes = await persistSources(writers, snapshotId, withTransaction)

    const failed = outcomes.filter((o) => !o.ok)
    const wroteAnything = outcomes.some((o) => o.records > 0)
    const status: 'success' | 'partial' | 'failed' =
      failed.length === 0 ? 'success' : wroteAnything ? 'partial' : 'failed'
    const summary =
      failed.length === 0
        ? undefined
        : `Snapshot ${snapshotId} was received and validated, but ${failed.length} of ${outcomes.length} data source(s) failed to persist: ` +
          failed.map((f) => `${f.source} (${f.error ?? 'unknown error'})`).join('; ')

    // Delivery bookkeeping is separate from source persistence: if it fails,
    // the accurate per-source outcomes already recorded must not be replaced by
    // a blanket "snapshot failed".
    try {
      await recordSnapshot(snapshotId, unwrapped.value, status, summary, data.generatedAt, {
        ...(existing?.sources ?? {}),
        ...toSourceMap(outcomes),
      })

      if (status === 'success') {
        await markIngestionSuccess(snapshotId)
      } else {
        // Successful sources are already durable; this records the delivery as
        // incomplete so the canonical success timestamp is not advanced.
        await markIngestionFailure(summary ?? 'Snapshot persistence incomplete', snapshotId)
        await markPushFailure(summary ?? 'Snapshot persistence incomplete')
      }
    } catch (bookkeepingErr) {
      console.error(`[rayern-ingestion] snapshot ${snapshotId} bookkeeping failed:`, bookkeepingErr)
    }

    // Optional logs cache in snapshot payload (push-based). Ordinary dashboard
    // refresh reads cached logs from the local DB and never contacts Rayern.
    // Deliberately outside every source transaction: a log-cache problem must
    // not roll back an otherwise complete snapshot.
    try {
      const rawValue = unwrapped.value as Record<string, unknown>
      const logsValue = rawValue.logs ?? rawValue.serverLogs ?? rawValue.logEntries
      const entries = Array.isArray(logsValue)
        ? logsValue
        : logsValue && typeof logsValue === 'object' && !Array.isArray(logsValue)
          ? Array.isArray((logsValue as { entries?: unknown }).entries)
            ? ((logsValue as { entries: unknown[] }).entries)
            : Array.isArray((logsValue as { logs?: unknown }).logs)
              ? ((logsValue as { logs: unknown[] }).logs)
              : null
          : null
      if (entries) {
        await writeCachedRayernLogs(entries, { fetchedAt: new Date().toISOString(), source: 'snapshot' })
      }
    } catch (logErr) {
      console.error('[rayern-ingestion] failed to cache logs from snapshot:', logErr)
    }

    // Sections that persisted at least one record — including a source that
    // wrote some rows and isolated a failed one. "Persisted" is not the same
    // as "fully updated", which the per-source outcomes carry.
    const sections = outcomes.filter((o) => o.records > 0).flatMap((o) => o.sections)
    console.log(
      `[rayern-ingestion] snapshot ${snapshotId} ${status}: sources=${sections.join(',') || 'none'}${failed.length > 0 ? ` failed=${failed.map((f) => f.source).join(',')}` : ''}`,
    )

    if (failed.length > 0) {
      return {
        ok: false,
        status: 500,
        snapshotId,
        sections,
        sources: outcomes,
        error: summary,
        ...(warnings.length > 0 ? { warnings } : {}),
      }
    }

    return { ok: true, snapshotId, sections, sources: outcomes, ...(warnings.length > 0 ? { warnings } : {}) }
  } catch (err) {
    const msg = sanitizeSourceError(err)
    console.error(`[rayern-ingestion] snapshot ${snapshotId} failed: ${msg}`)
    try {
      await recordSnapshot(snapshotId, unwrapped.value, 'failed', msg, data.generatedAt, null)
      await markIngestionFailure(msg, snapshotId)
      await markPushFailure(msg)
    } catch {
      // ignore
    }
    return { ok: false, status: 500, error: msg, snapshotId }
  }
}

export async function getIngestionStatus(): Promise<IngestionStatus> {
  const row = await readIngestionStatusRow()
  const enabled = Boolean(process.env.RAYERN_SNAPSHOT_TOKEN?.trim())
  if (!row) {
    return {
      enabled,
      lastSnapshotId: null,
      lastReceivedAt: null,
      lastSuccessAt: null,
      lastFailureAt: null,
      lastError: null,
      consecutiveFailures: 0,
    }
  }
  return {
    enabled,
    lastSnapshotId: row.last_snapshot_id,
    lastReceivedAt: row.last_received_at ? row.last_received_at.toISOString() : null,
    lastSuccessAt: row.last_success_at ? row.last_success_at.toISOString() : null,
    lastFailureAt: row.last_failure_at ? row.last_failure_at.toISOString() : null,
    lastError: row.last_error,
    consecutiveFailures: row.consecutive_failures ?? 0,
  }
}

/** Latest snapshot receipt record (generation/receipt evidence, not health). */
export interface SnapshotReceipt {
  snapshotId: string | null
  status: 'success' | 'partial' | 'failed' | null
  generatedAt: string | null
  receivedAt: string | null
  error: string | null
  sources: SnapshotSourceMap | null
}

export async function getSnapshotReceipt(): Promise<SnapshotReceipt> {
  try {
    const rows = await query<{
      snapshot_id: string
      status: 'success' | 'partial' | 'failed'
      generated_at: string | null
      received_at: Date
      error: string | null
      sources: unknown
    }>(
      `SELECT snapshot_id, status, generated_at, received_at, error, sources
       FROM rayern_snapshots ORDER BY received_at DESC LIMIT 1`,
    )
    const row = rows[0]
    if (!row) return { snapshotId: null, status: null, generatedAt: null, receivedAt: null, error: null, sources: null }
    return {
      snapshotId: row.snapshot_id,
      status: row.status,
      generatedAt: row.generated_at,
      receivedAt: row.received_at instanceof Date ? row.received_at.toISOString() : null,
      error: row.error,
      sources: typeof row.sources === 'object' && row.sources !== null ? (row.sources as SnapshotSourceMap) : null,
    }
  } catch {
    return { snapshotId: null, status: null, generatedAt: null, receivedAt: null, error: null, sources: null }
  }
}

export interface SourceBoard {
  sources: SourceStatusView[]
  receipt: SnapshotReceipt
  meta: {
    freshnessWindowMs: number
    transport: 'push' | 'pull' | 'none'
    note: string
  }
}

/** Per-source status board served to the System page. */
export async function getSourceBoard(): Promise<SourceBoard> {
  const freshnessWindowMs = config.rayern.snapshotStaleMs
  const [sources, receipt] = await Promise.all([readSourceStatuses(freshnessWindowMs), getSnapshotReceipt()])
  const transport: 'push' | 'pull' | 'none' = process.env.RAYERN_SNAPSHOT_TOKEN?.trim()
    ? 'push'
    : config.rayern.syncEndpoint
      ? 'pull'
      : 'none'
  return {
    sources,
    receipt,
    meta: {
      freshnessWindowMs,
      transport,
      note:
        'Receipt and persistence are measured on this dashboard. Rayern-side snapshot generation and delivery are not independently verified; a stale source keeps its last-known-good values.',
    },
  }
}

/**
 * Re-applies ONE data source from the stored latest snapshot.
 *
 * Independent retry: no other source is refreshed, no other source's status or
 * data is touched, and the canonical "last successful sync" timestamp is not
 * advanced (re-persisting old data is not a fresh delivery).
 */
/**
 * Updates the stored snapshot's per-source outcome after an independent retry.
 * The snapshot only becomes `success` once every recorded source is ok.
 */
async function refreshSnapshotOutcome(
  snapshotId: string,
  source: SnapshotSource,
  outcome: { ok: boolean; records: number; error: string | null },
): Promise<void> {
  try {
    const rows = await query<{ sources: unknown; status: string; error: string | null }>(
      `SELECT sources, status, error FROM rayern_snapshots WHERE snapshot_id = $1`,
      [snapshotId],
    )
    const row = rows[0]
    if (!row) return
    const existing = typeof row.sources === 'object' && row.sources !== null ? (row.sources as SnapshotSourceMap) : {}
    const merged: SnapshotSourceMap = { ...existing, [source]: outcome }
    const keys = Object.keys(merged)
    const allOk = keys.length > 0 && keys.every((key) => merged[key as SnapshotSource]?.ok === true)
    await query(
      `UPDATE rayern_snapshots SET sources = $2, status = $3, error = $4 WHERE snapshot_id = $1`,
      [snapshotId, JSON.stringify(merged), allOk ? 'success' : row.status, allOk ? null : row.error],
    )
  } catch {
    // The source status has already been recorded; snapshot bookkeeping is
    // best-effort and must not fail the retry.
  }
}

export async function retrySnapshotSource(source: string): Promise<{
  ok: boolean
  records: number
  error: string | null
}> {
  if (!isSnapshotSource(source)) {
    return { ok: false, records: 0, error: `Unknown data source "${source}".` }
  }

  const rows = await query<{ snapshot_id: string; payload: unknown }>(
    `SELECT snapshot_id, payload FROM rayern_snapshots
     WHERE payload IS NOT NULL
     ORDER BY received_at DESC LIMIT 1`,
  )
  const row = rows[0]
  if (!row) return { ok: false, records: 0, error: 'No snapshot has been received yet, so there is nothing to retry.' }

  const parsed = SnapshotPayload.safeParse(row.payload)
  if (!parsed.success) {
    return { ok: false, records: 0, error: 'The stored snapshot payload is no longer valid; wait for the next delivery.' }
  }

  const { blocks, present } = extractInstrumentation(row.payload)
  const analytics = extractAnalytics(row.payload)
  const waitlist = parseWaitlistSegment(row.payload)
  const writer = buildSourceWriters(parsed.data, blocks, present, analytics, waitlist, {
    snapshotId: row.snapshot_id,
    generatedAt: parsed.data.generatedAt ?? null,
  }).find((w) => w.source === source)
  if (!writer) {
    return {
      ok: false,
      records: 0,
      error: `"${source}" was not present in the latest snapshot, so there is nothing to re-apply.`,
    }
  }

  await recordSourceAttempt(writer.source)
  try {
    const result = await withTransaction((tx) => writer.write(tx))
    if (result.rowErrors.length > 0) {
      const error = `${result.rowErrors.length} record(s) kept their last-known-good values: ${result.rowErrors[0]}`
      await recordSourceFailure(writer.source, error, row.snapshot_id, result.records)
      return { ok: false, records: result.records, error }
    }
    await recordSourceSuccess(writer.source, result.records, row.snapshot_id)
    await refreshSnapshotOutcome(row.snapshot_id, writer.source, {
      ok: true,
      records: result.records,
      error: null,
    })
    return { ok: true, records: result.records, error: null }
  } catch (err) {
    const error = sanitizeSourceError(err)
    await recordSourceFailure(writer.source, error, row.snapshot_id, 0)
    return { ok: false, records: 0, error }
  }
}

/** All snapshot sources, for API validation/allow-lists. */
export { SNAPSHOT_SOURCES }
