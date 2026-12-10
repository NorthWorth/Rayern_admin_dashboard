# Measurement status: definitions, sources and approval state

This file records the definition, authoritative source, denominator, observation
window and availability condition of every founder-dashboard metric, and the
exact reason a metric is unavailable when it is. It separates **technical**
limitations (the data does not exist or the window has not elapsed) from
**product decisions** (a definition nobody has approved yet).

No definition in this file is marked approved unless it was explicitly approved.
Anything marked *Provisional* is displayed for context and must not be treated
as an agreed business KPI.

Legend

| Status | Meaning |
| --- | --- |
| **Implemented** | Calculation exists, runs on persisted records, and is displayed. |
| **Implemented — awaiting observation** | Calculation exists but needs history/data before it reports a value. |
| **Provisional** | A definition exists and is displayed, but is **not** an approved business KPI. |
| **Blocked (technical)** | Cannot be computed from data Rayern stores today. |
| **Blocked by configuration** | Code exists; a deployment setting or an external schedule is missing. |

Snapshot scheduling ownership: **GitHub Actions only.** The dashboard runs no
scheduler, holds no schedule and never triggers Rayern (see §13). The
`RAYERN_DASHBOARD_WAKE_SCHEDULER` recovery loop and the independent
`scheduler/` service were removed.

---

## 1. Acquisition sources (`funnel.topSources`)

**Status: Implemented.**

- **Definition.** Distinct visitors in the 30-day window, each counted once,
  under the normalized first-touch source of their earliest visit.
- **Authoritative source.** First-party beacons (`POST /api/v1/visitors/visit`,
  `POST /api/v1/auth/signup-intent`) plus the registration payload's
  `attribution` object. Captured: `visitorId`, UTM `source`/`medium`/`campaign`,
  referrer **host only**, landing path, surface. No IP, user agent, cookie or
  full URL is stored.
- **Calculation / denominator.** One row per distinct visitor; buckets from
  `server/src/utils/acquisitionSource.js` (recognised UTM source → recognised
  referrer domain → own site = Direct → any other host = Other referral → no
  evidence at all = Unknown). `topSources` is the top ten buckets by visitors.
- **Dashboard display.** The Acquisition page labels and orders these buckets
  (`client/src/lib/acquisitionSources.ts`) and divides by `visits30d` — not by
  registrations. `topSources` counts **visitors**, so it is never labelled as a
  sign-up count. A bucket with no attribution evidence stays "Unknown" and is
  never renamed Direct. UTM campaign values are a separate dimension and are
  not merged into these buckets.
- **Observation window.** 30 UTC days.
- **Availability.** Always available; per-bucket counts are 0 when a bucket has
  no visitors. A visitor with neither UTM nor referrer is **Unknown**, never
  Direct.
- **Dependencies.** The landing page must keep sending beacons; no further work.

## 2. Onboarding completion (`onboarding` block)

**Status: Implemented.**

- **Definition.** Accounts whose activation checklist is fully complete.
- **Authoritative source.** `User.onboarding.completedAt`, written by
  `onboardingController.deriveOnboardingState` only when **every** step
  re-verifies server-side (email verified, first client, first project, first
  task).
- **Calculation / denominator.** `completionRatePct = completedAccounts /
  totalAccounts` (all accounts). `completed30d` counts completion inside the
  window. Partially complete accounts are never counted.
- **Observation window.** Point-in-time total; 30 UTC days for `completed30d`.
- **Availability.** Null rate only when there are no accounts.
- **Dependencies.** None.

## 3. Activation (`analytics.activation`)

**Status: Implemented and verified — Provisional (awaiting product approval).**

- **Recommended definition (not approved).** An account is *activated* when its
  **first meaningful product action** happens within **14 days** of
  registration. Meaningful = creating a client, project, task, lead, meeting,
  document or deliverable, or a recorded `user.first_*` event. Registration,
  login, onboarding completion and subscription events do **not** activate.
- **Authoritative source.** Entity `createdAt` timestamps (complete history) and
  the `activityevents` stream (forward-only, 180-day TTL).
- **Calculation / denominator.** `activatedUsers / eligibleRegistrations`.
  Eligible = account created at least 14 days before generation. Immature
  registrations are excluded from the denominator and reported separately as
  `immatureRegistrations`; accounts with no qualifying action are reported as
  `noQualifyingAction`. Repeated activity cannot double count because only the
  first action timestamp is used.
- **Observation window.** 14 days from registration.
- **Availability.** `activationRatePct` is null only when there are no eligible
  registrations — never when the rate happens to be 0.
- **Verification (this change).** The implementation is faithful to the
  definition above: eligibility, the first-action rule, the exclusion of logins
  and the immature/denominator split were exercised against the real endpoint
  (`server/scripts/measurement-smoke.mjs`, 25 checks). No definition change was
  made to force a non-null rate.
- **Dependencies.** Product approval. Nothing else is missing technically.

## 4. Funnel-level retention ("Retained" stage)

**Status: Blocked — definition not agreed. Intentionally unmeasured. Awaiting
product approval.**

The funnel's retained stage is not the same measurement as day-N retention or
weekly cohort retention, and is not copied from either.

**Proposed definition for approval**

| Element | Proposal | Why |
| --- | --- | --- |
| Meaningful activity | The activation core-action set: creating a client, project, task, lead, meeting, document or deliverable (entity `createdAt`), plus `meeting.completed` and `deliverable.submitted` | These are the only actions that represent work inside a workspace. Logins and page views are excluded because they measure presence, not use. |
| Unit | **User**, attributed to the single workspace the signup created | Rayern creates exactly one workspace per signup, so user-level and workspace-level retention coincide for the normal case. Multi-workspace owners are flagged elsewhere as owner-derived. |
| Cohort entry | `User.createdAt` (registration day, UTC) | The only persisted, immutable cohort key. |
| Retention interval | **Day 30**: at least one meaningful action on day 30 (±0 days) after registration | Day 30 matches how the dashboard already reads D1/D7/D30; a single day is unambiguous and reproducible. |
| Observation window | 30 days after registration, fully elapsed | Prevents partial-cohort inflation. |
| Immature cohorts | Report `null` with reason `observation_window_incomplete` | A partial window cannot produce a rate; showing 0% would be false. |
| Insufficient history | Report `null` with reason `no_cohort_members` / `no_meaningful_activity_recorded_yet` | Distinguishes "nobody registered" from "everyone churned". |

**Implications the product owner must accept**

1. A user active on day 29 and day 31 but not day 30 counts as *not retained*.
   If "still using the product around day 30" is the intent, a window
   (day 30–37) is the better definition and must be approved instead.
2. The 180-day event TTL and the forward-only start of the event stream mean
   only entity-creation activity is available historically.
3. Adding `meeting.completed` and `deliverable.submitted` to the core set
   (§8) slightly widens who can qualify; the rate is not comparable across the
   change boundary and should be reported from the change forward.

Until that decision, the funnel retained stage stays explicitly unavailable.

## 5. Weekly cohort retention (`engagement.cohorts`)

**Status: Implemented and verified — Provisional (definition not approved).**

- **Definition.** Users registered in a Monday-start UTC week who record **any
  activity event** during the following UTC week.
- **Authoritative source.** `User.createdAt` for the cohort, `activityevents`
  for the activity.
- **Calculation / denominator.** `retainedNextWeek / usersRegistered` per
  cohort; the 8 most recent cohorts are returned.
- **Observation window.** One full following week.
- **Availability.** `retainedNextWeek` and `retentionPct` are `null` until the
  following week has fully elapsed (immature cohorts are never 0%).
- **Verified properties.** Cohort assignment uses UTC Monday boundaries,
  activity weeks are deduplicated per owner (a Set of weeks, so duplicate events
  in one week cannot double count), and event timestamps are UTC
  (`$dateTrunc` on `occurredAt`).
- **Known inconsistency (documented, not changed).** This block counts *any*
  event for activity (including `user.logged_in`), while day-N retention and
  activation count only core work actions. That is why an account that only
  logs in can appear in `engagement.cohorts` but never in `analytics.retention`.
  Aligning them is a definition decision, so it is listed here rather than
  changed silently.
- **Dependencies.** Product approval of the activity set.

## 6. Day-N retention (`analytics.retention`)

**Status: Implemented — Provisional (definition not approved).**

- **Definition.** A user is retained at D*n* when they record at least one core
  work action **exactly** *n* calendar days after their registration day
  (D1, D7, D30).
- **Authoritative source.** Entity `createdAt` (all history) unioned with the
  core event types in `activityevents`.
- **Calculation / denominator.** `retainedUsers / cohortMembersConsidered`, per
  Dn and per Monday-start registration cohort (last 90 days).
- **Observation window.** *n* days after each cohort's week ends.
- **Availability.** A Dn entry is `null` until every member's Dn day has
  elapsed. The summary now also reports `matureCohorts` / `immatureCohorts` and
  a `reason` (`observation_window_incomplete` vs `no_cohort_members`) so "no
  mature cohort yet" can never be mistaken for "0% retained".
- **Duplicates.** Activity days are a per-owner `Set` of UTC dates, so several
  events on the same day count once (asserted in the measurement test).
- **Dependencies.** Product approval of the exact-day definition (§4 explains
  the alternative).

## 7. Engagement: DAU / WAU / MAU (`engagement`)

**Status: Implemented and verified — one authoritative definition (approved).**

There is exactly **one** DAU/WAU/MAU definition in Rayern and the dashboard:
qualified weighted engagement (§15). `engagement.dau`, `engagement.wau` and
`engagement.mau` are those qualified values; the dashboard's `normalizeEngagement`
derives its headline from `qualifiedEngagement` only and never from legacy
any-event counts.

- **Definition.** A registered owner qualifies a UTC day when their weighted
  score reaches the daily threshold (§15.2–15.3). DAU = qualified users today;
  WAU = users qualifying on ≥3 days in the current Monday–Sunday UTC week;
  MAU = users qualifying on ≥15 days in the current UTC month.
- **Authoritative source.** `activityevents` folded into the persisted
  `engagementdaily` rows (one per owner/day, with counts and score).
- **Calculation / denominator.** Qualification rates divide by **registered
  users**, not by users seen in the period.
- **Observation window.** Today (UTC), current Monday–Sunday week, current UTC
  month; previous-period comparisons are returned alongside.
- **Availability.** When the qualified block is missing or failed, the headline
  is `null` with an explicit reason (`qualified_engagement_not_reported` /
  `qualified_engagement_failed`) and is never inferred from raw activity.
- **Diagnostics only.** `engagement.activityCounts` keeps the old any-event
  counts (`usersWithAnyEventToday/7d/30d`), including logins. They are labels
  for operators and are **not** displayed as an active-user metric; a
  login-only account is counted there but never qualifies a day and is never
  activated or retained by day-N retention.
- **Dependencies.** Real users must use the product; there is no way to
  backfill, and no fabricated activity is ever inserted.

## 8. Activity instrumentation (event stream)

**Status: Implemented. Two genuine product actions added.**

Existing sources: registration, login, signup intent, onboarding completion,
client/project/task/lead/meeting creation, task/project completion, document
upload, deliverable creation, subscription activation and the `user.first_*`
events.

**Added in this change (previously uninstrumented genuine actions):**

| Event | Emitted from | Why |
| --- | --- | --- |
| `meeting.completed` | `PATCH /api/v1/meetings/:id` when the status transitions into `Completed` | The meeting lifecycle was invisible after creation, so owners who only work existing meetings looked inactive. |
| `deliverable.submitted` | `PUT /api/v1/deliverables/:id` when the status becomes `Ready for Review` | Review is a core workflow; only creation was recorded, so submitting work never counted as activity. |

Both are emitted after the write succeeds, through the existing
fire-and-forget helper (never blocking or failing the request), store no
content, and are included in the activation/retention core set.

**Not instrumented (deliberately):** client-side review approvals (the actor is
an external client, not a signed-in owner) and dashboard-side admin actions
(they are not Rayern product usage). Page views are never recorded.

**Verification.** `server/scripts/measurement-smoke.mjs` asserts both new types
persist and that an unknown type is rejected instead of stored.

## 9. Module adoption (`moduleAdoption`)

**Status: Implemented for eight modules, including Follow-ups (persisted).**

| Module | Authoritative source | Usage = | Available |
| --- | --- | --- | --- |
| Clients | `clients.owner` | ≥1 stored client record | Yes |
| Leads | `leads.owner` | ≥1 stored lead record | Yes |
| Projects | `projects.owner` | ≥1 stored project record | Yes |
| Tasks | `tasks.owner` | ≥1 stored task record | Yes |
| Deliverables & reviews | `deliverables.owner` | ≥1 stored deliverable record | Yes |
| Meetings | `meetings.owner` | ≥1 stored meeting record | Yes |
| Notifications | `notifications.user` | ≥1 delivered notification | Yes |
| Follow-ups | `followups.owner` | ≥1 stored follow-up record | Yes |

- **Calculation / denominator.** `workspacesUsing / eligibleWorkspaces` where
  `eligibleWorkspaces = Workspace.countDocuments({})` — the **same** denominator
  for every module. Each owner is counted **once per module** through
  `distinct("owner")`, however many records it has (verified: three client rows
  across two owners report 2).
- **Genuine usage, never page views.** Only persisted records count; opening a
  module records nothing.
- **Availability.** Each row carries `available` and a source-specific
  `reason`. A module whose collection exists but has no rows reports 0 — that
  is a measured zero. A module with no source at all reports `available: false`
  with a reason; it is never turned into 0.
- **Attribution.** Owner-derived. Rayern creates one workspace per signup, so
  this is exact for single-workspace owners (the normal case). Multi-workspace
  owners are reported separately as ambiguous in the workspace-adoption block.
- **Dependencies.** None for any module.

## 10. Follow-up adoption — implemented

**Status: Implemented. Persisted `FollowUp` records in Rayern; aggregate only.**

Originally Rayern had no follow-up model, field, route or event; the Action
Centre was derived at read time and persisted nothing, so counting tasks or
meetings as follow-ups would have fabricated adoption. The investigation is
recorded in [`follow-up-gap-analysis.md`](./follow-up-gap-analysis.md). The
feature is now built as follows.

**Implemented** as a small, dedicated `followups` collection with a full write
path, so adoption is genuine usage rather than a page view or a derived row:

1. **Model** `server/src/models/followUp.js`: `{ owner (required), workspace
   (nullable), title (required), note, dueAt, reminderAt, status (Open/Done/
   Cancelled), completedAt, cancelledAt, rescheduledAt, priority, client, lead,
   project, task, deliverable, meeting }`. Every relationship is optional, so a
   follow-up is fully standalone.
2. **Endpoints** under `/api/v1/follow-ups`: list, read, create, update,
   complete, reopen, cancel, reschedule, delete. Reads and writes resolve the
   active workspace (workspace membership via `WorkspaceMember`/`Workspace.owner`)
   and also verify each attached record's owner and parent chain (a task's
   project, a project's client). Cross-account and cross-workspace access
   returns 404 rather than leaking existence.
3. **UI** at `/follow-ups`: standalone creation plus five optional relationship
   selects (client, lead, project, task, deliverable); linked records are shown
   as context chips, and deleted/unavailable links are displayed as such instead
   of silently disappearing.
4. **Events** `followup.created`, `followup.completed`, `followup.rescheduled`
   and `followup.cancelled` are emitted after successful writes, so engagement
   and retention see the action.
5. **Adoption** is `FollowUp.distinct("owner")` over the shared eligible-
   workspace denominator — identical semantics to §9, and the dashboard reports
   it as available with source `followups.owner`.

**Residual limitation (documented, not hidden):** related models
(Client/Lead/Project/Task/Deliverable/Meeting) store `owner` but no workspace.
Workspace isolation for a *relationship* is therefore proven through owner
identity plus the parent chain (project→client, task/deliverable→project), not
through a workspace field on those records. A follow-up itself is strictly
workspace-scoped. Workspace membership is provable from `WorkspaceMember` and
`Workspace.owner`; a legacy workspace with neither is treated as inaccessible
for scoped access rather than guessed.

The full investigation (existing models, what is persisted vs derived, whether
an existing model can be extended, and the smallest safe implementation plan)
is in [`follow-up-gap-analysis.md`](./follow-up-gap-analysis.md).

## 11. Endpoint health (`endpointHealth`)

**Status: Blocked by configuration / observation. No threshold was lowered.**

- **Source.** The in-process telemetry ring buffer (`telemetry/state.js`).
- **Availability.** `available: false` with `telemetry_inactive` when the
  telemetry pipeline is off, or `insufficient_samples` below
  `RAYERN_TELEMETRY_MIN_SAMPLES` inside the observation window.
- **To make it measurable.** Set `OTEL_ENABLED=true` on the Rayern API, let it
  observe the minimum sample count, then sync a snapshot. The threshold and
  window must not be reduced to force a value.

## 12. Synthetic monitoring

**Status: Blocked by configuration. The probe script exists upstream, no
schedule runs it.**

- The probe lives in the **Rayern repository**, not this dashboard:
  `server/scripts/synthetic-monitor.mjs`. It probes the deployed API and
  persists results (`syntheticchecks`). This repository contains no probe
  runner, no schedule and no direct writer for that collection.
- The dashboard displays only the `syntheticMonitoring` block that arrives in
  a snapshot, so a check is visible here only after the next successful push.
- Required: `RAYERN_API_BASE_URL`, `MONGODB_URI` and a schedule.
- **No schedule exists.** The retired Render scheduler is gone, and the GitHub
  Actions workflow only triggers the dashboard snapshot. The probe is therefore
  not continuous monitoring, and no historical uptime percentage is claimed.
- This is a separate concern from snapshot scheduling (§13) and does not
  reintroduce a second snapshot scheduler.

## 13. Snapshot scheduling (architecture)

**Status: Implemented. One authoritative scheduler.**

```
GitHub Actions (NorthWorth/Rayern-backend, every 2h)
  → Rayern POST /internal/dashboard-wakeup
  → Rayern generates the aggregate snapshot
  → Dashboard POST /internal/dashboard/rayern-snapshot   (ingestion, unchanged)
  → Dashboard PostgreSQL, then local reads only
```

- The independent `scheduler/` service, its `/system/scheduler` proxy, its
  environment variables (`SCHEDULER_*`, `RAYERN_WAKEUP_ENDPOINT`,
  `RAYERN_WAKEUP_INTERVAL_MS`, `RAYERN_TRIGGER_TIMEOUT_MS`,
  `RAYERN_DASHBOARD_WAKE_SCHEDULER`) and the in-process wake loop were
  **removed**. The dashboard cannot trigger Rayern.
- Snapshot ingestion, validation, idempotency, out-of-order protection,
  per-source receipts and the wake-up endpoint contract are unchanged and still
  covered by tests.
- The dashboard reports `scheduling.triggerOwner: "github-actions"` with
  `connected: false`, `verified: false`. Workflow status is **not** integrated,
  so it is reported as unmeasured — never healthy or failing.
- The GitHub Actions workflow in `NorthWorth/Rayern-backend` was **not**
  modified, deleted or replaced by this change.
- Snapshot freshness (`/rayern/snapshot-status`, per-source receipts) remains
  the authoritative signal that the schedule is actually delivering data.

## 14. Diagnostic retention and clearing

Two independent stores, cleared separately (both audited):

| Store | Content | Clear |
| --- | --- | --- |
| `errors` | Operational errors (severity, service, endpoint, status, trace) | `DELETE /errors/:id`, `DELETE /errors?before=<ISO>` |
| `rayern_sync_diagnostics` | Failed **outbound** Rayern requests captured on the dashboard backend | `DELETE /rayern/sync-diagnostics/:id`, `DELETE /rayern/sync-diagnostics?before=<ISO>` |

Bulk clearing requires an explicit second confirmation in the UI and a
`before` cutoff in the API; neither endpoint can touch snapshot data, analytics,
accounts, subscriptions, service health or audit rows.

---

## 15. Qualified engagement (weighted score → qualification)

**Status: Implemented and verified — approved, single authoritative definition.**

The weights, caps, daily threshold (10), WAU/MAU day rules and monthly bands
below are the approved definition. This block is the source of the headline
`engagement.dau/wau/mau` (§7); raw any-event counts survive only as labelled
diagnostics.

### 15.1 Pipeline

1. `activityevents` are aggregated per (owner, UTC day, event type, entity).
2. **De-duplication.** Repeated events for the same entity on the same day
   count once. Anonymous repetitions (no entity id, e.g. logins) collapse to a
   single occurrence.
3. **Per-type daily caps** bound repetition (bulk-created tasks cannot manufacture consistency).
4. **Score** = Σ weight × capped count for the day.
5. **Qualification** = score ≥ daily threshold.
6. **Persistence.** One `engagementdaily` row per (owner, day) stores the raw
   counts, the de-duplicated counts, the capped counts, the score and the
   definition version. Re-weighting recomputes the score from those stored
   counts, so changing weights never loses history.

### 15.2 Provisional weights (points per event)

| Event | Weight | Daily cap | Rationale |
| --- | --- | --- | --- |
| `user.logged_in` | 0.1 | 1 | Passive; alone it must never qualify a day |
| `user.section_viewed` | 0.1 | 5 | Passive section view |
| `subscription.activated` | 2 | 1 | Commercial action |
| `task.created` | 2 | 10 | Supporting work |
| `meeting.created` | 2 | 5 | Planning |
| `document.uploaded` | 2 | 5 | Supporting work |
| `lead.created` | 3 | 10 | Pipeline work |
| `deliverable.created` | 3 | 5 | Deliverable work |
| `task.completed` | 3 | 10 | Real progress |
| `meeting.completed` | 3 | 5 | Customer-facing work |
| `deliverable.submitted` | 3 | 5 | Review workflow |
| `client.created` | 4 | 5 | Core product outcome |
| `project.created` | 4 | 5 | Core product outcome |
| `project.completed` | 4 | 3 | Delivered outcome |
| `followup.created` | 1 | 10 | Follow-up creation (provisional) |
| `followup.completed` | 3 | 10 | Follow-up completion (provisional) |
| `followup.rescheduled` | 0.5 | 10 | Follow-up reschedule (provisional) |
| `followup.cancelled` | 0 | 5 | Recorded, no engagement weight |
| `user.registered`, `user.signup_intent`, `user.onboarding_completed`, `user.first_*` | 0 | — | Activation/funnel events are not recurring engagement |

Default cap for an unlisted type: 5. **Daily threshold: 10 points** — a single
low-weight action never qualifies a day; a login cannot.

### 15.3 Qualification rules

- **DAU** — unique users whose score on the current UTC day ≥ 10.
- **WAU** — unique users qualifying on **at least 3 days** in the current
  **Monday–Sunday** UTC week.
- **MAU** — unique users qualifying on **at least 15 days** in the current
  UTC calendar month.
- Each user is counted **once per period**, regardless of event volume.

Monthly bands (over registered accounts, one band each): 0–14 below threshold,
15–19 qualified, 20–24 highly consistent, 25+ very consistent.

### 15.4 Reporting

`engagement.qualifiedEngagement` in the snapshot, shown on *Retention &
engagement*: registered users, qualified DAU/WAU/MAU, qualification rates
(share of registered users), monthly bands for the current and previous month,
and previous-period comparisons (previous day / week / month). Every period
carries `provisional` plus a reason: `calendar_period_in_progress` or
`instrumentation_coverage_starts_inside_period`.

### 15.5 Timezone

All boundaries are **UTC**. Rayern stores no per-user timezone, so a user's
"day" is their UTC day. This shifts the boundary for users far from UTC and is
a known limitation, not a hidden assumption.

### 15.6 Historical-data limitations

- History is forward-only: `activityevents` began at instrumentation start and
  expires after **180 days**, so a full recomputation can never reach further
  back. The first rollup backfills everything the stream still holds.
- Day scores are recomputed for the last two days on each snapshot; an event
  arriving later than that would not be re-scored.
- Counts are owner-only: anonymous beacons and webhook-driven events without an
  owner never qualify a day.
- Registered users is the denominator, so a brand-new account lowers rates
  until it qualifies — intended, and marked provisional while the period runs.

### 15.7 Approved decisions

1. The weight table above (login 0.1; passive view 0.1; subscription 2;
   task/meeting/document 2; lead/deliverable/task-complete/meeting-complete/
   deliverable-submit 3; client/project-create/project-complete 4).
2. Daily threshold **10 points**.
3. WAU ≥3 qualifying days, MAU ≥15 qualifying days, and the 15/20/25 monthly
   band boundaries (0–14, 15–19, 20–24, 25+).
4. Logins count 0.1 and can never qualify a day on their own; caps are per
   event type per user per day.
5. The denominator is **all registered users**, not only accounts active in
   the period.

The three `followup.*` weights (1 / 3 / 0.5 / 0) were added with the Follow-up
feature and are **not** part of that approved set; they remain provisional and
are called out as such in §15.2. They do not affect any previously approved
event weight.

### 15.8 Verification

`server/scripts/engagement-smoke.mjs` (**14 checks**) runs the real app against
an in-memory database and asserts: login-only days never qualify; a single
core action does; repeated same-entity events count once; the per-type cap
bounds repetition; WAU/MAU day-count rules; band placement is exhaustive and
disjoint; daily scores persist with their counts; re-weighting re-scores stored
history; and the headline `engagement.dau/wau/mau` **equal** the qualified
values while raw any-event counts appear only under `activityCounts`.

The dashboard side is covered by `server/src/__tests__/qualifiedEngagement.test.ts`
(qualified-only headline, explicit unavailable reason, diagnostics preserved)
and `client/src/__tests__/retentionEngagement.test.tsx` (headline shows the
qualified value, never the legacy any-event value, and cohorts render even when
qualified engagement is unavailable).

## Summary

| Metric | State | Remaining dependency |
| --- | --- | --- |
| Acquisition sources | Implemented | — |
| Onboarding completion | Implemented | — |
| Activation | Implemented, verified | **Product approval** |
| Funnel retained stage | Blocked | **Product decision** (§4) |
| Weekly cohort retention | Implemented, verified | **Product approval** of the activity set |
| Day-N retention | Implemented, verified | **Product approval** of the exact-day window |
| DAU / WAU / MAU | Implemented, verified — **one definition** (§7, §15) | None; weights/threshold approved |
| Qualified engagement detail (weights, bands, diagnostics) | Implemented, verified | None (approved) |
| Activity instrumentation | Implemented (+2 event types) | Observation time |
| Module adoption (8, incl. Follow-ups) | Implemented, verified | — |
| Follow-up adoption | Implemented | Aggregate only; no customer content |
| Endpoint health | Blocked by configuration | `OTEL_ENABLED=true` + samples |
| Synthetic monitoring | Blocked by configuration | An external probe schedule |
| Snapshot scheduling | Implemented (GitHub Actions only) | Workflow status intentionally not integrated |
