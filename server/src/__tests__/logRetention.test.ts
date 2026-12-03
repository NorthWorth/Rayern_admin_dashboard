/**
 * Log retention boundary.
 *
 * The upstream store only keeps seven days, but this endpoint reads the
 * dashboard's LOCAL cache. A request for a wider window is valid intent and
 * must never be answered with a 400 that marks unrelated sources as failed:
 * matching lines are served from local persistence and labelled as such.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest'

const EMBEDDED_PORT = 54396
const DAY = 86_400_000

beforeAll(async () => {
  process.env.RAYERN_SNAPSHOT_TOKEN = 'test-snapshot-token'
  process.env.EMBEDDED_PG_PORT = String(EMBEDDED_PORT)
  process.env.TELEMETRY_ENABLED = 'false'
  delete process.env.DATABASE_URL
  vi.resetModules()

  const db = await import('../db')
  await db.startEmbeddedDbIfConfigured()
  await db.initDb()
  db.setDbReady(true)

  const { writeCachedRayernLogs } = await import('../rayernSync')
  await writeCachedRayernLogs(
    [
      { at: new Date(Date.now() - 10 * DAY).toISOString(), level: 'error', message: 'ten days old' },
      { at: new Date(Date.now() - 3 * DAY).toISOString(), level: 'error', message: 'three days old' },
      { at: new Date(Date.now() - 3_600_000).toISOString(), level: 'warn', message: 'one hour old' },
    ],
    { fetchedAt: new Date().toISOString(), source: 'snapshot' },
  )
})

async function withServer<T>(fn: (baseUrl: string) => Promise<T>): Promise<T> {
  const express = (await import('express')).default
  const { createServer } = await import('node:http')
  const { rayernInternalRouter } = await import('../routes/rayernInternal')

  const app = express()
  app.use('/rayern', rayernInternalRouter)
  const server = createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as { port: number }).port
  try {
    return await fn(`http://127.0.0.1:${port}`)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

describe('log retention window', () => {
  it('never rejects a valid but old start, and labels pre-retention lines as local history', async () => {
    const since = new Date(Date.now() - 30 * DAY).toISOString()
    const body = await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/rayern/logs?since=${encodeURIComponent(since)}`)
      expect(res.status).toBe(200)
      return (await res.json()) as {
        entries: Array<{ message: string }>
        meta: {
          since: string
          requestedSince: string
          requestedBeyondRetention: boolean
          oldestAvailableAt: string
          preRetentionEntries: number
          retentionDays: number
        }
      }
    })

    expect(body.meta.requestedBeyondRetention).toBe(true)
    expect(body.meta.requestedSince).toBe(since)
    expect(body.meta.since).toBe(since)
    expect(body.meta.retentionDays).toBe(7)
    expect(Date.parse(body.meta.oldestAvailableAt)).toBeGreaterThanOrEqual(Date.now() - 7 * DAY - 5_000)
    // The window is honoured against local persistence, and the one line that
    // predates the provider's retention is counted and labelled as local.
    expect(body.entries.map((e) => e.message).sort()).toEqual(['one hour old', 'ten days old', 'three days old'])
    expect(body.meta.preRetentionEntries).toBe(1)
  })

  it('serves a valid recent window unchanged', async () => {
    const since = new Date(Date.now() - 2 * DAY).toISOString()
    const body = await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/rayern/logs?since=${encodeURIComponent(since)}`)
      expect(res.status).toBe(200)
      return (await res.json()) as {
        entries: Array<{ message: string }>
        meta: { requestedBeyondRetention: boolean; since: string; preRetentionEntries: number }
      }
    })

    expect(body.meta.requestedBeyondRetention).toBe(false)
    expect(body.meta.since).toBe(since)
    expect(body.meta.preRetentionEntries).toBe(0)
    expect(body.entries.map((e) => e.message)).toEqual(['one hour old'])
  })

  it('still rejects a malformed timestamp with INVALID_LOG_QUERY', async () => {
    const body = await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/rayern/logs?since=not-a-date`)
      expect(res.status).toBe(400)
      return (await res.json()) as { error: { code: string } }
    })
    expect(body.error.code).toBe('INVALID_LOG_QUERY')
  })

  it('reports the retention boundary when no window is requested', async () => {
    const body = await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/rayern/logs`)
      expect(res.status).toBe(200)
      return (await res.json()) as {
        entries: unknown[]
        meta: { oldestAvailableAt: string; retentionDays: number; requestedBeyondRetention: boolean }
      }
    })

    expect(body.meta.retentionDays).toBe(7)
    expect(body.meta.requestedBeyondRetention).toBe(false)
    expect(Date.parse(body.meta.oldestAvailableAt)).toBeGreaterThanOrEqual(Date.now() - 7 * DAY - 5_000)
    expect(body.entries).toHaveLength(3)
  })
})
