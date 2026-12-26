import { useState } from 'react'
import { PageHeader } from '../components/PageHeader'
import { Card, CardBody, CardHeader } from '../components/ui/Card'
import { Badge } from '../components/ui/Badge'
import { Input } from '../components/ui/Input'
import { Button } from '../components/ui/Button'
import { EmptyState, ErrorState, LoadingBlock } from '../components/ui/states'
import { useQuery } from '../hooks/useQuery'
import { usePageRefresh } from '../hooks/usePageRefresh'
import { formatDateTime } from '../lib/utils'
import { supportCodesService, type SupportCodeRecord } from '../services/supportCodes'
import { errorMessage } from '../lib/api'

export function SupportCodesPage() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [accountEmail, setAccountEmail] = useState('')
  const [planId, setPlanId] = useState<'pro' | 'business' | 'premium'>('pro')
  const [monthlyAmountMinor, setMonthlyAmountMinor] = useState('')
  const [maxWorkspaces, setMaxWorkspaces] = useState('1')
  const [maxTeamSeats, setMaxTeamSeats] = useState('1')
  const [billingInterval, setBillingInterval] = useState<'monthly' | 'annual'>('monthly')
  const [expiresAt, setExpiresAt] = useState('')

  const listQ = useQuery(() => supportCodesService.list(), [])
  usePageRefresh([listQ])
  const codes = listQ.data ?? []

  async function issue() {
    setBusy(true)
    setError(null)
    try {
      await supportCodesService.issue({
        accountEmail,
        planId,
        monthlyAmountMinor: monthlyAmountMinor ? Number(monthlyAmountMinor) : undefined,
        maxWorkspaces: Number(maxWorkspaces),
        maxTeamSeats: Number(maxTeamSeats),
        billingInterval,
        expiresAt: expiresAt || null,
      })
      await listQ.refetch()
    } catch (e) {
      setError(errorMessage(e, 'The support code could not be issued.'))
    } finally {
      setBusy(false)
    }
  }

  async function revoke(id: string) {
    setBusy(true)
    setError(null)
    try {
      await supportCodesService.revoke(id)
      await listQ.refetch()
    } catch (e) {
      setError(errorMessage(e, 'The support code could not be revoked.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mx-auto max-w-7xl space-y-6 p-6">
      <PageHeader title="Support codes" description="Issue and revoke support codes (revocation blocks future redemption only)." />

      <Card>
        <CardHeader title="Issue code" />
        <CardBody>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <Input placeholder="account email" value={accountEmail} onChange={(e) => setAccountEmail(e.target.value)} />
            <select className="rounded border border-ink-200 px-2 py-1.5 text-sm" value={planId} onChange={(e) => setPlanId(e.target.value as 'pro' | 'business' | 'premium')}>
              <option value="pro">pro</option>
              <option value="business">business</option>
              <option value="premium">premium</option>
            </select>
            <Input placeholder="monthlyAmountMinor" value={monthlyAmountMinor} onChange={(e) => setMonthlyAmountMinor(e.target.value)} />
            <Input placeholder="maxWorkspaces" value={maxWorkspaces} onChange={(e) => setMaxWorkspaces(e.target.value)} />
            <Input placeholder="maxTeamSeats" value={maxTeamSeats} onChange={(e) => setMaxTeamSeats(e.target.value)} />
            <select className="rounded border border-ink-200 px-2 py-1.5 text-sm" value={billingInterval} onChange={(e) => setBillingInterval(e.target.value as 'monthly' | 'annual')}>
              <option value="monthly">monthly</option>
              <option value="annual">annual</option>
            </select>
            <Input placeholder="expiresAt (optional)" value={expiresAt} onChange={(e) => setExpiresAt(e.target.value)} />
          </div>
          <div className="mt-3">
            <Button disabled={busy || !accountEmail || !monthlyAmountMinor} onClick={() => void issue()}>
              {busy ? 'Issuing…' : 'Issue'}
            </Button>
            {error ? <p className="mt-2 text-xs text-red-600">{error}</p> : null}
          </div>
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Codes" />
        {listQ.loading ? (
          <CardBody><LoadingBlock rows={6} /></CardBody>
        ) : listQ.error ? (
          <ErrorState message={listQ.error} errorInfo={listQ.errorInfo} onRetry={listQ.refetch} />
        ) : codes.length === 0 ? (
          <EmptyState title="No codes" description="No support codes." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-ink-200 bg-ink-50/60 text-left text-[11px] font-semibold uppercase tracking-wide text-ink-500">
                  <th className="px-4 py-2.5">Last4</th>
                  <th className="px-3 py-2.5">Account</th>
                  <th className="px-3 py-2.5">Plan</th>
                  <th className="px-3 py-2.5">Status</th>
                  <th className="px-3 py-2.5">Issued</th>
                  <th className="px-3 py-2.5">Action</th>
                </tr>
              </thead>
              <tbody>
                {codes.map((c: SupportCodeRecord) => (
                  <tr key={c.id} className="border-b border-ink-100 last:border-0">
                    <td className="px-4 py-2.5 font-mono text-xs">{c.codeLast4 ?? c.id.slice(-4)}</td>
                    <td className="px-3 py-2.5">{c.accountEmail}</td>
                    <td className="px-3 py-2.5">{c.plan}</td>
                    <td className="px-3 py-2.5"><Badge tone={c.status === 'pending' ? 'amber' : c.status === 'revoked' ? 'red' : 'green'}>{c.status}</Badge></td>
                    <td className="px-3 py-2.5 text-ink-600">{c.issuedAt ? formatDateTime(c.issuedAt) : '—'}</td>
                    <td className="px-3 py-2.5">
                      {c.status !== 'revoked' ? (
                        <Button variant="secondary" onClick={() => void revoke(c.id)} disabled={busy}>Revoke</Button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  )
}