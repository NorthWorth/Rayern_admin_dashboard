# Measurement status: what is measured, what is provisional, what is blocked

This file records the definition status of every metric that was reported as
"not measured" in the founder dashboard, so a number can never quietly move
from *proposal* to *KPI* without sign-off. It is a status record, not a
specification of new metrics.

Legend

| Status | Meaning |
| --- | --- |
| **Implemented** | Calculation exists, runs on persisted records, and is displayed. |
| **Implemented — awaiting observation** | Calculation exists but needs history/data before it reports a value. |
| **Provisional** | A definition exists and is displayed, but is **not** an approved business KPI. |
| **Blocked upstream** | Cannot be computed from data Rayern stores today. |
| **Blocked by configuration** | Code exists; a deployment setting or scheduler is missing. |

---

## 1. Acquisition sources (`funnel.topSources`)

**Status: Implemented.**

- Capture: first-party beacons (`POST /api/v1/visitors/visit`,
  `POST /api/v1/auth/signup-intent`) plus the registration payload's
  `attribution` object. Captured fields: `visitorId`, UTM
  `source`/`medium`/`campaign`, referrer **host only**, landing path, surface.
  No IP, user-agent, cookie or full URL is stored.
- First-touch: the attribution is persisted in `localStorage` on entry and sent
  once with registration; later visits never overwrite the original value.
- Normalization (`server/src/utils/acquisitionSource.js`): a recognised UTM
  source wins, then a recognised referrer domain (`x.com`, `t.co`,
  `twitter.com` → X; `wa.me`, `web.whatsapp.com` → WhatsApp; `l.facebook.com` →
  Facebook; `instagram.com`; `linkedin.com`; search engines → Google / other
  search), then our own domain → Direct, then any other external host →
  Other referral.
- **A visitor with neither a UTM tag nor a referrer is reported as
  "Unknown (no referrer recorded)", not as Direct.** Direct is only claimed
  when the referrer is our own site.
- Counting: distinct visitors in the 30-day window, **each counted once, under
  their earliest visit**. A later campaign visit cannot re-attribute a visitor.
- Campaign attribution (`utm.campaign`) is retained separately from the
  normalized source.

## 2. Onboarding completion

**Status: Implemented.**

- `onboarding.completedAt` is written by Rayern's onboarding controller only
  when **every** checklist step re-verifies server-side: email verified, first
  client, first project, first task. It is a completed/not-completed fact, not
  an inference from unrelated activity.
- The metrics payload now carries an `onboarding` block derived server-side:
  `totalAccounts`, `completedAccounts`, `incompleteAccounts`, `completed30d`,
  `completionRatePct`.
- The funnel's "Onboarding completed" stage renders the count and share. A
  partially completed onboarding is never counted, and no per-account detail is
  exposed (aggregate only).

## 3. Funnel-level retention ("Retained" stage)

**Status: Blocked — definition not agreed. Intentionally unmeasured.**

Weekly cohort retention (Retention page) is a *different* measurement: it
asks "of the cohort registered in week N, how many were active in week N+1?".
It is not a funnel retained-stage count and is not copied into the funnel.

A funnel-level retained count needs an agreed definition covering:

1. **Meaningful activity** — the approved core-action set (currently
   `client.created`, `project.created|completed`, `task.created|completed`,
   `lead.created`, `meeting.created`, `document.uploaded`,
   `deliverable.created`, and the `user.first_*` events). Logins, page views
   and background requests are excluded.
2. **Horizon** — e.g. "still active in day 30–37 after registration".
3. **Eligible cohort** — registrations whose horizon has fully elapsed.
4. **Observation window** — the UTC window the activity is counted in.
5. **Insufficient observation time** — immature cohorts must report *null*, not
   a partial rate.

Until product sign-off fixes all five, the stage stays explicitly unavailable.

## 4. Activation and retention definitions

**Status: Provisional — requires product sign-off.**

| Definition | Where | State |
| --- | --- | --- |
| Activation = first core action (client/project/task/lead/meeting/document/deliverable creation, or a `user.first_*` event) within **14 days** of registration | `services/analyticsService.js` (`ANALYTICS_WINDOWS.activationDays`) | Implemented, displayed, **provisional** |
| Activation (funnel variant) = `onboarding.completedAt` set | `funnel.activated30d` | Implemented, displayed, **provisional** |
| Retention = weekly Monday-start registration cohort with ≥1 activity event in the following week | `engagement.cohorts` | Implemented; immature cohorts report `null` |
| Day-N retention (D1/D7/D30) | `analytics.retention` | Implemented; declared by window |
| Funnel retained stage | — | Not defined (see §3) |

The dashboard labels the activation/retention stages "provisional" and does not
present them as approved KPIs. Historical calculations were not changed.

## 5. Engagement (DAU / WAU / MAU / cohorts)

**Status: Implemented — awaiting observation.**

- Meaningful activity is the approved core-action set only (see §3.1);
  `user.registered`, `user.login`, `user.signup_intent`,
  `user.onboarding_completed` and subscription events are **not** activity.
- Events persist in `activityevents` (180-day TTL); DAU/WAU/MAU are distinct
  owner counts over 1 / 7 / 30 UTC days.
- With **no** activity events at all the block reports `available: false`,
  `reason: no_activity_data_yet` and nulls — never zero.
- If the dashboard shows DAU/WAU/MAU as unavailable, the cause is an empty
  event stream (no product action recorded yet), not a missing binding: the
  synchronization and rendering path is verified.

## 6. Module adoption

**Status: Implemented (seven modules), one module blocked.**

| Module | Source | Usage definition |
| --- | --- | --- |
| Clients | `clients.owner` | ≥1 client record |
| Leads | `leads.owner` | ≥1 lead record |
| Projects | `projects.owner` | ≥1 project record |
| Tasks | `tasks.owner` | ≥1 task record |
| Deliverables & reviews | `deliverables.owner` | ≥1 deliverable record |
| Meetings | `meetings.owner` | ≥1 meeting record |
| Notifications | `notifications.user` | ≥1 delivered notification |
| Follow-ups | — | **Blocked**: Rayern stores no follow-up record (the action centre derives its list from tasks/deliverables/meetings), so it is reported separately as not measurable |

- Denominator: all workspaces (Rayern creates one workspace per signup).
- Each owner is counted **once per module**, however many records it has.
- Viewing a module never counts: only persisted records do.
- Owner-derived attribution, so the figures are exact for single-workspace
  owners (the normal case).

## 7. Endpoint health

**Status: Blocked by configuration / observation. No threshold was lowered.**

`endpointHealth` is computed from the in-process telemetry ring buffer and
reports `available: false` with an explicit reason:

- `telemetry_inactive` — the telemetry pipeline is not active in this
  deployment (OTEL disabled / not configured);
- `insufficient_samples` — fewer than `RAYERN_TELEMETRY_MIN_SAMPLES` requests
  were observed inside `RAYERN_TELEMETRY_WINDOW_MINUTES`.

To make it measurable: set `OTEL_ENABLED=true` (and the OTEL exporter
configuration) on the Rayern API, keep the service running long enough to
collect the minimum sample count, and let one snapshot sync. Neither the
threshold nor the window should be reduced to force a value.

## 8. Synthetic monitoring

**Status: Blocked by configuration. The probe script exists.**

- `server/scripts/synthetic-monitor.mjs` exists and probes the deployed API;
  results persist to MongoDB (`syntheticchecks`) and are served to the
  dashboard through Rayern's internal synthetic endpoint.
- Required to run it: `RAYERN_API_BASE_URL`, `MONGODB_URI`, and a schedule.
- No scheduler currently runs it: the Render scheduler is retired and the
  GitHub Actions workflow only triggers the dashboard snapshot.
- The dashboard therefore reports "no synthetic checks recorded" — which is an
  honest statement about missing execution, not a healthy system.

## 9. Snapshot scheduling (architecture)

Scheduled triggering is owned by **GitHub Actions**:

```
GitHub Actions (cron)
  → Rayern GET /internal/dashboard-wakeup?wait=true
  → Rayern generates the snapshot
  → Dashboard POST /internal/dashboard/rayern-snapshot (ingestion)
```

- The legacy Render scheduler is retired; its stored 503 is history and is not
  displayed as a current failure.
- The legacy pull transport is retired; pull rows are preserved as history and
  are excluded from current push health (health is scoped to
  `currentTransport`).
- GitHub Actions' **execution status is not integrated** with the dashboard, so
  it is reported once as "not connected / not measured". A workflow that exists
  is not treated as healthy execution, and a successful wake-up response is not
  treated as proof that the dashboard has fresh data — snapshot freshness is
  the authoritative signal.

## 10. Diagnostic retention and clearing

Two independent stores, cleared separately (both audited):

| Store | Content | Clear |
| --- | --- | --- |
| `errors` | Operational errors (severity, service, endpoint, status, trace) | `DELETE /errors/:id`, `DELETE /errors?before=<ISO>` |
| `rayern_sync_diagnostics` | Failed **outbound** Rayern requests captured on the dashboard backend | `DELETE /rayern/sync-diagnostics/:id`, `DELETE /rayern/sync-diagnostics?before=<ISO>` |

Bulk clearing requires an explicit second confirmation in the UI and a
`before` cutoff in the API; neither endpoint can touch snapshot data, analytics,
accounts, subscriptions, service health or audit rows.
