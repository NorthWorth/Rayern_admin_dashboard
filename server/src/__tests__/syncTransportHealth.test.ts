/**
 * Transport-aware sync health.
 *
 * The retired pull worker left an 18-day-old "last attempt" and 57 consecutive
 * failures in the shared sync_status row. Push receipts are arriving minutes
 * apart. Those pull facts must not appear as the current push attempt/failure
 * count — and must stay available as clearly-labelled history.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest'

const EMBEDDED_PORT = 54395

beforeAll(async () => {
  process.env.RAYERN_SNAPSHOT_TOKEN = 'test-snapshot-token'
  process.env.EMBEDDED_PG_PORT = String(EMBEDDED_PORT)
  process.env.TELEMETRY_ENABLED = 'false'
  delete process.env.DATABASE_URL
  delete process.env.RAYERN_SYNC_ENDPOINT
  delete process.env.RAYERN_API_BASE_URL
  vi.resetModules()

  const db = await import('../db')
  await db.startEmbeddedDbIfConfigured()
  await db.initDb()
  db.setDbReady(true)

  // A row exactly like the production symptom: push succeeding now, pull
  // history frozen 18 days ago with 57 failures and an old database error.
  await db.query(
    `INSERT INTO sync_status
       (id, last_attempt_at, last_success_at, last_failure_at, last_error,
        consecutive_failures, enabled, last_success_transport,
        pull_last_success_at, push_last_success_at, push_consecutive_failures)
     VALUES (1, now() - interval '18 days', now() - interval '2 minutes',
             now() - interval '18 days',
             'null value in column "uptime_pct_30d" of relation "service_health" violates not-null constraint',
             57, true, 'push', now() - interval '30 days', now() - interval '2 minutes', 0)
     ON CONFLICT (id) DO UPDATE SET
       last_attempt_at = EXCLUDED.last_attempt_at,
       last_success_at = EXCLUDED.last_success_at,
       last_failure_at = EXCLUDED.last_failure_at,
       last_error = EXCLUDED.last_error,
       consecutive_failures = EXCLUDED.consecutive_failures,
       last_success_transport = EXCLUDED.last_success_transport,
       pull_last_success_at = EXCLUDED.pull_last_success_at,
       push_last_success_at = EXCLUDED.push_last_success_at,
       push_consecutive_failures = EXCLUDED.push_consecutive_failures,
       push_last_failure_at = NULL,
       push_last_error = NULL`,
  )
})

describe('push transport health ignores retired pull history', () => {
  it('reports the current transport and keeps pull evidence historical', async () => {
    const { getSyncStatus, computeSyncHealth } = await import('../rayernSync')

    const sync = await getSyncStatus()

    expect(sync.currentTransport).toBe('push')
    // No pull attempt/failure leaks into the current fields.
    expect(sync.lastAttemptAt).toBeNull()
    expect(sync.consecutiveFailures).toBe(0)
    expect(sync.lastError).toBeNull()
    expect(sync.lastSuccessTransport).toBe('push')
    expect(sync.lastSuccessAt).not.toBeNull()

    // History is preserved and labelled.
    expect(sync.pullHistory.retired).toBe(true)
    expect(sync.pullHistory.lastAttemptAt).not.toBeNull()
    expect(sync.pullHistory.consecutiveFailures).toBe(57)
    expect(sync.pullHistory.lastError).toContain('uptime_pct_30d')

    expect(computeSyncHealth(sync)).toBe('healthy')
  })

  it('detects a real current push failure', async () => {
    const { getSyncStatus, computeSyncHealth, markPushFailure } = await import('../rayernSync')

    await markPushFailure('snapshot persistence failed: simulated')
    const afterOne = await getSyncStatus()
    expect(afterOne.consecutiveFailures).toBe(1)
    expect(afterOne.lastError).toBe('snapshot persistence failed: simulated')
    expect(afterOne.lastAttemptAt).not.toBeNull()
    expect(afterOne.pullHistory.consecutiveFailures).toBe(57)
    expect(computeSyncHealth(afterOne)).toBe('degraded')

    await markPushFailure('snapshot persistence failed: simulated')
    await markPushFailure('snapshot persistence failed: simulated')
    const afterThree = await getSyncStatus()
    expect(afterThree.consecutiveFailures).toBe(3)
    expect(computeSyncHealth(afterThree)).toBe('failing')
  })

  it('clears push failures on a successful receipt', async () => {
    const { getSyncStatus, computeSyncHealth, markPushSyncSuccess } = await import('../rayernSync')

    await markPushSyncSuccess()
    const sync = await getSyncStatus()
    expect(sync.consecutiveFailures).toBe(0)
    expect(sync.lastError).toBeNull()
    expect(sync.pushHistory.lastSuccessAt).not.toBeNull()
    expect(computeSyncHealth(sync)).toBe('healthy')
  })

  it('still treats a 57-failure pull deployment as failing', async () => {
    const { computeSyncHealth } = await import('../rayernSync')

    // Pure calculation for a pull-scoped view: current pull failures are still
    // detected, they are just not attributed to push.
    expect(
      computeSyncHealth({
        enabled: true,
        currentTransport: 'pull',
        lastSuccessAt: new Date(Date.now() - 60_000).toISOString(),
        consecutiveFailures: 57,
        stale: false,
      }),
    ).toBe('failing')
  })

  it('marks data stale when no snapshot arrives inside the freshness window', async () => {
    const { getSyncStatus, computeSyncHealth } = await import('../rayernSync')
    const { query } = await import('../db')

    await query(
      `UPDATE sync_status
       SET last_success_at = now() - interval '8 hours',
           push_last_success_at = now() - interval '8 hours'
       WHERE id = 1`,
    )
    const sync = await getSyncStatus()
    expect(sync.stale).toBe(true)
    expect(computeSyncHealth(sync)).toBe('failing')
  })
})
