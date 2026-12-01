/**
 * Rayern extended analytics → dashboard storage and DTOs.
 *
 * Rayern's snapshot now carries eight authoritative analytics blocks plus an
 * `analyticsMeta` envelope (see Rayern `server/src/services/analyticsService.js`,
 * definitions version 2026-11-20.v1). This module is the single place where
 * the dashboard accepts, validates, stores and serves them.
 *
 * Rules enforced here (they mirror the instrumentation-block rules next door):
 *
 *  1. Only the nine known top-level keys are read. Everything else in the
 *     snapshot is ignored, so the privacy allow-list is unchanged.
 *  2. Each block is validated on its own. A structurally invalid block is
 *     reported and dropped; it can never fail the core snapshot or wipe the
 *     previously stored value for that block.
 *  3. Three states stay distinct end to end: ABSENT (never received), NULL
 *     (Rayern's per-block guard fired) and a stored object. None of them is
 *     ever rewritten as `{}` or as zero.
 *  4. Blocks are stored under their own `rayern_sync_state` keys, so a later
 *     snapshot that omits one keeps the last known-good value.
 *  5. Nested objects keep unknown fields (`catchall`), so a new nested metric
 *     Rayern adds later is not silently stripped before it is stored. Known
 *     required fields are still validated with their exact types.
 *
 * The dashboard never recalculates these metrics. Rayern is the source of
 * truth; this module only validates, preserves and reshapes for display.
 */
import { z } from 'zod'
import { query, db, type SqlExecutor } from './db'

/* --------------------------------- helpers -------------------------------- */

const isoDateTime = z.string().datetime()
const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const count = z.number().int().min(0)
const nullableCount = z.number().int().min(0).nullable()
const nullableNumber = z.number().nullable()
const definitions = z.record(z.string(), z.unknown()).optional()

/**
 * Object schema that keeps unknown nested properties.
 *
 * Rayern's analytics contract is versioned and will grow nested fields; a
 * strict object would silently drop them before storage. Known fields remain
 * fully typed and required where the contract guarantees them.
 */
function loose<T extends z.ZodRawShape>(shape: T) {
  return z.object(shape).catchall(z.unknown())
}

/* --------------------------- activation block ----------------------------- */

const ActivationCohort = loose({
  weekStart: dateOnly,
  eligible: count,
  activated: count,
  activationRatePct: nullableNumber,
})

export const ActivationBlock = loose({
  definitionsVersion: z.string().min(1).max(64),
  generatedAt: isoDateTime,
  window: loose({ activationWindowDays: count, cohortDays: count }),
  eligibleRegistrations: count,
  activatedUsers: count,
  activationRatePct: nullableNumber,
  immatureRegistrations: count,
  noQualifyingAction: count,
  timeToActivationDays: loose({
    median: nullableNumber,
    average: nullableNumber,
    p90: nullableNumber,
    samples: count,
  }),
  byCohort: z.array(ActivationCohort).max(400),
  definitions,
})

/* --------------------------- user activity block -------------------------- */

const ActivityDay = loose({
  date: dateOnly,
  newUsers: count,
  returningUsers: count,
  activeUsers: count,
})

const ActivityWeek = loose({
  weekStart: dateOnly,
  newUsers: count,
  returningUsers: count,
  activeUsers: count,
})

export const UserActivityBlock = loose({
  definitionsVersion: z.string().min(1).max(64),
  generatedAt: isoDateTime,
  available: z.boolean(),
  reason: z.string().nullable(),
  window: loose({ dailyDays: count, weeklyWeeks: count }),
  daily: z.array(ActivityDay).max(400).optional(),
  weekly: z.array(ActivityWeek).max(200).optional(),
  totals: loose({
    newUsers: nullableCount,
    returningUsers: nullableCount,
    activeUsers: nullableCount,
  }),
  definitions,
})

/* ---------------------------- retention block ----------------------------- */

const RetentionSummaryEntry = loose({
  cohortMembersConsidered: count,
  retainedUsers: nullableCount,
  retentionPct: nullableNumber,
  insufficientObservation: z.boolean(),
})

const RetentionCohort = loose({
  weekStart: dateOnly,
  cohortSize: count,
  /** `{ d1, d7, d30 }` — false while that day's window has not elapsed. */
  observationComplete: z.record(z.string(), z.boolean()),
  retained: z.record(z.string(), nullableCount),
  retentionPct: z.record(z.string(), nullableNumber),
})

export const RetentionBlock = loose({
  definitionsVersion: z.string().min(1).max(64),
  generatedAt: isoDateTime,
  available: z.boolean(),
  reason: z.string().nullable(),
  window: loose({ cohortDays: count, retentionDays: z.array(count).max(10) }),
  summary: loose({
    d1: RetentionSummaryEntry,
    d7: RetentionSummaryEntry,
    d30: RetentionSummaryEntry,
  }),
  cohorts: z.array(RetentionCohort).max(100),
  definitions,
})

/* ---------------------- time-to-first-activity block ---------------------- */

const TimeToFirstActivityCohort = loose({
  weekStart: dateOnly,
  eligible: count,
  /** null until the cohort's observation window has elapsed — never 0. */
  withAction: nullableCount,
  medianDays: nullableNumber,
  observationComplete: z.boolean(),
  /** Added with definitions 2026-11-20.v1; absent on earlier snapshots. */
  observationCompleteAt: isoDateTime.optional(),
})

export const TimeToFirstActivityBlock = loose({
  definitionsVersion: z.string().min(1).max(64),
  generatedAt: isoDateTime,
  window: loose({ cohortDays: count, observationDays: count.optional() }),
  eligibleUsers: count,
  usersWithQualifyingAction: count,
  usersWithoutQualifyingAction: count,
  pendingObservationUsers: count,
  medianDays: nullableNumber,
  averageDays: nullableNumber,
  p90Days: nullableNumber,
  samples: count,
  byCohort: z.array(TimeToFirstActivityCohort).max(400),
  definitions,
})

/* ------------------------ workspace adoption block ------------------------ */

const EntityContextEntry = loose({ total: count, owners: count })

export const WorkspaceAdoptionBlock = loose({
  definitionsVersion: z.string().min(1).max(64),
  generatedAt: isoDateTime,
  window: loose({ activityDays: count, trendWeeks: count }),
  /** Activity is owner-derived; multi-workspace owners are ambiguous. */
  attribution: z.string(),
  ambiguousOwnerWorkspaces: count,
  totals: loose({
    eligibleWorkspaces: count,
    withMeaningfulActivity: count,
    withActiveProjects: count,
    withOpenTasks: count,
    withActiveClients: count,
    withDeliverableActivity: count,
    withReviewActivity: count,
  }),
  adoptionRatePct: nullableNumber,
  weekly: z.array(loose({ weekStart: dateOnly, adoptingWorkspaces: count })).max(200),
  entityContext: z.record(z.string(), EntityContextEntry).optional(),
  definitions,
})

/* -------------------------- cohort adoption block ------------------------- */

const AdoptionCohort = loose({
  weekStart: dateOnly,
  cohortSize: count,
  observationComplete: z.boolean(),
  usersWithFirstAction: nullableCount,
  usersActivatedWithin14d: nullableCount,
  adoptionRatePct: nullableNumber,
  medianDaysToFirstAction: nullableNumber,
  usersActiveAfterRegistration: nullableCount,
})

export const CohortAdoptionBlock = loose({
  definitionsVersion: z.string().min(1).max(64),
  generatedAt: isoDateTime,
  window: loose({ cohortDays: count, milestoneDays: count }),
  matureCohorts: count,
  immatureCohorts: count,
  overallAdoptionRatePct: nullableNumber,
  cohorts: z.array(AdoptionCohort).max(100),
  definitions,
})

/* -------------------------- workspace health block ------------------------ */

/**
 * The exact duration buckets Rayern emits. All five keys are required and
 * typed, so the dashboard can never silently render a renamed/dropped bucket
 * as zero: an incomplete partition rejects the block instead.
 */
const DurationBuckets = loose({
  active_0_7d: count,
  active_8_30d: count,
  inactive_31_60d: count,
  inactive_61_90d: count,
  inactive_over_90d: count,
})

export const WorkspaceHealthBlock = loose({
  definitionsVersion: z.string().min(1).max(64),
  generatedAt: isoDateTime,
  window: loose({ inactivityDays: count }),
  totalEligibleWorkspaces: count,
  activeWorkspaces: count,
  inactiveWorkspaces: count,
  newWorkspacesNoActivity: count,
  unknownNoActivityHistory: count,
  inactivityRatePct: nullableNumber,
  byDuration: DurationBuckets,
  monthlyTrend: z.array(loose({ monthEnd: dateOnly, active: count, inactive: count })).max(24),
  definitions,
})

/* ---------------------- subscription reconciliation block ----------------- */

const PaymentCurrencyTotals = loose({
  currency: z.string().regex(/^[A-Z]{3}$/),
  total: count,
  success: count,
  failed: count,
  pending: count,
  successAmountMinor: count,
})

export const SubscriptionReconciliationBlock = loose({
  definitionsVersion: z.string().min(1).max(64),
  generatedAt: isoDateTime,
  subscriptions: loose({
    totalSubscriptions: count,
    activeSubscriptions: count,
    nonRenewingSubscriptions: count,
    pastDueSubscriptions: count,
    cancelledSubscriptions: count,
    expiredSubscriptions: count,
    unpaidSubscriptions: count,
    statusDistribution: z.record(z.string(), count),
  }),
  payments: loose({
    totalPayments: count,
    reconciledSuccess: count,
    unfulfilledSuccess: count,
    failedPayments: count,
    stalePending: count,
    byCurrency: z.array(PaymentCurrencyTotals).max(50),
  }),
  mismatches: loose({
    subscriptionWithoutSuccessfulPayment: count,
    workspaceMirrorMismatch: count,
    successPaymentNotFulfilled: count,
  }),
  lastPaymentVerifiedAt: isoDateTime.nullable(),
  lastFulfillmentAt: isoDateTime.nullable(),
  /** Always null today: Rayern persists no reconciliation-run history. */
  lastReconciliationAt: isoDateTime.nullable(),
  lastReconciliationReason: z.string().optional(),
  currency: z.string().nullable(),
  currencies: z.array(z.string()).max(50),
  definitions,
})

/* ------------------------------ analyticsMeta ----------------------------- */

export const AnalyticsMeta = loose({
  definitionsVersion: z.string().min(1).max(64),
  generatedAt: isoDateTime,
  windows: z.record(z.string(), z.number()).optional(),
  activityIndexStart: isoDateTime.optional(),
  cohortStart: isoDateTime.optional(),
  dataCoverage: loose({
    entityCreationHistory: z.string(),
    eventStreamHistory: z.string(),
    instrumentationStartedAt: isoDateTime.nullable(),
  }).optional(),
  workspaceAttribution: z.string().optional(),
  duplicateProtection: z.string().optional(),
})

/* ------------------------------- top level -------------------------------- */

export const ANALYTICS_KEYS = [
  'activation',
  'userActivity',
  'retention',
  'timeToFirstActivity',
  'workspaceAdoption',
  'cohortAdoption',
  'workspaceHealth',
  'subscriptionReconciliation',
] as const

export type AnalyticsKey = (typeof ANALYTICS_KEYS)[number]

const BLOCK_SCHEMAS: Record<AnalyticsKey, z.ZodType> = {
  activation: ActivationBlock,
  userActivity: UserActivityBlock,
  retention: RetentionBlock,
  timeToFirstActivity: TimeToFirstActivityBlock,
  workspaceAdoption: WorkspaceAdoptionBlock,
  cohortAdoption: CohortAdoptionBlock,
  workspaceHealth: WorkspaceHealthBlock,
  subscriptionReconciliation: SubscriptionReconciliationBlock,
}

export type AnalyticsBlock = Record<string, unknown>
export type AnalyticsBlocks = Partial<Record<AnalyticsKey, AnalyticsBlock | null>>
export type AnalyticsMetaValue = Record<string, unknown>

/** The whole analytics part of a snapshot, all keys optional (version-aware). */
export const AnalyticsPayload = z.object({
  activation: ActivationBlock.nullable().optional(),
  userActivity: UserActivityBlock.nullable().optional(),
  retention: RetentionBlock.nullable().optional(),
  timeToFirstActivity: TimeToFirstActivityBlock.nullable().optional(),
  workspaceAdoption: WorkspaceAdoptionBlock.nullable().optional(),
  cohortAdoption: CohortAdoptionBlock.nullable().optional(),
  workspaceHealth: WorkspaceHealthBlock.nullable().optional(),
  subscriptionReconciliation: SubscriptionReconciliationBlock.nullable().optional(),
  analyticsMeta: AnalyticsMeta.nullable().optional(),
})

export const ANALYTICS_ROW_PREFIX = 'analytics:'

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export interface AnalyticsExtraction {
  blocks: AnalyticsBlocks
  meta: AnalyticsMetaValue | null
  metaPresent: boolean
  /** Blocks Rayern actually sent (validated or explicit upstream null). */
  present: Array<AnalyticsKey | 'analyticsMeta'>
  /** Blocks that arrived but failed validation; never stored, never fatal. */
  rejected: Array<{ key: AnalyticsKey | 'analyticsMeta'; reason: string }>
}

/**
 * Splits and validates the analytics fields of an unwrapped Rayern payload.
 * Never throws: an invalid block lands in `rejected` with its first issue path.
 */
export function extractAnalytics(raw: unknown): AnalyticsExtraction {
  const out: AnalyticsExtraction = { blocks: {}, meta: null, metaPresent: false, present: [], rejected: [] }
  if (!isPlainObject(raw)) return out

  for (const key of ANALYTICS_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue
    const value = raw[key]
    if (value === null) {
      // Rayern's per-block guard fired: explicit "unavailable", stored as null.
      out.blocks[key] = null
      out.present.push(key)
      continue
    }
    const parsed = BLOCK_SCHEMAS[key].safeParse(value)
    if (!parsed.success) {
      const first = parsed.error.issues[0]
      out.rejected.push({
        key,
        reason: `${first ? first.path.join('.') || 'root' : 'root'}: ${first?.message ?? 'invalid block'}`,
      })
      continue
    }
    out.blocks[key] = parsed.data as unknown as AnalyticsBlock
    out.present.push(key)
  }

  if (Object.prototype.hasOwnProperty.call(raw, 'analyticsMeta')) {
    const value = raw.analyticsMeta
    out.metaPresent = true
    if (value === null) {
      out.meta = null
      out.present.push('analyticsMeta')
    } else {
      const parsed = AnalyticsMeta.safeParse(value)
      if (parsed.success) {
        out.meta = parsed.data as unknown as AnalyticsMetaValue
        out.present.push('analyticsMeta')
      } else {
        const first = parsed.error.issues[0]
        out.rejected.push({
          key: 'analyticsMeta',
          reason: `${first ? first.path.join('.') || 'root' : 'root'}: ${first?.message ?? 'invalid block'}`,
        })
      }
    }
  }

  return out
}

/**
 * Persists validated analytics blocks + metadata under their own keys.
 * Runs inside the caller's transaction when one is supplied.
 */
export async function storeAnalytics(
  extraction: Pick<AnalyticsExtraction, 'blocks' | 'meta' | 'metaPresent'>,
  exec: SqlExecutor = db,
): Promise<string[]> {
  const stored: string[] = []

  const upsert = async (suffix: string, value: unknown) => {
    await exec.query(
      `INSERT INTO rayern_sync_state (key, payload, updated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE SET payload = EXCLUDED.payload, updated_at = now()`,
      [`${ANALYTICS_ROW_PREFIX}${suffix}`, JSON.stringify(value)],
    )
    stored.push(suffix)
  }

  for (const key of ANALYTICS_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(extraction.blocks, key)) continue
    await upsert(key, extraction.blocks[key] ?? null)
  }

  if (extraction.metaPresent) {
    await upsert('analyticsMeta', extraction.meta ?? null)
  }

  return stored
}

/**
 * Reads the persisted analytics blocks.
 *
 * `blocks` only contains keys that were stored: never-received is ABSENT
 * (`undefined`), an explicit upstream null is `null`, and a stored block is its
 * object. `syncedAt` is the newest write among the analytics keys.
 */
export async function readAnalyticsBlocks(): Promise<{
  blocks: AnalyticsBlocks
  meta: AnalyticsMetaValue | null | undefined
  syncedAt: string | null
}> {
  const rows = await query<{ key: string; payload: unknown; updated_at: Date }>(
    `SELECT key, payload, updated_at FROM rayern_sync_state WHERE key LIKE '${ANALYTICS_ROW_PREFIX}%'`,
  )

  const blocks: AnalyticsBlocks = {}
  let meta: AnalyticsMetaValue | null | undefined = undefined
  let latest: Date | null = null

  for (const row of rows) {
    if (latest === null || row.updated_at > latest) latest = row.updated_at
    const suffix = row.key.slice(ANALYTICS_ROW_PREFIX.length)

    if (suffix === 'analyticsMeta') {
      meta = row.payload === null ? null : isPlainObject(row.payload) ? row.payload : undefined
      continue
    }
    if (!(ANALYTICS_KEYS as readonly string[]).includes(suffix)) continue
    const value = row.payload === null ? null : isPlainObject(row.payload) ? row.payload : undefined
    if (value === undefined) continue
    blocks[suffix as AnalyticsKey] = value
  }

  return { blocks, meta, syncedAt: latest ? latest.toISOString() : null }
}

/* --------------------------------- DTOs ----------------------------------- */

/**
 * Normalises stored blocks for the dashboard API.
 *
 * This is deliberately lossless: every upstream value is passed through as
 * stored. The only shaping is
 *  - arrays that a present block omitted become `[]` (no numbers invented),
 *  - per-block `available`/`reason` are surfaced where Rayern supplies them,
 *  - `measuredAt` is the block's own `generatedAt` (never "now").
 */
export interface AnalyticsDto {
  activation: AnalyticsBlock | null
  userActivity: AnalyticsBlock | null
  retention: AnalyticsBlock | null
  timeToFirstActivity: AnalyticsBlock | null
  workspaceAdoption: AnalyticsBlock | null
  cohortAdoption: AnalyticsBlock | null
  workspaceHealth: AnalyticsBlock | null
  subscriptionReconciliation: AnalyticsBlock | null
}

export interface AnalyticsMetaDto {
  definitionsVersion: string | null
  generatedAt: string | null
  [key: string]: unknown
}

export interface NormalizedAnalytics {
  /** `null` = no value for that block (absent or explicitly unavailable). */
  analytics: AnalyticsDto
  meta: AnalyticsMetaDto | null
  /** Blocks with a stored value. */
  received: AnalyticsKey[]
  /** Blocks stored as an explicit upstream null (aggregation guard fired). */
  unavailable: AnalyticsKey[]
  /** Keys stored at all (including `analyticsMeta`). */
  stored: string[]
  /** Newest write among the analytics keys (ISO-8601). */
  syncedAt: string | null
  definitionsVersion: string | null
  generatedAt: string | null
}

function withArrays(value: AnalyticsBlock, keys: readonly string[]): AnalyticsBlock {
  const out: AnalyticsBlock = { ...value }
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(out, key) || out[key] === undefined) out[key] = []
  }
  return out
}

const BLOCK_ARRAY_FIELDS: Record<AnalyticsKey, readonly string[]> = {
  activation: ['byCohort'],
  userActivity: ['daily', 'weekly'],
  retention: ['cohorts'],
  timeToFirstActivity: ['byCohort'],
  workspaceAdoption: ['weekly'],
  cohortAdoption: ['cohorts'],
  workspaceHealth: ['monthlyTrend'],
  subscriptionReconciliation: [],
}

export function normalizeAnalytics(input: {
  blocks: AnalyticsBlocks
  meta: AnalyticsMetaValue | null | undefined
  syncedAt: string | null
}): NormalizedAnalytics {
  const analytics = {} as AnalyticsDto
  const received: AnalyticsKey[] = []
  const unavailable: AnalyticsKey[] = []

  for (const key of ANALYTICS_KEYS) {
    const value = input.blocks[key]
    if (value === null) {
      analytics[key] = null
      unavailable.push(key)
      continue
    }
    if (!value) {
      analytics[key] = null
      continue
    }
    analytics[key] = withArrays(value, BLOCK_ARRAY_FIELDS[key])
    received.push(key)
  }

  // Present-but-null (upstream guard) and never-received are different states.
  const metaStored = input.meta !== undefined
  const metaRecord = isPlainObject(input.meta) ? input.meta : null
  const metaDto: AnalyticsMetaDto | null = metaRecord
    ? {
        ...metaRecord,
        definitionsVersion:
          typeof metaRecord.definitionsVersion === 'string' ? metaRecord.definitionsVersion : null,
        generatedAt: typeof metaRecord.generatedAt === 'string' ? metaRecord.generatedAt : null,
      }
    : null

  // Freshness/version fall back to the block values when analyticsMeta did not
  // arrive, so a snapshot without the envelope still reports its own version.
  let definitionsVersion = metaDto?.definitionsVersion ?? null
  let generatedAt = metaDto?.generatedAt ?? null
  for (const key of ANALYTICS_KEYS) {
    const block = analytics[key]
    if (!block) continue
    if (definitionsVersion === null && typeof block.definitionsVersion === 'string') {
      definitionsVersion = block.definitionsVersion
    }
    if (generatedAt === null && typeof block.generatedAt === 'string') generatedAt = block.generatedAt
  }

  const stored: string[] = [...received, ...unavailable]
  if (metaStored) stored.push('analyticsMeta')

  return {
    analytics,
    meta: metaDto,
    received,
    unavailable,
    stored,
    syncedAt: input.syncedAt,
    definitionsVersion,
    generatedAt,
  }
}
