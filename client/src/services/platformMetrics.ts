import { apiRequest, USE_DEMO_DATA } from '../lib/api'
import type { PlatformMetricsOverview } from '../lib/types'
import { buildPlatformMetrics, buildUsers, buildWorkspaces } from './demoData'

function delay<T>(value: T, ms = 260): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), ms))
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * Normalizes an overview response so a partial or older payload can never
 * crash a renderer:
 *  - collection fields are always arrays (an older snapshot may omit them),
 *  - malformed entries are dropped rather than rendered as NaN/undefined,
 *  - genuinely absent optional counts stay `null` (never 0),
 *  - a response missing the required account counts is rejected as a failed
 *    request so the page shows an error with a retry instead of blanking.
 */
export function normalizePlatformMetrics(raw: unknown): PlatformMetricsOverview {
  const r = record(raw)

  const registeredAccounts = finite(r.registeredAccounts)
  const newAccounts30d = finite(r.newAccounts30d)
  const verifiedAccounts = finite(r.verifiedAccounts)
  const unverifiedAccounts = finite(r.unverifiedAccounts)

  if (
    registeredAccounts === null ||
    newAccounts30d === null ||
    verifiedAccounts === null ||
    unverifiedAccounts === null
  ) {
    throw new Error('The platform metrics response was missing its account counts.')
  }

  const registrationsTrend = Array.isArray(r.registrationsTrend)
    ? r.registrationsTrend.flatMap((entry) => {
        const row = record(entry)
        const date = typeof row.date === 'string' ? row.date : null
        const count = finite(row.count)
        return date !== null && count !== null ? [{ date, count }] : []
      })
    : []

  const planBreakdown = Array.isArray(r.planBreakdown)
    ? r.planBreakdown.flatMap((entry) => {
        const row = record(entry)
        const plan = typeof row.plan === 'string' && row.plan ? row.plan : null
        const count = finite(row.count)
        return plan !== null && count !== null
          ? [{ plan: plan as PlatformMetricsOverview['planBreakdown'][number]['plan'], count }]
          : []
      })
    : []

  return {
    registeredAccounts,
    newAccounts30d,
    verifiedAccounts,
    unverifiedAccounts,
    deletedAccounts30d: finite(r.deletedAccounts30d),
    deletionRequestsPending: finite(r.deletionRequestsPending),
    totalWorkspaces: finite(r.totalWorkspaces),
    newWorkspaces30d: finite(r.newWorkspaces30d),
    avgMembersPerWorkspace: finite(r.avgMembersPerWorkspace),
    registrationsTrend,
    planBreakdown,
    dataSource: r.dataSource === 'local-registry' ? 'local-registry' : 'rayern-sync',
    syncedAt: typeof r.syncedAt === 'string' ? r.syncedAt : null,
  }
}

/**
 * Platform metrics service — privacy-safe aggregate statistics only.
 * Answers "how is Rayern doing as a platform?" without exposing
 * how any individual customer uses the product.
 */
export const platformMetricsService = {
  async overview(): Promise<PlatformMetricsOverview> {
    if (USE_DEMO_DATA) {
      return delay(buildPlatformMetrics(buildUsers(), buildWorkspaces()))
    }
    return normalizePlatformMetrics(await apiRequest<unknown>('/platform-metrics/overview'))
  },
}
