import { useState } from 'react'
import { Card, CardBody, CardHeader } from '../components/ui/Card'
import { PageHeader, REPORTING_TIMEZONE } from '../components/PageHeader'
import { LoadingBlock } from '../components/ui/states'
import { Badge, StatusBadge } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { Field, Input } from '../components/ui/Input'
import { useQuery } from '../hooks/useQuery'
import { usePageRefresh } from '../hooks/usePageRefresh'
import { systemService } from '../services/system'
import { platformMetricsService } from '../services/platformMetrics'
import { adminsService, type TotpEnrollment } from '../services/admins'
import { DEMO_MODE, logoutAll, session } from '../lib/api'
import { formatDateTime, titleCase } from '../lib/utils'
import type { DashboardAdmin } from '../lib/types'

/**
 * Settings — configuration, access model and operator security.
 *
 * Server configuration is read-only here (environment variables on the backend
 * host). The operator can manage their second factor, sign out everywhere, and
 * (admins only) disable or re-enable another dashboard operator.
 */
export function SettingsPage() {
  const systemQ = useQuery(() => systemService.overview())
  const metricsQ = useQuery(() => platformMetricsService.overview())
  const adminsQ = useQuery(() => (DEMO_MODE ? Promise.resolve([]) : adminsService.list()))
  usePageRefresh([systemQ, metricsQ, adminsQ])

  const operator = session.operator()
  const sync = systemQ.data?.sync ?? null
  const [signOutBusy, setSignOutBusy] = useState(false)

  const rows: Array<{ label: string; value: string; note?: string }> = [
    { label: 'Environment', value: DEMO_MODE ? 'Demo data (no backend connected)' : 'Connected to dashboard API' },
    { label: 'Signed in as', value: operator ? `${operator.name} · ${operator.email}` : 'Not signed in' },
    { label: 'Reporting timezone', value: REPORTING_TIMEZONE, note: 'Used for every date boundary in the dashboard' },
    {
      label: 'Reporting periods',
      value: '7 / 30 / 90 days',
      note: 'Comparisons use the equivalent preceding window when the source covers it',
    },
    {
      // Configuration-driven: the label reflects the transport the backend
      // actually reports, not a hard-coded pull-only assumption.
      label: 'Snapshot transport',
      value: sync
        ? sync.transport === 'both'
          ? 'Push + pull'
          : sync.transport === 'push'
            ? 'Push (Rayern → dashboard)'
            : sync.transport === 'pull'
              ? 'Pull (dashboard → Rayern)'
              : 'Not configured'
        : 'Unknown',
      note: sync?.enabled
        ? `Rayern generates snapshots and the dashboard persists them; the GitHub Actions workflow wakes Rayern every ${Math.round((sync.expectedIntervalMs ?? 0) / 60_000)}m and this dashboard holds no schedule of its own. The frontend only ever reads this dashboard's own database.`
        : 'Configure RAYERN_SNAPSHOT_TOKEN for push ingestion, or RAYERN_SYNC_ENDPOINT for the legacy pull fallback. Snapshot scheduling is owned by the GitHub Actions workflow in the Rayern repository.',
    },
    {
      label: 'Sync status',
      value: sync ? titleCase(sync.status) : 'Unknown',
      note: sync?.lastSuccessAt
        ? `Last successful snapshot (${sync.lastSuccessTransport ?? 'unknown transport'}) ${new Date(sync.lastSuccessAt).toLocaleString()}`
        : sync?.lastAttemptAt
          ? 'No successful snapshot yet; attempts have been recorded'
          : undefined,
    },
    {
      label: 'Aggregated metrics source',
      value: metricsQ.data?.dataSource === 'rayern-sync' ? 'Rayern sync' : metricsQ.data ? 'Local registry' : 'Loading',
      note: 'Determines whether counts come from synchronized aggregates or the local fallback',
    },
  ]

  async function signOutEverywhere(): Promise<void> {
    setSignOutBusy(true)
    try {
      if (!DEMO_MODE) await logoutAll()
    } catch {
      // Even if the call failed, clear local state and return to sign-in.
    } finally {
      session.clear()
      window.location.reload()
    }
  }

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-4 sm:p-6">
      <PageHeader
        title="Settings"
        description="Dashboard configuration, data sources, access model and operator security."
        footnote="Server configuration is applied through environment variables on the backend host."
      />

      <Card>
        <CardHeader title="Current configuration" subtitle="Derived from live backend state" />
        <CardBody>
          {systemQ.loading ? (
            <LoadingBlock rows={4} />
          ) : (
            <dl className="divide-y divide-ink-100 text-sm">
              {rows.map((r) => (
                <div key={r.label} className="flex flex-wrap items-start justify-between gap-3 py-2.5">
                  <dt className="text-ink-600">{r.label}</dt>
                  <dd className="text-right">
                    <span className="font-medium text-ink-900">
                      {r.label === 'Sync status' && sync ? (
                        <span className="inline-flex items-center gap-2">
                          {titleCase(sync.status)}
                          <StatusBadge tone={sync.status === 'healthy' ? 'green' : sync.status === 'degraded' ? 'amber' : 'red'}>
                            {sync.status === 'healthy' ? 'fresh' : sync.stale ? 'stale' : 'attention'}
                          </StatusBadge>
                        </span>
                      ) : (
                        r.value
                      )}
                    </span>
                    {r.note ? <p className="mt-0.5 text-xs text-ink-500">{r.note}</p> : null}
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </CardBody>
      </Card>

      <SecondFactorCard
        totpEnabled={operator?.totpEnabled === true}
        onEnrolled={() => {
          if (operator) session.setOperator({ ...operator, totpEnabled: true })
        }}
      />

      <Card>
        <CardHeader
          title="Sessions"
          subtitle="Your session lasts 4 hours and can be revoked at once"
          actions={
            <Button variant="secondary" size="sm" onClick={() => void signOutEverywhere()} disabled={signOutBusy || DEMO_MODE}>
              {signOutBusy ? 'Signing out…' : 'Sign out everywhere'}
            </Button>
          }
        />
        <CardBody>
          <p className="text-sm text-ink-600">
            Sign out everywhere revokes every active session for your operator account on the server, including this
            one. You will need to sign in again.
          </p>
        </CardBody>
      </Card>

      <OperatorsCard
        admins={adminsQ.data ?? []}
        loading={adminsQ.loading}
        error={adminsQ.error}
        onRetry={adminsQ.refetch}
        currentEmail={operator?.email ?? ''}
      />

      <Card>
        <CardHeader title="Rate limits in force" subtitle="Applied by the dashboard backend — never relaxed by the UI" />
        <CardBody>
          <ul className="space-y-2 text-sm text-ink-600">
            <li className="flex items-center justify-between gap-3">
              <span>Global API limit</span>
              <span className="font-medium text-ink-900">300 requests / minute / IP</span>
            </li>
            <li className="flex items-center justify-between gap-3">
              <span>Login attempts</span>
              <span className="font-medium text-ink-900">10 / 15 minutes / IP</span>
            </li>
            <li className="flex items-center justify-between gap-3">
              <span>Expected snapshot cadence</span>
              <span className="font-medium text-ink-900">
                {sync?.expectedIntervalMs ? `${Math.round(sync.expectedIntervalMs / 60_000)} minutes` : 'Not configured'}
              </span>
            </li>
            <li className="flex items-center justify-between gap-3">
              <span>429 responses</span>
              <span className="font-medium text-ink-900">Carry Retry-After for the client</span>
            </li>
          </ul>
          <p className="mt-3 text-xs text-ink-500">
            The manual Update control issues ordinary requests through the normal API path — it cannot bypass, reset or
            shorten any of these windows.
          </p>
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Access model" subtitle="Who can see what" />
        <CardBody>
          <ul className="list-disc space-y-1.5 pl-4 text-sm text-ink-600">
            <li>Every data route requires an authenticated dashboard administrator with a live server-side session.</li>
            <li>Rollback, error deletion and campaign sends require your password again within the last few minutes.</li>
            <li>Workspace contents are never accessible from this dashboard — only registration metadata.</li>
            <li>Billing values are rendered exactly as Rayern reports them; the dashboard never recomputes revenue.</li>
            <li>Campaign consent is revalidated server-side at send time, never only in the browser.</li>
          </ul>
        </CardBody>
      </Card>
    </div>
  )
}

function SecondFactorCard({
  totpEnabled,
  onEnrolled,
}: {
  totpEnabled: boolean
  onEnrolled: () => void
}) {
  const [enrollment, setEnrollment] = useState<TotpEnrollment | null>(null)
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [enabled, setEnabled] = useState(totpEnabled)
  const [message, setMessage] = useState<string | null>(null)

  async function start(): Promise<void> {
    setBusy(true)
    setError(null)
    setMessage(null)
    try {
      setEnrollment(await adminsService.totpEnroll())
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start enrollment.')
    } finally {
      setBusy(false)
    }
  }

  async function verify(): Promise<void> {
    setBusy(true)
    setError(null)
    try {
      await adminsService.totpVerify(code.trim())
      setEnabled(true)
      setEnrollment(null)
      setCode('')
      setMessage('Two-factor authentication is enabled for your account. It is required at the next sign-in.')
      onEnrolled()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The code could not be verified.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <CardHeader
        title="Second factor (authenticator app)"
        subtitle="Optional per operator — enforced on every later sign-in once enrolled"
        actions={
          enabled ? (
            <Badge tone="green">Enabled</Badge>
          ) : (
            <Button variant="secondary" size="sm" onClick={() => void start()} disabled={busy || DEMO_MODE || enrollment !== null}>
              {busy && !enrollment ? 'Starting…' : 'Set up two-factor'}
            </Button>
          )
        }
      />
      <CardBody className="space-y-3">
        {enabled ? (
          <p className="text-sm text-ink-600">
            Signing in requires a 6-digit code from your authenticator app in addition to your password.
          </p>
        ) : enrollment ? (
          <>
            <p className="text-sm text-ink-600">
              Add this secret to your authenticator app, then enter the 6-digit code it shows. The secret is shown once.
            </p>
            <div className="rounded-md border border-ink-200 bg-ink-50 px-3 py-2">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-500">Secret</p>
              <code className="mt-1 block break-all font-mono text-sm text-ink-900">{enrollment.secret}</code>
            </div>
            <div className="rounded-md border border-ink-200 bg-white px-3 py-2">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-ink-500">otpauth URI</p>
              <code className="mt-1 block break-all font-mono text-[11px] text-ink-600">{enrollment.otpauthUri}</code>
            </div>
            <div className="flex flex-wrap items-end gap-2">
              <Field label="6-digit code">
                <Input
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  inputMode="numeric"
                  maxLength={8}
                  placeholder="123456"
                  className="w-36"
                />
              </Field>
              <Button variant="primary" onClick={() => void verify()} disabled={busy || code.trim().length < 6}>
                {busy ? 'Verifying…' : 'Verify and enable'}
              </Button>
              <Button variant="ghost" onClick={() => setEnrollment(null)} disabled={busy}>
                Cancel
              </Button>
            </div>
          </>
        ) : (
          <p className="text-sm text-ink-600">
            Two-factor authentication is not enabled for your account. Enrolling requires an authenticator app (TOTP).
          </p>
        )}
        {message ? <p className="text-xs text-emerald-700">{message}</p> : null}
        {error ? <p role="alert" className="text-xs text-red-600">{error}</p> : null}
      </CardBody>
    </Card>
  )
}

function OperatorsCard({
  admins,
  loading,
  error,
  onRetry,
  currentEmail,
}: {
  admins: DashboardAdmin[]
  loading: boolean
  error: string | null
  onRetry: () => void
  currentEmail: string
}) {
  const [busyId, setBusyId] = useState<string | null>(null)
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  async function toggle(admin: DashboardAdmin): Promise<void> {
    setBusyId(admin.id)
    setMessage(null)
    try {
      if (admin.disabled) {
        await adminsService.enable(admin.id)
        setMessage(`${admin.email} re-enabled.`)
      } else {
        await adminsService.disable(admin.id)
        setMessage(`${admin.email} disabled and all their sessions revoked.`)
      }
      setConfirmId(null)
      onRetry()
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'The change could not be applied.')
    } finally {
      setBusyId(null)
    }
  }

  return (
    <Card>
      <CardHeader title="Dashboard operators" subtitle="Disable or re-enable an admin without a redeploy" />
      {message ? (
        <p className="border-b border-ink-100 bg-ink-50/60 px-4 py-2 text-xs text-ink-700">{message}</p>
      ) : null}
      <CardBody>
        {loading ? (
          <LoadingBlock rows={3} />
        ) : error ? (
          <p className="text-sm text-red-600">{error}</p>
        ) : admins.length === 0 ? (
          <p className="text-sm text-ink-500">No dashboard operators to list.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-ink-200 bg-ink-50/60 text-left text-[11px] font-semibold uppercase tracking-wide text-ink-500">
                  <th scope="col" className="px-3 py-2">Operator</th>
                  <th scope="col" className="px-3 py-2">Second factor</th>
                  <th scope="col" className="px-3 py-2">Status</th>
                  <th scope="col" className="px-3 py-2">Added</th>
                  <th scope="col" className="px-3 py-2 text-right">Action</th>
                </tr>
              </thead>
              <tbody>
                {admins.map((a) => {
                  const isSelf = a.email.toLowerCase() === currentEmail.toLowerCase()
                  return (
                    <tr key={a.id} className="border-b border-ink-100 align-middle last:border-0">
                      <td className="px-3 py-2.5">
                        <p className="font-medium text-ink-900">{a.name}</p>
                        <p className="text-xs text-ink-500">{a.email}{isSelf ? ' · you' : ''}</p>
                      </td>
                      <td className="px-3 py-2.5">
                        {a.totpEnabled ? <Badge tone="green">TOTP</Badge> : <Badge tone="neutral">Off</Badge>}
                      </td>
                      <td className="px-3 py-2.5">
                        {a.disabled ? <StatusBadge tone="red">Disabled</StatusBadge> : <StatusBadge tone="green">Active</StatusBadge>}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-xs text-ink-600">{formatDateTime(a.createdAt)}</td>
                      <td className="px-3 py-2.5 text-right">
                        {isSelf ? (
                          <span className="text-xs text-ink-400">Cannot change your own account</span>
                        ) : confirmId === a.id && !a.disabled ? (
                          <span className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={busyId !== null}
                              onClick={() => void toggle(a)}
                              className="rounded-md border border-red-300 bg-red-50 px-2 py-1 text-xs font-medium text-red-700 hover:bg-red-100 disabled:opacity-50"
                            >
                              {busyId === a.id ? 'Disabling…' : 'Confirm disable'}
                            </button>
                            <button
                              type="button"
                              disabled={busyId !== null}
                              onClick={() => setConfirmId(null)}
                              className="rounded-md border border-ink-200 bg-white px-2 py-1 text-xs font-medium text-ink-600 hover:bg-ink-50"
                            >
                              Cancel
                            </button>
                          </span>
                        ) : (
                          <Button
                            variant={a.disabled ? 'secondary' : 'danger'}
                            size="sm"
                            disabled={busyId !== null || DEMO_MODE}
                            onClick={() => {
                              if (a.disabled) void toggle(a)
                              else setConfirmId(a.id)
                            }}
                          >
                            {busyId === a.id ? 'Working…' : a.disabled ? 'Re-enable' : 'Disable'}
                          </Button>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
        <p className="mt-3 text-xs text-ink-500">
          A disabled operator cannot sign in and all their active sessions are revoked at once. You cannot disable your
          own account.
        </p>
      </CardBody>
    </Card>
  )
}
