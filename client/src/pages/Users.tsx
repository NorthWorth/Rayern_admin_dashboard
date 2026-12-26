import { useState } from 'react'
import { PageHeader } from '../components/PageHeader'
import { Card, CardBody, CardHeader } from '../components/ui/Card'
import { Badge, StatusBadge, type BadgeTone } from '../components/ui/Badge'
import { Pagination } from '../components/Pagination'
import { EmptyState, ErrorState, LoadingBlock } from '../components/ui/states'
import { useQuery } from '../hooks/useQuery'
import { usePageRefresh } from '../hooks/usePageRefresh'
import { usersService } from '../services/users'
import { formatDateTime, titleCase } from '../lib/utils'
import type { AdminUserRecord } from '../lib/types'

const PAGE_SIZE = 25

function statusTone(s: string | undefined): BadgeTone {
  if (s === 'active') return 'green'
  if (s === 'suspended') return 'amber'
  return 'red'
}

export function UsersPage() {
  const [page, setPage] = useState(1)

  const listQ = useQuery(
    () => usersService.directory({ page, limit: PAGE_SIZE }),
    [page],
  )
  usePageRefresh([listQ], ['Users directory'])

  const users = listQ.data?.users ?? []
  const total = listQ.data?.pagination.totalResults ?? 0

  return (
    <div className="mx-auto max-w-7xl space-y-6 p-4 sm:p-6">
      <PageHeader
        title="Users"
        description="Rayern account directory: plan, subscription status, last login and custom-plan details."
      />

      <Card>
        <CardHeader title="Accounts" subtitle={`${total} account(s)`} />

        {listQ.loading ? (
          <CardBody><LoadingBlock rows={8} /></CardBody>
        ) : listQ.error ? (
          <ErrorState message={listQ.error} errorInfo={listQ.errorInfo} onRetry={listQ.refetch} />
        ) : users.length === 0 ? (
          <EmptyState title="No users" description="No Rayern accounts returned." />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-ink-200 bg-ink-50/60 text-left text-[11px] font-semibold uppercase tracking-wide text-ink-500">
                    <th scope="col" className="px-4 py-2.5">Name</th>
                    <th scope="col" className="px-3 py-2.5">Email</th>
                    <th scope="col" className="px-3 py-2.5">Plan</th>
                    <th scope="col" className="px-3 py-2.5">Subscription</th>
                    <th scope="col" className="px-3 py-2.5">Last login</th>
                    <th scope="col" className="px-3 py-2.5">Custom</th>
                  </tr>
                </thead>
                <tbody>
                  {users.map((u: AdminUserRecord) => {
                    const name = [u.firstName, u.lastName].filter(Boolean).join(' ').trim() || u.email
                    const plan = u.subscription?.plan ?? u.workspace?.plan ?? 'starter'
                    const subscriptionStatus = u.subscription?.status ?? 'none'
                    const custom = u.isCustom || u.subscription?.isCustom
                    const customAmount = u.customMonthlyAmount ?? u.subscription?.customMonthlyAmount ?? null
                    const customWorkspaces = u.customMaxWorkspaces ?? u.subscription?.customMaxWorkspaces ?? null
                    const customSeats = u.customMaxTeamSeats ?? u.subscription?.customMaxTeamSeats ?? null
                    return (
                      <tr key={u.id} className="border-b border-ink-100 last:border-0 hover:bg-ink-50/70">
                        <td className="px-4 py-2.5 font-medium text-ink-800">{name}</td>
                        <td className="px-3 py-2.5 text-ink-700">{u.email}</td>
                        <td className="px-3 py-2.5 text-ink-700">{titleCase(plan)}</td>
                        <td className="px-3 py-2.5">
                          <StatusBadge tone={statusTone(subscriptionStatus)}>{titleCase(subscriptionStatus)}</StatusBadge>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-ink-600">{u.lastLoginAt ? formatDateTime(u.lastLoginAt) : '—'}</td>
                        <td className="px-3 py-2.5 text-ink-600">
                          {custom ? (
                            <span>
                              custom
                              {customAmount != null ? ` · ${customAmount}` : ''}
                              {customWorkspaces != null ? ` · ${customWorkspaces} ws` : ''}
                              {customSeats != null ? ` · ${customSeats} seats` : ''}
                            </span>
                          ) : '—'}
                        </td>
                      </tr>
                    )
                  })}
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