import { useState } from 'react'
import { Card, CardBody, CardHeader } from '../components/ui/Card'
import { SearchInput } from '../components/SearchInput'
import { Badge } from '../components/ui/Badge'
import { Input, Select } from '../components/ui/Input'
import { Pagination } from '../components/Pagination'
import { EmptyState, ErrorState, LoadingBlock } from '../components/ui/states'
import { auditService } from '../services/audit'
import { useDebouncedValue } from '../hooks/useDebouncedValue'
import { useQuery } from '../hooks/useQuery'
import { usePageRefresh } from '../hooks/usePageRefresh'
import { formatDateTime } from '../lib/utils'
import type { AuditActorKind, AuditEvent } from '../lib/types'

const PAGE_SIZE = 50

export function AuditPage() {
  const [search, setSearch] = useState('')
  const [actorKind, setActorKind] = useState<AuditActorKind | 'all'>('all')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [page, setPage] = useState(1)
  const debouncedSearch = useDebouncedValue(search)

  const listQ = useQuery(
    () => auditService.list({ search: debouncedSearch, actorKind, from: from || undefined, to: to || undefined, page, pageSize: PAGE_SIZE }),
    [debouncedSearch, actorKind, from, to, page],
  )
  usePageRefresh([listQ])

  const events = listQ.data?.items ?? []
  const total = listQ.data?.total ?? 0

  return (
    <div className="mx-auto max-w-7xl space-y-6 p-6">
      <Card>
        <CardHeader
          title="Audit log"
          subtitle="Administrative and important system events"
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <SearchInput
                value={search}
                onChange={(value) => {
                  setSearch(value)
                  setPage(1)
                }}
                placeholder="Search actor, action, target…"
                className="w-64"
              />
              <Select
                aria-label="Filter by actor"
                value={actorKind}
                onChange={(e) => {
                  setActorKind(e.target.value as AuditActorKind | 'all')
                  setPage(1)
                }}
                className="w-32"
              >
                <option value="all">All actors</option>
                <option value="admin">Admin</option>
                <option value="system">System</option>
              </Select>
              <label className="flex items-center gap-1.5 text-xs text-ink-500">
                From
                <Input
                  type="date"
                  aria-label="From date"
                  value={from}
                  onChange={(e) => {
                    setFrom(e.target.value)
                    setPage(1)
                  }}
                  className="w-36"
                />
              </label>
              <label className="flex items-center gap-1.5 text-xs text-ink-500">
                To
                <Input
                  type="date"
                  aria-label="To date"
                  value={to}
                  onChange={(e) => {
                    setTo(e.target.value)
                    setPage(1)
                  }}
                  className="w-36"
                />
              </label>
            </div>
          }
        />
        {listQ.loading ? (
          <CardBody><LoadingBlock rows={8} /></CardBody>
        ) : listQ.error ? (
          <ErrorState message={listQ.error} errorInfo={listQ.errorInfo} onRetry={listQ.refetch} />
        ) : events.length === 0 ? (
          <EmptyState title="No audit events" description="Adjust the search, actor or date filters." />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-ink-200 bg-ink-50/60 text-left text-[11px] font-semibold uppercase tracking-wide text-ink-500">
                    <th scope="col" className="px-4 py-2.5">Actor</th>
                    <th scope="col" className="px-3 py-2.5">Action</th>
                    <th scope="col" className="px-3 py-2.5">Target</th>
                    <th scope="col" className="px-3 py-2.5">Metadata</th>
                    <th scope="col" className="px-3 py-2.5">Time</th>
                  </tr>
                </thead>
                <tbody>
                  {events.map((ev: AuditEvent) => (
                    <tr key={ev.id} className="border-b border-ink-100 last:border-0 hover:bg-ink-50/70">
                      <td className="px-4 py-2.5">
                        <span className="inline-flex items-center gap-2">
                          <span className={`flex h-6 w-6 items-center justify-center rounded-full text-[10px] font-semibold ${ev.actorKind === 'admin' ? 'bg-ink-900 text-white' : 'bg-ink-200 text-ink-600'}`}>
                            {ev.actorKind === 'admin' ? 'A' : 'S'}
                          </span>
                          <span className="text-ink-800">{ev.actor}</span>
                        </span>
                      </td>
                      <td className="px-3 py-2.5"><code className="rounded bg-ink-100 px-1.5 py-0.5 text-[11px] font-medium text-ink-700">{ev.action}</code></td>
                      <td className="px-3 py-2.5 font-mono text-[12px] text-ink-700">{ev.target}</td>
                      <td className="px-3 py-2.5">
                        <div className="flex flex-wrap gap-1">
                          {Object.entries(ev.metadata).map(([k, v]) => (
                            <Badge key={k} tone="neutral">{k}: {v}</Badge>
                          ))}
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-ink-600">{formatDateTime(ev.timestamp)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pagination page={page} pageSize={PAGE_SIZE} total={total} onPageChange={setPage} />
          </>
        )}
      </Card>
    </div>
  )
}
