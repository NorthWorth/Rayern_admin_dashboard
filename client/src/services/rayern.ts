import { apiRequest, buildQuery, USE_DEMO_DATA } from '../lib/api'
import type {
  AnalyticsBlocks,
  InstrumentationResponse,
  RayernLogsResponse,
  RayernSourcesResponse,
  SyncDiagnosticsResponse,
  SyntheticResponse,
} from '../lib/types'

/**
 * Rayern instrumentation service.
 *
 * Everything here goes through the dashboard backend — the browser never talks
 * to Rayern and never sees the monitoring token:
 *
 *   GET /rayern/blocks               the 8 metric blocks persisted by the pull-sync,
 *                                    plus the 8 extended analytics blocks and analyticsMeta
 *   GET /rayern/logs                 server→server /internal/logs
 *   GET /rayern/synthetic-monitoring server→server /internal/synthetic-monitoring
 *   GET /rayern/sync-diagnostics     this backend's failed outbound Rayern calls
 *
 * Demo mode (no API configured) reports every block as absent rather than
 * inventing sample analytics: the pages then render their honest "not available"
 * states instead of a fabricated dashboard.
 */

function delay<T>(value: T, ms = 240): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), ms))
}

const NO_ANALYTICS: AnalyticsBlocks = {
  activation: null,
  userActivity: null,
  retention: null,
  timeToFirstActivity: null,
  workspaceAdoption: null,
  cohortAdoption: null,
  workspaceHealth: null,
  subscriptionReconciliation: null,
}

const NO_BLOCKS: InstrumentationResponse = {
  blocks: {
    funnel: null,
    clientErrors: null,
    endpointHealth: null,
    dependencyConfig: null,
    syntheticMonitoring: null,
    productAdoption: null,
    marketingConsent: null,
    engagement: null,
  },
  syncedAt: null,
  received: [],
  analytics: NO_ANALYTICS,
  analyticsMeta: null,
  analyticsReceived: [],
  analyticsUnavailable: [],
  analyticsSyncedAt: null,
  definitionsVersion: null,
  analyticsGeneratedAt: null,
}

const DEMO_LOGS: RayernLogsResponse = {
  entries: [],
  meta: {
    source: '/internal/logs',
    requestId: null,
    fetchedAt: new Date().toISOString(),
    level: null,
    since: null,
    limit: 100,
    retentionDays: 7,
    maxEntries: 500,
    durable: false,
    note: 'In-process store: at most 500 entries over the last 7 days. Older log lines are not retrievable.',
  },
}

const DEMO_SYNTHETIC: SyntheticResponse = {
  synthetic: {
    available: false,
    reason: 'no_checks_run',
    lastCheckedAt: null,
    lastSuccessfulCheckAt: null,
    checks: [],
  },
  meta: {
    source: '/internal/synthetic-monitoring',
    requestId: null,
    fetchedAt: new Date().toISOString(),
    durable: false,
    note: 'Produced by an external scheduler running scripts/synthetic-monitor.mjs. The dashboard only displays results.',
  },
}

export interface LogQuery {
  limit?: number
  level?: string
  /** ISO date; the backend bounds it to the 7-day retention window. */
  since?: string
}

const DEMO_SOURCES: RayernSourcesResponse = {
  // Demo mode has received nothing: every source is honestly "never received"
  // rather than a fabricated healthy or failing state.
  sources: ['accounts', 'workspaces', 'billing', 'services', 'instrumentation', 'analytics'].map((source) => ({
    source,
    status: 'never_received' as const,
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastFailureAt: null,
    lastError: null,
    consecutiveFailures: 0,
    recordsWritten: 0,
    lastSnapshotId: null,
  })),
  receipt: { snapshotId: null, status: null, generatedAt: null, receivedAt: null, error: null, sources: null },
  meta: {
    freshnessWindowMs: 18_000_000,
    transport: 'none',
    note: 'Demo mode — no dashboard backend is connected, so no snapshot has been received.',
  },
}

const DEMO_DIAGNOSTICS: SyncDiagnosticsResponse = {
  diagnostics: [],
  meta: {
    maxEntries: 200,
    retention: 'newest-first bounded store; older failures are discarded',
    fetchedAt: new Date().toISOString(),
    note: 'Captured on the dashboard backend for outbound Rayern requests. Never contains credentials or request headers.',
  },
}

export const rayernService = {
  blocks(): Promise<InstrumentationResponse> {
    if (USE_DEMO_DATA) return delay(NO_BLOCKS)
    return apiRequest<InstrumentationResponse>('/rayern/blocks')
  },

  logs(query: LogQuery = {}): Promise<RayernLogsResponse> {
    if (USE_DEMO_DATA) return delay(DEMO_LOGS)
    const path = `/rayern/logs${buildQuery({
      limit: query.limit,
      level: query.level,
      since: query.since,
    })}`
    return apiRequest<RayernLogsResponse>(path)
  },

  /** On-demand read of Rayern's external synthetic-probe results. */
  syntheticMonitoring(): Promise<SyntheticResponse> {
    if (USE_DEMO_DATA) return delay(DEMO_SYNTHETIC)
    return apiRequest<SyntheticResponse>('/rayern/synthetic-monitoring')
  },

  /**
   * Failures this backend hit while calling Rayern (pull-sync and internal
   * proxies). Records are sanitized server-side; no token ever crosses here.
   */
  syncDiagnostics(limit = 50): Promise<SyncDiagnosticsResponse> {
    if (USE_DEMO_DATA) return delay(DEMO_DIAGNOSTICS)
    return apiRequest<SyncDiagnosticsResponse>(`/rayern/sync-diagnostics${buildQuery({ limit })}`)
  },

  /**
   * Independent status of every snapshot data source (attempt/success/failure,
   * sanitized reason) plus the latest receipt. Nothing here is inferred from a
   * different source's outcome.
   */
  sources(): Promise<RayernSourcesResponse> {
    if (USE_DEMO_DATA) return delay(DEMO_SOURCES)
    return apiRequest<RayernSourcesResponse>('/rayern/sources')
  },

  /**
   * Removes one historical sync diagnostic. Only the diagnostics store is
   * touched; snapshot data, service health and analytics are untouched.
   */
  async removeDiagnostic(id: string): Promise<number> {
    if (USE_DEMO_DATA) return 0
    const body = await apiRequest<{ deleted?: number }>(`/rayern/sync-diagnostics/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    })
    return body?.deleted ?? 1
  },

  /** Clears every diagnostic recorded before `before` (ISO timestamp). */
  async clearDiagnostics(before: string): Promise<number> {
    if (USE_DEMO_DATA) return 0
    const body = await apiRequest<{ deleted?: number }>(
      `/rayern/sync-diagnostics${buildQuery({ before })}`,
      { method: 'DELETE' },
    )
    return body?.deleted ?? 0
  },

  /** Retries exactly one source from the latest stored snapshot. */
  retrySource(source: string): Promise<{ ok: boolean; records: number; error: string | null; board: RayernSourcesResponse }> {
    if (USE_DEMO_DATA) {
      return delay({ ok: false, records: 0, error: 'Demo mode — no backend is connected.', board: DEMO_SOURCES })
    }
    return apiRequest(`/rayern/sources/${encodeURIComponent(source)}/retry`, { method: 'POST' })
  },
}
