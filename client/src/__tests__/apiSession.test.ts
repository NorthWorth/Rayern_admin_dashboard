import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

/**
 * Session handling in the API client.
 *
 * The defect this guards: every 401 used to end the admin session, so a page
 * whose data is proxied to Rayern (Users, Feedback) signed the operator out
 * whenever Rayern rejected the dashboard's *service account* — even though the
 * operator's own token was valid.
 *
 * Only the dashboard's own guard may end a session, and it says so with
 * `code: "UNAUTHENTICATED"`.
 */

const ORIGINAL_ENV = { ...import.meta.env }

async function loadApi() {
  vi.resetModules()
  // A configured API base is required for apiRequest to issue a request at all.
  vi.stubEnv('VITE_ADMIN_API_URL', 'https://dashboard.test')
  return import('../lib/api')
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

beforeEach(() => {
  localStorage.clear()
  vi.unstubAllGlobals()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Object.assign(import.meta.env, ORIGINAL_ENV)
})

describe('apiRequest session handling', () => {
  test('a UNAUTHENTICATED 401 from the dashboard ends the session', async () => {
    const api = await loadApi()
    localStorage.setItem('rayern_admin_token', 'valid-looking-token')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(401, { success: false, error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } }),
      ),
    )

    const events: string[] = []
    window.addEventListener(api.AUTH_EVENT, () => events.push('expired'))

    await expect(api.apiRequest('/platform-metrics/overview')).rejects.toMatchObject({ status: 401 })

    expect(events).toEqual(['expired'])
  })

  test('a proxied upstream 401/failure does not end an otherwise valid session', async () => {
    const api = await loadApi()
    localStorage.setItem('rayern_admin_token', 'valid-looking-token')
    // What the proxy now answers when Rayern rejects the service account.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(502, {
          success: false,
          error: { code: 'RAYERN_ADMIN_UNAUTHENTICATED', message: 'Rayern rejected the dashboard service account' },
        }),
      ),
    )

    const events: string[] = []
    window.addEventListener(api.AUTH_EVENT, () => events.push('expired'))

    await expect(api.apiRequest('/api/v1/admin/users')).rejects.toMatchObject({
      status: 502,
      code: 'RAYERN_ADMIN_UNAUTHENTICATED',
    })

    expect(events).toEqual([])
    // The token is still there: nothing about this failure invalidated it.
    expect(localStorage.getItem('rayern_admin_token')).toBe('valid-looking-token')
  })

  test('a bare 401 with no dashboard code is treated as a failed request, not expiry', async () => {
    const api = await loadApi()
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(401, { error: 'Not allowed' })))

    const events: string[] = []
    window.addEventListener(api.AUTH_EVENT, () => events.push('expired'))

    await expect(api.apiRequest('/errors')).rejects.toMatchObject({ status: 401 })
    expect(events).toEqual([])
  })

  test('GET /auth/me reports the operator the token belongs to', async () => {
    const api = await loadApi()
    localStorage.setItem('rayern_admin_token', 'valid-looking-token')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(200, { operator: { name: 'Ada', email: 'ada@rayern.test', role: 'admin' } })),
    )

    await expect(api.me()).resolves.toEqual({ name: 'Ada', email: 'ada@rayern.test', role: 'admin' })
  })
})
