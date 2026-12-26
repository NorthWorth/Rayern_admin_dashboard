import { Card, CardBody, CardHeader } from '../components/ui/Card'
import { KpiCard } from '../components/KpiCard'
import { LoadingBlock, ErrorState, EmptyState } from '../components/ui/states'
import { VolumeBarChart } from '../components/charts'
import { TrendLineChart } from '../components/charts'
import { platformMetricsService } from '../services/platformMetrics'
import { useQuery } from '../hooks/useQuery'
import { usePageRefresh } from '../hooks/usePageRefresh'
import { formatCount, formatNumber, titleCase } from '../lib/utils'

/** Grammatical label for the pending-deletion count (0 / 1 / many). */
export function pendingRequestsLabel(count: number): string {
  if (count === 0) return 'No requests pending'
  return count === 1 ? '1 request pending' : `${formatNumber(count)} requests pending`
}

export function MetricsPage() {
  const q = useQuery(() => platformMetricsService.overview())
  usePageRefresh([q])

  // The service normalizes the payload, but the page still treats the
  // collection fields as possibly absent: an older snapshot without a
  // registrations series must render an empty state, never throw during
  // render (which used to blank the entire application).
  const registrationsTrend = Array.isArray(q.data?.registrationsTrend) ? q.data.registrationsTrend : []
  const planBreakdown = Array.isArray(q.data?.planBreakdown) ? q.data.planBreakdown : []

  return (
    <div className="mx-auto max-w-7xl space-y-6 p-6">
      {/*
        Aggregate platform view. This page is the single home for account and
        workspace totals that previously needed two full administrative pages;
        only counts Rayern actually reports are shown (null stays "—").
      */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3 xl:grid-cols-6">
        <KpiCard label="Registered accounts" value={q.data ? formatNumber(q.data.registeredAccounts) : '—'} />
        <KpiCard label="New accounts (30d)" value={q.data ? formatNumber(q.data.newAccounts30d) : '—'} tone="green" />
        <KpiCard
          label="Total workspaces"
          value={q.data ? formatCount(q.data.totalWorkspaces) : '—'}
          sub={q.data && q.data.totalWorkspaces === null ? 'not reported in this snapshot' : undefined}
        />
        <KpiCard
          label="New workspaces (30d)"
          value={q.data ? formatCount(q.data.newWorkspaces30d) : '—'}
          sub={q.data && q.data.newWorkspaces30d === null ? 'not reported in this snapshot' : undefined}
        />
        <KpiCard
          label="Avg workspace members"
          value={
            q.data
              ? q.data.avgMembersPerWorkspace === null
                ? '—'
                : q.data.avgMembersPerWorkspace.toFixed(1)
              : '—'
          }
          sub={q.data && q.data.avgMembersPerWorkspace === null ? 'not reported in this snapshot' : undefined}
        />
        {/* Missing/never-measured is "—", never a measured 0. */}
        <KpiCard
          label="Deletions (30d)"
          value={q.data ? formatCount(q.data.deletedAccounts30d) : '—'}
          tone="amber"
          sub={
            q.data && q.data.deletedAccounts30d === null
              ? 'Rayern does not track deletion accounting'
              : q.data && q.data.deletionRequestsPending !== null
                ? pendingRequestsLabel(q.data.deletionRequestsPending)
                : undefined
          }
        />
      </div>

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-3">
        <Card className="xl:col-span-2">
          <CardHeader title="New registrations" subtitle="New accounts created per day (90 days)" />
          <CardBody>
            {q.loading ? (
              <LoadingBlock rows={6} />
            ) : q.error ? (
              <ErrorState message={q.error} errorInfo={q.errorInfo} onRetry={q.refetch} />
            ) : q.data && registrationsTrend.length > 0 ? (
              <TrendLineChart
                data={registrationsTrend.map((d) => ({ time: d.date, count: d.count }))}
                dataKey="count"
                name="Registrations"
                unit=""
              />
            ) : q.data ? (
              <EmptyState
                title="No registration series"
                description="This snapshot carries account totals but no daily registration series, so there is nothing to chart yet."
              />
            ) : null}
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Account verification" subtitle="Verified vs unverified accounts" />
          <CardBody className="space-y-3">
            {q.loading ? (
              <LoadingBlock rows={3} />
            ) : q.error ? (
              <ErrorState message={q.error} errorInfo={q.errorInfo} onRetry={q.refetch} />
            ) : q.data ? (
              <>
                <VerificationBar
                  label="Verified"
                  count={q.data.verifiedAccounts}
                  total={q.data.registeredAccounts}
                  color="bg-emerald-600"
                />
                <VerificationBar
                  label="Unverified"
                  count={q.data.unverifiedAccounts}
                  total={q.data.registeredAccounts}
                  color="bg-amber-500"
                />
              </>
            ) : null}
          </CardBody>
        </Card>
      </div>

      <Card>
        <CardHeader title="Workspace plans" subtitle="Aggregate count of workspaces per plan tier" />
        <CardBody>
          {q.loading ? (
            <LoadingBlock rows={4} />
          ) : q.error ? (
            <ErrorState message={q.error} errorInfo={q.errorInfo} onRetry={q.refetch} />
          ) : q.data && planBreakdown.length > 0 ? (
            <VolumeBarChart
              data={planBreakdown.map((p) => ({ plan: titleCase(p.plan), count: p.count }))}
              xKey="plan"
              series={[{ key: 'count', name: 'Workspaces', color: '#40464f' }]}
            />
          ) : q.data ? (
            <EmptyState
              title="No plan breakdown"
              description="This snapshot did not include a workspace plan breakdown."
            />
          ) : null}
        </CardBody>
      </Card>
    </div>
  )
}

function VerificationBar({ label, count, total, color }: { label: string; count: number; total: number; color: string }) {
  const pct = total > 0 ? (count / total) * 100 : 0
  return (
    <div>
      <div className="flex items-baseline justify-between text-xs">
        <span className="font-medium text-ink-600">{label}</span>
        <span className="text-ink-500">
          <span className="font-semibold text-ink-900">{formatNumber(count)}</span> · {pct.toFixed(1)}%
        </span>
      </div>
      <div className="mt-1 h-2.5 w-full overflow-hidden rounded-full bg-ink-100">
        <div className={`h-full rounded-full ${color}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  )
}
