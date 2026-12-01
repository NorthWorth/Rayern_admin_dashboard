/**
 * Extended analytics through real snapshot ingestion (embedded Postgres).
 *
 * Proves, without a live Rayern:
 *   - all eight blocks + analyticsMeta are persisted in the ingestion transaction,
 *   - duplicate snapshot ids and out-of-order snapshots never overwrite newer data,
 *   - a later snapshot that omits blocks keeps the last known-good values,
 *   - an explicit upstream null is stored as null (unavailable), never as {},
 *   - an invalid block is skipped without failing the snapshot or erasing data,
 *   - a failing transaction rolls every analytics write back.
 */
import { describe, it, expect, beforeAll, vi } from 'vitest'

const EMBEDDED_PORT = 54393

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

/* ------------------------------ fixtures ---------------------------------- */

const activation = (generatedAt: string, activatedUsers: number) => ({
  definitionsVersion: '2026-11-20.v1',
  generatedAt,
  window: { activationWindowDays: 14, cohortDays: 180 },
  eligibleRegistrations: 5,
  activatedUsers,
  activationRatePct: activatedUsers * 20,
  immatureRegistrations: 1,
  noQualifyingAction: 1,
  timeToActivationDays: { median: 1, average: 2, p90: 10, samples: activatedUsers },
  byCohort: [
    { weekStart: '2026-10-12', eligible: 4, activated: activatedUsers, activationRatePct: activatedUsers * 25 },
  ],
})

const retention = (generatedAt: string) => ({
  definitionsVersion: '2026-11-20.v1',
  generatedAt,
  available: true,
  reason: null,
  window: { cohortDays: 90, retentionDays: [1, 7, 30] },
  summary: {
    d1: { cohortMembersConsidered: 10, retainedUsers: 4, retentionPct: 40, insufficientObservation: false },
    d7: { cohortMembersConsidered: 10, retainedUsers: 2, retentionPct: 20, insufficientObservation: false },
    d30: { cohortMembersConsidered: 4, retainedUsers: null, retentionPct: null, insufficientObservation: true },
  },
  cohorts: [
    {
      weekStart: '2026-11-02',
      cohortSize: 6,
      observationComplete: { d1: true, d7: true, d30: false },
      retained: { d1: 2, d7: 1, d30: null },
      retentionPct: { d1: 33.33, d7: 16.67, d30: null },
    },
  ],
})

const userActivity = (generatedAt: string) => ({
  definitionsVersion: '2026-11-20.v1',
  generatedAt,
  available: true,
  reason: null,
  window: { dailyDays: 30, weeklyWeeks: 12 },
  daily: [{ date: '2026-11-21', newUsers: 1, returningUsers: 2, activeUsers: 3 }],
  weekly: [{ weekStart: '2026-11-16', newUsers: 4, returningUsers: 6, activeUsers: 10 }],
  totals: { newUsers: 4, returningUsers: 6, activeUsers: 10 },
})

const timeToFirstActivity = (generatedAt: string) => ({
  definitionsVersion: '2026-11-20.v1',
  generatedAt,
  window: { cohortDays: 180, observationDays: 14 },
  eligibleUsers: 6,
  usersWithQualifyingAction: 4,
  usersWithoutQualifyingAction: 2,
  pendingObservationUsers: 0,
  medianDays: 5.5,
  averageDays: 8.25,
  p90Days: 20,
  samples: 4,
  byCohort: [
    {
      weekStart: '2026-11-16',
      eligible: 2,
      withAction: null,
      medianDays: null,
      observationComplete: false,
      observationCompleteAt: '2026-12-07T00:00:00.000Z',
    },
  ],
})

const workspaceAdoption = (generatedAt: string) => ({
  definitionsVersion: '2026-11-20.v1',
  generatedAt,
  window: { activityDays: 30, trendWeeks: 12 },
  attribution: 'owner_derived',
  ambiguousOwnerWorkspaces: 2,
  totals: {
    eligibleWorkspaces: 10,
    withMeaningfulActivity: 4,
    withActiveProjects: 3,
    withOpenTasks: 3,
    withActiveClients: 3,
    withDeliverableActivity: 1,
    withReviewActivity: 1,
  },
  adoptionRatePct: 40,
  weekly: [{ weekStart: '2026-11-16', adoptingWorkspaces: 4 }],
  entityContext: { clients: { total: 12, owners: 5 } },
})

const cohortAdoption = (generatedAt: string) => ({
  definitionsVersion: '2026-11-20.v1',
  generatedAt,
  window: { cohortDays: 90, milestoneDays: 14 },
  matureCohorts: 1,
  immatureCohorts: 1,
  overallAdoptionRatePct: 33.33,
  cohorts: [
    {
      weekStart: '2026-11-16',
      cohortSize: 2,
      observationComplete: false,
      usersWithFirstAction: null,
      usersActivatedWithin14d: null,
      adoptionRatePct: null,
      medianDaysToFirstAction: null,
      usersActiveAfterRegistration: null,
    },
  ],
})

const workspaceHealth = (generatedAt: string) => ({
  definitionsVersion: '2026-11-20.v1',
  generatedAt,
  window: { inactivityDays: 30 },
  totalEligibleWorkspaces: 10,
  activeWorkspaces: 5,
  inactiveWorkspaces: 2,
  newWorkspacesNoActivity: 1,
  unknownNoActivityHistory: 2,
  inactivityRatePct: 28.57,
  byDuration: {
    active_0_7d: 3,
    active_8_30d: 2,
    inactive_31_60d: 1,
    inactive_61_90d: 1,
    inactive_over_90d: 0,
  },
  monthlyTrend: [{ monthEnd: '2026-11-01', active: 5, inactive: 2 }],
})

const subscriptionReconciliation = (generatedAt: string) => ({
  definitionsVersion: '2026-11-20.v1',
  generatedAt,
  subscriptions: {
    totalSubscriptions: 4,
    activeSubscriptions: 2,
    nonRenewingSubscriptions: 0,
    pastDueSubscriptions: 1,
    cancelledSubscriptions: 1,
    expiredSubscriptions: 0,
    unpaidSubscriptions: 2,
    statusDistribution: { active: 2, past_due: 1, canceled: 1 },
  },
  payments: {
    totalPayments: 3,
    reconciledSuccess: 1,
    unfulfilledSuccess: 1,
    failedPayments: 1,
    stalePending: 0,
    byCurrency: [
      { currency: 'NGN', total: 1, success: 1, failed: 0, pending: 0, successAmountMinor: 5000000 },
      { currency: 'USD', total: 2, success: 1, failed: 1, pending: 0, successAmountMinor: 1900 },
    ],
  },
  mismatches: { subscriptionWithoutSuccessfulPayment: 2, workspaceMirrorMismatch: 1, successPaymentNotFulfilled: 1 },
  lastPaymentVerifiedAt: '2026-11-21T06:00:00.000Z',
  lastFulfillmentAt: '2026-11-21T06:00:00.000Z',
  lastReconciliationAt: null,
  lastReconciliationReason: 'no run log persisted upstream',
  currency: 'mixed',
  currencies: ['NGN', 'USD'],
})

const analyticsMeta = (generatedAt: string) => ({
  definitionsVersion: '2026-11-20.v1',
  generatedAt,
  windows: { activationDays: 14, inactivityDays: 30 },
  activityIndexStart: '2026-05-26T00:00:00.000Z',
  cohortStart: '2026-05-26T00:00:00.000Z',
  dataCoverage: {
    entityCreationHistory: 'all history',
    eventStreamHistory: 'forward-only from instrumentation start; 180-day TTL',
    instrumentationStartedAt: '2026-06-01T00:00:00.000Z',
  },
  workspaceAttribution: 'owner_derived',
  duplicateProtection: 'deduplicated per account per UTC day',
})

const fullBlocks = (generatedAt: string, activatedUsers = 3) => ({
  activation: activation(generatedAt, activatedUsers),
  userActivity: userActivity(generatedAt),
  retention: retention(generatedAt),
  timeToFirstActivity: timeToFirstActivity(generatedAt),
  workspaceAdoption: workspaceAdoption(generatedAt),
  cohortAdoption: cohortAdoption(generatedAt),
  workspaceHealth: workspaceHealth(generatedAt),
  subscriptionReconciliation: subscriptionReconciliation(generatedAt),
  analyticsMeta: analyticsMeta(generatedAt),
})

const snapshot = (snapshotId: string, generatedAt: string, extra: Record<string, unknown>) => ({
  snapshotId,
  generatedAt,
  accounts: {
    totalAccounts: 123,
    newAccounts30d: 12,
    verifiedAccounts: 100,
    unverifiedAccounts: 23,
    deletedAccounts30d: null,
    deletionRequestsPending: null,
    registrationsTrend: [],
    planBreakdown: [],
  },
  ...extra,
})

describe('analytics persistence through snapshot ingestion', () => {
  it('persists all eight blocks and analyticsMeta inside the ingestion', async () => {
    const { ingestRayernSnapshot } = await import('../rayernIngestion')
    const { readAnalyticsBlocks, normalizeAnalytics } = await import('../analytics')

    const result = await ingestRayernSnapshot(
      snapshot('snap-analytics-1', '2026-11-22T06:00:00.000Z', fullBlocks('2026-11-22T06:00:00.000Z')),
    )

    expect(result.ok).toBe(true)
    for (const key of [
      'activation',
      'userActivity',
      'retention',
      'timeToFirstActivity',
      'workspaceAdoption',
      'cohortAdoption',
      'workspaceHealth',
      'subscriptionReconciliation',
      'analyticsMeta',
    ]) {
      expect(result.sections).toContain(key)
    }

    const stored = await readAnalyticsBlocks()
    const dto = normalizeAnalytics(stored)

    expect(dto.syncedAt).not.toBeNull()
    expect(dto.definitionsVersion).toBe('2026-11-20.v1')
    expect(dto.received).toHaveLength(8)
    expect(dto.unavailable).toEqual([])

    expect(dto.analytics.activation).toMatchObject({ activatedUsers: 3, activationRatePct: 60 })

    const retentionDto = dto.analytics.retention as unknown as {
      cohorts: Array<{ retentionPct: Record<string, number | null> }>
    }
    expect(retentionDto.cohorts[0].retentionPct.d30).toBeNull()

    const ttfaDto = dto.analytics.timeToFirstActivity as unknown as {
      byCohort: Array<Record<string, unknown>>
    }
    expect(ttfaDto.byCohort[0]).toMatchObject({
      observationComplete: false,
      observationCompleteAt: '2026-12-07T00:00:00.000Z',
      withAction: null,
    })
    expect(dto.analytics.workspaceHealth?.byDuration).toEqual({
      active_0_7d: 3,
      active_8_30d: 2,
      inactive_31_60d: 1,
      inactive_61_90d: 1,
      inactive_over_90d: 0,
    })
    const reconciliationDto = dto.analytics.subscriptionReconciliation as unknown as {
      payments: { byCurrency: Array<{ currency: string }> }
      lastReconciliationAt: string | null
    }
    expect(reconciliationDto.payments.byCurrency.map((c) => c.currency)).toEqual(['NGN', 'USD'])
    expect(reconciliationDto.lastReconciliationAt).toBeNull()
    expect(dto.meta).toMatchObject({ definitionsVersion: '2026-11-20.v1' })
  })

  it('treats a duplicate snapshot id as idempotent and keeps the stored analytics', async () => {
    const { ingestRayernSnapshot } = await import('../rayernIngestion')
    const { readAnalyticsBlocks } = await import('../analytics')

    const result = await ingestRayernSnapshot(
      snapshot('snap-analytics-1', '2026-11-22T06:00:00.000Z', fullBlocks('2026-11-22T06:00:00.000Z', 99)),
    )

    expect(result.ok).toBe(true)
    expect(result.idempotent).toBe(true)

    const stored = await readAnalyticsBlocks()
    expect(stored.blocks.activation).toMatchObject({ activatedUsers: 3 })
  })

  it('ignores an out-of-order snapshot instead of overwriting newer analytics', async () => {
    const { ingestRayernSnapshot } = await import('../rayernIngestion')
    const { readAnalyticsBlocks } = await import('../analytics')

    const result = await ingestRayernSnapshot(
      snapshot('snap-analytics-old', '2026-11-01T06:00:00.000Z', fullBlocks('2026-11-01T06:00:00.000Z', 42)),
    )

    expect(result.ok).toBe(true)
    expect(result.idempotent).toBe(true)

    const stored = await readAnalyticsBlocks()
    expect(stored.blocks.activation).toMatchObject({ activatedUsers: 3 })
  })

  it('keeps the last known-good block when a later snapshot omits it', async () => {
    const { ingestRayernSnapshot } = await import('../rayernIngestion')
    const { readAnalyticsBlocks } = await import('../analytics')

    const result = await ingestRayernSnapshot(
      snapshot('snap-analytics-2', '2026-11-23T06:00:00.000Z', {
        activation: activation('2026-11-23T06:00:00.000Z', 4),
      }),
    )

    expect(result.ok).toBe(true)
    expect(result.sections).toContain('activation')
    expect(result.sections).not.toContain('retention')

    const stored = await readAnalyticsBlocks()
    expect(stored.blocks.activation).toMatchObject({ activatedUsers: 4 })
    // Omitted blocks are untouched, not blanked.
    expect(stored.blocks.retention).toMatchObject({ available: true })
    expect(stored.meta).toMatchObject({ definitionsVersion: '2026-11-20.v1' })
  })

  it('stores an explicit upstream null as unavailable, never as an empty object', async () => {
    const { ingestRayernSnapshot } = await import('../rayernIngestion')
    const { readAnalyticsBlocks, normalizeAnalytics } = await import('../analytics')

    const result = await ingestRayernSnapshot(
      snapshot('snap-analytics-3', '2026-11-24T06:00:00.000Z', {
        retention: null,
        analyticsMeta: null,
      }),
    )

    expect(result.ok).toBe(true)

    const stored = await readAnalyticsBlocks()
    expect(stored.blocks.retention).toBeNull()
    expect(stored.meta).toBeNull()

    const dto = normalizeAnalytics(stored)
    expect(dto.unavailable).toContain('retention')
    expect(dto.analytics.retention).toBeNull()
    // Blocks that were not part of this snapshot survive.
    expect(dto.analytics.activation).toMatchObject({ activatedUsers: 4 })
  })

  it('skips an invalid block without failing the snapshot or erasing the stored one', async () => {
    const { ingestRayernSnapshot } = await import('../rayernIngestion')
    const { readAnalyticsBlocks } = await import('../analytics')

    const { active_8_30d: _dropped, ...brokenBuckets } = workspaceHealth('2026-11-25T06:00:00.000Z')
      .byDuration

    const result = await ingestRayernSnapshot(
      snapshot('snap-analytics-4', '2026-11-25T06:00:00.000Z', {
        workspaceHealth: { ...workspaceHealth('2026-11-25T06:00:00.000Z'), byDuration: brokenBuckets },
        activation: null,
      }),
    )

    expect(result.ok).toBe(true)
    expect(result.sections).not.toContain('workspaceHealth')
    expect(result.sections).toContain('activation')

    const stored = await readAnalyticsBlocks()
    // Previous valid block survives the rejected update.
    expect(stored.blocks.workspaceHealth).toMatchObject({
      byDuration: expect.objectContaining({ active_8_30d: 2 }),
    })
    // The valid sibling in the same snapshot was still applied.
    expect(stored.blocks.activation).toBeNull()
  })

  it('serves the persisted blocks through GET /rayern/blocks', async () => {
    const express = (await import('express')).default
    const { createServer } = await import('node:http')
    const { ingestRayernSnapshot } = await import('../rayernIngestion')
    const { rayernInternalRouter } = await import('../routes/rayernInternal')

    const accepted = await ingestRayernSnapshot(
      snapshot('snap-analytics-api', '2026-11-26T06:00:00.000Z', {
        activation: activation('2026-11-26T06:00:00.000Z', 7),
        workspaceHealth: workspaceHealth('2026-11-26T06:00:00.000Z'),
      }),
    )
    expect(accepted.ok).toBe(true)

    const app = express()
    app.use('/rayern', rayernInternalRouter)
    const server = createServer(app)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as { port: number }).port

    try {
      const res = await fetch(`http://127.0.0.1:${port}/rayern/blocks`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as Record<string, unknown>

      expect(body.analytics).toMatchObject({
        activation: expect.objectContaining({ activatedUsers: 7 }),
        workspaceHealth: expect.objectContaining({
          byDuration: expect.objectContaining({ active_0_7d: 3, inactive_over_90d: 0 }),
        }),
      })
      expect(body.analyticsReceived).toEqual(expect.arrayContaining(['activation', 'workspaceHealth']))
      expect(body.analyticsUnavailable).toEqual(expect.arrayContaining(['retention']))
      expect(body.analyticsSyncedAt).not.toBeNull()
      expect(body.definitionsVersion).toBe('2026-11-20.v1')
      // The existing instrumentation envelope is unchanged.
      expect(body).toHaveProperty('blocks')
      expect(body).toHaveProperty('received')
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('accepts service rows with no telemetry samples (null latency) instead of rejecting the snapshot', async () => {
    const { ingestRayernSnapshot } = await import('../rayernIngestion')
    const { query } = await import('../db')

    const accepted = await ingestRayernSnapshot(
      snapshot('snap-analytics-null-latency', '2026-11-27T06:00:00.000Z', {
        activation: activation('2026-11-27T06:00:00.000Z', 5),
        services: [
          {
            service: 'Rayern API',
            kind: 'api',
            status: 'healthy',
            uptimePct30d: null,
            latencyMsP50: null,
            latencyMsP95: null,
            lastIncidentAt: null,
          },
        ],
      }),
    )

    expect(accepted.ok).toBe(true)
    expect(accepted.sections).toContain('activation')
    const rows = await query<{ latency_p50: string | null }>(
      `SELECT latency_p50 FROM service_health WHERE service = 'Rayern API'`,
    )
    expect(rows[0].latency_p50).toBeNull()
  })

  it('rolls back analytics writes when the enclosing transaction fails', async () => {
    const { readAnalyticsBlocks, extractAnalytics, storeAnalytics } = await import('../analytics')
    const { withTransaction } = await import('../db')

    const before = await readAnalyticsBlocks()

    await expect(
      withTransaction(async (tx) => {
        await storeAnalytics(
          extractAnalytics({
            activation: activation('2026-12-01T06:00:00.000Z', 77),
            workspaceHealth: workspaceHealth('2026-12-01T06:00:00.000Z'),
          }),
          tx,
        )
        throw new Error('forced rollback')
      }),
    ).rejects.toThrow('forced rollback')

    const after = await readAnalyticsBlocks()
    expect(after.blocks.activation).toEqual(before.blocks.activation)
    expect(after.blocks.workspaceHealth).toEqual(before.blocks.workspaceHealth)
  })
})
