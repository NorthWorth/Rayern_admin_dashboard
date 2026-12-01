/**
 * Rayern extended analytics — contract validation and normalisation.
 *
 * Proves the dashboard accepts every block Rayern's analyticsService.js now
 * emits (definitions 2026-11-20.v1), preserves nested values and nulls, and
 * keeps absent / null / stored states distinct. No database is involved.
 */
import { describe, it, expect } from 'vitest'
import {
  ANALYTICS_KEYS,
  extractAnalytics,
  normalizeAnalytics,
  type AnalyticsBlocks,
} from '../analytics'

/* --------------------------- realistic fixtures --------------------------- */

export const ACTIVATION = {
  definitionsVersion: '2026-11-20.v1',
  generatedAt: '2026-11-22T06:00:00.000Z',
  window: { activationWindowDays: 14, cohortDays: 180 },
  eligibleRegistrations: 5,
  activatedUsers: 3,
  activationRatePct: 60,
  immatureRegistrations: 1,
  noQualifyingAction: 1,
  timeToActivationDays: { median: 1, average: 5.5, p90: 10, samples: 3 },
  byCohort: [{ weekStart: '2026-10-12', eligible: 4, activated: 2, activationRatePct: 50 }],
  definitions: { activatedUsers: 'first meaningful action within 14 days' },
}

export const USER_ACTIVITY = {
  definitionsVersion: '2026-11-20.v1',
  generatedAt: '2026-11-22T06:00:00.000Z',
  available: true,
  reason: null,
  window: { dailyDays: 30, weeklyWeeks: 12 },
  daily: [{ date: '2026-11-21', newUsers: 1, returningUsers: 2, activeUsers: 3 }],
  weekly: [{ weekStart: '2026-11-16', newUsers: 4, returningUsers: 6, activeUsers: 10 }],
  totals: { newUsers: 4, returningUsers: 6, activeUsers: 10 },
  definitions: { activeUser: 'distinct account with a meaningful action' },
}

export const RETENTION = {
  definitionsVersion: '2026-11-20.v1',
  generatedAt: '2026-11-22T06:00:00.000Z',
  available: true,
  reason: null,
  window: { cohortDays: 90, retentionDays: [1, 7, 30] },
  summary: {
    d1: { cohortMembersConsidered: 10, retainedUsers: 4, retentionPct: 40, insufficientObservation: false },
    d7: { cohortMembersConsidered: 10, retainedUsers: 2, retentionPct: 20, insufficientObservation: false },
    d30: { cohortMembersConsidered: 4, retainedUsers: 1, retentionPct: 25, insufficientObservation: false },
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
  definitions: { retentionDay: 'activity exactly n days after registration day' },
}

export const TIME_TO_FIRST_ACTIVITY = {
  definitionsVersion: '2026-11-20.v1',
  generatedAt: '2026-11-22T06:00:00.000Z',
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
  definitions: { observationComplete: 'week end + 14 days' },
}

export const WORKSPACE_ADOPTION = {
  definitionsVersion: '2026-11-20.v1',
  generatedAt: '2026-11-22T06:00:00.000Z',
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
  entityContext: { clients: { total: 12, owners: 5 }, projects: { total: 9, owners: 4 } },
  definitions: { attribution: 'activity is owner-scoped' },
}

export const COHORT_ADOPTION = {
  definitionsVersion: '2026-11-20.v1',
  generatedAt: '2026-11-22T06:00:00.000Z',
  window: { cohortDays: 90, milestoneDays: 14 },
  matureCohorts: 1,
  immatureCohorts: 1,
  overallAdoptionRatePct: 33.33,
  cohorts: [
    {
      weekStart: '2026-10-19',
      cohortSize: 3,
      observationComplete: true,
      usersWithFirstAction: 2,
      usersActivatedWithin14d: 1,
      adoptionRatePct: 33.33,
      medianDaysToFirstAction: 4,
      usersActiveAfterRegistration: 2,
    },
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
  definitions: { cohort: 'Monday-start UTC registration week' },
}

export const WORKSPACE_HEALTH = {
  definitionsVersion: '2026-11-20.v1',
  generatedAt: '2026-11-22T06:00:00.000Z',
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
  definitions: { inactiveWorkspaces: 'no qualifying activity for 30+ days' },
}

export const SUBSCRIPTION_RECONCILIATION = {
  definitionsVersion: '2026-11-20.v1',
  generatedAt: '2026-11-22T06:00:00.000Z',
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
  mismatches: {
    subscriptionWithoutSuccessfulPayment: 2,
    workspaceMirrorMismatch: 1,
    successPaymentNotFulfilled: 1,
  },
  lastPaymentVerifiedAt: '2026-11-21T06:00:00.000Z',
  lastFulfillmentAt: '2026-11-21T06:00:00.000Z',
  lastReconciliationAt: null,
  lastReconciliationReason: 'no run log persisted upstream',
  currency: 'mixed',
  currencies: ['NGN', 'USD'],
  definitions: { currency: 'ISO-4217, amounts are minor units' },
}

export const ANALYTICS_META = {
  definitionsVersion: '2026-11-20.v1',
  generatedAt: '2026-11-22T06:00:00.000Z',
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
}

export const FULL_SNAPSHOT = {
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
  activation: ACTIVATION,
  userActivity: USER_ACTIVITY,
  retention: RETENTION,
  timeToFirstActivity: TIME_TO_FIRST_ACTIVITY,
  workspaceAdoption: WORKSPACE_ADOPTION,
  cohortAdoption: COHORT_ADOPTION,
  workspaceHealth: WORKSPACE_HEALTH,
  subscriptionReconciliation: SUBSCRIPTION_RECONCILIATION,
  analyticsMeta: ANALYTICS_META,
}

describe('analytics contract — acceptance', () => {
  it('accepts all eight blocks plus analyticsMeta and keeps nested values', () => {
    const extracted = extractAnalytics(FULL_SNAPSHOT)

    expect(extracted.rejected).toEqual([])
    expect(extracted.present.sort()).toEqual(
      [...ANALYTICS_KEYS, 'analyticsMeta'].sort(),
    )
    expect(extracted.meta).toMatchObject({ definitionsVersion: '2026-11-20.v1' })

    const activation = extracted.blocks.activation as Record<string, unknown>
    expect(activation).toMatchObject({ activatedUsers: 3, activationRatePct: 60 })
    expect((activation.window as Record<string, unknown>).activationWindowDays).toBe(14)

    const retention = extracted.blocks.retention as Record<string, unknown>
    const cohort = (retention.cohorts as Array<Record<string, unknown>>)[0]
    // Immature D30 stays null — it is not rewritten to 0.
    expect((cohort.retained as Record<string, unknown>).d30).toBeNull()
    expect((cohort.observationComplete as Record<string, unknown>).d30).toBe(false)

    const health = extracted.blocks.workspaceHealth as Record<string, unknown>
    expect(health.byDuration).toEqual(WORKSPACE_HEALTH.byDuration)

    const reconciliation = extracted.blocks.subscriptionReconciliation as Record<string, unknown>
    expect(reconciliation.lastReconciliationAt).toBeNull()
    expect((reconciliation.payments as Record<string, unknown>).byCurrency).toEqual(
      SUBSCRIPTION_RECONCILIATION.payments.byCurrency,
    )
  })

  it('preserves unknown nested analytics fields instead of stripping them', () => {
    const extracted = extractAnalytics({
      activation: {
        ...ACTIVATION,
        window: { ...ACTIVATION.window, futureWindowDays: 45 },
        newTopLevelMetric: 7,
      },
      analyticsMeta: { ...ANALYTICS_META, futureMeta: 'kept' },
    })

    expect(extracted.rejected).toEqual([])
    const activation = extracted.blocks.activation as Record<string, unknown>
    expect(activation.newTopLevelMetric).toBe(7)
    expect((activation.window as Record<string, unknown>).futureWindowDays).toBe(45)
    expect(extracted.meta?.futureMeta).toBe('kept')
  })

  it('keeps an explicit upstream null distinct from an absent block', () => {
    const extracted = extractAnalytics({ activation: null })

    expect(extracted.blocks.activation).toBeNull()
    expect(extracted.present).toEqual(['activation'])
    // Absent blocks are simply not present.
    expect(Object.prototype.hasOwnProperty.call(extracted.blocks, 'retention')).toBe(false)
    expect(extracted.blocks.retention).toBeUndefined()
  })

  it('has no analytics keys when the snapshot predates them (legacy snapshot)', () => {
    const extracted = extractAnalytics({ accounts: { totalAccounts: 1 }, workspaces: null })
    expect(extracted.present).toEqual([])
    expect(extracted.blocks).toEqual({})
    expect(extracted.meta).toBeNull()
    expect(extracted.metaPresent).toBe(false)
  })

  it('ignores unknown top-level keys (privacy allow-list unchanged)', () => {
    const extracted = extractAnalytics({
      ...FULL_SNAPSHOT,
      secretCustomers: [{ email: 'a@b.c' }],
      rayernInternalToken: 'should-never-be-read',
    })
    expect(extracted.present.sort()).toEqual([...ANALYTICS_KEYS, 'analyticsMeta'].sort())
    expect(extracted.rejected).toEqual([])
  })
})

describe('analytics contract — rejection', () => {
  it('rejects a block that drops a required duration bucket without losing the others', () => {
    const { active_8_30d: _dropped, ...incompleteBuckets } = WORKSPACE_HEALTH.byDuration
    const extracted = extractAnalytics({
      workspaceHealth: { ...WORKSPACE_HEALTH, byDuration: incompleteBuckets },
      retention: RETENTION,
    })

    expect(extracted.rejected.map((r) => r.key)).toEqual(['workspaceHealth'])
    expect(extracted.rejected[0].reason).toContain('byDuration')
    // The sibling block is unaffected.
    expect(extracted.blocks.retention).toBeTruthy()
    expect(Object.prototype.hasOwnProperty.call(extracted.blocks, 'workspaceHealth')).toBe(false)
  })

  it('rejects wrong types and non-ISO timestamps', () => {
    const extracted = extractAnalytics({
      activation: { ...ACTIVATION, activatedUsers: '3' },
      userActivity: { ...USER_ACTIVITY, generatedAt: 'yesterday' },
    })

    expect(extracted.rejected.map((r) => r.key).sort()).toEqual(['activation', 'userActivity'])
    expect(extracted.blocks).toEqual({})
  })

  it('accepts snapshots without the newest optional fields (version-aware)', () => {
    const { observationCompleteAt: _omitted, ...olderCohort } = TIME_TO_FIRST_ACTIVITY.byCohort[0]
    const { observationDays: _omittedWindow, ...olderWindow } = TIME_TO_FIRST_ACTIVITY.window
    const extracted = extractAnalytics({
      timeToFirstActivity: {
        ...TIME_TO_FIRST_ACTIVITY,
        window: olderWindow,
        byCohort: [olderCohort],
      },
    })

    expect(extracted.rejected).toEqual([])
    expect(extracted.blocks.timeToFirstActivity).toBeTruthy()
  })
})

describe('analytics normalisation', () => {
  it('separates received from explicitly unavailable blocks', () => {
    const blocks: AnalyticsBlocks = {
      activation: ACTIVATION as unknown as Record<string, unknown>,
      retention: null,
    }
    const dto = normalizeAnalytics({ blocks, meta: undefined, syncedAt: '2026-11-22T06:00:00.000Z' })

    expect(dto.received).toEqual(['activation'])
    expect(dto.unavailable).toEqual(['retention'])
    expect(dto.analytics.retention).toBeNull()
    expect(dto.analytics.activation).toMatchObject({ activatedUsers: 3 })
    expect(dto.syncedAt).toBe('2026-11-22T06:00:00.000Z')
  })

  it('never converts null figures to zero and fills only missing arrays', () => {
    const dto = normalizeAnalytics({
      blocks: { retention: RETENTION as unknown as Record<string, unknown> },
      meta: null,
      syncedAt: null,
    })

    const retention = dto.analytics.retention as unknown as {
      summary: { d30: { retentionPct: number | null } }
      cohorts: Array<{ retentionPct: Record<string, number | null> }>
    }
    expect(retention.summary.d30).toMatchObject({ retentionPct: 25 })
    expect(retention.cohorts[0].retentionPct.d30).toBeNull()
    // A present block with no arrays gets empty arrays, not invented values.
    expect(dto.analytics.activation).toBeNull()
  })

  it('falls back to the block definitionsVersion when analyticsMeta is absent', () => {
    const dto = normalizeAnalytics({
      blocks: { activation: ACTIVATION as unknown as Record<string, unknown> },
      meta: undefined,
      syncedAt: null,
    })
    expect(dto.definitionsVersion).toBe('2026-11-20.v1')
    expect(dto.generatedAt).toBe('2026-11-22T06:00:00.000Z')
    expect(dto.stored).toEqual(['activation'])
  })

  it('reports an explicitly null analyticsMeta as stored-but-empty', () => {
    const dto = normalizeAnalytics({ blocks: {}, meta: null, syncedAt: null })
    expect(dto.meta).toBeNull()
    expect(dto.stored).toEqual(['analyticsMeta'])
  })
})
