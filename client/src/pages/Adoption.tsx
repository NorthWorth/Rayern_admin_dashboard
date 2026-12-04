import { Card, CardBody, CardHeader } from '../components/ui/Card'
import { KpiCard } from '../components/KpiCard'
import { VolumeBarChart } from '../components/charts'
import { PageHeader, REPORTING_TIMEZONE } from '../components/PageHeader'
import { MetricNote, UnavailablePanel } from '../components/UnavailablePanel'
import { LoadingBlock, ErrorState } from '../components/ui/states'
import { Badge } from '../components/ui/Badge'
import { useQuery } from '../hooks/useQuery'
import { usePageRefresh } from '../hooks/usePageRefresh'
import { workspacesService } from '../services/workspaces'
import { platformMetricsService } from '../services/platformMetrics'
import { rayernService } from '../services/rayern'
import { formatCount, formatDate, formatNumber, rayernReasonText, timeAgo, titleCase } from '../lib/utils'

/**
 * Core Rayern modules. Workspace-level usage is measured per module (share of
 * workspaces that have used it at least once) — deliberately distinct from
 * event volumes such as "number of projects created".
 */
const MODULES: Array<{ name: string; level: 'workspace' | 'workspace-events'; note: string }> = [
  { name: 'Clients', level: 'workspace', note: 'Workspaces with at least one client record.' },
  { name: 'Leads', level: 'workspace', note: 'Workspaces with at least one lead record.' },
  { name: 'Projects', level: 'workspace', note: 'Workspaces with at least one project.' },
  { name: 'Tasks', level: 'workspace', note: 'Workspaces with at least one task.' },
  { name: 'Deliverables & reviews', level: 'workspace', note: 'Workspaces with a deliverable or review action.' },
  { name: 'Follow-ups', level: 'workspace', note: 'Workspaces with at least one follow-up.' },
  { name: 'Meetings', level: 'workspace', note: 'Workspaces with at least one meeting.' },
  { name: 'Notifications', level: 'workspace', note: 'Workspaces with generated notifications.' },
]

/**
 * Product adoption — which modules workspaces actually use.
 *
 * Module usage comes from Rayern's `moduleAdoption` block: for each module, the
 * number of workspaces with at least one persisted record, against the total
 * workspace count. Record existence is usage; viewing a module never counts. A
 * module Rayern cannot measure (follow-ups have no stored record) is reported
 * on its own with its reason, never as zero and never as "the whole table is
 * unmeasured".
 */
export function AdoptionPage() {
  const wsQ = useQuery(() => workspacesService.stats())
  const metricsQ = useQuery(() => platformMetricsService.overview())
  const instQ = useQuery(() => rayernService.blocks())
  usePageRefresh([wsQ, metricsQ, instQ])

  const adoption = instQ.data?.blocks.productAdoption ?? null
  const moduleAdoption = instQ.data?.blocks.moduleAdoption ?? null
  const workspaceAdoption = instQ.data?.analytics?.workspaceAdoption ?? null
  const cohortAdoption = instQ.data?.analytics?.cohortAdoption ?? null
  const workspaceHealth = instQ.data?.analytics?.workspaceHealth ?? null
  const adoptionReason = instQ.error
    ? `Instrumentation could not be loaded: ${instQ.error}`
    : rayernReasonText('not_reported')

  const total = wsQ.data?.total ?? null

  return (
    <div className="mx-auto max-w-7xl space-y-6 p-4 sm:p-6">
      <PageHeader
        title="Product adoption"
        description="Which of Rayern's core modules workspaces are actually using."
        footnote={`Reporting timezone: ${REPORTING_TIMEZONE} · adoption is measured at workspace level unless stated otherwise.${
          instQ.data?.syncedAt ? ` · instrumentation synced ${timeAgo(instQ.data.syncedAt)}` : ''
        }`}
      />

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <KpiCard
          label="Workspaces"
          value={wsQ.loading ? '—' : formatNumber(total ?? 0)}
          sub="Registered workspaces"
        />
        <KpiCard
          label="New workspaces · 30d"
          value={wsQ.loading ? '—' : formatNumber(wsQ.data?.newWorkspaces30d ?? 0)}
          sub="Registration window fixed at 30 days by the source"
        />
        <KpiCard
          label="Avg members / workspace"
          value={wsQ.loading ? '—' : String(wsQ.data?.avgMembersPerWorkspace ?? '—')}
          sub="From the workspace aggregate"
        />
        <KpiCard
          label="Modules reported"
          value={instQ.loading ? '—' : adoption ? String(adoption.modules.length) : '—'}
          sub="Entity-level totals from Rayern, not workspace adoption"
          tone={adoption ? 'default' : 'amber'}
        />
      </div>

      {/* -------- Entity-level records (Rayern `productAdoption` block) ------- */}
      <Card>
        <CardHeader
          title="Module records"
          subtitle="Total records and records created in the last 30 days, as reported by Rayern"
          actions={
            adoption === null ? <Badge tone="neutral">Awaiting sync</Badge> : <Badge tone="green">Rayern reported</Badge>
          }
        />
        <CardBody>
          {instQ.loading ? (
            <LoadingBlock rows={5} />
          ) : instQ.error ? (
            <ErrorState message={instQ.error} onRetry={instQ.refetch} />
          ) : adoption === null || !adoption.available || adoption.modules.length === 0 ? (
            <UnavailablePanel
              title="Module records"
              reason={adoptionReason}
              required="Rayern’s `productAdoption` metrics block inside GET /internal/dashboard-metrics."
            />
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-ink-200 bg-ivory-50 text-left text-[11px] font-semibold uppercase tracking-wide text-ink-500">
                      <th scope="col" className="px-3 py-2.5">Module</th>
                      <th scope="col" className="px-3 py-2.5 text-right">Total records</th>
                      <th scope="col" className="px-3 py-2.5 text-right">Created · 30d</th>
                      <th scope="col" className="px-3 py-2.5 text-right">Completed</th>
                    </tr>
                  </thead>
                  <tbody>
                    {adoption.modules.map((m) => (
                      <tr key={m.module} className="border-b border-ink-100 last:border-0">
                        <td className="px-3 py-2.5 font-medium capitalize text-ink-800">{titleCase(m.module)}</td>
                        <td className="px-3 py-2.5 text-right tabular-nums text-ink-700">{formatCount(m.total)}</td>
                        <td className="px-3 py-2.5 text-right tabular-nums text-ink-700">
                          {formatCount(m.created30d)}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums text-ink-700">
                          {m.completionReported ? formatCount(m.completed) : <span className="text-ink-400">n/a</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <MetricNote>
                These are entity record counts, not workspace adoption — a module's total records never tells you how
                many workspaces use it. Completion shows “n/a” where Rayern reports no completion concept for that
                entity, and “—” where the value is unavailable; neither is ever rendered as 0.
              </MetricNote>
            </>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader
          title="Module adoption"
          subtitle="Share of workspaces that have used each module at least once"
          actions={
            <Badge tone="neutral">Awaiting instrumentation</Badge>
          }
        />
        <CardBody>
          {wsQ.loading ? (
            <LoadingBlock rows={5} />
          ) : wsQ.error ? (
            <ErrorState message={wsQ.error} onRetry={wsQ.refetch} />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-ink-200 bg-ivory-50 text-left text-[11px] font-semibold uppercase tracking-wide text-ink-500">
                    <th scope="col" className="px-3 py-2.5">Module</th>
                    <th scope="col" className="px-3 py-2.5">Measurement level</th>
                    <th scope="col" className="px-3 py-2.5">Definition</th>
                    <th scope="col" className="px-3 py-2.5 text-right">Workspaces using it</th>
                    <th scope="col" className="px-3 py-2.5 text-right">Share</th>
                  </tr>
                </thead>
                <tbody>
                  {MODULES.map((m) => (
                    <tr key={m.name} className="border-b border-ink-100 last:border-0">
                      <td className="px-3 py-2.5 font-medium text-ink-800">{m.name}</td>
                      <td className="px-3 py-2.5 text-ink-600">{m.level === 'workspace' ? 'Workspace-level' : 'Event-level'}</td>
                      <td className="px-3 py-2.5 text-xs text-ink-500">{m.note}</td>
                      <td className="px-3 py-2.5 text-right text-ink-400">Not measured</td>
                      <td className="px-3 py-2.5 text-right text-ink-400">—</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <MetricNote>
            Workspaces registered: {total === null ? '—' : formatNumber(total)}. A module's *usage* count is a different
            metric from the number of records created (e.g. projects) and is never substituted for it.
          </MetricNote>
        </CardBody>
      </Card>

      {/* ---------------- Workspace adoption (Rayern `workspaceAdoption`) ---- */}
      <Card>
        <CardHeader
          title="Workspace adoption"
          subtitle="Workspaces whose owner produced meaningful product activity in the reporting window — entity existence alone is not adoption"
          actions={
            workspaceAdoption ? <Badge tone="green">Rayern reported</Badge> : <Badge tone="neutral">Awaiting sync</Badge>
          }
        />
        <CardBody className="space-y-4">
          {instQ.loading ? (
            <LoadingBlock rows={4} />
          ) : workspaceAdoption === null ? (
            <UnavailablePanel
              title="Workspace adoption"
              reason={
                instQ.error
                  ? `Instrumentation could not be loaded: ${instQ.error}`
                  : instQ.data?.analyticsUnavailable?.includes('workspaceAdoption')
                    ? 'Rayern reported this block as unavailable — its aggregation failed upstream for this snapshot.'
                    : rayernReasonText('not_reported')
              }
              required="Rayern’s `workspaceAdoption` analytics block (owner-derived activity per workspace)."
            />
          ) : (
            <>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <KpiCard
                  label="Adopting workspaces"
                  value={formatNumber(workspaceAdoption.totals.withMeaningfulActivity)}
                  sub={`of ${formatNumber(workspaceAdoption.totals.eligibleWorkspaces)} eligible`}
                />
                <KpiCard
                  label="Adoption rate"
                  value={
                    workspaceAdoption.adoptionRatePct === null ? '—' : `${workspaceAdoption.adoptionRatePct.toFixed(1)}%`
                  }
                  sub={`Meaningful activity in the last ${workspaceAdoption.window.activityDays} days`}
                />
                <KpiCard
                  label="Owner-derived attribution"
                  value={workspaceAdoption.ambiguousOwnerWorkspaces === 0 ? 'Exact' : 'Ambiguous'}
                  sub={`${formatNumber(workspaceAdoption.ambiguousOwnerWorkspaces)} workspace(s) share an owner`}
                  tone={workspaceAdoption.ambiguousOwnerWorkspaces === 0 ? 'green' : 'amber'}
                />
                <KpiCard
                  label="Entity context"
                  value={formatNumber(
                    Object.values(workspaceAdoption.entityContext ?? {}).reduce((sum, e) => sum + e.total, 0),
                  )}
                  sub="Records exist across modules — context only"
                />
              </div>

              {workspaceAdoption.weekly.length > 0 ? (
                <div>
                  <p className="mb-2 text-[11px] font-medium uppercase tracking-[0.12em] text-ink-500">
                    Adopting workspaces per week
                  </p>
                  <VolumeBarChart
                    data={workspaceAdoption.weekly.map((w) => ({ time: w.weekStart, count: w.adoptingWorkspaces }))}
                    xKey="time"
                    series={[{ key: 'count', name: 'Adopting workspaces', color: '#B69A67' }]}
                  />
                </div>
              ) : null}

              <MetricNote>
                Activity is owner-derived: Rayern entities carry an owner, not a workspace. The figures are exact for
                single-workspace owners; {formatNumber(workspaceAdoption.ambiguousOwnerWorkspaces)} workspace(s) belong to
                multi-workspace owners and cannot be attributed uniquely. Entity totals (clients, projects, tasks…) are shown as
                context and never counted as adoption. Definitions {workspaceAdoption.definitionsVersion}.
              </MetricNote>
            </>
          )}
        </CardBody>
      </Card>

      {/* -------------- Module adoption (Rayern `moduleAdoption`) ------------ */}
      <Card>
        <CardHeader
          title="Module adoption"
          subtitle="Share of workspaces that have used each module at least once"
          actions={
            moduleAdoption ? <Badge tone="green">Rayern reported</Badge> : <Badge tone="neutral">Awaiting sync</Badge>
          }
        />
        <CardBody className="space-y-4">
          {instQ.loading ? (
            <LoadingBlock rows={6} />
          ) : moduleAdoption === null ? (
            <UnavailablePanel
              title="Module adoption"
              reason={adoptionReason}
              required="Rayern’s `moduleAdoption` metrics block (per-module workspace counts against the workspace total)."
            />
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-ink-200 bg-ink-50/60 text-left text-[11px] font-semibold uppercase tracking-wide text-ink-500">
                      <th scope="col" className="px-4 py-2.5">Module</th>
                      <th scope="col" className="px-3 py-2.5 text-right">Workspaces using</th>
                      <th scope="col" className="px-3 py-2.5 text-right">Share of eligible</th>
                      <th scope="col" className="px-3 py-2.5">Definition</th>
                    </tr>
                  </thead>
                  <tbody>
                    {moduleAdoption.modules.map((m) => (
                      <tr key={m.module} className="border-b border-ink-100 last:border-0 align-top">
                        <td className="px-4 py-2.5 font-medium text-ink-900">{m.label}</td>
                        <td className="px-3 py-2.5 text-right tabular-nums text-ink-800">
                          {m.workspacesUsing === null ? '—' : formatNumber(m.workspacesUsing)}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums text-ink-800">
                          {m.usagePct === null ? '—' : `${m.usagePct.toFixed(1)}%`}
                        </td>
                        <td className="max-w-[24rem] px-3 py-2.5 text-xs text-ink-600">
                          {m.available ? (
                            m.reason ?? 'At least one stored record, counted once per workspace'
                          ) : (
                            <span className="text-amber-700">Not measurable: {m.reason}</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <MetricNote>
                Denominator: {moduleAdoption.eligibleWorkspaces === null ? '—' : formatNumber(moduleAdoption.eligibleWorkspaces)}{' '}
                workspaces. Usage is a persisted record per module — opening a page is never counted — and each workspace is
                counted once per module however many records it has. Follow-ups are reported separately because Rayern stores
                no follow-up record to count.
              </MetricNote>
            </>
          )}
        </CardBody>
      </Card>

      {/* ---------------- Cohort adoption (Rayern `cohortAdoption`) ---------- */}
      <Card>
        <CardHeader
          title="Adoption by registration cohort"
          subtitle="Share of each Monday-start registration cohort whose first meaningful action landed within 14 days"
          actions={
            cohortAdoption ? (
              <Badge tone={cohortAdoption.immatureCohorts === 0 ? 'green' : 'neutral'}>
                {cohortAdoption.matureCohorts} of {cohortAdoption.cohorts.length} matured
              </Badge>
            ) : (
              <Badge tone="neutral">Awaiting sync</Badge>
            )
          }
        />
        <CardBody>
          {instQ.loading ? (
            <LoadingBlock rows={4} />
          ) : cohortAdoption === null ? (
            <UnavailablePanel
              title="Adoption by registration cohort"
              reason={
                instQ.error
                  ? `Instrumentation could not be loaded: ${instQ.error}`
                  : instQ.data?.analyticsUnavailable?.includes('cohortAdoption')
                    ? 'Rayern reported this block as unavailable — its aggregation failed upstream for this snapshot.'
                    : rayernReasonText('not_reported')
              }
              required="Rayern’s `cohortAdoption` analytics block."
            />
          ) : cohortAdoption.cohorts.length === 0 ? (
            <p className="text-sm text-ink-500">No registration cohorts fall inside the reporting window.</p>
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-ink-200 bg-ivory-50 text-left text-[11px] font-semibold uppercase tracking-wide text-ink-500">
                      <th scope="col" className="px-3 py-2.5">Cohort week</th>
                      <th scope="col" className="px-3 py-2.5 text-right">Cohort size</th>
                      <th scope="col" className="px-3 py-2.5 text-right">First action</th>
                      <th scope="col" className="px-3 py-2.5 text-right">Activated ≤14d</th>
                      <th scope="col" className="px-3 py-2.5 text-right">Median days</th>
                      <th scope="col" className="px-3 py-2.5 text-right">Adoption</th>
                      <th scope="col" className="px-3 py-2.5">State</th>
                    </tr>
                  </thead>
                  <tbody>
                    {cohortAdoption.cohorts.map((cohort) => (
                      <tr key={cohort.weekStart} className="border-b border-ink-100 last:border-0">
                        <td className="px-3 py-2.5 font-medium text-ink-800">{formatDate(cohort.weekStart)}</td>
                        <td className="px-3 py-2.5 text-right tabular-nums text-ink-700">
                          {formatCount(cohort.cohortSize)}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums text-ink-700">
                          {cohort.observationComplete ? formatCount(cohort.usersWithFirstAction) : <span className="text-ink-400">—</span>}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums text-ink-700">
                          {cohort.observationComplete ? formatCount(cohort.usersActivatedWithin14d) : <span className="text-ink-400">—</span>}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums text-ink-700">
                          {cohort.medianDaysToFirstAction === null ? '—' : cohort.medianDaysToFirstAction.toFixed(1)}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums text-ink-800">
                          {cohort.adoptionRatePct === null ? '—' : `${cohort.adoptionRatePct.toFixed(1)}%`}
                        </td>
                        <td className="px-3 py-2.5">
                          {cohort.observationComplete ? (
                            <Badge tone="green">Observed</Badge>
                          ) : (
                            <Badge tone="neutral">Immature</Badge>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <MetricNote>
                Only fully observed cohorts receive a rate. An immature cohort shows “—” because its 14-day milestone window has
                not elapsed — that is missing data, not 0% adoption. Overall adoption:{' '}
                {cohortAdoption.overallAdoptionRatePct === null ? '—' : `${cohortAdoption.overallAdoptionRatePct.toFixed(1)}%`}{' '}
                across {cohortAdoption.matureCohorts} mature cohort(s) · definitions {cohortAdoption.definitionsVersion}.
              </MetricNote>
            </>
          )}
        </CardBody>
      </Card>

      {/* ---------------- Workspace health (Rayern `workspaceHealth`) -------- */}
      <Card>
        <CardHeader
          title="Workspace health"
          subtitle="Active, inactive, new and unknown workspaces, with the exact duration buckets Rayern reports"
          actions={
            workspaceHealth ? <Badge tone="green">Rayern reported</Badge> : <Badge tone="neutral">Awaiting sync</Badge>
          }
        />
        <CardBody className="space-y-4">
          {instQ.loading ? (
            <LoadingBlock rows={4} />
          ) : workspaceHealth === null ? (
            <UnavailablePanel
              title="Workspace health"
              reason={
                instQ.error
                  ? `Instrumentation could not be loaded: ${instQ.error}`
                  : instQ.data?.analyticsUnavailable?.includes('workspaceHealth')
                    ? 'Rayern reported this block as unavailable — its aggregation failed upstream for this snapshot.'
                    : rayernReasonText('not_reported')
              }
              required="Rayern’s `workspaceHealth` analytics block."
            />
          ) : (
            <>
              <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
                <KpiCard
                  label="Active"
                  value={formatNumber(workspaceHealth.activeWorkspaces)}
                  sub={`Activity within ${workspaceHealth.window.inactivityDays} days`}
                  tone="green"
                />
                <KpiCard
                  label="Inactive"
                  value={formatNumber(workspaceHealth.inactiveWorkspaces)}
                  sub="No owner activity for 30+ days"
                  tone="amber"
                />
                <KpiCard
                  label="New · no activity yet"
                  value={formatNumber(workspaceHealth.newWorkspacesNoActivity)}
                  sub="Younger than 30 days — not inactive"
                />
                <KpiCard
                  label="Unknown history"
                  value={formatNumber(workspaceHealth.unknownNoActivityHistory)}
                  sub="No activity evidence at all — not inactive"
                />
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-ink-200 bg-ivory-50 text-left text-[11px] font-semibold uppercase tracking-wide text-ink-500">
                      <th scope="col" className="px-3 py-2.5">Duration since last activity</th>
                      <th scope="col" className="px-3 py-2.5">Bucket</th>
                      <th scope="col" className="px-3 py-2.5 text-right">Workspaces</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[
                      ['0–7 days', 'active_0_7d'],
                      ['8–30 days', 'active_8_30d'],
                      ['31–60 days', 'inactive_31_60d'],
                      ['61–90 days', 'inactive_61_90d'],
                      ['Over 90 days', 'inactive_over_90d'],
                    ].map(([label, key]) => (
                      <tr key={key} className="border-b border-ink-100 last:border-0">
                        <td className="px-3 py-2.5 text-ink-800">{label}</td>
                        <td className="px-3 py-2.5 font-mono text-xs text-ink-500">{key}</td>
                        <td className="px-3 py-2.5 text-right tabular-nums text-ink-700">
                          {formatNumber(workspaceHealth.byDuration[key as keyof typeof workspaceHealth.byDuration])}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <MetricNote>
                The five buckets are an exhaustive partition of active + inactive workspaces:{' '}
                {formatNumber(workspaceHealth.activeWorkspaces + workspaceHealth.inactiveWorkspaces)} classified workspaces.{' '}
                New and unknown workspaces are deliberately excluded from the buckets and never counted as inactive. Inactivity
                rate {workspaceHealth.inactivityRatePct === null ? '—' : `${workspaceHealth.inactivityRatePct.toFixed(1)}%`} =
                inactive ÷ (active + inactive); unknown workspaces are excluded. Measured {timeAgo(workspaceHealth.generatedAt)} ·
                definitions {workspaceHealth.definitionsVersion}.
              </MetricNote>
            </>
          )}
        </CardBody>
      </Card>

      <div className="rounded-lg border border-ink-200 bg-white px-4 py-3 text-sm text-ink-600">
        <p className="font-medium text-ink-800">Related</p>
        <p className="mt-1 text-xs">
          Workspace registrations and plan mix live on the <span className="font-medium text-ink-700">Workspaces</span> page
          ({wsQ.data ? formatNumber(wsQ.data.total) : '—'} total, plans:{' '}
          {(metricsQ.data?.planBreakdown ?? []).map((p) => titleCase(p.plan)).join(', ') || 'none recorded'}).
        </p>
      </div>
    </div>
  )
}
