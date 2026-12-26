import { useState } from 'react'
import { Card, CardBody, CardHeader } from '../components/ui/Card'
import { SearchInput } from '../components/SearchInput'
import { Badge, StatusBadge } from '../components/ui/Badge'
import { Drawer } from '../components/ui/Drawer'
import { Select } from '../components/ui/Input'
import { EmptyState, ErrorState, LoadingBlock } from '../components/ui/states'
import { UnavailablePanel } from '../components/UnavailablePanel'
import { RequestIdChip } from '../components/RequestIdChip'
import { errorsService } from '../services/errors'
import { rayernService } from '../services/rayern'
import { useDebouncedValue } from '../hooks/useDebouncedValue'
import { useQuery } from '../hooks/useQuery'
import { usePageRefresh } from '../hooks/usePageRefresh'
import { formatCount, formatDateTime, formatDuration, rayernReasonText, timeAgo } from '../lib/utils'
import { CLIENT_ERROR_CONFIG_HINT, CLIENT_ERROR_KIND_LABELS } from '../lib/types'
import type { ErrorEntry, ErrorSeverity, SyncDiagnostic, SyncDiagnosticsResponse } from '../lib/types'

function severityTone(s: ErrorSeverity): 'neutral' | 'amber' | 'red' {
  switch (s) {
    case 'critical': return 'red'
    case 'high': return 'red'
    case 'medium': return 'amber'
    default: return 'neutral'
  }
}

export function ErrorsPage() {
  const [search, setSearch] = useState('')
  const [severity, setSeverity] = useState<ErrorSeverity | 'all'>('all')
  const [selected, setSelected] = useState<ErrorEntry | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)
  const [clearBusy, setClearBusy] = useState(false)
  const [clearMessage, setClearMessage] = useState<string | null>(null)
  const debouncedSearch = useDebouncedValue(search)

  const listQ = useQuery(
    () => errorsService.list({ search: debouncedSearch, severity }),
    [debouncedSearch, severity],
  )
  const instQ = useQuery(() => rayernService.blocks())
  // Outbound Rayern failures are a separate store from the `errors` table, so
  // they are listed and cleared separately here.
  const diagQ = useQuery(() => rayernService.syncDiagnostics(50))
  usePageRefresh([listQ, instQ, diagQ])

  const clientErrors = instQ.data?.blocks.clientErrors ?? null
  const clientErrorsReason = instQ.error
    ? `Instrumentation could not be loaded: ${instQ.error}`
    : rayernReasonText('not_reported')

  const errors = listQ.data ?? []

  /**
   * Clears the error list up to now. Only the `errors` table is affected —
   * snapshot data, analytics history, accounts and current service health are
   * untouched. The count comes back from the server, so the confirmation
   * reports what actually happened rather than assuming success.
   */
  async function clearHistory(): Promise<void> {
    setClearBusy(true)
    setClearMessage(null)
    try {
      const deleted = await errorsService.clear(new Date().toISOString())
      setClearMessage(
        deleted === 0 ? 'No error records were old enough to clear.' : `Cleared ${deleted} error record(s).`,
      )
      listQ.refetch()
    } catch (err) {
      setClearMessage(err instanceof Error ? `Clear failed: ${err.message}` : 'Clear failed.')
    } finally {
      setClearBusy(false)
      setConfirmClear(false)
    }
  }

  return (
    <div className="mx-auto max-w-7xl space-y-6 p-6">
      <Card>
        <CardHeader
          title="Client-reported errors"
          subtitle="Errors the browser told Rayern about — distinct from the server log and from synthetic checks"
          actions={
            clientErrors === null ? <Badge tone="neutral">Awaiting sync</Badge> : <Badge tone="green">Rayern reported</Badge>
          }
        />
        {instQ.loading ? (
          <CardBody>
            <LoadingBlock rows={4} />
          </CardBody>
        ) : instQ.error ? (
          <ErrorState message={instQ.error} errorInfo={instQ.errorInfo} onRetry={instQ.refetch} />
        ) : clientErrors === null ? (
          <CardBody>
            <UnavailablePanel
              title="Client-side error telemetry"
              reason={clientErrorsReason}
              required="Rayern’s `clientErrors` metrics block, built from POST /api/v1/telemetry/client-errors."
            />
          </CardBody>
        ) : (
          <CardBody className="space-y-4">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <div className="rounded-lg border border-ink-200 bg-white px-4 py-3.5">
                <p className="text-[11px] font-medium uppercase tracking-[0.12em] text-ink-500">Total · 30d</p>
                <p className="mt-1.5 font-display text-3xl leading-none tabular-nums text-ink-900">
                  {formatCount(clientErrors.total)}
                </p>
                <p className="mt-1.5 text-xs text-ink-500">Browser-reported, deduplicated per session</p>
              </div>
              <div className="rounded-lg border border-ink-200 bg-white px-4 py-3.5">
                <p className="text-[11px] font-medium uppercase tracking-[0.12em] text-ink-500">Affected endpoints</p>
                <p className="mt-1.5 font-display text-3xl leading-none tabular-nums text-ink-900">
                  {clientErrors.topEndpoints.length}
                </p>
                <p className="mt-1.5 text-xs text-ink-500">Route templates, never full paths</p>
              </div>
              <div className="rounded-lg border border-ink-200 bg-white px-4 py-3.5">
                <p className="text-[11px] font-medium uppercase tracking-[0.12em] text-ink-500">Last occurrence</p>
                <p className="mt-2 text-sm font-medium text-ink-900">
                  {clientErrors.lastOccurredAt ? timeAgo(clientErrors.lastOccurredAt) : '—'}
                </p>
                <p className="mt-1.5 text-xs text-ink-500">
                  {clientErrors.lastOccurredAt ? formatDateTime(clientErrors.lastOccurredAt) : 'Not reported'}
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <div>
                <p className="mb-2 text-[11px] font-medium uppercase tracking-[0.12em] text-ink-500">By kind</p>
                {clientErrors.byKind.length === 0 ? (
                  <p className="rounded-md border border-dashed border-ink-300 bg-ivory-50 px-3 py-3 text-xs text-ink-600">
                    No kinds reported for this window.
                  </p>
                ) : (
                  <ul className="divide-y divide-ink-100 rounded-md border border-ink-200 bg-white">
                    {clientErrors.byKind.map((k) => (
                      <li key={k.kind} className="px-3 py-2.5">
                        <div className="flex items-center justify-between gap-3">
                          <span className="text-sm font-medium text-ink-800">
                            {CLIENT_ERROR_KIND_LABELS[k.kind] ?? k.kind}
                          </span>
                          <span className="tabular-nums text-sm text-ink-700">{formatCount(k.count)}</span>
                        </div>
                        {CLIENT_ERROR_CONFIG_HINT[k.kind] ? (
                          <p className="mt-1 text-xs leading-relaxed text-amber-700">
                            {CLIENT_ERROR_CONFIG_HINT[k.kind]}
                          </p>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div>
                <p className="mb-2 text-[11px] font-medium uppercase tracking-[0.12em] text-ink-500">
                  Top endpoint templates
                </p>
                {clientErrors.topEndpoints.length === 0 ? (
                  <p className="rounded-md border border-dashed border-ink-300 bg-ivory-50 px-3 py-3 text-xs text-ink-600">
                    No endpoint templates reported for this window.
                  </p>
                ) : (
                  <ul className="divide-y divide-ink-100 rounded-md border border-ink-200 bg-white">
                    {clientErrors.topEndpoints.map((e) => (
                      <li key={e.endpoint} className="flex items-center justify-between gap-3 px-3 py-2.5">
                        <code className="truncate text-[13px] text-ink-700">{e.endpoint}</code>
                        <span className="shrink-0 tabular-nums text-sm text-ink-700">{formatCount(e.count)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>

            <p className="rounded-md border border-ink-200 bg-ivory-50 px-3 py-2.5 text-xs leading-relaxed text-ink-600">
              These are reported by the browser and scrubbed twice (client, then Rayern) before storage: no request
              bodies, headers, tokens or credentials are ever included. Server-side failures are listed below and in the
              server log on the Observability page; synthetic-probe results live on System.
            </p>
          </CardBody>
        )}
      </Card>

      <Card>
        <CardHeader
          title="Recent errors"
          subtitle="Grouped operational errors across services"
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <SearchInput
                value={search}
                onChange={setSearch}
                placeholder="Search message, endpoint, trace…"
                className="w-full sm:w-72"
              />
              <Select
                aria-label="Filter by severity"
                value={severity}
                onChange={(e) => setSeverity(e.target.value as ErrorSeverity | 'all')}
                className="w-full sm:w-36"
              >
                <option value="all">All severities</option>
                <option value="critical">Critical</option>
                <option value="high">High</option>
                <option value="medium">Medium</option>
                <option value="low">Low</option>
              </Select>
              {/* Destructive, so it takes a second press; nothing is deleted
                  until the operator confirms the same control again. */}
              {confirmClear ? (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={clearBusy}
                    onClick={() => void clearHistory()}
                    className="rounded-md border border-red-300 bg-red-50 px-2.5 py-1.5 text-xs font-medium text-red-700 hover:bg-red-100 disabled:opacity-50"
                  >
                    {clearBusy ? 'Clearing…' : 'Confirm clear errors'}
                  </button>
                  <button
                    type="button"
                    disabled={clearBusy}
                    onClick={() => setConfirmClear(false)}
                    className="rounded-md border border-ink-200 bg-white px-2.5 py-1.5 text-xs font-medium text-ink-600 hover:bg-ink-50"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={errors.length === 0}
                  onClick={() => setConfirmClear(true)}
                  className="rounded-md border border-ink-200 bg-white px-2.5 py-1.5 text-xs font-medium text-ink-600 hover:bg-ink-50 disabled:opacity-50"
                >
                  Clear errors
                </button>
              )}
            </div>
          }
        />
        {clearMessage ? (
          <p className="border-b border-ink-100 bg-ink-50/60 px-4 py-2 text-xs text-ink-700">{clearMessage}</p>
        ) : null}
        {listQ.loading ? (
          <CardBody><LoadingBlock rows={8} /></CardBody>
        ) : listQ.error ? (
          <ErrorState message={listQ.error} errorInfo={listQ.errorInfo} onRetry={listQ.refetch} />
        ) : errors.length === 0 ? (
          <EmptyState title="No errors match" description="Adjust the search or severity filter." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-ink-200 bg-ink-50/60 text-left text-[11px] font-semibold uppercase tracking-wide text-ink-500">
                  <th scope="col" className="px-4 py-2.5">Severity</th>
                  <th scope="col" className="px-3 py-2.5">Service / endpoint</th>
                  <th scope="col" className="px-3 py-2.5">Message</th>
                  <th scope="col" className="px-3 py-2.5">Status</th>
                  <th scope="col" className="px-3 py-2.5 text-right">Count</th>
                  <th scope="col" className="px-3 py-2.5">Last seen</th>
                </tr>
              </thead>
              <tbody>
                {errors.map((e) => (
                  <tr
                    key={e.id}
                    className="cursor-pointer border-b border-ink-100 last:border-0 hover:bg-ink-50/70"
                    onClick={() => setSelected(e)}
                  >
                    <td className="px-4 py-2.5"><Badge tone={severityTone(e.severity)}>{titleCase(e.severity)}</Badge></td>
                    <td className="px-3 py-2.5">
                      <p className="font-medium text-ink-800">{e.service}</p>
                      <p className="text-xs text-ink-500">{e.method} {e.endpoint}</p>
                    </td>
                    <td className="max-w-[20rem] px-3 py-2.5"><p className="truncate text-ink-700">{e.message}</p></td>
                    <td className="px-3 py-2.5"><code className="rounded bg-ink-100 px-1.5 py-0.5 text-[11px] font-semibold text-ink-700">{e.statusCode}</code></td>
                    <td className="px-3 py-2.5 text-right text-ink-700">{e.count}</td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-ink-600">{timeAgo(e.lastSeenAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <SyncDiagnosticsCard data={diagQ.data ?? null} loading={diagQ.loading} error={diagQ.error} onRetry={diagQ.refetch} />

      <ErrorDetailDrawer
        error={selected}
        onClose={() => setSelected(null)}
        onDeleted={() => {
          setSelected(null)
          listQ.refetch()
        }}
      />
    </div>
  )
}

function titleCase(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1)
}

function ErrorDetailDrawer({
  error,
  onClose,
  onDeleted,
}: {
  error: ErrorEntry | null
  onClose: () => void
  onDeleted: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  async function remove(): Promise<void> {
    if (!error) return
    setBusy(true)
    setFailure(null)
    try {
      await errorsService.remove(error.id)
      onDeleted()
    } catch (err) {
      setFailure(err instanceof Error ? err.message : 'The record could not be deleted.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Drawer open={error !== null} onClose={onClose} title="Error detail">
      {error ? (
        <div className="space-y-4 text-sm">
          <div className="flex items-center gap-2">
            <Badge tone={severityTone(error.severity)}>{titleCase(error.severity)}</Badge>
            <StatusBadge tone={error.statusCode >= 500 ? 'red' : 'amber'}>HTTP {error.statusCode}</StatusBadge>
          </div>
          <div>
            <p className="text-xs font-medium uppercase tracking-wide text-ink-400">Message</p>
            <p className="mt-1 rounded-md border border-ink-200 bg-ink-50 px-3 py-2 font-mono text-[13px] text-ink-800">{error.message}</p>
          </div>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
            <Detail label="Service" value={error.service} />
            <Detail label="Endpoint" value={`${error.method} ${error.endpoint}`} />
            <Detail label="First seen" value={formatDateTime(error.firstSeenAt)} />
            <Detail label="Last seen" value={formatDateTime(error.lastSeenAt)} />
            <Detail label="Occurrences" value={String(error.count)} />
            <Detail label="Trace ID" value={error.traceId ? <code className="rounded bg-ink-100 px-1.5 py-0.5 text-[12px]">{error.traceId}</code> : 'Not recorded'} mono />
          </dl>

          {/* Removing one record is not a bulk action, so it needs no second
              confirmation; the failure is reported rather than assumed away. */}
          <div className="border-t border-ink-100 pt-3">
            <button
              type="button"
              disabled={busy}
              onClick={() => void remove()}
              className="rounded-md border border-red-200 bg-white px-2.5 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50"
            >
              {busy ? 'Deleting…' : 'Delete this record'}
            </button>
            {failure ? <p className="mt-2 text-xs text-red-600">{failure}</p> : null}
          </div>
        </div>
      ) : null}
    </Drawer>
  )
}

function Detail({ label, value, mono = false }: { label: string; value: React.ReactNode; mono?: boolean }) {
  return (
    <div>
      <dt className="text-xs font-medium uppercase tracking-wide text-ink-400">{label}</dt>
      <dd className={mono ? 'mt-0.5 break-all font-mono text-[12px] text-ink-700' : 'mt-0.5 text-ink-800'}>{value}</dd>
    </div>
  )
}

/** Tone/label for an outbound failure class. Colour never carries the meaning alone. */
function diagnosticTone(outcome: SyncDiagnostic['outcome']): 'red' | 'amber' | 'neutral' {
  if (outcome === 'http_error') return 'red'
  if (outcome === 'timeout' || outcome === 'network_error') return 'amber'
  return 'neutral'
}

function diagnosticLabel(outcome: SyncDiagnostic['outcome']): string {
  switch (outcome) {
    case 'http_error':
      return 'HTTP error'
    case 'network_error':
      return 'Network error'
    case 'timeout':
      return 'Timeout'
    default:
      return 'Invalid response'
  }
}

/**
 * Failed outbound Rayern requests, captured on the dashboard backend.
 *
 * These live in their own store (separate from the `errors` table) because they
 * describe this backend's attempts against Rayern — the status, sanitized body,
 * headers and correlation id a browser-side error can never show. Detailed
 * records belong on this page; the System page reports current health only.
 *
 * Clearing is scoped to this store and requires a second press, so historical
 * noise can be removed without touching snapshots, analytics or service health.
 */
function SyncDiagnosticsCard({
  data,
  loading,
  error,
  onRetry,
}: {
  data: SyncDiagnosticsResponse | null
  loading: boolean
  error: string | null
  onRetry: () => void
}) {
  const [confirmClear, setConfirmClear] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const diagnostics = data?.diagnostics ?? []

  async function clearAll(): Promise<void> {
    setBusy('all')
    setMessage(null)
    try {
      const deleted = await rayernService.clearDiagnostics(new Date().toISOString())
      setMessage(deleted === 0 ? 'Nothing was old enough to clear.' : `Cleared ${deleted} diagnostic record(s).`)
      onRetry()
    } catch (err) {
      setMessage(err instanceof Error ? `Clear failed: ${err.message}` : 'Clear failed.')
    } finally {
      setBusy(null)
      setConfirmClear(false)
    }
  }

  async function remove(id: string): Promise<void> {
    setBusy(id)
    setMessage(null)
    try {
      await rayernService.removeDiagnostic(id)
      setMessage('Diagnostic record deleted.')
      onRetry()
    } catch (err) {
      setMessage(err instanceof Error ? `Delete failed: ${err.message}` : 'Delete failed.')
    } finally {
      setBusy(null)
    }
  }

  return (
    <Card>
      <CardHeader
        title="Rayern sync diagnostics"
        subtitle="Failed outbound requests captured on the dashboard backend — sanitized before storage"
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {data ? (
              <span className="whitespace-nowrap text-xs text-ink-500">
                newest {diagnostics.length} of {data.meta.maxEntries} retained
              </span>
            ) : null}
            {confirmClear ? (
              <>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void clearAll()}
                  className="rounded-md border border-red-300 bg-red-50 px-2.5 py-1.5 text-xs font-medium text-red-700 hover:bg-red-100 disabled:opacity-50"
                >
                  {busy === 'all' ? 'Clearing…' : 'Confirm clear diagnostics'}
                </button>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => setConfirmClear(false)}
                  className="rounded-md border border-ink-200 bg-white px-2.5 py-1.5 text-xs font-medium text-ink-600 hover:bg-ink-50"
                >
                  Cancel
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={diagnostics.length === 0}
                onClick={() => setConfirmClear(true)}
                className="rounded-md border border-ink-200 bg-white px-2.5 py-1.5 text-xs font-medium text-ink-600 hover:bg-ink-50 disabled:opacity-50"
              >
                Clear diagnostics
              </button>
            )}
          </div>
        }
      />
      {message ? (
        <p className="border-b border-ink-100 bg-ink-50/60 px-4 py-2 text-xs text-ink-700">{message}</p>
      ) : null}
      <CardBody>
        {loading ? (
          <LoadingBlock rows={4} />
        ) : error ? (
          <ErrorState message={error} onRetry={onRetry} />
        ) : !data ? (
          <p className="text-sm text-ink-500">Sync diagnostics are not available.</p>
        ) : diagnostics.length === 0 ? (
          <EmptyState
            title="No failed Rayern requests recorded"
            description="Nothing has failed since this diagnostic store was last cleared. Only failures are stored — successful pulls are not logged here."
          />
        ) : (
          <ul className="divide-y divide-ink-100">
            {diagnostics.map((d) => (
              <li key={d.id} className="py-3 first:pt-0 last:pb-0">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                  <StatusBadge tone={diagnosticTone(d.outcome)}>{diagnosticLabel(d.outcome)}</StatusBadge>
                  <span className="font-mono text-xs font-medium text-ink-800">
                    {d.method} {d.endpoint}
                  </span>
                  <span className="text-xs text-ink-500">
                    {d.status !== null ? `HTTP ${d.status}` : 'no response'} · {formatDuration(d.durationMs)} · {d.host}
                    {d.reachedApplication === null
                      ? ''
                      : d.reachedApplication
                        ? ' · reached Express app'
                        : ' · did NOT reach Express app (edge/proxy)'}
                  </span>
                  <span className="ml-auto whitespace-nowrap text-xs text-ink-500" title={formatDateTime(d.occurredAt)}>
                    {timeAgo(d.occurredAt)}
                  </span>
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => void remove(d.id)}
                    className="rounded-md border border-ink-200 bg-white px-2 py-0.5 text-[11px] font-medium text-ink-600 hover:bg-ink-50 disabled:opacity-50"
                  >
                    {busy === d.id ? 'Deleting…' : 'Delete'}
                  </button>
                </div>

                <p className="mt-1 text-xs leading-relaxed text-ink-700">
                  <span className="font-mono text-[11px] text-ink-500">{d.errorCode ?? 'ERROR'}</span> · {d.message}
                  {' · '}
                  <span className="text-[11px] uppercase tracking-wide text-ink-400">
                    {d.source === 'sync' ? 'pull-sync' : 'internal proxy'}
                  </span>
                </p>

                {d.responseBody ? (
                  <pre className="mt-1.5 max-h-32 overflow-auto whitespace-pre-wrap break-all rounded border border-ink-200 bg-ink-50 px-2 py-1.5 font-mono text-[11px] leading-relaxed text-ink-700">
                    {d.responseBody}
                  </pre>
                ) : null}

                {d.finalUrl ? (
                  <p className="mt-1 font-mono text-[11px] text-ink-500 break-all">final URL: {d.finalUrl}</p>
                ) : null}

                {Object.keys(d.headers).length > 0 || d.requestId ? (
                  <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                    {Object.entries(d.headers).map(([name, value]) => (
                      <span
                        key={name}
                        className="rounded border border-ink-200 bg-white px-1.5 py-0.5 font-mono text-[11px] text-ink-600"
                      >
                        {name}: {value}
                      </span>
                    ))}
                    {d.requestId ? <RequestIdChip value={d.requestId} /> : null}
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        <p className="mt-3 text-xs leading-relaxed text-ink-500">
          Outbound attempts against Rayern only — never browser API failures. Bodies and headers are sanitized before
          storage; tokens and authorization headers are never recorded.
        </p>
      </CardBody>
    </Card>
  )
}
