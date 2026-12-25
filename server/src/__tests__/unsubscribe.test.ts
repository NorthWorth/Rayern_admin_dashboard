/**
 * Unsubscribe: signed tokens, the public confirm route, the suppression list
 * on every send path, honest counts, and the audit.
 *
 * Real embedded Postgres; EMAIL_DRY_RUN so no provider call is made.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest'
import { randomUUID } from 'node:crypto'

const EMBEDDED_PORT = 54396

beforeAll(async () => {
  process.env.EMBEDDED_PG_PORT = String(EMBEDDED_PORT)
  process.env.TELEMETRY_ENABLED = 'false'
  process.env.EMAIL_DRY_RUN = '1'
  process.env.UNSUBSCRIBE_TOKEN_SECRET = 'test-unsubscribe-secret'
  process.env.DASHBOARD_PUBLIC_URL = 'https://admin.example.com'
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

/** Invokes an Express router handler directly (routes are plain handlers). */
async function invoke(
  router: { stack: unknown[] },
  method: 'get' | 'post',
  path: string,
  options: { query?: Record<string, unknown>; body?: unknown; params?: Record<string, string> } = {},
): Promise<MockRes> {
  const layer = (router.stack as any[]).find(
    (l) => l.route?.path === path && l.route.methods?.[method],
  )
  if (!layer) throw new Error(`${method.toUpperCase()} ${path} is not registered`)
  // The route handler is last; earlier stack entries are middleware (e.g. re-auth).
  const stack = layer.route.stack as Array<{ handle: (req: any, res: any, next: (err: unknown) => void) => unknown }>
  const handler = stack[stack.length - 1].handle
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
    setHeader(name: string, value: string) {
      out.headers![name] = value
      return this
    },
  }
  const req = {
    query: options.query ?? {},
    body: options.body ?? {},
    params: options.params ?? {},
    protocol: 'https',
    get: (name: string) => (name.toLowerCase() === 'host' ? 'admin.example.com' : undefined),
    admin: { email: 'admin@example.com', role: 'admin', sub: 'admin-1' },
  }
  await handler(req as any, res as any, (err: unknown) => {
    throw err instanceof Error ? err : new Error(String(err))
  })
  return out
}

async function unsubscribeRouter() {
  return (await import('../routes/unsubscribe')).default as unknown as { stack: unknown[] }
}

async function suppressed(email: string): Promise<number> {
  const { query } = await import('../db')
  const rows = await query<{ email: string }>(
    'SELECT email FROM email_suppressions WHERE email = $1',
    [email.toLowerCase()],
  )
  return rows.length
}

describe('unsubscribe token', () => {
  it('confirms a valid token once and suppresses the address immediately', async () => {
    const { signUnsubscribeToken } = await import('../unsubscribe')
    const token = signUnsubscribeToken('ada@example.com')
    const res = await invoke(await unsubscribeRouter(), 'post', '/:token', { params: { token } })

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ state: 'unsubscribed', email: 'ada@example.com' })
    expect(await suppressed('ada@example.com')).toBe(1)

    const { query } = await import('../db')
    const rows = await query<{ reason: string; source: string }>(
      'SELECT reason, source FROM email_suppressions WHERE email = $1',
      ['ada@example.com'],
    )
    expect(rows[0]).toMatchObject({ reason: 'unsubscribe', source: 'email-link' })

    // The audit records the event once.
    const events = await query('SELECT id FROM email_unsubscribes WHERE email = $1', ['ada@example.com'])
    expect(events).toHaveLength(1)
  })

  it('rejects a reused token and keeps one suppression row', async () => {
    const { signUnsubscribeToken } = await import('../unsubscribe')
    const token = signUnsubscribeToken('reused@example.com')
    const router = await unsubscribeRouter()

    const first = await invoke(router, 'post', '/:token', { params: { token } })
    expect(first.status).toBe(200)

    const second = await invoke(router, 'post', '/:token', { params: { token } })
    expect(second.status).toBe(410)
    expect(second.body).toMatchObject({ state: 'invalid' })

    const check = await invoke(router, 'get', '/:token', { params: { token } })
    expect(check.status).toBe(410)

    const { query } = await import('../db')
    const events = await query('SELECT id FROM email_unsubscribes WHERE email = $1', ['reused@example.com'])
    expect(events).toHaveLength(1)
    expect(await suppressed('reused@example.com')).toBe(1)
  })

  it('rejects an expired token without writing anything', async () => {
    const { signUnsubscribeToken } = await import('../unsubscribe')
    const token = signUnsubscribeToken('expired@example.com', {
      expiresAt: new Date(Date.now() - 60_000),
    })
    const router = await unsubscribeRouter()

    expect((await invoke(router, 'get', '/:token', { params: { token } })).status).toBe(410)
    expect((await invoke(router, 'post', '/:token', { params: { token } })).status).toBe(410)
    expect(await suppressed('expired@example.com')).toBe(0)
  })

  it('rejects a tampered token', async () => {
    const { signUnsubscribeToken } = await import('../unsubscribe')
    const token = signUnsubscribeToken('tampered@example.com')
    const tampered = `${token.slice(0, -2)}${token.endsWith('aa') ? 'bb' : 'aa'}`
    const router = await unsubscribeRouter()

    expect((await invoke(router, 'get', '/:token', { params: { token: tampered } })).status).toBe(410)
    expect((await invoke(router, 'post', '/:token', { params: { token: tampered } })).status).toBe(410)
    expect(await suppressed('tampered@example.com')).toBe(0)
  })

  it('handles an address that is already suppressed', async () => {
    const { query } = await import('../db')
    await query(
      `INSERT INTO email_suppressions (email, reason, source)
       VALUES ('bob@example.com', 'manual', 'admin') ON CONFLICT (email) DO NOTHING`,
    )
    const { signUnsubscribeToken } = await import('../unsubscribe')
    const token = signUnsubscribeToken('bob@example.com')
    const router = await unsubscribeRouter()

    const check = await invoke(router, 'get', '/:token', { params: { token } })
    expect(check.status).toBe(200)
    expect(check.body).toMatchObject({ state: 'valid', alreadySuppressed: true })

    const confirmed = await invoke(router, 'post', '/:token', { params: { token } })
    expect(confirmed.status).toBe(200)

    const rows = await query<{ reason: string }>(
      'SELECT reason FROM email_suppressions WHERE email = $1',
      ['bob@example.com'],
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].reason).toBe('manual')
  })
})

describe('suppression on every send path', () => {
  async function seedAccount(email: string): Promise<void> {
    const { query } = await import('../db')
    const rows = await query<{ id: string }>(
      `INSERT INTO accounts (name, email, verification, status)
       VALUES ($1, $2, 'verified', 'active') RETURNING id`,
      [email.split('@')[0], email],
    )
    await query(
      `INSERT INTO marketing_consent (account_id, status, source) VALUES ($1, 'opted_in', 'admin')`,
      [rows[0].id],
    )
  }

  it('skips suppressed recipients and never counts them as sent', async () => {
    await seedAccount('acct-a@example.com')
    await seedAccount('acct-b@example.com')
    await seedAccount('acct-c@example.com')
    const { query } = await import('../db')
    await query(
      `INSERT INTO email_suppressions (email, reason, source)
       VALUES ('acct-b@example.com', 'unsubscribe', 'email-link') ON CONFLICT (email) DO NOTHING`,
    )

    // Path 1: admin free-form send.
    const emailsRouter = (await import('../routes/emails')).default as unknown as { stack: unknown[] }
    const groupId = randomUUID()
    const sent = await invoke(emailsRouter, 'post', '/send', {
      body: {
        to: ['acct-a@example.com', 'acct-b@example.com'],
        subject: 'Hello',
        message: 'Hi',
        bodyType: 'text',
        idempotencyKey: groupId,
      },
    })
    expect(sent.status).toBe(201)
    expect(sent.body.to).toEqual(['acct-a@example.com'])
    expect(sent.body.skipped).toBe(1)

    const rows = await query<{ to_addrs: string[] }>(
      'SELECT to_addrs FROM emails WHERE send_group_id = $1',
      [groupId],
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].to_addrs).toEqual(['acct-a@example.com'])

    // Path 2: marketing campaign (accounts segment).
    const marketingRouter = (await import('../routes/marketing')).default as unknown as { stack: unknown[] }
    const campaignId = randomUUID()
    const campaign = await invoke(marketingRouter, 'post', '/campaigns/send', {
      body: { subject: 'Campaign', message: 'Hi', idempotencyKey: campaignId },
    })
    expect(campaign.status).toBe(201)
    expect(campaign.body.audienceCount).toBe(2)
    expect(campaign.body.campaign.totals.resolved).toBe(2)
    expect(campaign.body.campaign.totals.skipped).toBe(1)

    const stored = await query<{ audience_count: number }>(
      'SELECT audience_count FROM marketing_campaigns WHERE id = $1',
      [campaignId],
    )
    expect(stored[0].audience_count).toBe(2)

    const delivered = await query<{ to_addrs: string[] }>(
      'SELECT to_addrs FROM emails WHERE send_group_id = $1',
      [campaignId],
    )
    expect(delivered.map((r) => r.to_addrs[0]).sort()).toEqual([
      'acct-a@example.com',
      'acct-c@example.com',
    ])
  })

  it('never re-subscribes a locally unsubscribed address from a later snapshot', async () => {
    const { ingestRayernSnapshot } = await import('../rayernIngestion')
    await ingestRayernSnapshot({
      snapshotId: 'wl-after-unsubscribe',
      waitlistSubscribers: [
        {
          email: 'acct-b@example.com',
          name: 'B',
          source: 'x',
          joinedAt: '2026-12-01T10:00:00.000Z',
          subscribed: true,
          unsubscribedAt: null,
        },
        {
          email: 'new-waitlist@example.com',
          name: 'New',
          source: 'x',
          joinedAt: '2026-12-02T10:00:00.000Z',
          subscribed: true,
          unsubscribedAt: null,
        },
      ],
    })

    const { resolveWaitlistAudience } = await import('../waitlistAudience')
    const resolved = await resolveWaitlistAudience({})
    expect(resolved.eligible).toContain('new-waitlist@example.com')
    expect(resolved.eligible).not.toContain('acct-b@example.com')
    expect(resolved.excluded.suppressed).toBe(1)
  })

  it('puts a per-recipient link and one-click headers in the message', async () => {
    const { personalizeEmail } = await import('../emailDelivery')
    const single = personalizeEmail(
      { to: ['one@example.com'], cc: [], bcc: [], subject: 'Hello', html: '<p>Hi</p>' },
      'https://admin.example.com',
      ['one@example.com'],
    )
    expect(single.html).toContain('https://admin.example.com/unsubscribe/')
    expect(single.headers?.['List-Unsubscribe']).toMatch(/^<https:\/\/admin\.example\.com\/unsubscribe\//)
    expect(single.headers?.['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click')

    // A visible multi-recipient message carries one link each and no shared header.
    const multi = personalizeEmail(
      { to: ['a@example.com', 'b@example.com'], cc: [], bcc: [], subject: 'Hello', text: 'Hi' },
      'https://admin.example.com',
      ['a@example.com', 'b@example.com'],
    )
    expect(multi.text?.match(/unsubscribe\//g)).toHaveLength(2)
    expect(multi.headers).toBeUndefined()
  })

  it('reports the recent events in the audit endpoint', async () => {
    const marketingRouter = (await import('../routes/marketing')).default as unknown as { stack: unknown[] }
    const res = await invoke(marketingRouter, 'get', '/unsubscribes')
    expect(res.status).toBe(200)
    expect(res.body.total).toBeGreaterThanOrEqual(2)
    expect(res.body.last24h).toBeGreaterThanOrEqual(2)
    expect(res.body.recent[0]).toHaveProperty('email')
  })
})
