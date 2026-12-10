/**
 * Independent refresh state for the snapshot data sources.
 *
 * A snapshot carries several independent sections (accounts, workspaces,
 * billing, services, instrumentation blocks, extended analytics). They used to
 * share one transaction, so a single bad row — for example a NOT NULL violation
 * on an optional `uptime_pct_30d` measurement — rolled back every other
 * successfully validated section and the whole delivery was reported as one
 * failure.
 *
 * Each source now owns:
 *   - its own transaction (nothing is ever committed or rolled back together),
 *   - its own attempt / success / failure timestamps,
 *   - its own sanitized failure reason and consecutive-failure counter,
 *   - its own last-known-good value (a failed write never clears it).
 *
 * Status is computed from evidence, never assumed:
 *   updated         last write succeeded inside the freshness window
 *   failed          the most recent outcome was a failure
 *   stale           the last success is older than the freshness window
 *   never_received  no attempt has ever been recorded for this source
 */
import { query, type SqlExecutor } from './db'
import { sanitizeSourceError } from './syncDiagnostics'

export const SNAPSHOT_SOURCES = [
  'accounts',
  'workspaces',
  'billing',
  'services',
  'instrumentation',
  'analytics',
  'waitlist',
] as const

export type SnapshotSource = (typeof SNAPSHOT_SOURCES)[number]

export function isSnapshotSource(value: string): value is SnapshotSource {
  return (SNAPSHOT_SOURCES as readonly string[]).includes(value)
}

/** Runtime status of one source, derived from timestamps + last outcome. */
export type SourceRuntimeStatus = 'updated' | 'failed' | 'stale' | 'never_received'

export interface SourceStatusView {
  source: SnapshotSource
  status: SourceRuntimeStatus
  lastAttemptAt: string | null
  lastSuccessAt: string | null
  lastFailureAt: string | null
  lastError: string | null
  consecutiveFailures: number
  recordsWritten: number
  lastSnapshotId: string | null
}

export interface SourceWriteResult {
  records: number
  /** Per-record failures isolated behind savepoints (records kept old values). */
  rowErrors: string[]
  /**
   * The persisted section/block names for this source. Defaults to the source
   * name; instrumentation/analytics report the individual blocks they wrote so
   * the delivery response keeps its established shape.
   */
  sections?: string[]
}

export interface SourceWrite {
  source: SnapshotSource
  write: (exec: SqlExecutor) => Promise<SourceWriteResult>
}

export interface SourceOutcome {
  source: SnapshotSource
  ok: boolean
  records: number
  error: string | null
  /** Section/block names actually written by this source. */
  sections: string[]
}

interface SourceStatusRow {
  source: string
  last_attempt_at: Date | null
  last_success_at: Date | null
  last_failure_at: Date | null
  last_error: string | null
  consecutive_failures: number
  records_written: number
  last_snapshot_id: string | null
}

function iso(value: Date | null | undefined): string | null {
  return value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : null
}

/** Records that this source is being refreshed now (attempt lifecycle). */
export async function recordSourceAttempt(source: SnapshotSource): Promise<void> {
  await query(
    `INSERT INTO rayern_source_status (source, last_attempt_at, updated_at)
     VALUES ($1, now(), now())
     ON CONFLICT (source) DO UPDATE SET last_attempt_at = now(), updated_at = now()`,
    [source],
  )
}

/** Records a fully successful write. Clears the failure reason/counter. */
export async function recordSourceSuccess(
  source: SnapshotSource,
  records: number,
  snapshotId: string | null,
): Promise<void> {
  await query(
    `INSERT INTO rayern_source_status
       (source, last_attempt_at, last_success_at, last_failure_at, last_error,
        consecutive_failures, records_written, last_snapshot_id, updated_at)
     VALUES ($1, now(), now(), NULL, NULL, 0, $2, $3, now())
     ON CONFLICT (source) DO UPDATE SET
       last_success_at = now(),
       last_failure_at = NULL,
       last_error = NULL,
       consecutive_failures = 0,
       records_written = EXCLUDED.records_written,
       last_snapshot_id = EXCLUDED.last_snapshot_id,
       updated_at = now()`,
    [source, records, snapshotId],
  )
}

/**
 * Records a failed write. The last-success timestamp and the previously
 * persisted values are deliberately left untouched: the source keeps serving
 * its last-known-good data while it is reported as failing.
 */
export async function recordSourceFailure(
  source: SnapshotSource,
  error: string,
  snapshotId: string | null,
  recordsWritten = 0,
): Promise<void> {
  const reason = sanitizeSourceError(error)
  await query(
    `INSERT INTO rayern_source_status
       (source, last_attempt_at, last_success_at, last_failure_at, last_error,
        consecutive_failures, records_written, last_snapshot_id, updated_at)
     VALUES ($1, now(), NULL, now(), $2, 1, $3, $4, now())
     ON CONFLICT (source) DO UPDATE SET
       last_failure_at = now(),
       last_error = $2,
       consecutive_failures = rayern_source_status.consecutive_failures + 1,
       records_written = $3,
       last_snapshot_id = COALESCE(EXCLUDED.last_snapshot_id, rayern_source_status.last_snapshot_id),
       updated_at = now()`,
    [source, reason, recordsWritten, snapshotId],
  )
}

/**
 * Persists every planned source sequentially, each in its OWN transaction.
 *
 * A failure (or an isolated per-row failure) in one source never rolls back
 * another source, never aborts the loop, and never clears the failed source's
 * existing data.
 */
export async function persistSources(
  writers: SourceWrite[],
  snapshotId: string | null,
  run: <T>(fn: (tx: SqlExecutor) => Promise<T>) => Promise<T>,
): Promise<SourceOutcome[]> {
  const outcomes: SourceOutcome[] = []

  for (const writer of writers) {
    // Status bookkeeping is best-effort: a problem recording the attempt must
    // never stop this source — or the ones after it — from being attempted.
    try {
      await recordSourceAttempt(writer.source)
    } catch (err) {
      console.error(`[rayern-sources] failed to record attempt for ${writer.source}:`, err)
    }
    try {
      const result = await run((tx) => writer.write(tx))
      const sections = result.sections ?? [writer.source]
      if (result.rowErrors.length > 0) {
        // The transaction committed the rows that succeeded; the failed rows
        // kept their previous values. That is a real, visible partial failure.
        const error = `${result.rowErrors.length} record(s) kept their last-known-good values: ${result.rowErrors[0]}`
        try {
          await recordSourceFailure(writer.source, error, snapshotId, result.records)
        } catch (statusErr) {
          console.error(`[rayern-sources] failed to record failure for ${writer.source}:`, statusErr)
        }
        outcomes.push({ source: writer.source, ok: false, records: result.records, error, sections })
      } else {
        try {
          await recordSourceSuccess(writer.source, result.records, snapshotId)
        } catch (statusErr) {
          console.error(`[rayern-sources] failed to record success for ${writer.source}:`, statusErr)
        }
        outcomes.push({ source: writer.source, ok: true, records: result.records, error: null, sections })
      }
    } catch (err) {
      const error = sanitizeSourceError(err)
      try {
        await recordSourceFailure(writer.source, error, snapshotId, 0)
      } catch (statusErr) {
        console.error(`[rayern-sources] failed to record failure for ${writer.source}:`, statusErr)
      }
      outcomes.push({ source: writer.source, ok: false, records: 0, error, sections: [] })
    }
  }

  return outcomes
}

/**
 * Reads the independent source states. Sources never attempted are reported as
 * `never_received` instead of being hidden, so the UI can tell "never arrived"
 * apart from "failed" and "not measured".
 */
export async function readSourceStatuses(
  freshnessWindowMs: number,
  now = Date.now(),
): Promise<SourceStatusView[]> {
  let rows: SourceStatusRow[] = []
  try {
    rows = await query<SourceStatusRow>(
      `SELECT source, last_attempt_at, last_success_at, last_failure_at, last_error,
              consecutive_failures, records_written, last_snapshot_id
       FROM rayern_source_status`,
    )
  } catch {
    rows = []
  }

  const bySource = new Map(rows.map((row) => [row.source, row]))

  return SNAPSHOT_SOURCES.map((source): SourceStatusView => {
    const row = bySource.get(source)
    if (!row) {
      return {
        source,
        status: 'never_received',
        lastAttemptAt: null,
        lastSuccessAt: null,
        lastFailureAt: null,
        lastError: null,
        consecutiveFailures: 0,
        recordsWritten: 0,
        lastSnapshotId: null,
      }
    }
    const lastSuccessAt = iso(row.last_success_at)
    const lastFailureAt = iso(row.last_failure_at)
    const lastSuccessMs = lastSuccessAt ? Date.parse(lastSuccessAt) : null
    const lastFailureMs = lastFailureAt ? Date.parse(lastFailureAt) : null

    let status: SourceRuntimeStatus
    if (lastSuccessMs !== null && (lastFailureMs === null || lastSuccessMs >= lastFailureMs)) {
      status = now - lastSuccessMs > freshnessWindowMs ? 'stale' : 'updated'
    } else if (lastFailureMs !== null) {
      status = 'failed'
    } else {
      status = 'never_received'
    }

    return {
      source,
      status,
      lastAttemptAt: iso(row.last_attempt_at),
      lastSuccessAt,
      lastFailureAt,
      lastError: row.last_error,
      consecutiveFailures: row.consecutive_failures ?? 0,
      recordsWritten: row.records_written ?? 0,
      lastSnapshotId: row.last_snapshot_id,
    }
  })
}
