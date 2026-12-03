/**
 * Independent snapshot data sources + nullable uptime persistence.
 *
 * These tests use a real embedded Postgres and exercise the production paths:
 *   - the nullable-metrics migration repairs a legacy NOT NULL column,
 *   - NULL uptime persists, measured 0 stays 0, measured values stay intact,
 *   - one failing source never rolls back or invalidates another,
 *   - a single bad service row is isolated and keeps its last-known-good value,
 *   - failure reasons are sanitized before storage,
 *   - a failed source can be retried on its own.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest'

const EMBEDDED_PORT = 54394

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
})

const accounts = {
  totalAccounts: 10,
  newAccounts30d: 1,
  verifiedAccounts: 8,
  unverifiedAccounts: 2,
  deletedAccounts30d: null,
  deletionRequestsPending: null,
  registrationsTrend: [],
  planBreakdown: [],
}

describe('nullable service-health measurements', () => {
  it('repairs a legacy NOT NULL uptime column without rewriting data', async () => {
    const { query, ensureServiceHealthMetricsNullable } = await import('../db')

    // Simulate a database created before the column was nullable.
    await query(`ALTER TABLE service_health ALTER COLUMN uptime_pct_30d SET NOT NULL`)
    const before = await query<{ is_nullable: string }>(
      `SELECT is_nullable FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'service_health'
         AND column_name = 'uptime_pct_30d'`,
    )
    expect(before[0]?.is_nullable).toBe('NO')

    const result = await ensureServiceHealthMetricsNullable()
    expect(result.ok).toBe(true)
    expect(result.repaired).toContain('uptime_pct_30d')

    const after = await query<{ is_nullable: string }>(
      `SELECT is_nullable FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'service_health'
         AND column_name = 'uptime_pct_30d'`,
    )
    expect(after[0]?.is_nullable).toBe('YES')
  })

  it('keeps measured values (including 0) and stores NULL when not measured', async () => {
    const { ingestRayernSnapshot } = await import('../rayernIngestion')
    const { query, ensureServiceHealthMetricsNullable } = await import('../db')

    const service = (name: string, uptimePct30d: number | null) => ({
      service: name,
      kind: 'api' as const,
      status: 'healthy' as const,
      uptimePct30d,
      latencyMsP50: null,
      latencyMsP95: null,
      lastIncidentAt: null,
    })

    const result = await ingestRayernSnapshot({
      snapshotId: 'snap-uptime-null',
      generatedAt: '2026-12-01T06:00:00.000Z',
      accounts,
      services: [service('Unmeasured Uptime', null), service('Zero Uptime', 0), service('Partial Uptime', 42.5)],
    })

    expect(result.ok).toBe(true)

    const rows = await query<{ service: string; uptime_pct_30d: string | null }>(
      `SELECT service, uptime_pct_30d FROM service_health WHERE service = ANY($1) ORDER BY service`,
      [['Unmeasured Uptime', 'Zero Uptime', 'Partial Uptime']],
    )
    const byName = new Map(rows.map((r) => [r.service, r.uptime_pct_30d]))
    expect(byName.get('Unmeasured Uptime')).toBeNull()
    expect(Number(byName.get('Zero Uptime'))).toBe(0)
    expect(Number(byName.get('Partial Uptime'))).toBe(42.5)

    // Re-running the migration against existing data must not alter values.
    const again = await ensureServiceHealthMetricsNullable()
    expect(again.ok).toBe(true)
    const afterRows = await query<{ service: string; uptime_pct_30d: string | null }>(
      `SELECT service, uptime_pct_30d FROM service_health WHERE service = ANY($1)`,
      [['Unmeasured Uptime', 'Zero Uptime', 'Partial Uptime']],
    )
    expect(afterRows).toHaveLength(3)
  })
})

describe('independent source persistence', () => {
  it('a failing source does not roll back or invalidate the successful ones', async () => {
    const { persistSources, readSourceStatuses } = await import('../rayernSources')
    const { withTransaction, query } = await import('../db')

    // Pre-existing billing value = last known good.
    await query(
      `INSERT INTO rayern_sync_state (key, payload) VALUES ('billing', $1)
       ON CONFLICT (key) DO UPDATE SET payload = EXCLUDED.payload`,
      [JSON.stringify({ currency: 'NGN', amountUnit: 'minor_units' })],
    )

    const outcomes = await persistSources(
      [
        {
          source: 'accounts',
          write: async (tx) => {
            await tx.query(
              `INSERT INTO rayern_sync_state (key, payload) VALUES ('accounts', $1)
               ON CONFLICT (key) DO UPDATE SET payload = EXCLUDED.payload`,
              [JSON.stringify({ totalAccounts: 77 })],
            )
            return { records: 1, rowErrors: [] }
          },
        },
        {
          source: 'billing',
          write: async () => {
            throw new Error('simulated billing write failure')
          },
        },
        {
          source: 'workspaces',
          write: async (tx) => {
            await tx.query(
              `INSERT INTO rayern_sync_state (key, payload) VALUES ('workspaces', $1)
               ON CONFLICT (key) DO UPDATE SET payload = EXCLUDED.payload`,
              [JSON.stringify({ totalWorkspaces: 5 })],
            )
            return { records: 1, rowErrors: [] }
          },
        },
      ],
      'snap-isolation',
      withTransaction,
    )

    expect(outcomes.map((o) => [o.source, o.ok])).toEqual([
      ['accounts', true],
      ['billing', false],
      ['workspaces', true],
    ])

    // Successful siblings persisted.
    const stored = await query<{ key: string; payload: unknown }>(
      `SELECT key, payload FROM rayern_sync_state WHERE key IN ('accounts','workspaces','billing')`,
    )
    const byKey = new Map(stored.map((r) => [r.key, r.payload as Record<string, unknown>]))
    expect(byKey.get('accounts')).toMatchObject({ totalAccounts: 77 })
    expect(byKey.get('workspaces')).toMatchObject({ totalWorkspaces: 5 })
    // The failed source kept its last-known-good value.
    expect(byKey.get('billing')).toMatchObject({ currency: 'NGN' })

    const statuses = await readSourceStatuses(18_000_000)
    const billing = statuses.find((s) => s.source === 'billing')
    const accountStatus = statuses.find((s) => s.source === 'accounts')
    expect(accountStatus).toMatchObject({ status: 'updated', recordsWritten: 1 })
    expect(accountStatus?.lastSuccessAt).not.toBeNull()
    expect(billing).toMatchObject({
      status: 'failed',
      consecutiveFailures: 1,
      lastSuccessAt: null,
    })
    expect(billing?.lastError).toContain('simulated billing write failure')
    expect(billing?.lastFailureAt).not.toBeNull()
  })

  it('isolates one bad service row and preserves its previous value', async () => {
    const { ingestRayernSnapshot, retrySnapshotSource } = await import('../rayernIngestion')
    const { query } = await import('../db')
    const { readSourceStatuses } = await import('../rayernSources')

    await query(
      `INSERT INTO service_health (service, kind, status, uptime_pct_30d)
       VALUES ('Bad Service', 'api', 'healthy', 55)
       ON CONFLICT (service, kind) DO UPDATE SET uptime_pct_30d = 55`,
    )
    // NOT VALID applies the rule to new rows only, so the existing row can stay.
    await query(
      `ALTER TABLE service_health ADD CONSTRAINT test_reject_bad_service CHECK (service <> 'Bad Service') NOT VALID`,
    )

    const serviceRow = (name: string, uptimePct30d: number) => ({
      service: name,
      kind: 'api' as const,
      status: 'healthy' as const,
      uptimePct30d,
      latencyMsP50: 10,
      latencyMsP95: 20,
      lastIncidentAt: null,
    })

    const result = await ingestRayernSnapshot({
      snapshotId: 'snap-row-isolation',
      generatedAt: '2026-12-02T06:00:00.000Z',
      accounts,
      services: [serviceRow('Good Service', 99), serviceRow('Bad Service', 12)],
    })

    // The receipt was valid and some data persisted: this is a partial success,
    // not a rejected snapshot.
    expect(result.ok).toBe(false)
    expect(result.sections).toContain('accounts')
    expect(result.sections).toContain('services')

    const rows = await query<{ service: string; uptime_pct_30d: string | null }>(
      `SELECT service, uptime_pct_30d FROM service_health WHERE service = ANY($1) ORDER BY service`,
      [['Bad Service', 'Good Service']],
    )
    const byName = new Map(rows.map((r) => [r.service, Number(r.uptime_pct_30d)]))
    expect(byName.get('Good Service')).toBe(99)
    // The rejected row kept its last-known-good value.
    expect(byName.get('Bad Service')).toBe(55)

    const statuses = await readSourceStatuses(18_000_000)
    const servicesStatus = statuses.find((s) => s.source === 'services')
    expect(servicesStatus?.status).toBe('failed')
    expect(servicesStatus?.lastError).toContain('last-known-good')

    // Independent retry: still blocked while the constraint exists, and it
    // must not disturb the accounts source.
    const accountsBefore = statuses.find((s) => s.source === 'accounts')
    const retryFailed = await retrySnapshotSource('services')
    expect(retryFailed.ok).toBe(false)

    await query(`ALTER TABLE service_health DROP CONSTRAINT test_reject_bad_service`)
    const retryOk = await retrySnapshotSource('services')
    expect(retryOk.ok).toBe(true)

    const afterRows = await query<{ uptime_pct_30d: string }>(
      `SELECT uptime_pct_30d FROM service_health WHERE service = 'Bad Service'`,
    )
    expect(Number(afterRows[0]?.uptime_pct_30d)).toBe(12)

    const afterStatuses = await readSourceStatuses(18_000_000)
    const accountsAfter = afterStatuses.find((s) => s.source === 'accounts')
    // Retrying services did not refresh accounts.
    expect(accountsAfter?.lastSuccessAt).toBe(accountsBefore?.lastSuccessAt)
    expect(afterStatuses.find((s) => s.source === 'services')?.status).toBe('updated')

    const snapshot = await query<{ status: string }>(
      `SELECT status FROM rayern_snapshots WHERE snapshot_id = 'snap-row-isolation'`,
    )
    expect(snapshot[0]?.status).toBe('success')
  })

  it('sanitizes failure reasons before storing them', async () => {
    const { recordSourceFailure, readSourceStatuses } = await import('../rayernSources')

    await recordSourceFailure('analytics', 'write failed password=hunter2 token=abc123', 'snap-secret')
    const statuses = await readSourceStatuses(18_000_000)
    const analytics = statuses.find((s) => s.source === 'analytics')
    expect(analytics?.lastError).not.toContain('hunter2')
    expect(analytics?.lastError).not.toContain('abc123')
    expect(analytics?.lastError).toContain('[redacted]')
  })
})
