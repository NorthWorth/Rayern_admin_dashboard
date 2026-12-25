/**
 * Proves the 429-on-Update fix:
 *  - Ordinary dashboard Update reads refresh from local data only. The Rayern
 *    read endpoints used during page refresh (/rayern/blocks, /rayern/logs,
 *    /rayern/synthetic-monitoring, /rayern/sync-diagnostics) must not perform
 *    any outbound HTTP request to Rayern.
 *  - Snapshot scheduling is not owned by this dashboard: the obsolete in-process
 *    wake loop and wake trigger are gone (GitHub Actions owns the schedule),
 *    while push snapshot ingestion still stores the received snapshot locally
 *    (last-successful-sync tracking).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import express from 'express'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'

async function listen(server: Server): Promise<number> {
  if (server.listening) return (server.address() as AddressInfo).port
  return new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)))
}

function authHeader(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` }
}

describe('ordinary Update does not call Rayern (local-only refresh)', () => {
  let appServer: Server
  let base = ''
  let token = ''
  let originalFetch: typeof fetch
  let fetchSpy: ReturnType<typeof vi.fn>

  beforeAll(async () => {
    vi.resetModules()
    originalFetch = globalThis.fetch

    // No outbound HTTP to Rayern may happen during ordinary dashboard refresh.
    // Allow local test-server requests (127.0.0.1/localhost) so the test can
    // exercise the HTTP routes.
    fetchSpy = vi.fn(((input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input?.url ?? String(input)
      if (url.startsWith('http://127.0.0.1') || url.startsWith('http://localhost')) {
        return originalFetch(input, init)
      }
      throw new Error(`unexpected outbound fetch during ordinary Update: ${url}`)
    }) as any)
    vi.stubGlobal('fetch', fetchSpy as unknown as typeof fetch)

    vi.doMock('../db', () => ({
      query: vi.fn(async () => []),
    }))

    vi.doMock('../sessions', () => ({
      SESSION_TTL_MS: 4 * 60 * 60 * 1000,
      REAUTH_WINDOW_MS: 5 * 60 * 1000,
      getActiveSession: async (sid: string) =>
        sid
          ? {
              id: sid,
              adminId: '1',
              email: 'admin@test.local',
              name: 'Admin',
              role: 'admin',
              totpEnabled: false,
              expiresAt: new Date(Date.now() + 3_600_000),
              revokedAt: null,
              reauthAt: new Date(),
            }
          : null,
    }))

    vi.doMock('../rayernSync', async () => {
      const actual = await vi.importActual<typeof import('../rayernSync')>('../rayernSync')
      return {
        ...actual,
        readInstrumentationBlocks: vi.fn(async () => ({
          blocks: {
            syntheticMonitoring: {
              available: true,
              reason: null,
              lastCheckedAt: '2026-11-15T10:00:00.000Z',
              lastSuccessfulCheckAt: '2026-11-15T10:00:00.000Z',
              checks: [{ name: 'api_health', status: 'up', httpStatus: 200, latencyMs: 42, history: [] }],
            },
          },
          syncedAt: '2026-11-15T09:55:00.000Z',
        })),
        readCachedRayernLogs: vi.fn(async () => ({
          entries: [
            { at: '2026-11-15T09:50:00.000Z', level: 'error', code: 'E1', message: 'boom', status: 500, method: 'GET', route: '/x', requestId: 'r1' },
          ],
          updatedAt: '2026-11-15T09:55:00.000Z',
          fetchedAt: '2026-11-15T09:55:00.000Z',
          source: 'snapshot',
        })),
      }
    })

    vi.doMock('../syncDiagnostics', async () => {
      const actual = await vi.importActual<typeof import('../syncDiagnostics')>('../syncDiagnostics')
      return {
        ...actual,
        listSyncDiagnostics: vi.fn(async () => ({
          diagnostics: [],
          maxEntries: 200,
        })),
      }
    })

    vi.doMock('../rayernIngestion', () => ({
      getIngestionStatus: vi.fn(async () => ({
        enabled: true,
        lastSnapshotId: 'snap-1',
        lastReceivedAt: '2026-11-15T09:55:00.000Z',
        lastSuccessAt: '2026-11-15T09:55:00.000Z',
        lastFailureAt: null,
        lastError: null,
        consecutiveFailures: 0,
      })),
      // /rayern/snapshot-status also reports the latest receipt (local read).
      getSnapshotReceipt: vi.fn(async () => ({
        snapshotId: 'snap-1',
        status: 'success',
        generatedAt: '2026-11-15T09:54:00.000Z',
        receivedAt: '2026-11-15T09:55:00.000Z',
        error: null,
        sources: null,
      })),
    }))

    const [{ rayernInternalRouter }, authModule] = await Promise.all([
      import('../routes/rayernInternal'),
      import('../auth'),
    ])
    token = authModule.signAdminToken({ sub: '1', email: 'admin@test.local', name: 'Admin', role: 'admin', sid: 'local-session' })

    const app = express()
    app.use(express.json())
    app.use(authModule.authenticate)
    app.use('/rayern', authModule.requireAdmin, rayernInternalRouter)

    appServer = app.listen(0)
    base = `http://127.0.0.1:${await listen(appServer)}`
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => appServer?.close(() => resolve()))
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('GET /rayern/blocks reads stored instrumentation locally with no outbound request', async () => {
    fetchSpy.mockClear()
    const res = await fetch(`${base}/rayern/blocks`, { headers: authHeader(token) })
    expect(res.status).toBe(200)
    const body = await res.json() as any
    expect(body.blocks).toBeTruthy()
    const outbound = fetchSpy.mock.calls.filter((c: any[]) => {
      const u = typeof c[0] === 'string' ? c[0] : c[0]?.url ?? String(c[0])
      return !u.startsWith('http://127.0.0.1') && !u.startsWith('http://localhost')
    })
    expect(outbound).toHaveLength(0)
  })

  it('GET /rayern/synthetic-monitoring serves locally stored snapshot data with no outbound request', async () => {
    fetchSpy.mockClear()
    const res = await fetch(`${base}/rayern/synthetic-monitoring`, { headers: authHeader(token) })
    expect(res.status).toBe(200)
    const body = await res.json() as any
    expect(body.synthetic?.available).toBe(true)
    expect(body.synthetic?.checks?.[0]?.name).toBe('api_health')
    expect(body.meta?.localOnly).toBe(true)
    expect(body.meta?.source).toBe('local-snapshot')
    const outbound = fetchSpy.mock.calls.filter((c: any[]) => {
      const u = typeof c[0] === 'string' ? c[0] : c[0]?.url ?? String(c[0])
      return !u.startsWith('http://127.0.0.1') && !u.startsWith('http://localhost')
    })
    expect(outbound).toHaveLength(0)
  })

  it('GET /rayern/logs serves locally cached logs with no outbound request', async () => {
    fetchSpy.mockClear()
    const res = await fetch(`${base}/rayern/logs?limit=50`, { headers: authHeader(token) })
    expect(res.status).toBe(200)
    const body = await res.json() as any
    expect(body.entries).toHaveLength(1)
    expect(body.entries[0].message).toBe('boom')
    expect(body.meta?.localOnly).toBe(true)
    expect(body.meta?.source).toBe('local-cache')
    const outbound = fetchSpy.mock.calls.filter((c: any[]) => {
      const u = typeof c[0] === 'string' ? c[0] : c[0]?.url ?? String(c[0])
      return !u.startsWith('http://127.0.0.1') && !u.startsWith('http://localhost')
    })
    expect(outbound).toHaveLength(0)
  })

  it('GET /rayern/sync-diagnostics and /rayern/snapshot-status are local reads with no outbound request', async () => {
    fetchSpy.mockClear()
    const diag = await fetch(`${base}/rayern/sync-diagnostics?limit=10`, { headers: authHeader(token) })
    expect(diag.status).toBe(200)
    const snap = await fetch(`${base}/rayern/snapshot-status`, { headers: authHeader(token) })
    expect(snap.status).toBe(200)
    const outbound = fetchSpy.mock.calls.filter((c: any[]) => {
      const u = typeof c[0] === 'string' ? c[0] : c[0]?.url ?? String(c[0])
      return !u.startsWith('http://127.0.0.1') && !u.startsWith('http://localhost')
    })
    expect(outbound).toHaveLength(0)
  })
})

describe('snapshot scheduling ownership and ingestion', () => {
  it('exports no in-process wake loop or wake trigger (GitHub Actions owns the schedule)', async () => {
    vi.resetModules()
    vi.doMock('../db', () => ({
      query: vi.fn(async () => []),
    }))
    const mod = (await import('../rayernSync')) as unknown as Record<string, unknown>

    // The obsolete in-process wake scheduler and its outbound trigger were
    // removed with the retired Render scheduler: the dashboard must never own
    // a second schedule next to the GitHub Actions workflow.
    expect('startWakeupWorker' in mod).toBe(false)
    expect('triggerRayernWake' in mod).toBe(false)
  })


  it('push snapshot ingestion stores snapshot locally and tracks last successful sync', async () => {
    vi.resetModules()

    const calls: Array<{ sql: string; params?: unknown[] }> = []
    const snapshots = new Set<string>()
    const mockQuery = vi.fn(async (sql: string, params?: unknown[]) => {
      calls.push({ sql: String(sql), params })
      const q = String(sql)
      if (q.includes('SELECT snapshot_id FROM rayern_snapshots')) {
        const id = String(params?.[0])
        return snapshots.has(id) ? [{ snapshot_id: id }] : []
      }
      if (q.includes('INSERT INTO rayern_snapshots')) {
        snapshots.add(String(params?.[0]))
        return []
      }
      return []
    })
    vi.doMock('../db', () => ({
      query: mockQuery,
      db: { query: mockQuery },
      // Ingestion runs inside one transaction; the mock executes it directly so
      // the assertions still see every statement the real code would run.
      withTransaction: vi.fn(async (fn: (tx: { query: typeof mockQuery }) => Promise<unknown>) =>
        fn({ query: mockQuery }),
      ),
    }))
    // Ensure we use the real ingestion implementation (previous describe mocked it).
    vi.doMock('../rayernIngestion', async () => await vi.importActual<typeof import('../rayernIngestion')>('../rayernIngestion'))

    const ingestion = await import('../rayernIngestion')
    const result = await ingestion.ingestRayernSnapshot({
      snapshotId: 'snap-local-1',
      accounts: { totalAccounts: 10, newAccounts30d: 1, verifiedAccounts: 8, unverifiedAccounts: 2, deletedAccounts30d: 0, deletionRequestsPending: 0, registrationsTrend: [], planBreakdown: [] },
    })

    expect(result.ok).toBe(true)
    expect(result.snapshotId).toBe('snap-local-1')
    // Ingestion status updated to success (tracks last successful sync/snapshot).
    expect(calls.some((c) => c.sql.includes('INTO rayern_ingestion_status') && c.sql.includes('last_success_at'))).toBe(true)
    expect(calls.some((c) => c.sql.includes('INTO rayern_snapshots'))).toBe(true)
  })
})
