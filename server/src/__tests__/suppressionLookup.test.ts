/**
 * Suppression lookup for the Rayern API.
 *
 * Campaigns are sent by Rayern, so Rayern must be able to ask this dashboard
 * which addresses of its send batch are suppressed. The route is
 * service-token only, bounded, and answers only about the addresses asked.
 *
 * Real embedded Postgres; no provider call.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest'

const EMBEDDED_PORT = 54399
const SERVICE_TOKEN = 'suppression-lookup-token-0123456789'

beforeAll(async () => {
  process.env.EMBEDDED_PG_PORT = String(EMBEDDED_PORT)
  process.env.TELEMETRY_ENABLED = 'false'
  process.env.RAYERN_MONITORING_TOKEN = SERVICE_TOKEN
  process.env.RAYERN_SNAPSHOT_TOKEN = 'snapshot-token-0123456789'
  delete process.env.DATABASE_URL
  vi.resetModules()

  const db = await import('../db')
  await db.startEmbeddedDbIfConfigured()
  await db.initDb()
  db.setDbReady(true)
})

interface MockRes {
  status?: number
  body?: any
  headers?: Record<string, string>
}

/**
 * Runs the whole registered handler chain for one route (guards, rate limit,
 * handler). A guard that answers without `next()` stops the chain, exactly as
 * it does in Express.
 */
async function invoke(
  router: { stack: unknown[] },
  path: string,
  options: { authorization?: string; body?: unknown; ip?: string } = {},
): Promise<MockRes> {
  const layer = (router.stack as any[]).find((l) => l.route?.path === path && l.route.methods?.post)
  if (!layer) throw new Error(`POST ${path} is not registered`)
  const handlers = layer.route.stack.map((s: any) => s.handle)

  const out: MockRes = { status: 200, headers: {} }
  const res = {
    status(code: number) {
      out.status = code
      return this
    },
    json(payload: unknown) {
      out.body = payload
      return this
    },
    set(name: string, value: string) {
      out.headers![name] = value
      return this
    },
    setHeader(name: string, value: string) {
      out.headers![name] = value
      return this
    },
  }
  const req = {
    method: 'POST',
    path,
    originalUrl: path,
    ip: options.ip ?? '203.0.113.7',
    headers: options.authorization ? { authorization: options.authorization } : {},
    body: options.body ?? {},
  }

  let index = 0
  while (index < handlers.length) {
    let advanced = false
    let nextErr: unknown = null
    await new Promise<void>((resolve) => {
      const next = (err?: unknown) => {
        advanced = true
        nextErr = err ?? null
        resolve()
      }
      const result = handlers[index](req as any, res as any, next)
      if (result && typeof result.then === 'function') {
        result.then(
          () => resolve(),
          (err: unknown) => {
            nextErr = err
            resolve()
          },
        )
      } else if (!advanced) {
        // A synchronous guard that answered has finished the request.
        resolve()
      }
    })
    if (nextErr) throw nextErr instanceof Error ? nextErr : new Error(String(nextErr))
    // A handler that did not call next() has answered the request.
    if (!advanced) break
    index += 1
  }
  return out
}

async function lookupRouter() {
  return (await import('../routes/rayernPush')).default as unknown as { stack: unknown[] }
}

describe('POST /internal/dashboard/suppressions', () => {
  it('refuses a request without the service token and leaks no addresses', async () => {
    const res = await invoke(await lookupRouter(), '/internal/dashboard/suppressions', {
      body: { purpose: 'campaign', emails: ['somebody@example.com'] },
    })
    expect(res.status).toBe(401)
    expect(res.body.success).toBe(false)
    expect(JSON.stringify(res.body)).not.toContain('somebody@example.com')
    expect(JSON.stringify(res.body)).not.toContain('unsubscribe')
  })

  it('refuses a wrong or rotated service credential', async () => {
    const router = await lookupRouter()
    for (const token of [
      'suppression-lookup-token-012345678X',
      SERVICE_TOKEN.slice(0, 12),
      'snapshot-token-0123456789',
      '',
    ]) {
      const res = await invoke(router, '/internal/dashboard/suppressions', {
        authorization: `Bearer ${token}`,
        body: { purpose: 'campaign', emails: ['somebody@example.com'] },
      })
      expect(res.status).toBe(401)
      expect(res.body.success).toBe(false)
    }
  })

  it('returns only the requested addresses, split by suppression, with time and reason', async () => {
    const { query } = await import('../db')
    await query(
      `INSERT INTO email_suppressions (email, reason, source, created_at)
       VALUES ('gone@example.com', 'unsubscribe', 'email-link', '2026-01-02T03:04:05.000Z'),
              ('not-asked@example.com', 'unsubscribe', 'email-link', '2026-01-03T00:00:00.000Z')
       ON CONFLICT (email) DO NOTHING`,
    )

    const res = await invoke(await lookupRouter(), '/internal/dashboard/suppressions', {
      authorization: `Bearer ${SERVICE_TOKEN}`,
      body: { purpose: 'campaign', emails: ['Gone@Example.com', 'fresh@example.com'] },
    })

    expect(res.status).toBe(200)
    expect(res.body.success).toBe(true)
    expect(res.body.purpose).toBe('campaign')
    expect(res.body.checked).toBe(2)
    expect(res.body.suppressed).toEqual([
      { email: 'gone@example.com', suppressedAt: '2026-01-02T03:04:05.000Z', reason: 'unsubscribe' },
    ])
    expect(res.body.notSuppressed).toEqual(['fresh@example.com'])
    // Another person's suppression is never returned.
    expect(JSON.stringify(res.body)).not.toContain('not-asked@example.com')
  })

  it('answers for an address with no suppression record', async () => {
    const res = await invoke(await lookupRouter(), '/internal/dashboard/suppressions', {
      authorization: `Bearer ${SERVICE_TOKEN}`,
      body: { purpose: 'transactional', emails: ['never-seen@example.com'] },
    })
    expect(res.status).toBe(200)
    expect(res.body.suppressed).toEqual([])
    expect(res.body.notSuppressed).toEqual(['never-seen@example.com'])
  })

  it('enforces the batch cap and never runs an unbounded query', async () => {
    const router = await lookupRouter()
    const tooMany = Array.from({ length: 101 }, (_, i) => `person${i}@example.com`)
    const rejected = await invoke(router, '/internal/dashboard/suppressions', {
      authorization: `Bearer ${SERVICE_TOKEN}`,
      body: { purpose: 'campaign', emails: tooMany },
    })
    expect(rejected.status).toBe(400)
    expect(rejected.body.error.code).toBe('VALIDATION_ERROR')

    const empty = await invoke(router, '/internal/dashboard/suppressions', {
      authorization: `Bearer ${SERVICE_TOKEN}`,
      body: { purpose: 'campaign', emails: [] },
    })
    expect(empty.status).toBe(400)

    const missingPurpose = await invoke(router, '/internal/dashboard/suppressions', {
      authorization: `Bearer ${SERVICE_TOKEN}`,
      body: { emails: ['person@example.com'] },
    })
    expect(missingPurpose.status).toBe(400)

    const atCap = Array.from({ length: 100 }, (_, i) => `batch${i}@example.com`)
    const accepted = await invoke(router, '/internal/dashboard/suppressions', {
      authorization: `Bearer ${SERVICE_TOKEN}`,
      body: { purpose: 'campaign', emails: atCap },
    })
    expect(accepted.status).toBe(200)
    expect(accepted.body.notSuppressed).toHaveLength(100)
  })

  it('logs a warning on an auth failure without printing the token', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await invoke(await lookupRouter(), '/internal/dashboard/suppressions', {
        authorization: 'Bearer wrong-token-value-0123456789',
        body: { purpose: 'campaign', emails: ['person@example.com'] },
      })
      const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n')
      expect(logged).toMatch(/WARNING: Suppression lookup rejected/)
      expect(logged).not.toContain('wrong-token-value-0123456789')
      expect(logged).not.toContain(SERVICE_TOKEN)
    } finally {
      warn.mockRestore()
    }
  })
})
