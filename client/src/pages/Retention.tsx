import { useMemo, useState } from 'react'
import { Card, CardBody, CardHeader } from '../components/ui/Card'
import { KpiCard } from '../components/KpiCard'
import { PageHeader, PeriodSelector, REPORTING_TIMEZONE } from '../components/PageHeader'
import { MetricNote, UnavailablePanel } from '../components/UnavailablePanel'
import { LoadingBlock, EmptyState, ErrorState } from '../components/ui/states'
import { Badge } from '../components/ui/Badge'
import { TrendLineChart, VolumeBarChart } from '../components/charts'
import { useQuery } from '../hooks/useQuery'
import { usePageRefresh } from '../hooks/usePageRefresh'
import { platformMetricsService } from '../services/platformMetrics'
import { rayernService } from '../services/rayern'
import { groupByMonth, summariseTrend, completeDailySeries } from '../lib/period'
import { formatDate, formatCount, formatNumber, rayernReasonText, timeAgo, titleCase } from '../lib/utils'
import type { QualifiedEngagementBlock } from '../lib/types'

/**
 * Retention & engagement.
 *
 * ONE authoritative active-user definition: the qualified weighted score →
 * qualification → DAU/WAU/MAU. Any-event counts are diagnostic data on the
 * backend and are never displayed as active users here.
 * Anything Rayern does not report stays "—" with the reason, never a 0.
 */
export function RetentionPage() {
  const [period, setPeriod] = useState<7 | 30 | 90>(30)
  const metricsQ = useQuery(() => platformMetricsService.overview())
  const instQ = useQuery(() => rayernService.blocks())
  usePageRefresh([metricsQ, instQ])

  const engagement = instQ.data?.blocks.engagement ?? null
  const qualified = engagement?.qualified ?? null
  const dayN = instQ.data?.analytics?.retention ?? null
  const ttfa = instQ.data?.analytics?.timeToFirstActivity ?? null
  const engagementReceived = instQ.data?.received.includes('engagement') ?? false
  const engagementReason = instQ.error
    ? `Instrumentation could not be loaded: ${instQ.error}`
    : engagementReceived && engagement === null
      ? 'Rayern reported this block as unavailable for this period — its aggregation failed upstream.'
      : rayernReasonText(engagement === null ? 'not_reported' : engagement.reason)

  const matureCohorts = engagement?.cohorts.filter((c) => c.mature) ?? []
  const latestMature = matureCohorts.length > 0 ? matureCohorts[matureCohorts.length - 1] : null

  // Headline figures come from the qualified block only. When it is absent or
  // unavailable the value is "—" with the reason, never an any-event count.
  const qualifiedValue = (metric: QualifiedEngagementBlock['dau']) => formatCount(metric?.value ?? null)
  const qualifiedSub = (metric: QualifiedEngagementBlock['dau'], label: string) =>
    metric?.provisional ? `${label} · period in progress` : label

  const series = useMemo(() => completeDailySeries(metricsQ.data?.registrationsTrend ?? []), [metricsQ.data])
  const summary = useMemo(() => summariseTrend(series, period), [series, period])
  const monthly = useMemo(() => groupByMonth(series), [series])

  return (
    <div className="mx-auto max-w-7xl space-y-6 p-4 sm:p-6">
      <PageHeader
        title="Retention & engagement"
        description="Returning usage, active-user counts and cohort durability."
        actions={<PeriodSelector value={period} onChange={setPeriod} />}
        footnote={`Reporting timezone: ${REPORTING_TIMEZONE} · cohorts are Monday-start UTC registration weeks (Rayern's cohort definition), not calendar months.${
          instQ.data?.syncedAt ? ` · instrumentation synced ${timeAgo(instQ.data.syncedAt)}` : ''
        }`}
      />

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {engagement !== null && engagement.available ? (
          <>
            <KpiCard
              label="DAU"
              value={qualifiedValue(qualified?.dau ?? null)}
              sub={qualifiedSub(qualified?.dau ?? null, 'Qualified · today (UTC)')}
              note={qualified ? undefined : 'Qualified engagement is unavailable in this snapshot'}
            />
            <KpiCard
              label="WAU"
              value={qualifiedValue(qualified?.wau ?? null)}
              sub={qualifiedSub(qualified?.wau ?? null, 'Qualified · 3+ days this Mon–Sun week')}
              note={qualified ? undefined : 'Qualified engagement is unavailable in this snapshot'}
            />
            <KpiCard
              label="MAU"
              value={qualifiedValue(qualified?.mau ?? null)}
              sub={qualifiedSub(qualified?.mau ?? null, 'Qualified · 15+ days this month')}
              note={qualified ? undefined : 'Qualified engagement is unavailable in this snapshot'}
            />
            <KpiCard
              label="Latest matured cohort"
              value={latestMature?.retentionPct != null ? `${latestMature.retentionPct.toFixed(1)}%` : '—'}
              sub={
                latestMature
                  ? `Week of ${formatDate(latestMature.weekStart)} · next-week retention`
                  : 'No weekly cohort has fully elapsed yet'
              }
              note={
                latestMature
                  ? undefined
                  : `Only ${matureCohorts.length} of ${engagement.cohorts.length} cohorts matured — the rest are not 0%`
              }
            />
          </>
        ) : (
          <>
            {[
              {
                label: 'DAU',
                reason: 'Qualified daily active users need weighted per-day activity scores.',
              },
              {
                label: 'WAU',
                reason: 'Qualified weekly active users need weighted per-day activity scores.',
              },
              {
                label: 'MAU',
                reason: 'Qualified monthly active users need weighted per-day activity scores.',
              },
              { label: 'Day-7 retention', reason: 'Retention needs returning-activity records per cohort.' },
            ].map((m) => (
              <div key={m.label} className="rounded-lg border border-dashed border-ink-300 bg-ivory-50 px-4 py-3.5">
                <p className="text-[11px] font-medium uppercase tracking-[0.12em] text-ink-500">{m.label}</p>
                <p className="mt-1.5 font-display text-3xl leading-none text-ink-300">—</p>
                <p className="mt-2 text-xs leading-relaxed text-ink-600">
                  Not measured. {instQ.loading ? 'Loading instrumentation…' : engagementReason}
                </p>
              </div>
            ))}
          </>
        )}
      </div>

      {/* ---- Qualified engagement (weighted score → qualification) --------- */}
      <QualifiedEngagementCard qualified={qualified} loading={instQ.loading} error={instQ.error} />

      {/* ---- Authoritative day-N retention (Rayern `retention` block) ------- */}
      <Card>
        <CardHeader
          title="Day-N retention"
          subtitle="Accounts with a meaningful activity day exactly N days after their registration day, grouped by Monday-start UTC registration week"
          actions={
            dayN && dayN.available ? (
              <Badge tone="amber">Provisional — definition not approved</Badge>
            ) : (
              <Badge tone="neutral">Awaiting sync</Badge>
            )
          }
        />
        <CardBody className="space-y-4">
          {instQ.loading ? (
            <LoadingBlock rows={4} />
          ) : dayN === null || !dayN.available ? (
            <UnavailablePanel
              title="Day-N retention"
              reason={
                instQ.error
                  ? `Instrumentation could not be loaded: ${instQ.error}`
                  : instQ.data?.analyticsUnavailable?.includes('retention')
                    ? 'Rayern reported this block as unavailable — the retention aggregation failed upstream for this snapshot.'
                    : dayN === null
                      ? rayernReasonText('not_reported')
                      : rayernReasonText(dayN.reason)
              }
              required="Rayern’s `retention` analytics block (activity days relative to each account's registration day)."
            />
          ) : (
            <>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                {(['d1', 'd7', 'd30'] as const).map((key) => {
                  const row = dayN.summary[key]
                  const label = key.toUpperCase().replace('D', 'D')
                  return (
                    <KpiCard
                      key={key}
                      label={`${label} retention`}
                      value={row.retentionPct === null ? '—' : `${row.retentionPct.toFixed(1)}%`}
                      sub={
                        row.retainedUsers === null
                          ? `${formatCount(row.cohortMembersConsidered)} cohort members · observation incomplete`
                          : `${formatCount(row.retainedUsers)} of ${formatCount(row.cohortMembersConsidered)} cohort members`
                      }
                      note={row.insufficientObservation ? 'No cohort has reached this day yet — not a 0% result' : undefined}
                      tone={row.insufficientObservation ? 'amber' : 'default'}
                    />
                  )
                })}
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-ink-200 bg-ivory-50 text-left text-[11px] font-semibold uppercase tracking-wide text-ink-500">
                      <th scope="col" className="px-3 py-2.5">Cohort week</th>
                      <th scope="col" className="px-3 py-2.5 text-right">Cohort size</th>
                      <th scope="col" className="px-3 py-2.5 text-right">D1</th>
                      <th scope="col" className="px-3 py-2.5 text-right">D7</th>
                      <th scope="col" className="px-3 py-2.5 text-right">D30</th>
                      <th scope="col" className="px-3 py-2.5">Observation</th>
                    </tr>
                  </thead>
                  <tbody>
                    {dayN.cohorts.map((cohort) => {
                      const cell = (day: 'd1' | 'd7' | 'd30') => {
                        if (!cohort.observationComplete[day]) return <span className="text-ink-400">immature</span>
                        const pct = cohort.retentionPct[day]
                        return pct === null ? '—' : `${pct.toFixed(1)}%`
                      }
                      const complete = ['d1', 'd7', 'd30'].every((d) => cohort.observationComplete[d])
                      return (
                        <tr key={cohort.weekStart} className="border-b border-ink-100 last:border-0">
                          <td className="px-3 py-2.5 font-medium text-ink-800">{formatDate(cohort.weekStart)}</td>
                          <td className="px-3 py-2.5 text-right tabular-nums text-ink-700">
                            {formatCount(cohort.cohortSize)}
                          </td>
                          <td className="px-3 py-2.5 text-right tabular-nums text-ink-700">{cell('d1')}</td>
                          <td className="px-3 py-2.5 text-right tabular-nums text-ink-700">{cell('d7')}</td>
                          <td className="px-3 py-2.5 text-right tabular-nums text-ink-700">{cell('d30')}</td>
                          <td className="px-3 py-2.5">
                            {complete ? <Badge tone="green">Fully observed</Badge> : <Badge tone="neutral">Immature</Badge>}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>

              <MetricNote>
                Dn means “had at least one meaningful activity day exactly n calendar days after registration”. “Immature” means
                that day has not fully elapsed for every member of the cohort — it is missing data, never 0%. Window:{' '}
                {dayN.window.cohortDays} days of registrations, days {dayN.window.retentionDays.join(', ')} · definitions{' '}
                {dayN.definitionsVersion}. These are not the same metric as the Monday-start next-week cohorts below.
              </MetricNote>
            </>
          )}
        </CardBody>
      </Card>

      {engagement !== null && engagement.available ? (
        <>
          {engagement.dailyActiveUsers.length > 0 ? (
            <Card>
              <CardHeader
                title="Qualified daily active users"
                subtitle="Users reaching the daily engagement threshold per UTC day — 30-day series"
              />
              <CardBody>
                <TrendLineChart
                  data={engagement.dailyActiveUsers.map((d) => ({ time: d.date, count: d.count }))}
                  dataKey="count"
                  name="Qualified DAU"
                  color="#B69A67"
                  unit=""
                />
                <MetricNote>
                  Uses the same qualified definition as the DAU figure above. Days with no qualifying users are a
                  measured zero. Rayern’s instrumentation coverage starts when events began being emitted, so earlier
                  history does not exist and is never estimated.
                </MetricNote>
              </CardBody>
            </Card>
          ) : null}

          <Card>
            <CardHeader
              title="Weekly retention cohorts"
              subtitle="Monday-start registration cohorts with next-week retention"
              actions={
                <Badge tone={matureCohorts.length > 0 ? 'green' : 'neutral'}>
                  {matureCohorts.length} of {engagement.cohorts.length} matured
                </Badge>
              }
            />
            <CardBody>
              {engagement.cohorts.length === 0 ? (
                <EmptyState title="No cohorts" description="No weekly registration cohorts were returned." />
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-ink-200 bg-ivory-50 text-left text-[11px] font-semibold uppercase tracking-wide text-ink-500">
                        <th scope="col" className="px-3 py-2.5">Cohort week</th>
                        <th scope="col" className="px-3 py-2.5 text-right">Registered</th>
                        <th scope="col" className="px-3 py-2.5 text-right">Returned next week</th>
                        <th scope="col" className="px-3 py-2.5 text-right">Retention</th>
                        <th scope="col" className="px-3 py-2.5">State</th>
                      </tr>
                    </thead>
                    <tbody>
                      {engagement.cohorts.map((c) => (
                        <tr key={c.weekStart} className="border-b border-ink-100 last:border-0">
                          <td className="px-3 py-2.5 font-medium text-ink-800">{formatDate(c.weekStart)}</td>
                          <td className="px-3 py-2.5 text-right tabular-nums text-ink-700">{formatCount(c.size)}</td>
                          <td className="px-3 py-2.5 text-right tabular-nums text-ink-700">
                            {formatCount(c.retainedNextWeek)}
                          </td>
                          <td className="px-3 py-2.5 text-right tabular-nums text-ink-800">
                            {c.retentionPct !== null ? `${c.retentionPct.toFixed(1)}%` : '—'}
                          </td>
                          <td className="px-3 py-2.5">
                            {c.mature ? (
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
              )}
              <MetricNote>
                Retention is next-week return within the cohort. This definition is implemented but not approved as a
                business KPI: it counts any activity event, including a login, so it is not comparable with day-N
                retention or activation. An immature cohort shows “—” because its observation window has not elapsed —
                that is missing data, not a 0% result.
              </MetricNote>
            </CardBody>
          </Card>
        </>
      ) : instQ.loading ? (
        <Card>
          <CardBody>
            <LoadingBlock rows={5} />
          </CardBody>
        </Card>
      ) : (
        <UnavailablePanel
          title="Engagement (DAU / WAU / MAU and cohort retention)"
          reason={engagementReason}
          required="Rayern’s `engagement` metrics block, built from the activity stream, synchronized by the pull-sync worker."
        />
      )}

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-3">
        <Card className="xl:col-span-2">
          <CardHeader
            title="Registration cohorts"
            subtitle="Accounts registered per UTC month — cohort size only, not retention"
            actions={
              <span className="rounded border border-sand-300 bg-sand-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-ink-700">
                Size only
              </span>
            }
          />
          <CardBody>
            {metricsQ.loading ? (
              <LoadingBlock rows={5} />
            ) : metricsQ.error ? (
              <ErrorState message={metricsQ.error} errorInfo={metricsQ.errorInfo} onRetry={metricsQ.refetch} />
            ) : monthly.length === 0 ? (
              <EmptyState title="No cohort data" description="Registration data has not been synchronized." />
            ) : (
              <>
                <VolumeBarChart
                  data={monthly.map((m) => ({ time: m.date, count: m.count }))}
                  xKey="time"
                  series={[{ key: 'count', name: 'Registrations', color: '#B69A67' }]}
                />
                <MetricNote>
                  These are cohort sizes from registration dates. Retention inside a cohort (how many came back) is not
                  measurable, so no survival percentage is shown.
                </MetricNote>
              </>
            )}
          </CardBody>
        </Card>

        <div className="space-y-4">
          <KpiCard
            label={`New registrations · ${period}d`}
            value={metricsQ.loading ? '—' : formatNumber(summary.total)}
            sub={summary.previousTotal === null ? 'No preceding-period coverage' : `Previous: ${formatNumber(summary.previousTotal)}`}
            delta={summary.delta}
          />
          <div className="rounded-lg border border-ink-200 bg-white px-4 py-3 text-xs text-ink-600">
            <p className="font-medium text-ink-800">New vs returning active users</p>
            <p className="mt-1 leading-relaxed">
              Shown on the <span className="font-medium text-ink-700">Acquisition</span> page, where the active-owner split is
              reported alongside the funnel.
            </p>
          </div>
          <Card>
            <CardHeader
              title="Time to first meaningful activity"
              subtitle="Registration → first qualifying product action"
            />
            <CardBody>
              {instQ.loading ? (
                <LoadingBlock rows={3} />
              ) : ttfa === null ? (
                <UnavailablePanel
                  title="Time to first meaningful activity"
                  reason={
                    instQ.error
                      ? `Instrumentation could not be loaded: ${instQ.error}`
                      : instQ.data?.analyticsUnavailable?.includes('timeToFirstActivity')
                        ? 'Rayern reported this block as unavailable — its aggregation failed upstream for this snapshot.'
                        : rayernReasonText('not_reported')
                  }
                  required="Rayern’s `timeToFirstActivity` analytics block."
                />
              ) : (
                <>
                  <dl className="space-y-2 text-sm">
                    <div className="flex items-center justify-between gap-3">
                      <dt className="text-ink-600">Median days</dt>
                      <dd className="font-medium tabular-nums text-ink-900">
                        {ttfa.medianDays === null ? '—' : `${ttfa.medianDays.toFixed(1)}`}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <dt className="text-ink-600">Average / p90 days</dt>
                      <dd className="font-medium tabular-nums text-ink-900">
                        {ttfa.averageDays === null ? '—' : ttfa.averageDays.toFixed(1)} /{' '}
                        {ttfa.p90Days === null ? '—' : ttfa.p90Days.toFixed(1)}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <dt className="text-ink-600">Users with first activity</dt>
                      <dd className="font-medium tabular-nums text-ink-900">
                        {formatCount(ttfa.usersWithQualifyingAction)} of {formatCount(ttfa.eligibleUsers)}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-3">
                      <dt className="text-ink-600">No qualifying activity</dt>
                      <dd className="font-medium tabular-nums text-ink-900">
                        {formatCount(ttfa.usersWithoutQualifyingAction)}
                      </dd>
                    </div>
                  </dl>
                  <MetricNote>
                    Users without activity are counted separately — they are never treated as 0 days.
                    {ttfa.pendingObservationUsers > 0
                      ? ` ${formatCount(ttfa.pendingObservationUsers)} registered within the last day and are still pending observation.`
                      : ''}{' '}
                    {(() => {
                      const mature = ttfa.byCohort.filter((c) => c.observationComplete)
                      const immature = ttfa.byCohort.length - mature.length
                      return `${mature.length} of ${ttfa.byCohort.length} cohorts are fully observed${
                        immature > 0 ? `; ${immature} still inside their ${ttfa.window.observationDays ?? 14}-day window` : ''
                      }.`
                    })()}{' '}
                    {ttfa.samples} samples · definitions {ttfa.definitionsVersion}.
                  </MetricNote>
                </>
              )}
            </CardBody>
          </Card>
        </div>
      </div>

      <Card>
        <CardHeader title="Metric definitions" subtitle="How each metric on this page is (or would be) defined" />
        <CardBody>
          <dl className="grid gap-3 text-sm sm:grid-cols-2">
            {[
              ['DAU / WAU / MAU (qualified)', 'One authoritative definition: a day qualifies at the approved weighted threshold. DAU = qualified users today, WAU = 3+ qualifying days in a Mon–Sun UTC week, MAU = 15+ qualifying days in a UTC calendar month.'],
              ['Engagement bands', 'Registered accounts split by qualifying days in the calendar month: 0–14 below threshold, 15–19 qualified, 20–24 highly consistent, 25+ very consistent. Each account is counted once.'],
              ['Day-N retention', 'Share of a registration cohort returning the following week; immature cohorts show “—” until the window elapses.'],
              ['Reporting timezone', 'UTC for every boundary, matching how the backend buckets dates.'],
            ].map(([term, def]) => (
              <div key={term} className="rounded-md border border-ink-200 bg-ivory-50 px-3 py-2.5">
                <dt className="text-xs font-semibold uppercase tracking-wide text-ink-500">{term}</dt>
                <dd className="mt-1 text-xs leading-relaxed text-ink-600">{def}</dd>
              </div>
            ))}
          </dl>
          <MetricNote>
            Active-user and cohort figures come from Rayern’s activity events (best-effort emission, 180-day retention),
            so they cover only the period since instrumentation began. Historical values before that do not exist and are
            never estimated.
          </MetricNote>
        </CardBody>
      </Card>

      <div className="rounded-lg border border-ink-200 bg-white px-4 py-3 text-xs text-ink-500">
        Known-good proxy for growth (not retention): {titleCase(series.length > 0 ? 'registrations' : 'no data')} over the
        selected window is shown on the <span className="font-medium text-ink-700">Acquisition</span> page.
      </div>
    </div>
  )
}

/**
 * Qualified engagement: weighted daily score → daily qualification →
 * DAU / WAU / MAU, plus monthly engagement bands. This is the authoritative
 * active-user definition; only an incomplete calendar period is provisional.
 */
function QualifiedEngagementCard({
  qualified,
  loading,
  error,
}: {
  qualified: QualifiedEngagementBlock | null
  loading: boolean
  error: string | null
}) {
  const metricDelta = (metric: QualifiedEngagementBlock['dau']) => {
    if (!metric || metric.value === null || metric.previousValue === null) return null
    return { absolute: metric.value - metric.previousValue, pct: metric.deltaPct }
  }

  const metricSub = (metric: QualifiedEngagementBlock['dau'], periodLabel: string) => {
    if (!metric) return periodLabel
    const rate = metric.ratePct === null ? 'rate unavailable' : `${metric.ratePct.toFixed(1)}% of registered users`
    return `${rate} · ${periodLabel}`
  }

  return (
          <Card>
        <CardHeader
          title="Qualified engagement"
          subtitle="The authoritative DAU/WAU/MAU definition: weighted daily score with entity de-duplication and per-type daily caps"
          actions={<Badge tone="green">Approved definition</Badge>}
        />
      <CardBody className="space-y-4">
        {loading ? (
          <LoadingBlock rows={4} />
        ) : qualified === null ? (
          <UnavailablePanel
            title="Qualified engagement"
            reason={
              error
                ? `Instrumentation could not be loaded: ${error}`
                : 'This snapshot does not include Rayern’s qualified-engagement block yet.'
            }
            required="Rayern’s `engagement.qualifiedEngagement` block (weighted daily scores persisted in `engagementdaily`)."
          />
        ) : !qualified.available ? (
          <UnavailablePanel
            title="Qualified engagement"
            reason={rayernReasonText(qualified.reason)}
            required="Per-user activity days. Nothing is shown until real qualifying activity exists — no counts are estimated."
          />
        ) : (
          <>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <KpiCard
                label="Registered users"
                value={formatCount(qualified.registeredUsers)}
                sub="Denominator for every qualification rate"
              />
              <KpiCard
                label="Qualified DAU"
                value={formatCount(qualified.dau?.value ?? null)}
                sub={metricSub(qualified.dau, 'today (UTC)')}
                delta={metricDelta(qualified.dau)}
                note={qualified.dau?.provisional ? 'Day in progress — provisional' : undefined}
              />
              <KpiCard
                label="Qualified WAU"
                value={formatCount(qualified.wau?.value ?? null)}
                sub={metricSub(qualified.wau, `${qualified.wauMinDays ?? 3}+ qualifying days · Mon–Sun week`)}
                delta={metricDelta(qualified.wau)}
                note={qualified.wau?.provisional ? 'Week in progress — provisional' : undefined}
              />
              <KpiCard
                label="Qualified MAU"
                value={formatCount(qualified.mau?.value ?? null)}
                sub={metricSub(qualified.mau, `${qualified.mauMinDays ?? 15}+ qualifying days · calendar month`)}
                delta={metricDelta(qualified.mau)}
                note={qualified.mau?.provisional ? 'Month in progress — provisional' : undefined}
              />
            </div>

            <MetricNote>
              A day qualifies at {qualified.dailyThreshold ?? '—'} weighted points. A login alone scores 0.1 point and can
              never qualify a day; repeated events for the same record count once and each event type is capped per day. One
              user is counted once per period. Comparison arrows use the previous day / Monday–Sunday week / calendar month.
              Timezone: {qualified.timezone ?? 'UTC'}.
            </MetricNote>

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {[qualified.monthlyBands?.current ?? null, qualified.monthlyBands?.previous ?? null].map((period, index) => (
                <div key={period?.month ?? `period-${index}`} className="rounded-lg border border-ink-200 bg-white p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-sm font-medium text-ink-800">
                      {period?.month ? `Engagement bands · ${period.month}` : index === 0 ? 'Engagement bands · current month' : 'Engagement bands · previous month'}
                    </p>
                    {period ? (
                      <Badge tone={period.provisional ? 'amber' : 'green'}>
                        {period.provisional ? 'Provisional' : 'Complete'}
                      </Badge>
                    ) : null}
                  </div>
                  {period === null ? (
                    <p className="mt-2 text-xs text-ink-500">No band data in this snapshot.</p>
                  ) : (
                    <>
                      <table className="mt-2 w-full text-sm">
                        <thead>
                          <tr className="border-b border-ink-200 text-left text-[11px] font-semibold uppercase tracking-wide text-ink-500">
                            <th scope="col" className="py-1.5">Band</th>
                            <th scope="col" className="py-1.5 text-right">Users</th>
                            <th scope="col" className="py-1.5 text-right">Share</th>
                          </tr>
                        </thead>
                        <tbody>
                          {period.bands.map((band) => (
                            <tr key={band.key} className="border-b border-ink-100 last:border-0">
                              <td className="py-1.5 text-ink-700">
                                {band.label}
                                <span className="ml-1 text-[11px] text-ink-400">
                                  {band.minDays ?? 0}–{band.maxDays ?? '∞'} days
                                </span>
                              </td>
                              <td className="py-1.5 text-right tabular-nums text-ink-800">{formatCount(band.users)}</td>
                              <td className="py-1.5 text-right tabular-nums text-ink-600">
                                {band.sharePct === null ? '—' : `${band.sharePct.toFixed(1)}%`}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                      <p className="mt-2 text-[11px] leading-relaxed text-ink-500">
                        {period.registeredUsers === null
                          ? 'Denominator not reported.'
                          : `${formatCount(period.registeredUsers)} registered accounts as the denominator · ${formatCount(period.elapsedDays)} of ${formatCount(period.daysInMonth)} days elapsed.`}
                        {period.provisional
                          ? ` Provisional: ${
                              period.provisionalReason === 'instrumentation_coverage_starts_inside_period'
                                ? 'instrumentation coverage starts inside this period'
                                : 'the period has not finished'
                            }.`
                          : ''}
                      </p>
                    </>
                  )}
                </div>
              ))}
            </div>

            <MetricNote>
              Bands count each registered account once by how many days it qualified in the month (0–14 below threshold,
              15–19 qualified, 20–24 highly consistent, 25+ very consistent). A newly registered account has fewer possible
              qualifying days, so a month that is still running is marked provisional rather than compared with a full one.
              Approved weights: {Object.entries(qualified.weights ?? {}).map(([type, weight]) => `${type} ${weight}`).join(' · ') || 'not reported'}.
              {qualified.definitionVersion ? ` Definition ${qualified.definitionVersion}.` : ''}
            </MetricNote>
          </>
        )}
      </CardBody>
    </Card>
  )
}
