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
import { refundsService, type RefundRecord } from '../services/refunds'
import { errorMessage } from '../lib/api'

const PAGE_SIZE = 25

export function RefundsPage() {
  const [status, setStatus] = useState('')
  const [paymentReference, setPaymentReference] = useState('')
  const [page, setPage] = useState(1)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // create form
  const [paymentId, setPaymentId] = useState('')
  const [paymentRef, setPaymentRef] = useState('')
  const [amountMinor, setAmountMinor] = useState('')
  const [reason, setReason] = useState('')
  const [idempotencyKey, setIdempotencyKey] = useState('')
  const [confirm, setConfirm] = useState(false)

  const listQ = useQuery(
    () => refundsService.list({ status: status || undefined, paymentReference: paymentReference || undefined, page, limit: PAGE_SIZE }),
    [status, paymentReference, page],
  )
  usePageRefresh([listQ])

  const refunds = listQ.data?.refunds ?? []

  async function createRefund() {
    setBusy(true)
    setError(null)
    try {
      await refundsService.create({
        paymentId: paymentId || undefined,
        paymentReference: paymentRef || undefined,
        amountMinor: amountMinor ? Number(amountMinor) : undefined,
        reason: reason || undefined,
        confirm: true,
        idempotencyKey,
      })
      setConfirm(false)
      await listQ.refetch()
    } catch (e) {
      setError(errorMessage(e, 'The refund could not be created.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mx-auto max-w-7xl space-y-6 p-6">
      <PageHeader title="Refunds" description="Create and review refunds against verified Paystack payments." />

      <Card>
        <CardHeader title="Create refund" subtitle="Partial or full; requires confirm and idempotency key" />
        <CardBody>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <Input placeholder="paymentId (optional)" value={paymentId} onChange={(e) => setPaymentId(e.target.value)} />
            <Input placeholder="paymentReference (optional)" value={paymentRef} onChange={(e) => setPaymentRef(e.target.value)} />
            <Input placeholder="amountMinor (optional = full)" value={amountMinor} onChange={(e) => setAmountMinor(e.target.value)} />
            <Input placeholder="reason" value={reason} onChange={(e) => setReason(e.target.value)} />
            <Input placeholder="idempotencyKey (>=8)" value={idempotencyKey} onChange={(e) => setIdempotencyKey(e.target.value)} />
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} /> confirm
            </label>
          </div>
          <div className="mt-3">
            <Button disabled={busy || !confirm || !idempotencyKey} onClick={() => void createRefund()}>
              {busy ? 'Processing…' : 'Create refund'}
            </Button>
            {error ? <p className="mt-2 text-xs text-red-600">{error}</p> : null}
          </div>
        </CardBody>
      </Card>

      <Card>
        <CardHeader title="Refunds" subtitle={`${listQ.data?.pagination.totalResults ?? 0} total`} />
        {listQ.loading ? (
          <CardBody><LoadingBlock rows={6} /></CardBody>
        ) : listQ.error ? (
          <ErrorState message={listQ.error} errorInfo={listQ.errorInfo} onRetry={listQ.refetch} />
        ) : refunds.length === 0 ? (
          <EmptyState title="No refunds" description="No refunds match." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-ink-200 bg-ink-50/60 text-left text-[11px] font-semibold uppercase tracking-wide text-ink-500">
                  <th className="px-4 py-2.5">Reference</th>
                  <th className="px-3 py-2.5">Amount</th>
                  <th className="px-3 py-2.5">Type</th>
                  <th className="px-3 py-2.5">Status</th>
                  <th className="px-3 py-2.5">Created</th>
                </tr>
              </thead>
              <tbody>
                {refunds.map((r: RefundRecord) => (
                  <tr key={r.id} className="border-b border-ink-100 last:border-0">
                    <td className="px-4 py-2.5 font-mono text-xs">{r.paymentReference}</td>
                    <td className="px-3 py-2.5">{r.amountMinor} {r.currency}</td>
                    <td className="px-3 py-2.5">{r.type}</td>
                    <td className="px-3 py-2.5"><Badge tone={r.status === 'processed' || r.status === 'success' ? 'green' : 'neutral'}>{r.status}</Badge></td>
                    <td className="px-3 py-2.5 text-ink-600">{r.createdAt ? formatDateTime(r.createdAt) : '—'}</td>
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