import { apiRequest, HttpError, USE_DEMO_DATA } from '../lib/api'

interface Envelope<T> {
  success?: boolean
  data?: T
  error?: { code?: string; message?: string }
}

function unwrap<T>(body: unknown): T {
  const envelope = body as Envelope<T>
  if (envelope && typeof envelope === 'object' && envelope.success === false) {
    throw new HttpError(envelope.error?.message ?? 'Rayern rejected the support code request', undefined, {
      code: envelope.error?.code,
    })
  }
  if (envelope && typeof envelope === 'object' && 'data' in envelope && envelope.data !== undefined) {
    return envelope.data
  }
  return body as T
}

export interface SupportCodeRecord {
  id: string
  codeLast4?: string
  accountId?: string
  accountEmail?: string
  plan?: string
  monthlyAmountMinor?: number
  intervalAmountMinor?: number | null
  currency?: string
  billingInterval?: string
  limits?: { maxWorkspaces: number | null; maxTeamSeats: number | null }
  entitlements?: Record<string, unknown>
  maxRedemptions?: number
  redemptionCount?: number
  expiresAt?: string | null
  status?: string
  deactivatedAt?: string | null
  issuedBy?: { id: string; email: string | null; name: string | null } | null
  issuedAt?: string | null
  redeemedBy?: { id: string; email: string | null; name: string | null } | null
  redeemedAt?: string | null
  redemptionWorkspaceId?: string | null
  createdAt?: string | null
}

export interface SupportCodeIssueInput {
  accountEmail: string
  planId: 'pro' | 'business' | 'premium'
  monthlyAmountMinor?: number
  intervalAmountMinor?: number
  annualAmountMinor?: number
  currency?: string
  billingInterval?: 'monthly' | 'annual'
  maxWorkspaces: number
  maxTeamSeats: number
  entitlements?: Record<string, boolean | number>
  additionalEntitlements?: Record<string, boolean | number>
  maxRedemptions?: number
  expiresAt?: string | null
  customPlanRequestId?: string
}

export interface SupportCodeIssueResult {
  code: string
  supportCode: SupportCodeRecord
}

export const supportCodesService = {
  async list(): Promise<SupportCodeRecord[]> {
    if (USE_DEMO_DATA) return []
    const data = unwrap<{ supportCodes: SupportCodeRecord[] }>(await apiRequest<unknown>('/api/v1/admin/support-codes'))
    return Array.isArray(data?.supportCodes) ? data.supportCodes : []
  },

  async issue(input: SupportCodeIssueInput): Promise<SupportCodeIssueResult> {
    const data = unwrap<SupportCodeIssueResult>(await apiRequest<unknown>('/api/v1/admin/support-codes', {
      method: 'POST',
      body: input,
    }))
    return data
  },

  async revoke(id: string): Promise<SupportCodeRecord> {
    const data = unwrap<{ supportCode: SupportCodeRecord }>(await apiRequest<unknown>(`/api/v1/admin/support-codes/${encodeURIComponent(id)}/deactivate`, {
      method: 'POST',
    }))
    return data.supportCode
  },

  async deactivate(id: string): Promise<SupportCodeRecord> {
    return this.revoke(id)
  },
} as const

export const supportCodeService = supportCodesService