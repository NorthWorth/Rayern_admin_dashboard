import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

/**
 * Startup session check in the dashboard shell.
 *
 * A token in localStorage is not proof of a live session — it may be expired or
 * revoked. When one is present the shell asks the backend once (`GET /auth/me`)
 * before rendering any protected route, and it must distinguish three outcomes:
 *
 *  - accepted    → render the console;
 *  - rejected    → discard the token and show the login page, flagging expiry;
 *  - unreachable → keep the operator signed in (infrastructure failure is not a
 *                  session end) and let each page report its own error.
 *
 * The defect this guards: a dead token used to render the console until some
 * unrelated request happened to 401, and a backend outage could sign the
 * operator out.
 */

const TOKEN_KEY = 'rayern_admin_token'
const OPERATOR_KEY = 'rayern_admin_operator'

const ORIGINAL_ENV = { ...import.meta.env }

/** Shells rendered by the current test, unmounted in `afterEach`. */
let mounted: Array<{ unmount: () => void }> = []

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

type FetchHandler = (url: string) => Promise<Response>

/**
 * Renders the real `App` on a route that fetches nothing (`/404`), so the test
 * observes only the shell's session gate.
 *
 * Modules are reset (and React, the renderer, the router and the app imported
 * together afterwards) because `lib/api` reads `VITE_ADMIN_API_URL` at import
 * time: the test needs a configured backend, and mixing module instances would
 * give the component a different React copy than the renderer.
 */
async function renderShell(fetchImpl: FetchHandler) {
  vi.resetModules()
  vi.stubEnv('VITE_ADMIN_API_URL', 'https://dashboard.test')
  vi.stubGlobal('fetch', vi.fn(fetchImpl))

  const React = await import('react')
  const rtl = await import('@testing-library/react')
  const { MemoryRouter } = await import('react-router-dom')
  const { default: App } = await import('../App')

  const view = rtl.render(
    React.createElement(MemoryRouter, { initialEntries: ['/404'] }, React.createElement(App)),
  )
  mounted.push(view)
  return { ...rtl, view }
}

beforeEach(() => {
  localStorage.clear()
  vi.unstubAllGlobals()
})

afterEach(() => {
  for (const view of mounted) view.unmount()
  mounted = []
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Object.assign(import.meta.env, ORIGINAL_ENV)
})

describe('startup session check', () => {
  test('a token the backend accepts renders the console', async () => {
    localStorage.setItem(TOKEN_KEY, 'live-token')
    const seen: string[] = []

    const { screen, waitFor } = await renderShell(async (url) => {
      seen.push(url)
      return jsonResponse(200, { operator: { name: 'Ada', email: 'ada@rayern.test', role: 'admin' } })
    })

    // The gate renders before any protected page is shown.
    expect(screen.getByText('Checking session…')).toBeInTheDocument()

    await waitFor(() => expect(screen.getByText('Founder dashboard')).toBeInTheDocument())

    expect(seen).toEqual(['https://dashboard.test/auth/me'])
    expect(screen.queryByRole('heading', { name: 'Sign in' })).not.toBeInTheDocument()
    // A valid session keeps its token: nothing was invalidated.
    expect(localStorage.getItem(TOKEN_KEY)).toBe('live-token')
  })

  test('a token the backend rejects ends the session and asks for sign-in', async () => {
    localStorage.setItem(TOKEN_KEY, 'revoked-token')
    localStorage.setItem(OPERATOR_KEY, JSON.stringify({ name: 'Ada', email: 'ada@rayern.test' }))

    const { screen, waitFor } = await renderShell(async () =>
      jsonResponse(401, {
        success: false,
        error: { code: 'UNAUTHENTICATED', message: 'Authentication required' },
      }),
    )

    await waitFor(() => expect(screen.getByRole('heading', { name: 'Sign in' })).toBeInTheDocument())

    // The operator is told why, instead of being dropped on a blank login page.
    expect(screen.getByRole('alert')).toHaveTextContent(/Your session ended/)
    expect(screen.queryByText('Founder dashboard')).not.toBeInTheDocument()
    // The rejected token is discarded, so a reload cannot resurrect the console.
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull()
    expect(localStorage.getItem(OPERATOR_KEY)).toBeNull()
  })

  test('an unreachable backend does not sign the operator out', async () => {
    localStorage.setItem(TOKEN_KEY, 'live-token')

    const { screen, waitFor } = await renderShell(async () => {
      throw new TypeError('Failed to fetch')
    })

    // Network failure is infrastructure trouble, not an expired session: the
    // console still renders and the token is kept for the retry.
    await waitFor(() => expect(screen.getByText('Founder dashboard')).toBeInTheDocument())

    expect(screen.queryByRole('heading', { name: 'Sign in' })).not.toBeInTheDocument()
    expect(localStorage.getItem(TOKEN_KEY)).toBe('live-token')
  })
})
