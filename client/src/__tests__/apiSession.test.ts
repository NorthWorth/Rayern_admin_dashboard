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
  })

  test('a bare 401 with no dashboard code is treated as a failed request, not expiry', async () => {
    const api = await loadApi()
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(401, { error: 'Not allowed' })))

    const events: string[] = []
    window.addEventListener(api.AUTH_EVENT, () => events.push('expired'))

    await expect(api.apiRequest('/errors')).rejects.toMatchObject({ status: 401 })
    expect(events).toEqual([])
  })

  test('a rejected fetch becomes an actionable HttpError without ending the session', async () => {
    const api = await loadApi()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
    )

    const events: string[] = []
    const listener = () => events.push('expired')
    window.addEventListener(api.AUTH_EVENT, listener)

    try {
      const err = await api.apiRequest('/api/v1/admin/feature-flags').catch((e: unknown) => e)
      expect(err).toBeInstanceOf(api.HttpError)
      expect(err).toMatchObject({ code: 'NETWORK_ERROR', status: undefined })
      expect((err as Error).message).toContain('Cannot reach the dashboard server')
      expect((err as { nextStep?: string }).nextStep).toBeTruthy()
      expect((err as Error).message).not.toBe('Failed to fetch')
    } finally {
      window.removeEventListener(api.AUTH_EVENT, listener)
    }
    expect(events).toEqual([])
  })

  test('an aborted request is reported as cancelled', async () => {
    const api = await loadApi()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new DOMException('The operation was aborted.', 'AbortError')
      }),
    )

    const controller = new AbortController()
    controller.abort()
    const err = await api.apiRequest('/platform-metrics/overview', { signal: controller.signal }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(api.HttpError)
    expect(err).toMatchObject({ code: 'REQUEST_ABORTED' })
    expect((err as Error).message).toContain('cancelled')
  })

  test('non-JSON error responses get status-based text with a next step', async () => {
    const api = await loadApi()
    const cases: Array<{ status: number; headers?: Record<string, string>; message: RegExp }> = [
      { status: 401, message: /Your session has ended\. Sign in again to continue\./ },
      { status: 403, message: /You do not have permission for this action\./ },
      { status: 404, message: /does not have this page\. Check that the backend is up to date\./ },
      { status: 503, message: /dashboard server is not responding\. It may be restarting\./ },
      { status: 429, headers: { 'Retry-After': '7' }, message: /Wait 7 seconds, then try again\./ },
    ]
    for (const c of cases) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('not json', { status: c.status, headers: c.headers ?? {} })),
      )
      const err = await api.apiRequest(`/path-${c.status}`).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(api.HttpError)
      expect((err as Error).message).toMatch(c.message)
      expect((err as { nextStep?: string }).nextStep).toBeTruthy()
      if (c.status === 429) expect((err as { retryAfterSec?: number }).retryAfterSec).toBe(7)
    }
  })

  test('keeps a server-provided error message and still adds a next step', async () => {
    const api = await loadApi()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(503, {
          success: false,
          error: {
            code: 'RAYERN_ADMIN_API_UNAVAILABLE',
            message: 'Rayern admin API is not configured (set RAYERN_API_BASE_URL, RAYERN_ADMIN_EMAIL and RAYERN_ADMIN_PASSWORD)',
          },
        }),
      ),
    )

    const err = await api.apiRequest('/api/v1/admin/feature-flags').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(api.HttpError)
    expect((err as Error).message).toContain('Rayern admin API is not configured')
    expect(err).toMatchObject({ status: 503, code: 'RAYERN_ADMIN_API_UNAVAILABLE' })
    expect((err as { nextStep?: string }).nextStep).toBeTruthy()
  })

  test('login reports an unreachable server with the shared wording', async () => {
    const api = await loadApi()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
    )

    const err = await api.login('ops@rayern.test', 'secret').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(api.HttpError)
    expect((err as Error).message).toContain('Cannot reach the dashboard server')
    expect(err).toMatchObject({ code: 'NETWORK_ERROR' })
  })

  test('GET /auth/me reports the operator the session belongs to', async () => {
    const api = await loadApi()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(200, { operator: { name: 'Ada', email: 'ada@rayern.test', role: 'admin' } })),
    )

    await expect(api.me()).resolves.toEqual({ name: 'Ada', email: 'ada@rayern.test', role: 'admin' })
  })
})
