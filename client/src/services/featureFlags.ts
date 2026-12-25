import { apiRequest, HttpError, USE_DEMO_DATA } from '../lib/api'

interface Envelope<T> {
  success?: boolean
  data?: T
  error?: { code?: string; message?: string }
}

function unwrap<T>(body: unknown): T {
  const envelope = body as Envelope<T>
  if (envelope && typeof envelope === 'object' && envelope.success === false) {
    throw new HttpError(envelope.error?.message ?? 'Rayern rejected the feature flag request', undefined, {
      code: envelope.error?.code,
    })
  }
  if (envelope && typeof envelope === 'object' && 'data' in envelope && envelope.data !== undefined) {
    return envelope.data
  }
  return body as T
}

export interface FeatureFlagRecord {
  key: string
  description: string
  enabled: boolean
  updatedBy?: { id: string | null; email: string | null }
  updatedAt: string | null
  isDefault: boolean
}

export interface FeatureFlagSetInput {
  enabled: boolean
  description?: string
  confirm: true
}

export const featureFlagsService = {
  async list(): Promise<FeatureFlagRecord[]> {
    if (USE_DEMO_DATA) return []
    const data = unwrap<{ featureFlags: FeatureFlagRecord[] }>(await apiRequest<unknown>('/api/v1/admin/feature-flags'))
    return Array.isArray(data?.featureFlags) ? data.featureFlags : []
  },

  async set(key: string, input: FeatureFlagSetInput): Promise<FeatureFlagRecord> {
    const data = unwrap<{ featureFlag: FeatureFlagRecord }>(await apiRequest<unknown>(`/api/v1/admin/feature-flags/${encodeURIComponent(key)}`, {
      method: 'PUT' as 'POST',
      body: input,
    }))
    return data.featureFlag
  },

  async update(key: string, input: FeatureFlagSetInput): Promise<FeatureFlagRecord> {
    return this.set(key, input)
  },
} as const

export const featureFlagService = featureFlagsService