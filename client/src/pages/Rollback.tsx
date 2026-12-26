import { useState } from 'react'
import { PageHeader } from '../components/PageHeader'
import { Card, CardBody, CardHeader } from '../components/ui/Card'
import { Button } from '../components/ui/Button'
import { StatusBadge, type BadgeTone } from '../components/ui/Badge'
import { Modal } from '../components/ui/Modal'
import { ErrorState, LoadingBlock } from '../components/ui/states'
import { useToast } from '../components/ui/Toast'
import { useQuery } from '../hooks/useQuery'
import { usePageRefresh } from '../hooks/usePageRefresh'
import { rollbackService } from '../services/rollback'
import { formatDateTime, timeAgo, titleCase } from '../lib/utils'
import type {
  RollbackDeployment,
  RollbackHealth,
  RollbackHealthProbe,
  RollbackHistoryEntry,
  RollbackResult,
  RollbackService,
  RollbackServiceState,
} from '../lib/types'

interface ConfirmTarget {
  service: RollbackService
  displayName: string
  current: RollbackDeployment | null
  target: RollbackDeployment
}

function statusTone(status: string): BadgeTone {
  const s = status.toLowerCase()
  if (s === 'live' || s === 'ready' || s === 'succeeded') return 'green'
  if (s === 'deactivated' || s === 'requested') return 'neutral'
  if (s === 'failed' || s === 'error' || s === 'build_failed' || s === 'canceled') return 'red'
  return 'amber'
}

function probeTone(p: RollbackHealthProbe): BadgeTone {
  if (p.ok === true) return 'green'
  if (p.ok === false) return 'red'
  return 'neutral'
}

function probeLabel(p: RollbackHealthProbe): string {
  if (p.ok === true) return 'OK'
  if (p.ok === false) return 'Failed'
  return 'Not checked'
}

function versionText(d: RollbackDeployment | null): string {
  if (!d) return 'Unknown'
  return `${d.label} (${d.id.slice(0, 12)})`
}

export function RollbackPage() {
  const q = useQuery(() => rollbackService.overview())
  usePageRefresh([q], ['Rollback overview'])
  const { showToast } = useToast()

  const [confirmTarget, setConfirmTarget] = useState<ConfirmTarget | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [lastResult, setLastResult] = useState<RollbackResult | null>(null)

  const data = q.data

  const openConfirm = (service: RollbackServiceState, target: RollbackDeployment): void => {
    setConfirmTarget({
      service: service.service,
      displayName: service.displayName,
      current: service.current,
      target,
    })
  }

  const confirmRollback = async (): Promise<void> => {
    if (!confirmTarget || submitting) return
    setSubmitting(true)
    try {
      const result = await rollbackService.rollback(confirmTarget.service, confirmTarget.target.id)
      setLastResult(result)
      setConfirmTarget(null)
      if (result.ok) {
        showToast('success', `Rollback requested for ${confirmTarget.displayName}.`)
      } else {
        showToast('error', result.error ?? 'Rollback failed.')
      }
      q.refetch()
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : 'Rollback request failed.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="mx-auto max-w-6xl space-y-6 p-4 sm:p-6">
      <PageHeader
        title="Rollback"
        description="Roll Rayern back to an earlier working deployment. Backend (Render) and frontend (Vercel) are rolled back separately."
        footnote="Deployment rollback only — code commits are never reverted. Each rollback is recorded below."
      />

      {lastResult ? <ResultBanner result={lastResult} onDismiss={() => setLastResult(null)} /> : null}

      {q.loading && !data ? (
        <Card>
          <CardBody>
            <LoadingBlock rows={6} />
          </CardBody>
        </Card>
      ) : q.error && !data ? (
        <Card>
          <ErrorState message={q.error} errorInfo={q.errorInfo} onRetry={q.refetch} />
        </Card>
      ) : data ? (
        <>
          <HealthCard health={data.health} />

          <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
            <ServiceCard state={data.backend} submitting={submitting} onRollback={openConfirm} />
            <ServiceCard state={data.frontend} submitting={submitting} onRollback={openConfirm} />
          </div>

          <HistoryCard history={data.history} />
        </>
      ) : null}

      <Modal
        open={confirmTarget !== null}
        onClose={() => {
          if (!submitting) setConfirmTarget(null)
        }}
        title={
          confirmTarget
            ? `Roll back Rayern ${confirmTarget.service === 'backend' ? 'backend' : 'frontend'}?`
            : 'Confirm rollback'
        }
        description="Check the service and versions before you confirm."
      >
        {confirmTarget ? (
          <div className="space-y-4">
            <dl className="divide-y divide-ink-100 rounded-md border border-ink-200 text-sm">
              <div className="flex items-start justify-between gap-3 px-3 py-2.5">
                <dt className="text-ink-500">Service</dt>
                <dd className="text-right font-medium text-ink-900">{confirmTarget.displayName}</dd>
              </div>
              <div className="flex items-start justify-between gap-3 px-3 py-2.5">
                <dt className="text-ink-500">Current version</dt>
                <dd className="text-right">
                  <p className="font-medium text-ink-900">{confirmTarget.current?.label ?? 'Unknown'}</p>
                  <p className="font-mono text-xs text-ink-500">{confirmTarget.current?.id ?? '—'}</p>
                </dd>
              </div>
              <div className="flex items-start justify-between gap-3 px-3 py-2.5">
                <dt className="text-ink-500">Target version</dt>
                <dd className="text-right">
                  <p className="font-medium text-ink-900">{confirmTarget.target.label}</p>
                  <p className="font-mono text-xs text-ink-500">{confirmTarget.target.id}</p>
                </dd>
              </div>
            </dl>
            <p className="text-xs leading-relaxed text-ink-600">
              This switches live production traffic for Rayern&apos;s{' '}
              {confirmTarget.service === 'backend' ? 'backend' : 'frontend'} to the target version. The other service is not
              changed. You can roll back again later.
            </p>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => setConfirmTarget(null)} disabled={submitting}>
                Cancel
              </Button>
              <Button type="button" variant="danger" onClick={() => void confirmRollback()} disabled={submitting}>
                {submitting ? 'Rolling back…' : 'Confirm rollback'}
              </Button>
            </div>
          </div>
        ) : null}
      </Modal>
    </div>
  )
}

function ResultBanner({ result, onDismiss }: { result: RollbackResult; onDismiss: () => void }) {
  const serviceName = result.service === 'backend' ? 'Backend (Render)' : 'Frontend (Vercel)'
  const r = result.rollback
  return (
    <div
      role="status"
      className={
        'rounded-lg border px-4 py-3 text-sm ' +
        (result.ok ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-red-200 bg-red-50 text-red-800')
      }
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <p className="font-medium">
            {result.ok ? 'Rollback requested' : 'Rollback failed'} — {serviceName}
          </p>
          <p className="text-xs">
            From: {r.fromLabel || r.fromDeploymentId || 'unknown'} ({r.fromDeploymentId || '—'}) → To:{' '}
            {r.toLabel || r.toDeploymentId} ({r.toDeploymentId})
          </p>
          <p className="text-xs">
            {result.ok
              ? 'The provider accepted the rollback. Rayern health below was checked after the request; providers take a short time to switch traffic.'
              : (result.error ?? 'The provider rejected the rollback.')}
          </p>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          className="shrink-0 rounded px-2 py-0.5 text-xs font-medium underline-offset-2 hover:underline"
        >
          Dismiss
        </button>
      </div>
    </div>
  )
}

function HealthCard({ health }: { health: RollbackHealth }) {
  const probes: Array<{ label: string; probe: RollbackHealthProbe }> = [
    { label: 'Live', probe: health.live },
    { label: 'Ready', probe: health.ready },
    { label: 'Status (monitoring token)', probe: health.status },
  ]
  return (
    <Card>
      <CardHeader
        title="Rayern live health"
        subtitle={
          health.configured
            ? `Checked ${formatDateTime(health.checkedAt)} against ${health.baseUrl}`
            : 'Health checks need RAYERN_API_BASE_URL on the dashboard backend.'
        }
      />
      <CardBody>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-ink-200 bg-ink-50/60 text-left text-[11px] font-semibold uppercase tracking-wide text-ink-500">
                <th scope="col" className="px-3 py-2">Check</th>
                <th scope="col" className="px-3 py-2">Endpoint</th>
                <th scope="col" className="px-3 py-2">Result</th>
                <th scope="col" className="px-3 py-2 text-right">HTTP</th>
                <th scope="col" className="px-3 py-2 text-right">Latency</th>
                <th scope="col" className="px-3 py-2">Detail</th>
              </tr>
            </thead>
            <tbody>
              {probes.map(({ label, probe }) => (
                <tr key={label} className="border-b border-ink-100 align-top last:border-0">
                  <td className="px-3 py-2.5 font-medium text-ink-900">{label}</td>
                  <td className="px-3 py-2.5 font-mono text-xs text-ink-600">{probe.endpoint}</td>
                  <td className="px-3 py-2.5">
                    <StatusBadge tone={probeTone(probe)}>{probeLabel(probe)}</StatusBadge>
                  </td>
                  <td className="px-3 py-2.5 text-right text-ink-700">{probe.httpStatus ?? '—'}</td>
                  <td className="px-3 py-2.5 text-right text-ink-700">
                    {probe.latencyMs === null ? '—' : `${probe.latencyMs}ms`}
                  </td>
                  <td className="px-3 py-2.5 text-xs text-ink-600">
                    {probe.error ? (
                      <span className="text-red-700">{probe.error}</span>
                    ) : probe.ok ? (
                      <span className="text-ink-600">Checked {timeAgo(probe.checkedAt)}</span>
                    ) : (
                      '—'
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-3 text-xs text-ink-500">
          /api/v1/health/status needs the RAYERN_MONITORING_TOKEN bearer token on the dashboard backend; without it the
          endpoint answers 401 and is shown as not checked.
        </p>
      </CardBody>
    </Card>
  )
}

function ServiceCard({
  state,
  submitting,
  onRollback,
}: {
  state: RollbackServiceState
  submitting: boolean
  onRollback: (state: RollbackServiceState, target: RollbackDeployment) => void
}) {
  const earlier = state.deployments.filter((d) => !d.isCurrent)
  return (
    <Card>
      <CardHeader
        title={state.displayName}
        subtitle={
          state.configured
            ? `Current live deployment and recent deploys from ${state.provider === 'render' ? 'Render' : 'Vercel'}`
            : 'Provider credentials are not configured'
        }
      />
      <CardBody className="space-y-4">
        {!state.configured ? (
          <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-800">
            <p className="font-medium">Rollback for this service is not available yet.</p>
            <p className="mt-1 text-xs">
              Set these values on the dashboard backend:{' '}
              {state.missing.map((name) => (
                <code key={name} className="mr-1 rounded bg-white/70 px-1 font-mono text-[11px]">
                  {name}
                </code>
              ))}
            </p>
          </div>
        ) : state.error ? (
          <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-800">
            <p className="font-medium">Could not load deployments.</p>
            <p className="mt-1 break-words text-xs">{state.error}</p>
          </div>
        ) : (
          <>
            <div className="rounded-md border border-ink-200 bg-ink-50/60 px-3 py-2.5">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-500">Current live deployment</p>
              {state.current ? (
                <div className="mt-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-sm font-medium text-ink-900">{state.current.label}</p>
                    <StatusBadge tone={statusTone(state.current.status)}>{titleCase(state.current.status)}</StatusBadge>
                  </div>
                  <p className="font-mono text-xs text-ink-500">{state.current.id}</p>
                  <p className="text-xs text-ink-500">
                    {state.current.commitRef ? `Commit ${state.current.commitRef.slice(0, 12)} · ` : ''}
                    {state.current.createdAt ? `Deployed ${formatDateTime(state.current.createdAt)}` : 'Deploy time unknown'}
                  </p>
                </div>
              ) : (
                <p className="mt-1 text-sm text-ink-500">No live deployment was found in the recent deploys.</p>
              )}
            </div>

            {earlier.length === 0 ? (
              <p className="text-xs text-ink-500">No earlier deployments were returned by the provider.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-ink-200 text-left text-[11px] font-semibold uppercase tracking-wide text-ink-500">
                      <th scope="col" className="px-2 py-2">Earlier deployment</th>
                      <th scope="col" className="px-2 py-2">Status</th>
                      <th scope="col" className="px-2 py-2">Created</th>
                      <th scope="col" className="px-2 py-2 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {earlier.map((d) => (
                      <tr key={d.id} className="border-b border-ink-100 align-top last:border-0">
                        <td className="px-2 py-2.5">
                          <p className="text-ink-900">{d.label}</p>
                          <p className="font-mono text-[11px] text-ink-500">{d.id}</p>
                        </td>
                        <td className="px-2 py-2.5">
                          <StatusBadge tone={statusTone(d.status)}>{titleCase(d.status)}</StatusBadge>
                        </td>
                        <td className="whitespace-nowrap px-2 py-2.5 text-xs text-ink-600">
                          {d.createdAt ? timeAgo(d.createdAt) : '—'}
                        </td>
                        <td className="px-2 py-2.5 text-right">
                          {d.rollbackable ? (
                            <Button
                              type="button"
                              variant="danger"
                              size="sm"
                              disabled={submitting || !state.current}
                              onClick={() => onRollback(state, d)}
                            >
                              Roll back
                            </Button>
                          ) : (
                            <span className="text-xs text-ink-400">Not rollbackable</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </CardBody>
    </Card>
  )
}

function historyTone(status: RollbackHistoryEntry['status']): BadgeTone {
  return status === 'succeeded' ? 'green' : status === 'failed' ? 'red' : 'amber'
}

function HistoryCard({ history }: { history: RollbackHistoryEntry[] }) {
  return (
    <Card>
      <CardHeader title="Rollback history" subtitle="Every rollback recorded by this dashboard: who, when, and from what to what" />
      <CardBody>
        {history.length === 0 ? (
          <p className="text-sm text-ink-500">No rollbacks have been recorded yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-ink-200 bg-ink-50/60 text-left text-[11px] font-semibold uppercase tracking-wide text-ink-500">
                  <th scope="col" className="px-3 py-2">When</th>
                  <th scope="col" className="px-3 py-2">Who</th>
                  <th scope="col" className="px-3 py-2">Service</th>
                  <th scope="col" className="px-3 py-2">From</th>
                  <th scope="col" className="px-3 py-2">To</th>
                  <th scope="col" className="px-3 py-2">Result</th>
                </tr>
              </thead>
              <tbody>
                {history.map((h) => (
                  <tr key={h.id} className="border-b border-ink-100 align-top last:border-0">
                    <td className="whitespace-nowrap px-3 py-2.5 text-xs text-ink-600" title={h.createdAt}>
                      {formatDateTime(h.createdAt)}
                    </td>
                    <td className="px-3 py-2.5 text-xs text-ink-700">{h.actor}</td>
                    <td className="px-3 py-2.5 text-xs text-ink-700">
                      {h.service === 'backend' ? 'Backend (Render)' : 'Frontend (Vercel)'}
                    </td>
                    <td className="px-3 py-2.5">
                      <p className="text-xs text-ink-800">{h.fromLabel || 'Unknown'}</p>
                      <p className="font-mono text-[11px] text-ink-500">{h.fromDeploymentId || '—'}</p>
                    </td>
                    <td className="px-3 py-2.5">
                      <p className="text-xs text-ink-800">{h.toLabel || 'Unknown'}</p>
                      <p className="font-mono text-[11px] text-ink-500">{h.toDeploymentId}</p>
                    </td>
                    <td className="px-3 py-2.5">
                      <StatusBadge tone={historyTone(h.status)}>{titleCase(h.status)}</StatusBadge>
                      {h.error ? <p className="mt-1 max-w-xs text-xs text-red-700">{h.error}</p> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardBody>
    </Card>
  )
}
