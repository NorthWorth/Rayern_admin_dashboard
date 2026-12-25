import { apiRequest, buildQuery, HttpError, USE_DEMO_DATA } from '../lib/api'

interface Envelope<T> {
  success?: boolean
  data?: T
  error?: { code?: string; message?: string }
}

function unwrap<T>(body: unknown): T {
  const envelope = body as Envelope<T>
  if (envelope && typeof envelope === 'object' && envelope.success === false) {
    throw new HttpError(envelope.error?.message ?? 'Rayern rejected the refund request', undefined, {
      code: envelope.error?.code,
    })
  }
  if (envelope && typeof envelope === 'object' && 'data' in envelope && envelope.data !== undefined) {
    return envelope.data
  }
  return body as T
}

export interface RefundRecord {
  id: string
  paymentId: string | null
  paymentReference: string
  workspaceId: string | null
  billingAccount: string | null
  amountMinor: number
  currency: string
  type: string
  reason: string | null
  status: string
  paystackRefundId: string | null
  paystackRefundReference: string
  idempotencyKey: string
  requestedBy: { id: string | null; email: string | null }
  failureReason: string | null
  refundedAt: string | null
  createdAt: string | null
  updatedAt: string | null
}

export interface RefundListPage {
  pagination: { page: number; limit: number; totalResults: number; totalPages: number }
  refunds: RefundRecord[]
}

export interface RefundCreateInput {
  paymentId?: string
  paymentReference?: string
  amountMinor?: number
  reason?: string
  confirm: true
  idempotencyKey: string
}

export interface RefundCreateResult {
  refund: RefundRecord
  duplicate: boolean
  payment?: { id: string; reference: string; amountMinor: number; currency: string; refundedAmountMinor: number; refundStatus: string }
  subscription?: { id: string; refundedAmountMinor: number; refundStatus: string } | null
}

export const refundsService = {
  async list(filters: { paymentReference?: string; status?: string; page?: number; limit?: number } = {}): Promise<RefundListPage> {
    if (USE_DEMO_DATA) {
      return { pagination: { page: filters.page ?? 1, limit: filters.limit ?? 50, totalResults: 0, totalPages: 1 }, refunds: [] }
    }
    const query = buildQuery({
      paymentReference: filters.paymentReference,
      status: filters.status,
      page: filters.page ?? 1,
      limit: filters.limit ?? 50,
    })
    const data = unwrap<RefundListPage>(await apiRequest<unknown>(`/api/v1/admin/refunds${query}`))
    return {
      pagination: data?.pagination ?? { page: filters.page ?? 1, limit: filters.limit ?? 50, totalResults: 0, totalPages: 1 },
      refunds: Array.isArray(data?.refunds) ? data.refunds : [],
    }
  },

  async create(input: RefundCreateInput): Promise<RefundCreateResult> {
    const data = unwrap<RefundCreateResult>(await apiRequest<unknown>('/api/v1/admin/refunds', {
      method: 'POST',
      body: input,
    }))
    return data
  },
} as const

export const refundService = refundsService