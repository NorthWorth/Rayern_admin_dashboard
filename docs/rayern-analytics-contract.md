# Rayern extended analytics — Dashboard contract

Definitions version `2026-11-20.v1`. Rayern is the source of truth: the Dashboard
validates, stores, serves and renders these figures, and **never recalculates,
extrapolates or back-fills them**.

## 1. Blocks and validation

`server/src/analytics.ts` defines one explicit Zod schema per block:

| Block | Notes |
| --- | --- |
| `activation` | 14-day activation window; immature cohorts reported separately. |
| `userActivity` | New vs returning active users, daily + weekly series. |
| `retention` | D1/D7/D30 summary and Monday-start UTC cohorts. |
| `timeToFirstActivity` | Median/average/p90 + cohorts with `observationCompleteAt`. |
| `workspaceAdoption` | Owner-derived attribution, `ambiguousOwnerWorkspaces`. |
| `cohortAdoption` | Weekly cohorts, 14-day milestone, rate only when observed. |
| `workspaceHealth` | Exhaustive duration buckets (see §4). |
| `subscriptionReconciliation` | Per-currency payment totals; `lastReconciliationAt` may be `null`. |
| `analyticsMeta` | Definitions version, windows, coverage, attribution notes. |

Rules applied:

- Analytics are validated **separately from the instrumentation blocks**, so a
  malformed analytics block can never fail the core snapshot sections. Core
  `SyncPayload` validation is unchanged (it strips unknown top-level keys; the
  analytics envelope is parsed before it).
- Nested objects use `loose()` (`.catchall(z.unknown())`): required contract
  fields stay typed and required, while future nested fields survive instead of
  being silently dropped. `strict()` is not used, and there is no `z.any()`.
- Later additions are optional for version tolerance:
  `timeToFirstActivity.byCohort[].observationCompleteAt` and
  `timeToFirstActivity.window.observationDays`.
- Explicit `null` is preserved. Nothing coerces `null`/absent into `0` or `{}`.

## 2. Three states (never collapsed into zero)

| State | Stored as | Served as | Rendered as |
| --- | --- | --- | --- |
| Measured zero | `0` | value `0` | `0` / `0.0%` |
| Unavailable (Rayern sent `null`) | block stored as `null` | listed in `analyticsUnavailable` | explicit unavailable panel with Rayern's `reason` |
| Insufficient observation (immature cohort) | field `null`, `observationComplete: false` | value `null` | em dash + "immature / not 0%" note |
| Never received (older snapshot) | key absent from storage | listed in neither list; not in `analyticsReceived` | "Not measured — not present in the last synchronized payload" |

Omitted block vs explicitly unavailable block:

- **Omitted** — the snapshot did not contain the key. The previously stored value
  is kept (last known good). A first-ever omission leaves nothing stored, so the
  API reports it as never received.
- **Explicitly unavailable** — the key was present with `null` (an upstream
  aggregation guard fired). The stored value becomes `null`, which is a genuine
  measurement outcome and is surfaced as unavailable, not as a stale figure.

## 3. Persistence

Blocks live in the existing `rayern_sync_state` section store under the
`analytics:` key prefix — inside the same `withTransaction` as the rest of the
snapshot. No new tables. This keeps:

- atomic success/failure (a failed transaction rolls analytics back with
  everything else);
- idempotency by `snapshotId` (a duplicate is a no-op);
- out-of-order protection (`generatedAt` older than the stored snapshot is
  ignored, so newer analytics are never overwritten by an older payload);
- freshness: `analyticsSyncedAt` is written only on a successful ingestion, from
  the same transaction that stored the blocks.

Path: push (`rayernIngestion.ingestRayernSnapshot`) and pull
(`rayernSync.syncFromRayern`) both extract and store the blocks; the pull path
reports them in `describeSyncShape`.

## 4. Workspace health buckets

`byDuration` is an exhaustive partition of `activeWorkspaces + inactiveWorkspaces`
and must keep these exact keys:

```
active_0_7d, active_8_30d, inactive_31_60d, inactive_61_90d, inactive_over_90d
```

`newWorkspacesNoActivity` (no activity yet) and `unknownNoActivityHistory`
(activity history predates the index) are reported **outside** the buckets and
are never counted as inactive. Inactive means no owner (or member) meaningful
activity for at least 30 days.

## 5. API

`GET /rayern/blocks` (admin-authenticated, `requireAdmin`) is extended, not
replaced, with:

- `analytics` — the eight blocks (`null` per block when unavailable/never received)
- `analyticsMeta`
- `analyticsReceived` / `analyticsUnavailable`
- `analyticsSyncedAt`, `analyticsGeneratedAt`, `definitionsVersion`

Existing `blocks`, `syncedAt` and `received` are unchanged. The browser only
talks to the Dashboard backend; it never calls Rayern.

## 6. Frontend placement

| Page | Blocks |
| --- | --- |
| Overview | activation rate KPI, D1/D7/D30, workspace health, reconciliation rows |
| Funnels | authoritative activation card + cohort table |
| Acquisition | new vs returning active users (+ weekly chart) |
| Retention | D1/D7/D30 day-N card + cohort table; time to first activity card |
| Adoption | workspace adoption, cohort adoption table, workspace health + bucket table |
| Revenue | subscription reconciliation, per-currency totals, separate timestamps |

Day-N retention is always presented as distinct from the existing Monday-start
weekly retention; the two are not merged.

## 7. Known upstream limitations preserved

- `subscriptionReconciliation.lastReconciliationAt` is `null` because Rayern does
  not persist reconciliation-run history. It is rendered as "Not recorded" with
  the reason, never substituted from `lastPaymentVerifiedAt`.
- `lastPaymentVerifiedAt` and `lastFulfillmentAt` are separate signals and are
  labelled as such.
- Workspace adoption is owner-derived; `ambiguousOwnerWorkspaces` stays visible.
- Immature cohorts have no rate; the Dashboard does not derive one.

## 8. Defect found while verifying with a real snapshot

`service_health.latency_p50` / `latency_p95` were `NOT NULL DEFAULT 0`, but Rayern
legitimately emits `null` latency when telemetry has no samples. A real snapshot
was therefore rejected in its entirety (`null value in column "latency_p50" ...
violates not-null constraint`), losing every analytics block as well. Fixed the
same way `uptime_pct_30d` was already fixed: the columns are nullable
(`db.ts` migration + `CREATE TABLE`), the `/system` route passes `null` through,
and the System page renders an em dash. No value is fabricated.
