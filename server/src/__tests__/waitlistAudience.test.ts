/**
 * Waitlist segment: snapshot intake, audience resolution, filters, dedupe and
 * the send-path suppression check.
 *
 * These tests use a real embedded Postgres and exercise the production code
 * paths: ingestRayernSnapshot → waitlist storage → resolveWaitlistAudience →
 * POST /marketing/campaigns/send (EMAIL_DRY_RUN, so no provider call).
 */
import { describe, it, expect, beforeAll, vi } from 'vitest'

const EMBEDDED_PORT = 54395

beforeAll(async () => {
  process.env.EMBEDDED_PG_PORT = String(EMBEDDED_PORT)
  process.env.TELEMETRY_ENABLED = 'false'
  process.env.RAYERN_SNAPSHOT_TOKEN = 'test-snapshot-token'
  process.env.EMAIL_DRY_RUN = '1'
  delete process.env.DATABASE_URL
  vi.resetModules()

  const db = await import('../db')
  await db.startEmbeddedDbIfConfigured()
  await db.initDb()
  db.setDbReady(true)
})

const accounts = {
  totalAccounts: 5,
  newAccounts30d: 1,
  verifiedAccounts: 4,
  unverifiedAccounts: 1,
  deletedAccounts30d: null,
  deletionRequestsPending: null,
  registrationsTrend: [],
  planBreakdown: [],
}

function subscriber(
  email: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    email,
    name: email.split('@')[0],
    source: 'x',
    joinedAt: '2026-12-01T10:00:00.000Z',
    subscribed: true,
    unsubscribedAt: null,
    ...overrides,
  }
}

async function ingestWaitlistSnapshot(
  snapshotId: string,
  subscribers: Array<Record<string, unknown>>,
  extra: Record<string, unknown> = {},
) {
  const { ingestRayernSnapshot } = await import('../rayernIngestion')
  return ingestRayernSnapshot({
    snapshotId,
    waitlistSubscribers: subscribers,
    ...extra,
  })
}

async function clearWaitlist(): Promise<void> {
  const { query } = await import('../db')
  await query('DELETE FROM rayern_waitlist_subscribers')
  await query('DELETE FROM rayern_waitlist_state')
}

interface MockRes {
  status?: number
  body?: any
}

/** Invokes a router handler directly (routes are plain Express handlers). */
async function invoke(
  router: { stack: unknown[] },
  method: 'get' | 'post',
  path: string,
  options: { query?: Record<string, unknown>; body?: unknown } = {},
): Promise<MockRes> {
  const layer = (router.stack as any[]).find(
    (l) => l.route?.path === path && l.route.methods?.[method],
  )
  if (!layer) throw new Error(`${method.toUpperCase()} ${path} is not registered`)
  // The route handler is last; earlier stack entries are middleware (e.g. re-auth).
  const stack = layer.route.stack as Array<{ handle: (req: any, res: any, next: (err: unknown) => void) => unknown }>
  const handler = stack[stack.length - 1].handle
  // Express defaults to 200 when the handler never calls res.status().
  const out: MockRes = { status: 200 }
  const res = {
    status(code: number) {
      out.status = code
      return this
    },
    json(payload: unknown) {
      out.body = payload
      return this
    },
    setHeader() {
      return this
    },
  }
  const req = {
    query: options.query ?? {},
    body: options.body ?? {},
    params: {},
    admin: { email: 'admin@example.com', role: 'admin', sub: 'admin-1' },
  }
  await handler(req as any, res as any, (err: unknown) => {
    throw err instanceof Error ? err : new Error(String(err))
  })
  return out
}

describe('waitlist segment: not measured', () => {
  it('reports a missing segment as not measured, never as zero', async () => {
    await clearWaitlist()
    const { readWaitlistStatus } = await import('../waitlistAudience')
    const status = await readWaitlistStatus()
    expect(status.measured).toBe(false)
    expect(status.summary).toBeNull()
    expect(status.snapshot).toBeNull()

    const router = (await import('../routes/marketing')).default
    const res = await invoke(router as unknown as { stack: unknown[] }, 'get', '/waitlist')
    expect(res.status).toBe(200)
    expect(res.body.measured).toBe(false)
    expect(res.body.summary).toBeNull()
    expect(res.body.recipients).toBeNull()
    expect(res.body.message).toMatch(/not measured/i)
  })
})

describe('waitlist segment: snapshot intake', () => {
  it('accepts a valid segment and stores it with the snapshot stamp', async () => {
    await clearWaitlist()
    const result = await ingestWaitlistSnapshot(
      'wl-intake',
      [
        subscriber('ada@example.com', { source: 'x' }),
        subscriber('grace@example.com', {
          name: null,
          source: 'referral',
          joinedAt: '2026-12-02T09:00:00.000Z',
        }),
        subscriber('alan@example.com', {
          subscribed: false,
          unsubscribedAt: '2026-12-03T09:00:00.000Z',
        }),
      ],
      {
        generatedAt: '2026-12-04T08:00:00.000Z',
        waitlistSummary: { total: 3, subscribed: 2, unsubscribed: 1 },
      },
    )
    expect(result.ok).toBe(true)

    const { readWaitlistStatus, listWaitlistSubscribers } = await import('../waitlistAudience')
    const status = await readWaitlistStatus()
    expect(status.measured).toBe(true)
    expect(status.summary).toEqual({ total: 3, subscribed: 2, unsubscribed: 1 })
    expect(status.snapshot?.snapshotId).toBe('wl-intake')
    expect(status.snapshot?.generatedAt).toBe('2026-12-04T08:00:00.000Z')
    expect(status.declared).toEqual({ total: 3, subscribed: 2, unsubscribed: 1 })

    // The stored counts are computed from the stored rows, so they stay in step.
    const rows = await listWaitlistSubscribers()
    expect(rows.map((r) => r.email).sort()).toEqual([
      'ada@example.com',
      'alan@example.com',
      'grace@example.com',
    ])
    expect(rows.find((r) => r.email === 'grace@example.com')?.name).toBeNull()
  })

  it('drops an invalid row and counts it without failing the snapshot', async () => {
    await clearWaitlist()
    const result = await ingestWaitlistSnapshot('wl-invalid', [
      subscriber('valid@example.com', { source: 'myspace' }),
      { email: 'not-an-email', subscribed: true },
      { email: 'missing-subscribed@example.com' },
      subscriber('also-valid@example.com', { name: 42 }),
    ])
    // The bad rows never fail the delivery.
    expect(result.ok).toBe(true)

    const { readWaitlistStatus, listWaitlistSubscribers } = await import('../waitlistAudience')
    const status = await readWaitlistStatus()
    expect(status.measured).toBe(true)
    expect(status.summary).toEqual({ total: 2, subscribed: 2, unsubscribed: 0 })
    // Two rows were rejected; the malformed optional name did not reject a row.
    expect(status.dropped).toBe(2)

    const rows = await listWaitlistSubscribers()
    expect(rows.map((r) => r.email).sort()).toEqual(['also-valid@example.com', 'valid@example.com'])
    // An unknown source is stored as `other`, never used to drop a subscriber.
    expect(rows.find((r) => r.email === 'valid@example.com')?.source).toBe('other')
  })

  it('keeps the last good copy when a later snapshot omits the segment', async () => {
    await clearWaitlist()
    await ingestWaitlistSnapshot('wl-good', [
      subscriber('keep@example.com'),
      subscriber('kept-out@example.com', { subscribed: false }),
    ])

    // A snapshot with other data but no waitlist fields.
    const { ingestRayernSnapshot } = await import('../rayernIngestion')
    const second = await ingestRayernSnapshot({ snapshotId: 'wl-without-segment', accounts })
    expect(second.ok).toBe(true)

    const { readWaitlistStatus, listWaitlistSubscribers } = await import('../waitlistAudience')
    const status = await readWaitlistStatus()
    expect(status.measured).toBe(true)
    expect(status.summary).toEqual({ total: 2, subscribed: 1, unsubscribed: 1 })
    // The stamp still names the snapshot the numbers actually came from.
    expect(status.snapshot?.snapshotId).toBe('wl-good')
    expect((await listWaitlistSubscribers()).map((r) => r.email).sort()).toEqual([
      'keep@example.com',
      'kept-out@example.com',
    ])
  })
})

describe('waitlist segment: audience resolution', () => {
  it('never selects subscribed:false or an unsubscribed address', async () => {
    await clearWaitlist()
    await ingestWaitlistSnapshot('wl-subscription', [
      subscriber('yes@example.com'),
      subscriber('no@example.com', { subscribed: false }),
      subscriber('opted-out@example.com', { subscribed: true, unsubscribedAt: '2026-12-05T00:00:00.000Z' }),
    ])

    const { resolveWaitlistAudience } = await import('../waitlistAudience')
    const resolved = await resolveWaitlistAudience()
    expect(resolved.eligible).toEqual(['yes@example.com'])
    expect(resolved.excluded.unsubscribed).toBe(2)
  })

  it('narrows the count by source, joined date range and free text search', async () => {
    await clearWaitlist()
    await ingestWaitlistSnapshot('wl-filters', [
      subscriber('ada@example.com', { name: 'Ada Lovelace', source: 'x', joinedAt: '2026-12-01T10:00:00.000Z' }),
      subscriber('grace@example.com', { name: 'Grace Hopper', source: 'whatsapp', joinedAt: '2026-12-02T10:00:00.000Z' }),
      subscriber('alan@example.com', { name: 'Alan Turing', source: 'x', joinedAt: '2026-12-03T10:00:00.000Z' }),
    ])

    const { resolveWaitlistAudience } = await import('../waitlistAudience')

    expect((await resolveWaitlistAudience({ sources: ['x'] })).eligible.sort()).toEqual([
      'ada@example.com',
      'alan@example.com',
    ])
    expect((await resolveWaitlistAudience({ sources: ['whatsapp'] })).eligible).toEqual(['grace@example.com'])

    const ranged = await resolveWaitlistAudience({
      joinedFrom: '2026-12-02',
      joinedTo: '2026-12-02',
    })
    expect(ranged.eligible).toEqual(['grace@example.com'])

    // Free text matches the name as well as the email, case-insensitively.
    expect((await resolveWaitlistAudience({ search: 'hopper' })).eligible).toEqual(['grace@example.com'])
    expect((await resolveWaitlistAudience({ search: 'ALAN@' })).eligible).toEqual(['alan@example.com'])
    expect((await resolveWaitlistAudience({ search: 'nobody' })).eligible).toEqual([])
  })
})

describe('waitlist segment: send path', () => {
  it('dedupes an address that is also in the account audience', async () => {
    await clearWaitlist()
    const { query: cleanDb } = await import('../db')
    await cleanDb('DELETE FROM marketing_consent')
    await cleanDb('DELETE FROM accounts')
    // The existing account audience (opt-in consent records).
    const { query } = await import('../db')
    for (const email of ['ada@example.com', 'account-only@example.com']) {
      const rows = await query<{ id: string }>(
        `INSERT INTO accounts (name, email, verification, status)
         VALUES ('Account', $1, 'verified', 'active')
         ON CONFLICT (email) DO UPDATE SET status = 'active'
         RETURNING id`,
        [email],
      )
      await query(
        `INSERT INTO marketing_consent (account_id, status, source, updated_by)
         VALUES ($1, 'opted_in', 'admin', 'admin@example.com')
         ON CONFLICT (account_id) DO UPDATE SET status = 'opted_in', updated_at = now()`,
        [rows[0].id],
      )
    }
    await ingestWaitlistSnapshot('wl-dedupe', [
      subscriber('ada@example.com'),
      subscriber('waitlist-only@example.com'),
    ])

    const router = (await import('../routes/marketing')).default
    const res = await invoke(router as unknown as { stack: unknown[] }, 'post', '/campaigns/send', {
      body: {
        subject: 'Waitlist news',
        message: '<p>Hello</p>',
        bodyType: 'html',
        audience: { segments: ['accounts', 'waitlist'] },
      },
    })

    expect(res.status).toBe(201)
    expect(res.body.audienceCount).toBe(3)

    const rows = await query<{ to_addrs: string[] }>(
      `SELECT to_addrs FROM emails WHERE send_group_id = $1 ORDER BY to_addrs`,
      [res.body.id],
    )
    const recipients = rows.map((r) => r.to_addrs[0])
    expect(recipients.sort()).toEqual([
      'account-only@example.com',
      'ada@example.com',
      'waitlist-only@example.com',
    ])
    // ada@example.com appears exactly once, even though both segments had her.
    expect(recipients.filter((e) => e === 'ada@example.com')).toHaveLength(1)
  })

  it('excludes unsubscribed and suppressed addresses on the send path', async () => {
    await clearWaitlist()
    await ingestWaitlistSnapshot('wl-send', [
      subscriber('clean@example.com'),
      subscriber('unsubscribed@example.com', { subscribed: false }),
      subscriber('revoked@example.com'),
    ])

    // Suppression happens AFTER the snapshot was taken: a local opted-out
    // account with the same address. The existing suppression rule must still
    // stop that send.
    const { query } = await import('../db')
    const account = await query<{ id: string }>(
      `INSERT INTO accounts (name, email, verification, status)
       VALUES ('Revoked', 'revoked@example.com', 'verified', 'active')
       ON CONFLICT (email) DO UPDATE SET status = 'active'
       RETURNING id`,
    )
    await query(
      `INSERT INTO marketing_consent (account_id, status, source, updated_by)
       VALUES ($1, 'opted_out', 'admin', 'admin@example.com')
       ON CONFLICT (account_id) DO UPDATE SET status = 'opted_out', updated_at = now()`,
      [account[0].id],
    )

    const router = (await import('../routes/marketing')).default
    const preview = await invoke(router as unknown as { stack: unknown[] }, 'post', '/campaigns/preview', {
      body: {
        subject: 'Waitlist news',
        message: 'Hello',
        bodyType: 'text',
        audience: { segments: ['waitlist'] },
      },
    })
    expect(preview.status).toBe(200)
    expect(preview.body.recipients.eligible).toBe(1)
    expect(preview.body.recipients.waitlist.excluded).toEqual({ unsubscribed: 1, suppressed: 1 })

    const res = await invoke(router as unknown as { stack: unknown[] }, 'post', '/campaigns/send', {
      body: {
        subject: 'Waitlist news',
        message: 'Hello',
        bodyType: 'text',
        audience: { segments: ['waitlist'] },
      },
    })
    expect(res.status).toBe(201)
    expect(res.body.audienceCount).toBe(1)
    expect(res.body.campaign.totals.skipped).toBe(2)

    const sent = await query<{ to_addrs: string[] }>(
      `SELECT to_addrs FROM emails WHERE send_group_id = $1`,
      [res.body.id],
    )
    expect(sent.map((r) => r.to_addrs[0])).toEqual(['clean@example.com'])
  })
})
