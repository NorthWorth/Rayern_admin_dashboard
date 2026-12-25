import { apiRequest, USE_DEMO_DATA } from '../lib/api'
import type { DashboardAdmin } from '../lib/types'

function delay<T>(value: T, ms = 180): Promise<T> {
  return new Promise((resolve) => setTimeout(resolve, ms, value))
}

export interface TotpEnrollment {
  secret: string
  otpauthUri: string
}

/** Dashboard operator management + second-factor setup (dashboard API). */
export const adminsService = {
  list(): Promise<DashboardAdmin[]> {
    if (USE_DEMO_DATA) return delay([])
    return apiRequest<{ items: DashboardAdmin[] }>('/admins').then((r) => r.items ?? [])
  },

  disable(id: string): Promise<{ ok: boolean; sessionsRevoked?: number }> {
    if (USE_DEMO_DATA) return delay({ ok: false })
    return apiRequest(`/admins/${encodeURIComponent(id)}/disable`, { method: 'POST' })
  },

  enable(id: string): Promise<{ ok: boolean }> {
    if (USE_DEMO_DATA) return delay({ ok: false })
    return apiRequest(`/admins/${encodeURIComponent(id)}/enable`, { method: 'POST' })
  },

  totpEnroll(): Promise<TotpEnrollment> {
    if (USE_DEMO_DATA) return Promise.reject(new Error('Demo mode — no dashboard backend is connected.'))
    return apiRequest<TotpEnrollment>('/auth/totp/enroll', { method: 'POST' })
  },

  totpVerify(code: string): Promise<{ ok: boolean }> {
    if (USE_DEMO_DATA) return Promise.reject(new Error('Demo mode — no dashboard backend is connected.'))
    return apiRequest<{ ok: boolean }>('/auth/totp/verify', { method: 'POST', body: { code } })
  },
}
