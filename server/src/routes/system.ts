/**
 * System routes — technical/operational health only.
 *
 * The backend owns ALL health calculation: every status in these responses is
 * derived from real telemetry (rolling windows, freshness, configured
 * thresholds) — the frontend never decides health itself. Four states are
 * possible: healthy / degraded / failing / unknown (no or stale telemetry).
 *
 * Services marked "self" report this dashboard backend's own live status.
 * Rayern-side rows in service_health arrive via the dashboard pull-sync worker
 * (rayernSync.ts); when that data is stale the row reports `unknown` with the
 * Rayern-reported state preserved as `reportedStatus` — old data is never
 * presented as a current confirmation of health.
 *
 * Dependencies are ONLY the real ones this backend talks to: PostgreSQL,
 * the Rayern metrics endpoint, and Resend (email sending). No invented deps.
 */
import { Router } from 'express'
import { z } from 'zod'
import { pool, isDbReady, query, USING_EMBEDDED_DB } from '../db'
import { config } from '../config'
import { computeSyncHealth, getSyncStatus } from '../rayernSync'
import {
  computeApiHealth,
  computeDbHealth,
  computeServiceStatus,
  runtimeSnapshot,
  worstHealth,
} from '../telemetry'
import type { ComponentHealthStatus, TelemetryFreshness } from '../telemetry'

const router = Router()

type HealthStatus = ComponentHealthStatus
type ServiceKind = 'api' | 'database' | 'cache' | 'queue' | 'email' | 'storage'

/** Freshness block: absence/staleness of telemetry, explicitly exposed. */
interface FreshnessView {
  lastTelemetryAt: string | null
  ageMs: number | null
  status: TelemetryFreshness
}

function freshnessView(
  lastTelemetryAt: number | null,
  ageMs: number | null,
  status: TelemetryFreshness,
): FreshnessView {
  return {
    lastTelemetryAt: lastTelemetryAt === null ? null : new Date(lastTelemetryAt).toISOString(),
    ageMs,
    status,
  }
}

/** Service row as served to the UI — null = insufficient telemetry (never faked). */
interface ServiceRowView {
  id: string
  name: string
  kind: ServiceKind
  status: HealthStatus
  /** Trigger/summary for the current state (why the backend decided it). */
  reason: string | null
  dataSource: 'self' | 'rayern-sync'
  /** What Rayern reported, when staleness overrode it with `unknown`. */
  reportedStatus: HealthStatus | null
  uptimePct30d: number | null
  latencyMsP50: number | null
  latencyMsP95: number | null
  lastIncidentAt: string | null
  requestCount: number | null
  successCount: number | null
  errorRatePct: number | null
  rpm: number | null
  slowCount: number | null
  statusClasses: { c2: number; c3: number; c4: number; c5: number } | null
  freshness: FreshnessView
  lastChange: { at: string; from: HealthStatus; to: HealthStatus; reason: string } | null
  /** Telemetry-service key for /system/history drill-down (null = no local history). */
  historyKey: string | null
}

interface DependencyRowView {
  id: string
  name: string
  kind: 'database' | 'api' | 'email'
  status: HealthStatus
  reason: string | null
  availabilityPct: number | null
  requestCount: number | null
  errorCount: number | null
  errorRatePct: number | null
  p95Ms: number | null
  lastSuccessAt: string | null
  lastFailureAt: string | null
  lastObservedAt: string | null
  freshness: FreshnessView
  /** False when the dependency is not actually configured (then status is unknown). */
  configured: boolean
  /** Small bounded operational detail lines (pool pressure, sync cadence, …). */
  detail: Array<{ label: string; value: string }>
  /** Telemetry-service key for /system/history drill-down. */
  historyKey: string | null
}

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString()
}

/** Latest persisted state transition per service (for "last change" columns). */
async function latestTransitions(
  services: string[],
): Promise<Map<string, { at: string; from: HealthStatus; to: HealthStatus; reason: string }>> {
  const out = new Map<string, { at: string; from: HealthStatus; to: HealthStatus; reason: string }>()
  if (services.length === 0) return out
  const rows = await query<{ service: string; from_status: string; to_status: string; reason: string; triggered_at: Date }>(
    `SELECT DISTINCT ON (service) service, from_status, to_status, reason, triggered_at
     FROM health_transitions
     WHERE service = ANY($1)
     ORDER BY service, triggered_at DESC`,
    [services],
  )
  for (const r of rows) {
    out.set(r.service, {
      at: r.triggered_at.toISOString(),
      from: r.from_status as HealthStatus,
      to: r.to_status as HealthStatus,
      reason: r.reason,
    })
  }
  return out
}

/* ------------------------------ Overview --------------------------------- */

router.get('/overview', async (_req, res, next) => {
  try {
    // Real database health check (also recorded as a live postgres observation).
    const dbStart = Date.now()
    await pool.query('SELECT 1')
    const dbLatencyMs = Date.now() - dbStart

    const runtime = runtimeSnapshot()
    const sync = await getSyncStatus()

    const serviceRows = await pool.query<{
      service: string
      kind: string
      status: string
      /** NULL is a real state: uptime has not been measured for this service. */
      uptime_pct_30d: string | null
      latency_p50: string | null
      latency_p95: string | null
      last_incident_at: Date | null
    }>(
      `SELECT service, kind, status, uptime_pct_30d, latency_p50, latency_p95, last_incident_at
       FROM service_health ORDER BY service`,
    )

    const apiHealth = computeApiHealth()
    const dbHealth = computeDbHealth()

    // Sync health as its OWN signal (spec §17): distinct from the Rayern API
    // service rows above. It is calculated from the CURRENT transport only, so
    // a retired pull worker's old attempts and failure count cannot make a
    // healthy push integration look broken (nor hide a real push failure).
    const syncStatus: HealthStatus = computeSyncHealth(sync)

    // Explicit statement of what the sync status is (and is not) based on.
    const syncEvidence =
      sync.currentTransport === 'push'
        ? 'Derived from authenticated snapshot receipts and this dashboard’s own persistence outcome. Rayern-side generation and delivery are not independently verified.'
        : sync.currentTransport === 'pull'
          ? 'Derived from the outbound pull worker’s own attempts and responses.'
          : 'No snapshot transport is currently configured, so no execution evidence exists.'

    const services: ServiceRowView[] = []
    // Rayern-reported rows: their freshness is the freshness of the sync that
    // delivered them. Stale (or never-synced) data cannot confirm health.
    for (const r of serviceRows.rows) {
      const rayernReported = r.status as HealthStatus
      const syncedFresh = sync.enabled && !sync.stale && sync.lastSuccessAt !== null
      const status: HealthStatus = syncedFresh ? rayernReported : 'unknown'
      services.push({
        id: `${r.kind}:${r.service}`,
        name: r.service,
        kind: r.kind as ServiceKind,
        status,
        reason: syncedFresh
          ? 'reported by Rayern with the latest successful sync'
          : sync.enabled
            ? 'Rayern sync data is stale or has never succeeded — see the metrics-sync signal below'
            : 'Rayern synchronization is not configured',
        dataSource: 'rayern-sync',
        reportedStatus: status === 'unknown' ? rayernReported : null,
        uptimePct30d: r.uptime_pct_30d === null ? null : Number(r.uptime_pct_30d),
        latencyMsP50: r.latency_p50 === null ? null : Number(r.latency_p50),
        latencyMsP95: r.latency_p95 === null ? null : Number(r.latency_p95),
        lastIncidentAt: r.last_incident_at ? r.last_incident_at.toISOString() : null,
        // Synced rows carry only Rayern's reported aggregates — no local
        // request-level series exists for them.
        requestCount: null,
        successCount: null,
        errorRatePct: null,
        rpm: null,
        slowCount: null,
        statusClasses: null,
        freshness: {
          lastTelemetryAt: iso(sync.lastSuccessAt ? new Date(sync.lastSuccessAt).getTime() : null),
          ageMs: sync.lastSuccessAt ? Date.now() - new Date(sync.lastSuccessAt).getTime() : null,
          status: sync.lastSuccessAt === null ? 'none' : sync.stale ? 'stale' : 'fresh',
        },
        lastChange: null,
        // Rayern-reported rows have no local request history to drill into.
        historyKey: null,
      })
    }

    // The dashboard's OWN rows are synthesized from real in-process telemetry.
    // Availability / latency stay null until the rolling window has samples —
    // never a fake 100% uptime or 0ms latency.
    const selfDefs: Array<{ health: typeof apiHealth; name: string; kind: ServiceKind }> = [
      { health: dbHealth, name: 'PostgreSQL', kind: 'database' },
      { health: apiHealth, name: 'Dashboard API', kind: 'api' },
    ]
    const transitions = await latestTransitions(['dashboard-api', 'postgres'])

    for (const def of selfDefs) {
      if (services.some((s) => s.name === def.name)) continue
      const key = def.name === 'PostgreSQL' ? 'postgres' : 'dashboard-api'
      const lastChange = transitions.get(key) ?? null
      // Spec §19: "Last incident" IS the last recorded health-state change
      // (the same source the transitions timeline shows) — never invented,
      // never claimed as null when a real transition exists.
      const lastIncidentAt = lastChange && lastChange.to !== 'healthy' ? lastChange.at : null
      services.unshift({
        id: `${def.kind}:${def.name === 'PostgreSQL' ? 'PostgreSQL' : 'dashboard-backend'}`,
        name: def.name,
        kind: def.kind,
        status: def.health.status,
        reason: def.health.reason,
        dataSource: 'self',
        reportedStatus: null,
        uptimePct30d: def.health.availabilityPct,
        latencyMsP50: def.health.p50Ms,
        latencyMsP95: def.health.p95Ms,
        lastIncidentAt,
        requestCount: def.health.sampleCount,
        successCount: def.health.successCount,
        errorRatePct: def.health.errorRatePct,
        rpm: def.health.rpm,
        slowCount: def.health.slowCount,
        statusClasses: def.health.classes,
        freshness: freshnessView(def.health.lastTelemetryAt, def.health.telemetryAgeMs, def.health.freshness),
        lastChange,
        historyKey: key,
      })
    }

    /* ------------------------------ Dependencies ---------------------------- */

    const rayernService = computeServiceStatus('rayern-sync')
    const resendHealth = computeServiceStatus('resend')
    const resendConfigured = Boolean(config.resendApiKey)
    const poolStats = { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }

    // Rayern transport health from execution evidence only. `unknown` means
    // "configured but nothing has run yet" and is never reported as healthy.
    const rayernDependency: { status: HealthStatus; reason: string } = !sync.enabled
      ? {
          status: 'unknown',
          reason:
            'No snapshot transport is configured (set RAYERN_SNAPSHOT_TOKEN for push, and RAYERN_WAKEUP_ENDPOINT for the external scheduler)',
        }
      : sync.lastSuccessAt === null && sync.lastAttemptAt === null
        ? {
            status: 'unknown',
            reason: 'Transport configured but no delivery or execution has been observed yet',
          }
        : sync.consecutiveFailures >= 3 || (sync.stale && sync.lastSuccessAt !== null)
          ? {
              status: 'failing',
              reason: sync.lastError
                ? `Snapshots are stale or failing: ${sync.lastError}`
                : 'No successful snapshot inside the freshness window',
            }
          : sync.consecutiveFailures >= 1 || sync.lastSuccessAt === null
            ? {
                status: 'degraded',
                reason: sync.lastError
                  ? `Last execution failed: ${sync.lastError}`
                  : 'Configured, but no successful snapshot has been recorded yet',
              }
            : { status: 'healthy', reason: 'Snapshots are arriving inside the freshness window' }

    const dependencies: DependencyRowView[] = [
      {
        id: 'dep:postgresql',
        name: 'PostgreSQL',
        kind: 'database',
        status: dbHealth.status,
        reason: dbHealth.reason,
        availabilityPct: dbHealth.availabilityPct,
        requestCount: dbHealth.sampleCount,
        errorCount: dbHealth.errorCount,
        errorRatePct: dbHealth.errorRatePct,
        p95Ms: dbHealth.p95Ms,
        lastSuccessAt: iso(dbHealth.lastSuccessAt),
        lastFailureAt: iso(dbHealth.lastFailureAt),
        lastObservedAt: iso(dbHealth.lastTelemetryAt),
        freshness: freshnessView(dbHealth.lastTelemetryAt, dbHealth.telemetryAgeMs, dbHealth.freshness),
        configured: true,
        detail: [
          { label: 'Probe', value: isDbReady() ? `reachable in ${dbLatencyMs}ms` : 'unavailable (degraded mode)' },
          { label: 'Pool', value: `${poolStats.total} open · ${poolStats.idle} idle · ${poolStats.waiting} waiting` },
          { label: 'Mode', value: USING_EMBEDDED_DB ? 'embedded (dev)' : 'managed' },
        ],
        historyKey: 'postgres',
      },
      {
        // Transport-aware: a push/wake deployment is a healthy, configured
        // dependency even though RAYERN_SYNC_ENDPOINT (pull) is absent. Status
        // is derived from actual execution evidence, never from an env var.
        id: 'dep:rayern-metrics',
        name: 'Rayern snapshot transport',
        kind: 'api',
        status: rayernDependency.status,
        reason: rayernDependency.reason,
        availabilityPct: sync.pullEnabled ? rayernService.availabilityPct : null,
        requestCount: sync.pullEnabled ? rayernService.sampleCount : null,
        errorCount: sync.pullEnabled ? rayernService.errorCount : null,
        errorRatePct: sync.pullEnabled ? rayernService.errorRatePct : null,
        p95Ms: sync.pullEnabled ? rayernService.p95Ms : null,
        // Only the current transport's evidence is shown; a retired pull
        // worker's telemetry can never be presented as the push transport's
        // last success/failure/observation.
        lastSuccessAt:
          sync.currentTransport === 'pull' ? (sync.lastSuccessAt ?? iso(rayernService.lastSuccessAt)) : sync.lastSuccessAt,
        lastFailureAt:
          sync.currentTransport === 'pull' ? (sync.lastFailureAt ?? iso(rayernService.lastFailureAt)) : sync.lastFailureAt,
        lastObservedAt:
          sync.currentTransport === 'pull' ? (sync.lastAttemptAt ?? iso(rayernService.lastTelemetryAt)) : sync.lastAttemptAt,
        freshness:
          sync.enabled && !sync.stale && sync.lastSuccessAt !== null
            ? freshnessView(new Date(sync.lastSuccessAt).getTime(), Date.now() - new Date(sync.lastSuccessAt).getTime(), 'fresh')
            : sync.lastSuccessAt !== null
              ? freshnessView(new Date(sync.lastSuccessAt).getTime(), Date.now() - new Date(sync.lastSuccessAt).getTime(), 'stale')
              : freshnessView(null, null, 'none'),
        configured: sync.enabled,
        detail: [
          {
            label: 'Transport',
            value:
              sync.transport === 'both'
                ? `push + pull (push${sync.pushEnabled ? '' : ' token missing'}, wake ${sync.wakeEnabled ? 'configured' : 'off'})`
                : sync.transport === 'push'
                  ? `push${sync.pushEnabled ? '' : ' token missing'}${sync.wakeEnabled ? ' + external wake scheduler' : ''}`
                  : sync.transport === 'pull'
                    ? 'pull only'
                    : 'none configured',
          },
          { label: 'Expected cadence', value: `${Math.round(sync.expectedIntervalMs / 60_000)}m` },
          { label: 'Stale after', value: `${Math.round(sync.freshnessWindowMs / 60_000)}m without a successful snapshot` },
          {
            label: `Last ${sync.currentTransport === 'pull' ? 'pull' : 'receipt'} attempt`,
            value: sync.lastAttemptAt ? new Date(sync.lastAttemptAt).toLocaleString() : '—',
          },
          { label: 'Last success via', value: sync.lastSuccessTransport ?? '—' },
          { label: 'Consecutive failures (current transport)', value: String(sync.consecutiveFailures) },
          ...(sync.currentTransport === 'pull' && sync.lastHttpStatus !== null
            ? [{ label: 'Last HTTP', value: String(sync.lastHttpStatus) }]
            : []),
          ...(sync.rateLimitedUntil
            ? [{ label: 'Rate limited until', value: new Date(sync.rateLimitedUntil).toLocaleTimeString() }]
            : []),
          { label: 'Data updated', value: sync.dataUpdatedAt ? new Date(sync.dataUpdatedAt).toLocaleString() : 'never' },
          ...(sync.currentTransport !== 'pull' && sync.pullHistory.lastAttemptAt
            ? [
                {
                  label: 'Legacy pull (retired, historical)',
                  value: `${sync.pullHistory.lastAttemptAt.slice(0, 10)} · ${sync.pullHistory.consecutiveFailures} failure(s) then`,
                },
              ]
            : []),
        ],
        historyKey: sync.currentTransport === 'pull' ? 'rayern-sync' : null,
      },
      {
        id: 'dep:resend',
        name: 'Resend (email sending)',
        kind: 'email',
        status: resendConfigured ? resendHealth.status : 'unknown',
        reason: resendConfigured
          ? resendHealth.reason
          : 'RESEND_API_KEY is not configured — sends are unavailable',
        availabilityPct: resendConfigured ? resendHealth.availabilityPct : null,
        requestCount: resendConfigured ? resendHealth.sampleCount : null,
        errorCount: resendConfigured ? resendHealth.errorCount : null,
        errorRatePct: resendConfigured ? resendHealth.errorRatePct : null,
        p95Ms: resendConfigured ? resendHealth.p95Ms : null,
        lastSuccessAt: iso(resendHealth.lastSuccessAt),
        lastFailureAt: iso(resendHealth.lastFailureAt),
        lastObservedAt: iso(resendHealth.lastTelemetryAt),
        freshness: resendConfigured
          ? freshnessView(resendHealth.lastTelemetryAt, resendHealth.telemetryAgeMs, resendHealth.freshness)
          : freshnessView(null, null, 'none'),
        configured: resendConfigured,
        detail: [
          { label: 'Observed via', value: 'admin-initiated sends (resend.send spans)' },
          ...(config.emailDryRun ? [{ label: 'Mode', value: 'EMAIL_DRY_RUN (no real sends)' }] : []),
        ],
        historyKey: 'resend',
      },
    ]

    /* ------------------------------- Overall -------------------------------- */

    // Worst state across services + dependencies. `unknown` never inflates the
    // overall status; all-unknown (fresh install, no traffic) reports unknown.
    const overall = worstHealth([
      ...services.map((s) => s.status),
      ...dependencies.filter((d) => d.configured).map((d) => d.status),
    ])

    const volumeRows = await pool.query<{ bucket: string; count: string; errors: string }>(
      `SELECT to_char(b.bucket, 'YYYY-MM-DD"T"HH24:MI') AS bucket,
              COUNT(r.id)::text AS count,
              COUNT(r.id) FILTER (WHERE r.status_code >= 500)::text AS errors
       FROM generate_series(
         date_trunc('hour', now() - interval '23 hours'),
         date_trunc('hour', now()),
         interval '1 hour'
       ) AS b(bucket)
       LEFT JOIN request_log r ON date_trunc('hour', r.time) = b.bucket
       GROUP BY b.bucket ORDER BY b.bucket`,
    )

    const latencyRows = await pool.query<{ p50: string; p90: string; p95: string; p99: string }>(
      `SELECT
         COALESCE(percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms), 0)::text AS p50,
         COALESCE(percentile_cont(0.9) WITHIN GROUP (ORDER BY duration_ms), 0)::text AS p90,
         COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms), 0)::text AS p95,
         COALESCE(percentile_cont(0.99) WITHIN GROUP (ORDER BY duration_ms), 0)::text AS p99
       FROM request_log
       WHERE time >= now() - interval '24 hours'`,
    )

    const totalRows = await pool.query<{ total: string; errors: string }>(
      `SELECT COUNT(*)::text AS total,
              COUNT(*) FILTER (WHERE status_code >= 500)::text AS errors
       FROM request_log WHERE time >= now() - interval '24 hours'`,
    )

    // Recent failures (spec §20): first/last observed + occurrences, from the
    // deduplicated errors table. Route labels are already normalized
    // templates (telemetry layer) — never raw URLs with ids.
    const failureRows = await pool.query<{
      id: string
      service: string
      endpoint: string
      method: string
      status_code: number
      message: string
      count: string
      first_seen_at: Date
      last_seen_at: Date
    }>(
      `SELECT id, service, endpoint, method, status_code, message, count, first_seen_at, last_seen_at
       FROM errors
       WHERE severity IN ('high','critical') OR status_code >= 500
       ORDER BY last_seen_at DESC LIMIT 8`,
    )

    const total24h = Number(totalRows.rows[0]?.total ?? 0)
    const errors24h = Number(totalRows.rows[0]?.errors ?? 0)
    // With no requests in the window there is nothing to measure — report
    // null ("unavailable") rather than a fake 0% error rate / 0ms latency.
    const has24hData = total24h > 0

    res.json({
      overall,
      services,
      dependencies,
      requestVolume: volumeRows.rows.map((r) => ({
        time: r.bucket,
        count: Number(r.count),
        errors: Number(r.errors),
      })),
      errorRatePct: has24hData ? Number(((errors24h / total24h) * 100).toFixed(2)) : null,
      requestCount24h: total24h,
      latency: {
        p50: has24hData ? Number(latencyRows.rows[0]?.p50 ?? 0) : null,
        p90: has24hData ? Number(latencyRows.rows[0]?.p90 ?? 0) : null,
        p95: has24hData ? Number(latencyRows.rows[0]?.p95 ?? 0) : null,
        p99: has24hData ? Number(latencyRows.rows[0]?.p99 ?? 0) : null,
      },
      recentFailures: failureRows.rows.map((r) => ({
        id: r.id,
        service: r.service,
        route: r.method && r.endpoint ? `${r.method} ${r.endpoint}` : r.endpoint,
        statusCategory: r.status_code >= 100 && r.status_code < 600 ? `${Math.floor(r.status_code / 100)}xx` : 'error',
        time: r.last_seen_at.toISOString(),
        firstSeenAt: r.first_seen_at.toISOString(),
        lastSeenAt: r.last_seen_at.toISOString(),
        message: r.message,
        count: Number(r.count),
      })),
      overallSummary: {
        // Explainability (spec §21): the backend owns the rollup AND its
        // explanation — the frontend never recomputes health.
        failing: [...services, ...dependencies.filter((d) => d.configured)].filter((s) => s.status === 'failing').map((s) => s.name),
        degraded: [...services, ...dependencies.filter((d) => d.configured)].filter((s) => s.status === 'degraded').map((s) => s.name),
        healthy: [...services, ...dependencies.filter((d) => d.configured)].filter((s) => s.status === 'healthy').length,
        unknown: [...services, ...dependencies.filter((d) => d.configured)].filter((s) => s.status === 'unknown').length,
      },
      sync: {
        enabled: sync.enabled,
        status: syncStatus,
        /** Which transport the attempt/failure fields below describe. */
        currentTransport: sync.currentTransport,
        evidence: syncEvidence,
        lastSuccessAt: sync.lastSuccessAt,
        lastSuccessTransport: sync.lastSuccessTransport,
        lastAttemptAt: sync.lastAttemptAt,
        lastFailureAt: sync.lastFailureAt,
        lastError: sync.lastError,
        consecutiveFailures: sync.consecutiveFailures,
        stale: sync.stale,
        running: sync.running,
        lastDurationMs: sync.lastDurationMs,
        lastHttpStatus: sync.lastHttpStatus,
        dataUpdatedAt: sync.dataUpdatedAt,
        intervalMs: sync.intervalMs,
        rateLimitedUntil: sync.rateLimitedUntil,
        transport: sync.transport,
        pullEnabled: sync.pullEnabled,
        pushEnabled: sync.pushEnabled,
        wakeEnabled: sync.wakeEnabled,
        expectedIntervalMs: sync.expectedIntervalMs,
        freshnessWindowMs: sync.freshnessWindowMs,
        /** Preserved history, explicitly not part of the current health. */
        pullHistory: sync.pullHistory,
        pushHistory: sync.pushHistory,
      },
      metricsSync: {
        // Spec §17: an explicit, separate signal for the snapshot transport —
        // never conflated with the Rayern API's own health. The reason names
        // the current transport and the exact condition.
        status: syncStatus,
        reason: !sync.enabled
          ? 'No Rayern snapshot transport is configured'
          : sync.currentTransport === 'push'
            ? sync.consecutiveFailures > 0
              ? `${sync.consecutiveFailures} consecutive snapshot receipt/persistence failure(s) — last success ${sync.lastSuccessAt ? new Date(sync.lastSuccessAt).toISOString() : 'never'}`
              : sync.stale
                ? `No successful snapshot inside the ${Math.round(sync.freshnessWindowMs / 60_000)}m freshness window`
                : 'snapshots are being received and persisted on this dashboard'
            : sync.rateLimitedUntil
              ? `429 rate limited — retry after ${sync.rateLimitedUntil}`
              : sync.consecutiveFailures > 0
                ? `${sync.consecutiveFailures} consecutive pull failure(s) — data age ${sync.dataUpdatedAt ? Math.round((Date.now() - new Date(sync.dataUpdatedAt).getTime()) / 60_000) + 'm' : 'n/a'}`
                : syncStatus === 'healthy'
                  ? `pulls succeeding on the ${Math.round(sync.expectedIntervalMs / 60_000)}m schedule`
                  : 'no successful snapshot yet',
        dataAgeMs: sync.dataUpdatedAt !== null ? Date.now() - new Date(sync.dataUpdatedAt).getTime() : null,
      },
      scheduling: {
        /**
         * Snapshot triggering is external to this dashboard. The old Render
         * scheduler is retired and GitHub Actions owns the schedule, but this
         * backend has no verified connection to that workflow's status.
         * "Not connected / not measured" is therefore the only honest value.
         */
        triggerOwner: config.rayern.wakeupSchedulerEnabled ? 'in-process (recovery mode)' : 'GitHub Actions',
        connected: false,
        verified: false,
        note: config.rayern.wakeupSchedulerEnabled
          ? 'The in-process wake loop is enabled as a recovery path; the GitHub Actions workflow is not connected to this dashboard for status reporting.'
          : 'Scheduled triggering is owned by GitHub Actions. Its workflow status is not connected to this dashboard, so it is shown as unmeasured rather than healthy or failing.',
      },
      meta: {
        processUptimeSec: runtime.uptimeSec,
        dbLatencyMs,
        rssBytes: runtime.rssBytes,
        heapUsedBytes: runtime.heapUsedBytes,
        heapTotalBytes: runtime.heapTotalBytes,
        // Real runtime/process telemetry — null when telemetry is disabled or
        // the runtime cannot measure it (never a fabricated 0).
        cpuPercent: runtime.cpuPercent,
        eventLoopDelayP95Ms: runtime.eventLoopDelayP95Ms,
        pool: poolStats,
        telemetryStaleMs: config.health.telemetryStaleMs,
        healthThresholds: {
          errorRateDegradedPct: config.health.errorRateDegradedPct,
          errorRateFailingPct: config.health.errorRateFailingPct,
          latencyP95DegradedMs: config.health.latencyP95DegradedMs,
          latencyP95FailingMs: config.health.latencyP95FailingMs,
        },
      },
    })
  } catch (err) {
    next(err)
  }
})

/* ------------------------------- History ---------------------------------- */

const HistoryQuery = z.object({
  service: z.string().regex(/^[a-zA-Z0-9_.:-]{1,64}$/),
  range: z.enum(['24h', '7d', '30d']).default('24h'),
})

/**
 * GET /system/history?service=<svc>&range=24h|7d|30d
 *
 * Aggregate time-series (error rate, latency p95, volume, availability) from
 * the hourly service_history rollups. Buckets with no data return COUNT 0 and
 * NULL metrics — "no traffic" is never rendered as "0ms / 100% healthy".
 */
router.get('/history', async (req, res, next) => {
  try {
    const parsed = HistoryQuery.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid history query (service, range)' })
      return
    }
    const q = parsed.data

    const unit = q.range === '30d' ? 'day' : 'hour'
    const step = q.range === '24h' ? '1 hour' : q.range === '7d' ? '1 hour' : '1 day'
    const span = q.range === '24h' ? '24 hours' : q.range === '7d' ? '7 days' : '30 days'

    const rows = await query<{
      time: string
      request_count: string
      error_count: string
      error_rate_pct: string | null
      p95: string | null
      availability_pct: string | null
    }>(
      `WITH series AS (
         SELECT generate_series(
           date_trunc('${unit}', now() - interval '${span}'),
           date_trunc('${unit}', now()),
           interval '${step}'
         ) AS ts
       ),
       b AS (
         SELECT date_trunc('${unit}', bucket_start) AS bs,
                SUM(request_count)  AS request_count,
                SUM(error_count)    AS error_count,
                AVG(p95)            AS p95
         FROM service_history
         WHERE service = $1 AND bucket_start >= now() - interval '${span}'
         GROUP BY 1
       )
       SELECT to_char(s.ts, 'YYYY-MM-DD"T"HH24:MI') AS time,
              COALESCE(x.request_count, 0)::text AS request_count,
              COALESCE(x.error_count, 0)::text AS error_count,
              CASE WHEN COALESCE(x.request_count, 0) = 0 THEN NULL
                   ELSE ROUND(x.error_count * 100.0 / x.request_count, 2)::text END AS error_rate_pct,
              CASE WHEN COALESCE(x.request_count, 0) = 0 THEN NULL
                   ELSE ROUND(100 - x.error_count * 100.0 / x.request_count, 2)::text END AS availability_pct,
              CASE WHEN x.p95 IS NULL THEN NULL ELSE ROUND(x.p95, 1)::text END AS p95
       FROM series s
       LEFT JOIN b x ON x.bs = s.ts
       ORDER BY s.ts`,
      [q.service],
    )

    res.json({
      service: q.service,
      range: q.range,
      points: rows.map((r) => ({
        time: r.time,
        requestCount: Number(r.request_count),
        errorCount: Number(r.error_count),
        errorRatePct: r.error_rate_pct === null ? null : Number(r.error_rate_pct),
        availabilityPct: r.availability_pct === null ? null : Number(r.availability_pct),
        p95Ms: r.p95 === null ? null : Number(r.p95),
      })),
    })
  } catch (err) {
    next(err)
  }
})

/* ----------------------------- Transitions -------------------------------- */

const TransitionQuery = z.object({
  range: z.enum(['24h', '7d', '30d']).default('24h'),
  service: z.string().regex(/^[a-zA-Z0-9_.:-]{1,64}$/).optional(),
})

/**
 * GET /system/transitions?range=24h|7d|30d&service=<svc>
 * Health-state transitions (deduplicated at write time — one row per genuine
 * state change, never one per flush of an ongoing condition).
 */
router.get('/transitions', async (req, res, next) => {
  try {
    const parsed = TransitionQuery.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid transitions query (range, service)' })
      return
    }
    const q = parsed.data
    const span = q.range === '24h' ? '24 hours' : q.range === '7d' ? '7 days' : '30 days'

    const rows = await query<{
      id: string
      service: string
      from_status: string
      to_status: string
      reason: string
      metric: string
      metric_value: string | null
      triggered_at: Date
    }>(
      `SELECT id, service, from_status, to_status, reason, metric, metric_value, triggered_at
       FROM health_transitions
       WHERE triggered_at >= now() - interval '${span}'
         ${q.service ? 'AND service = $1' : ''}
       ORDER BY triggered_at DESC
       LIMIT 200`,
      q.service ? [q.service] : [],
    )

    res.json(
      rows.map((r) => ({
        id: r.id,
        service: r.service,
        from: r.from_status,
        to: r.to_status,
        reason: r.reason,
        metric: r.metric,
        metricValue: r.metric_value === null ? null : Number(r.metric_value),
        at: r.triggered_at.toISOString(),
      })),
    )
  } catch (err) {
    next(err)
  }
})

/* ------------------------- Scheduler (read-only) -------------------------- */

/**
 * GET /system/scheduler
 *
 * Read-only proxy to the independent scheduler's status endpoint. The browser
 * never talks to the scheduler and never sees either credential; the scheduler
 * status token stays in this process. An unreachable/unconfigured scheduler is
 * reported explicitly — it is never rendered as "healthy".
 */
router.get('/scheduler', async (_req, res, next) => {
  try {
    // The legacy Render scheduler is retired. Querying its status endpoint
    // would surface an old HTTP 503 as a current scheduler failure, which is
    // exactly the misleading signal this endpoint must not produce. It is only
    // queried when explicitly re-enabled for recovery.
    if (!config.rayern.schedulerStatusEnabled) {
      res.json({
        configured: false,
        retired: true,
        reachable: false,
        reason:
          'The legacy Render scheduler is retired, so its status endpoint is not queried and an old 503 is never reported as a current failure. Scheduled triggering is owned by GitHub Actions, whose workflow status is not connected to this dashboard — it is therefore not measured here.',
        checkedAt: new Date().toISOString(),
        status: null,
      })
      return
    }
    if (!config.rayern.schedulerStatusUrl || !config.rayern.schedulerStatusToken) {
      res.json({
        configured: false,
        retired: false,
        reachable: false,
        reason:
          'SCHEDULER_STATUS_URL and SCHEDULER_STATUS_TOKEN are not configured — the external scheduler cannot be queried from this deployment.',
        checkedAt: new Date().toISOString(),
        status: null,
      })
      return
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), config.rayern.schedulerTimeoutMs)
    try {
      const upstream = await fetch(`${config.rayern.schedulerStatusUrl}/status`, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${config.rayern.schedulerStatusToken}`,
        },
        signal: controller.signal,
      })
      if (!upstream.ok) {
        res.json({
          configured: true,
          reachable: true,
          reason: `Scheduler status endpoint answered HTTP ${upstream.status}.`,
          checkedAt: new Date().toISOString(),
          status: null,
        })
        return
      }
      const raw = (await upstream.json()) as Record<string, unknown>
      // Allow-list: only these fields cross back to the browser.
      const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)
      const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
      const history = Array.isArray(raw.history)
        ? raw.history.slice(0, 20).map((entry) => {
            const e = (entry ?? {}) as Record<string, unknown>
            return {
              id: str(e.id),
              trigger: str(e.trigger),
              startedAt: str(e.startedAt),
              finishedAt: str(e.finishedAt),
              outcome: str(e.outcome),
              category: str(e.category),
              httpStatus: num(e.httpStatus),
              attempts: num(e.attempts),
              reachedApplication: typeof e.reachedApplication === 'boolean' ? e.reachedApplication : null,
              message: str(e.message),
            }
          })
        : []

      res.json({
        configured: true,
        reachable: true,
        reason: null,
        checkedAt: new Date().toISOString(),
        status: {
          state: str(raw.state),
          running: raw.running === true,
          intervalMs: num(raw.intervalMs),
          lastScheduledExecutionAt: str(raw.lastScheduledExecutionAt),
          lastAttemptAt: str(raw.lastAttemptAt),
          lastSuccessAt: str(raw.lastSuccessAt),
          lastFailureAt: str(raw.lastFailureAt),
          lastOutcome: str(raw.lastOutcome),
          nextScheduledAt: str(raw.nextScheduledAt),
          consecutiveFailures: num(raw.consecutiveFailures),
          lastHttpStatus: num(raw.lastHttpStatus),
          lastErrorCategory: str(raw.lastErrorCategory),
          edgeChallenge: raw.edgeChallenge === true,
          reachedApplication:
            typeof raw.reachedApplication === 'boolean' ? raw.reachedApplication : null,
          history,
        },
      })
    } catch (err) {
      const aborted = err instanceof Error && err.name === 'AbortError'
      res.json({
        configured: true,
        reachable: false,
        reason: aborted
          ? `Scheduler status request timed out after ${config.rayern.schedulerTimeoutMs}ms.`
          : 'Scheduler status endpoint is unreachable.',
        checkedAt: new Date().toISOString(),
        status: null,
      })
    } finally {
      clearTimeout(timer)
    }
  } catch (err) {
    next(err)
  }
})

export default router
