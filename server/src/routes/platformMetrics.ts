/**
 * Platform Metrics routes — aggregate-only statistics.
 *
 * Every value here is a COUNT or grouped count over privacy-safe tables.
 * There are no per-user, per-workspace, or behavioral series — no DAU/WAU/MAU,
 * no activation funnels, no per-workspace usage analytics.
 *
 * Data source precedence:
 *  1. The latest aggregates synchronized from the Rayern API by the dashboard
 *     pull-sync worker (rayern_sync_state) — the intended production source.
 *  2. The dashboard's own local registry (accounts/workspaces tables), used
 *     when Rayern synchronization has not produced data yet (fresh installs,
 *     dev, or sync not configured).
 */
import { Router } from 'express'
import { query } from '../db'
import { config } from '../config'

const router = Router()

interface AccountsAggregate {
  totalAccounts: number
  newAccounts30d: number
  verifiedAccounts: number
  unverifiedAccounts: number
  /** `null` = Rayern does not measure deletion accounting — never a measured 0. */
  deletedAccounts30d: number | null
  deletionRequestsPending: number | null
  registrationsTrend: Array<{ date: string; count: number }>
  planBreakdown: Array<{ plan: string; count: number }>
}

interface WorkspacesAggregate {
  totalWorkspaces: number
  newWorkspaces30d: number
  avgMembersPerWorkspace: number
  planBreakdown: Array<{ plan: string; count: number }>
}

interface SyncedStateRow {
  key: string
  payload: unknown
  updated_at: Date
}

/** Plan order for display. Unknown plans (e.g. 'starter') are appended after. */
const KNOWN_PLANS = ['free', 'pro', 'team'] as const

function orderPlans(entries: Array<{ plan: string; count: number }>): Array<{ plan: string; count: number }> {
  const byPlan = new Map(entries.map((p) => [p.plan, p.count]))
  const ordered: Array<{ plan: string; count: number }> = []
  for (const plan of KNOWN_PLANS) {
    if (byPlan.has(plan)) ordered.push({ plan, count: byPlan.get(plan) ?? 0 })
    byPlan.delete(plan)
  }
  for (const [plan, count] of byPlan) ordered.push({ plan, count })
  return ordered
}

/* --------------------- stored-aggregate normalization --------------------- */
//
// `rayern_sync_state` can hold a payload written before a field existed (for
// example an accounts row from before `registrationsTrend` was added), or one
// written by an older producer. Serving such a row verbatim omitted required
// array fields and made the Metrics page call `.map` on `undefined`, which
// unmounted the whole React tree. Normalization here keeps the stored values
// that ARE present, defaults only the collection fields to empty arrays, and
// rejects a row whose required scalar counts are missing so the caller can
// fall back to the local registry instead of inventing numbers.

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function nullableCount(value: unknown): number | null {
  if (value === null || value === undefined) return null
  return count(value)
}

function normalizeTrend(value: unknown): Array<{ date: string; count: number }> {
  if (!Array.isArray(value)) return []
  const out: Array<{ date: string; count: number }> = []
  for (const entry of value) {
    if (!isRecord(entry)) continue
    const date = typeof entry.date === 'string' ? entry.date : null
    const n = count(entry.count)
    if (date === null || n === null) continue
    out.push({ date, count: n })
  }
  return out
}

function normalizePlanBreakdown(value: unknown): Array<{ plan: string; count: number }> {
  if (!Array.isArray(value)) return []
  const out: Array<{ plan: string; count: number }> = []
  for (const entry of value) {
    if (!isRecord(entry)) continue
    const plan = typeof entry.plan === 'string' && entry.plan ? entry.plan : null
    const n = count(entry.count)
    if (plan === null || n === null) continue
    out.push({ plan, count: n })
  }
  return out
}

function normalizeAccounts(value: unknown): AccountsAggregate | null {
  if (!isRecord(value)) return null
  const totalAccounts = count(value.totalAccounts)
  const newAccounts30d = count(value.newAccounts30d)
  const verifiedAccounts = count(value.verifiedAccounts)
  const unverifiedAccounts = count(value.unverifiedAccounts)
  if (
    totalAccounts === null ||
    newAccounts30d === null ||
    verifiedAccounts === null ||
    unverifiedAccounts === null
  ) {
    return null
  }
  return {
    totalAccounts,
    newAccounts30d,
    verifiedAccounts,
    unverifiedAccounts,
    deletedAccounts30d: nullableCount(value.deletedAccounts30d),
    deletionRequestsPending: nullableCount(value.deletionRequestsPending),
    registrationsTrend: normalizeTrend(value.registrationsTrend),
    planBreakdown: normalizePlanBreakdown(value.planBreakdown),
  }
}

function normalizeWorkspaces(value: unknown): WorkspacesAggregate | null {
  if (!isRecord(value)) return null
  const totalWorkspaces = count(value.totalWorkspaces)
  const newWorkspaces30d = count(value.newWorkspaces30d)
  const avgMembersPerWorkspace = count(value.avgMembersPerWorkspace)
  if (totalWorkspaces === null || newWorkspaces30d === null || avgMembersPerWorkspace === null) {
    return null
  }
  return {
    totalWorkspaces,
    newWorkspaces30d,
    avgMembersPerWorkspace,
    planBreakdown: normalizePlanBreakdown(value.planBreakdown),
  }
}

/** Reads the latest synchronized aggregates, if the pull-sync has stored any. */
async function readSyncedAggregates(): Promise<{
  accounts: AccountsAggregate | null
  workspaces: WorkspacesAggregate | null
  syncedAt: string | null
}> {
  const rows = await query<SyncedStateRow>(
    `SELECT key, payload, updated_at FROM rayern_sync_state WHERE key IN ('accounts', 'workspaces')`,
  )
  let accounts: AccountsAggregate | null = null
  let workspaces: WorkspacesAggregate | null = null
  let latest: Date | null = null
  for (const row of rows) {
    const updated = new Date(row.updated_at)
    if (Number.isFinite(updated.getTime()) && (latest === null || updated > latest)) latest = updated
    if (row.key === 'accounts') accounts = normalizeAccounts(row.payload)
    if (row.key === 'workspaces') workspaces = normalizeWorkspaces(row.payload)
  }
  return { accounts, workspaces, syncedAt: latest ? latest.toISOString() : null }
}

function accountCountsFromLocal(rows: Array<Record<string, string>>): {
  total: number
  new30d: number
  verified: number
  unverified: number
  deleted30d: number
} {
  const r = rows[0]
  return {
    total: Number(r?.total ?? 0),
    new30d: Number(r?.new30d ?? 0),
    verified: Number(r?.verified ?? 0),
    unverified: Number(r?.unverified ?? 0),
    deleted30d: Number(r?.deleted30d ?? 0),
  }
}

router.get('/overview', async (_req, res, next) => {
  try {
    const synced = await readSyncedAggregates()

    /* ------------------- Preferred source: synced aggregates ------------------ */
    if (synced.accounts) {
      const a = synced.accounts
      const w = synced.workspaces

      // Plan breakdown comes from the synced workspaces aggregate when present;
      // otherwise fall back to the synced accounts aggregate; otherwise the
      // local registry (dev only). Unknown plan names pass through untouched.
      let planEntries: Array<{ plan: string; count: number }> = []
      if (w) {
        planEntries = w.planBreakdown
      } else if (a.planBreakdown.length > 0) {
        planEntries = a.planBreakdown
      } else {
        planEntries = (await query<{ plan: string; count: string }>(
          `SELECT plan, COUNT(*)::text AS count FROM workspaces GROUP BY plan`,
        )).map((r) => ({ plan: r.plan, count: Number(r.count) }))
      }

      res.json({
        registeredAccounts: a.totalAccounts,
        newAccounts30d: a.newAccounts30d,
        verifiedAccounts: a.verifiedAccounts,
        unverifiedAccounts: a.unverifiedAccounts,
        deletedAccounts30d: a.deletedAccounts30d,
        deletionRequestsPending: a.deletionRequestsPending,
        // Workspaces are only known when the aggregate carried them; absent
        // workspace data is null (not a fabricated 0 total).
        totalWorkspaces: w?.totalWorkspaces ?? null,
        newWorkspaces30d: w?.newWorkspaces30d ?? null,
        // Null when the newest snapshot carried no workspaces aggregate — a
        // missing membership figure is unknown, never a measured 0 members.
        avgMembersPerWorkspace: w?.avgMembersPerWorkspace ?? null,
        registrationsTrend: a.registrationsTrend,
        planBreakdown: orderPlans(planEntries),
        dataSource: 'rayern-sync' as const,
        syncedAt: synced.syncedAt,
      })
      return
    }

    /* --------------- Fallback source: local dashboard registry ---------------- */
    const accountRows = await query<{
      total: string
      new30d: string
      verified: string
      unverified: string
      deleted30d: string
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE status <> 'closed')::text AS total,
         COUNT(*) FILTER (WHERE created_at >= now() - interval '30 days')::text AS new30d,
         COUNT(*) FILTER (WHERE verification = 'verified' AND status <> 'closed')::text AS verified,
         COUNT(*) FILTER (WHERE verification <> 'verified' AND status <> 'closed')::text AS unverified,
         COUNT(*) FILTER (WHERE status = 'closed' AND created_at >= now() - interval '30 days')::text AS deleted30d
       FROM accounts`,
    )
    const a = accountCountsFromLocal(accountRows)

    const pendingRows = await query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM accounts WHERE status = 'closed'`,
    )

    const workspaceRows = await query<{ total: string; new30d: string; avg_members: string }>(
      `SELECT
         COUNT(*)::text AS total,
         COUNT(*) FILTER (WHERE created_at >= now() - interval '30 days')::text AS new30d,
         COALESCE(ROUND(AVG(member_count)), 0)::text AS avg_members
       FROM workspaces`,
    )

    const trendDays = Math.min(Math.max(config.registrationTrendDays, 7), 365)
    const trendRows = await query<{ day: string; count: string }>(
      `SELECT to_char(d.day, 'YYYY-MM-DD') AS day, COUNT(a.id)::text AS count
       FROM generate_series(
         (now() - make_interval(days => $1 - 1))::date,
         now()::date,
         interval '1 day'
       ) AS d(day)
       LEFT JOIN accounts a
         ON a.created_at::date = d.day AND a.status <> 'closed'
       GROUP BY d.day
       ORDER BY d.day`,
      [trendDays],
    )

    const planRows = await query<{ plan: string; count: string }>(
      `SELECT plan, COUNT(*)::text AS count FROM workspaces GROUP BY plan`,
    )

    res.json({
      registeredAccounts: a.total,
      newAccounts30d: a.new30d,
      verifiedAccounts: a.verified,
      unverifiedAccounts: a.unverified,
      deletedAccounts30d: a.deleted30d,
      deletionRequestsPending: Number(pendingRows[0]?.count ?? 0),
      totalWorkspaces: Number(workspaceRows[0]?.total ?? 0),
      newWorkspaces30d: Number(workspaceRows[0]?.new30d ?? 0),
      avgMembersPerWorkspace:
        Number(workspaceRows[0]?.total ?? 0) > 0
          ? Number(workspaceRows[0]?.avg_members ?? 0)
          : null,
      registrationsTrend: trendRows.map((r) => ({ date: r.day, count: Number(r.count) })),
      planBreakdown: orderPlans(planRows.map((r) => ({ plan: r.plan, count: Number(r.count) }))),
      dataSource: 'local-registry' as const,
      syncedAt: null,
    })
  } catch (err) {
    next(err)
  }
})

export default router
