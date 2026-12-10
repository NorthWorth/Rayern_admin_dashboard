import { apiRequest } from '../lib/api'

/** Read-only state of an unsubscribe link (public, no session). */
export interface UnsubscribeCheck {
  state: 'valid'
  email: string
  alreadySuppressed: boolean
}

export interface UnsubscribeResult {
  state: 'unsubscribed'
  email: string
}

/**
 * Public unsubscribe endpoints. The signed token in the URL is the only
 * credential — no dashboard session is involved. A used, expired or tampered
 * token answers 410 and the page shows the invalid state.
 */
export const unsubscribeService = {
  check(token: string, signal?: AbortSignal): Promise<UnsubscribeCheck> {
    return apiRequest<UnsubscribeCheck>(`/unsubscribe/${encodeURIComponent(token)}`, { signal })
  },

  confirm(token: string): Promise<UnsubscribeResult> {
    return apiRequest<UnsubscribeResult>(`/unsubscribe/${encodeURIComponent(token)}`, { method: 'POST' })
  },
}
