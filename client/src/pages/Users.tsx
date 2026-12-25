import { useState } from 'react'
import { PageHeader } from '../components/PageHeader'
import { Card, CardBody, CardHeader } from '../components/ui/Card'
import { Badge, StatusBadge, type BadgeTone } from '../components/ui/Badge'
import { Select } from '../components/ui/Input'
import { SearchInput } from '../components/SearchInput'
import { Pagination } from '../components/Pagination'
import { EmptyState, ErrorState, LoadingBlock } from '../components/ui/states'
import { useDebouncedValue } from '../hooks/useDebouncedValue'
import { useQuery } from '../hooks/useQuery'
import { usePageRefresh } from '../hooks/usePageRefresh'
import { usersService } from '../services/users'
import { formatDateTime, titleCase } from '../lib/utils'
import type { AccountStatus, User, VerificationStatus } from '../lib/types'

const PAGE_SIZE = 25

function verificationTone(v: VerificationStatus): BadgeTone {
  if (v === 'verified') return 'green'
  if (v === 'pending') return 'amber'
  return 'neutral'
}

function statusTone(s: AccountStatus): BadgeTone {
  if (s === 'active') return 'green'
  if (s === 'suspended') return 'amber'
  return 'red'
}

/**
 * Users directory — built on the existing dashboard GET /users endpoint
 * (name/email search, verification + status filters, pagination, signup date).
 * Subscription and plan figures live in the synced snapshot aggregates, not in
 * this account row; that is stated on the page.
 */
export function UsersPage() {
  const [search, setSearch] = useState('')
  const [verification, setVerification] = useState<VerificationStatus | 'all'>('all')
  const [status, setStatus] = useState<AccountStatus | 'all'>('all')
  const [page, setPage] = useState(1)
  const debouncedSearch = useDebouncedValue(search)

  const listQ = useQuery(
    () => usersService.list({ search: debouncedSearch, verification, status, page, pageSize: PAGE_SIZE }),
    [debouncedSearch, verification, status, page],
  )
  usePageRefresh([listQ], ['Users directory'])

  const users = listQ.data?.items ?? []
  const total = listQ.data?.total ?? 0

  return (
    <div className="mx-auto max-w-7xl space-y-6 p-4 sm:p-6">
      <PageHeader
        title="Users"
        description="Account directory: name, email, verification, status and signup date."
        footnote="Subscription plan and billing figures come from the synced Rayern snapshot and are shown on Revenue and Platform metrics, not on this directory."
      />

      <Card>
        <CardHeader
          title="Accounts"
          subtitle={`${total} account(s)`}
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <SearchInput
                value={search}
                onChange={(value) => {
                  setSearch(value)
                  setPage(1)
                }}
                placeholder="Search name or email…"
                className="w-64"
              />
              <Select
                aria-label="Filter by verification"
                value={verification}
                onChange={(e) => {
                  setVerification(e.target.value as VerificationStatus | 'all')
                  setPage(1)
                }}
                className="w-36"
              >
                <option value="all">All verification</option>
                <option value="verified">Verified</option>
                <option value="unverified">Unverified</option>
                <option value="pending">Pending</option>
              </Select>
              <Select
                aria-label="Filter by status"
                value={status}
                onChange={(e) => {
                  setStatus(e.target.value as AccountStatus | 'all')
                  setPage(1)
                }}
                className="w-32"
              >
                <option value="all">All status</option>
                <option value="active">Active</option>
                <option value="suspended">Suspended</option>
                <option value="closed">Closed</option>
              </Select>
            </div>
          }
        />

        <p className="border-b border-ink-100 bg-ink-50/60 px-4 py-2 text-xs text-ink-600">
          Subscription plan and status come from the synced Rayern snapshot (see Revenue / Platform metrics). This
          directory shows account metadata only.
        </p>

        {listQ.loading ? (
          <CardBody><LoadingBlock rows={8} /></CardBody>
        ) : listQ.error ? (
          <ErrorState message={listQ.error} onRetry={listQ.refetch} />
        ) : users.length === 0 ? (
          <EmptyState title="No users match" description="Adjust the search, verification or status filter." />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-ink-200 bg-ink-50/60 text-left text-[11px] font-semibold uppercase tracking-wide text-ink-500">
                    <th scope="col" className="px-4 py-2.5">Name</th>
                    <th scope="col" className="px-3 py-2.5">Email</th>
                    <th scope="col" className="px-3 py-2.5">Verification</th>
                    <th scope="col" className="px-3 py-2.5">Status</th>
                    <th scope="col" className="px-3 py-2.5">Signed up</th>
                  </tr>
                </thead>
                <tbody>
                  {users.map((u: User) => (
                    <tr key={u.id} className="border-b border-ink-100 last:border-0 hover:bg-ink-50/70">
                      <td className="px-4 py-2.5 font-medium text-ink-800">{u.name || '—'}</td>
                      <td className="px-3 py-2.5 text-ink-700">{u.email}</td>
                      <td className="px-3 py-2.5">
                        <Badge tone={verificationTone(u.verification)}>{titleCase(u.verification)}</Badge>
                      </td>
                      <td className="px-3 py-2.5">
                        <StatusBadge tone={statusTone(u.status)}>{titleCase(u.status)}</StatusBadge>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-ink-600">{formatDateTime(u.createdAt)}</td>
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
