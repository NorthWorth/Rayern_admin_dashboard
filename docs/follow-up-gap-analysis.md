# Follow-up gap analysis

**Status: investigation complete; feature implemented (see §8).**

When this investigation began Rayern had no follow-up record of any kind. The
sections below record what existed then, what was persisted versus computed at
read time, and the smallest safe change. The feature has since been built; §8
records what shipped, where it diverges from the original plan, and the
residual workspace limitation.

Scope: `server/` and `client/` (Rayern) plus the Founder Dashboard's
`moduleAdoption` block.

---

## 1. What already exists, and where

| Record | Model / file | Relationships | Due date | Completion | Notes |
| --- | --- | --- | --- | --- | --- |
| Task | `server/src/models/task.js` | `owner` (required), `project` (**required**) | `dueDate` | `status` Todo / In Progress / Completed | `createTask` rejects a task without `project` (`taskController.js`). A project requires a client, so every task is transitively client-bound. |
| Project | `server/src/models/project.js` | `owner`, `client` (**required**) | `dueDate` | `status` | — |
| Client | `server/src/models/client.js` | `owner` | — | `status` | Has a free-text `notes` **field**, not a record. |
| Lead | `server/src/models/lead.js` | `owner` | — | `status` | Also only a free-text `notes` field. |
| Meeting | `server/src/models/meeting.js` | `owner`, `client` (**required**), `project` (optional) | `date` | `status` Scheduled / Completed / Cancelled | Nearest existing time-bound item, but client-bound. |
| Deliverable | `server/src/models/deliverable.js` | `owner`, `project` | `dueDate` | review `status` | Review workflow; project-bound. |
| Document | `server/src/models/document.js` | `owner` only | — | — | A file upload (Cloudinary metadata). Standalone, but it is a stored file, not a reminder. |
| Notification | `server/src/models/notification.js` | `user` | — | `readAt` | `type` enum task/project/client/deliverable/feedback, `title`, `message`, `href`. Created server-side by `notificationService.createNotification` from deliverable/task/review events. |
| Activity event | `server/src/models/activityEvent.js` | `owner` (nullable), `entityId` | — | — | Append-only telemetry, 180-day TTL. Not user-visible data. |

Routes/controllers: `/api/v1/tasks`, `/projects`, `/clients`, `/leads`,
`/meetings`, `/deliverables`, `/documents`, `/notifications`,
`/action-center`. Client pages mirror these; there is **no** notes page, no
reminder page and no follow-up page.

**Action Centre** (`server/src/controllers/actionCenterController.js`) is
entirely derived at read time. It scans tasks (overdue, due today),
deliverables (changes requested, awaiting review) and meetings (next 2 days),
then de-duplicates by `type:id` into three sections: *Needs attention*,
*Waiting on others*, *Coming up*. It persists nothing: no dismiss, no snooze, no
"handled" state, no per-item record. Tasks without a project are skipped.

**Notifications** are persisted but are delivery artifacts: they are created by
the system, not by the user, and carry no due date, completion state or
rescheduling. They cannot be a follow-up.

**No follow-up, reminder or note entity exists.** `grep` finds the words only in
marketing copy, notification settings and a review-note placeholder. The
dashboard's `moduleAdoption` block already reports Follow-ups as
`available: false, reason: no_followup_source`.

## 2. Persisted vs. derived at read time

| Thing | Persisted? | Where |
| --- | --- | --- |
| Tasks, projects, clients, leads, meetings, deliverables, documents | Yes | MongoDB collections |
| Notifications | Yes | `notifications` |
| Activity events (incl. `task.created`, `meeting.completed`) | Yes (180-day TTL) | `activityevents` |
| Action Centre items | **No** — derived on every request | `actionCenterController` |
| "Overdue", "due today", "awaiting review" | **No** — computed from `dueDate`/`status` | controller |
| Follow-up adoption | **No** — reported unavailable | dashboard |

Consequence: there is nothing to write a follow-up disposition to. Any
"mark handled / snooze" action in the current Action Centre would be lost on
the next request, so adoption cannot be measured from it.

## 3. Which existing features can support standalone follow-ups

| Candidate | Verdict |
| --- | --- |
| Task | **No, not safely.** `project` is required at both schema and controller level; `project` requires a client. Making it optional would change list/detail UIs, Action Centre assumptions and every `populate('project')` consumer, and it would blur "work that needs doing" with "something to revisit". |
| Notification | **No.** System-generated, no due date, no completion, `type` enum is tied to other entities. |
| Document | **No.** It is a stored file; it has no revisit time or completion. |
| Action Centre | **No.** Derived, unpersisted, and every source item is relationship-bound. |
| Client/lead `notes` field | **No.** Free text on an existing record — it cannot stand alone and cannot carry a due date. |
| Activity events | **No.** Telemetry, not user data. |

So no existing structure can hold a standalone follow-up without either
weakening a required relationship or repurposing a record whose meaning is
already taken.

## 4. What is missing or incomplete

1. A user-owned record with **no required relationships** (client/lead/project/
   task/deliverable all optional or absent).
2. A **revisit time** distinct from a task due date, plus optional reminder.
3. **Completion and rescheduling** state (`completedAt`, `snoozedUntil`,
   reschedule history) that survives reloads.
4. A **write path** (endpoint + UI) — without it any stored record is dead data
   and adoption would be a permanent fabricated zero.
5. **Activity events** for creation/completion so engagement, retention and
   adoption can see the action.
6. **Dashboard reporting**: the Follow-ups module row currently reports
   `no_followup_source`.
7. Reminder delivery: there is no scheduler other than GitHub Actions in
   `Rayern-backend` (which runs the snapshot wake cycle). Any reminder delivery
   would need to hook into an existing request or be computed at read time —
   this analysis does **not** propose a new scheduler.

## 5. Extend an existing model, or add a new one?

**Recommendation: a new, small `FollowUp` model.** Reasons:

- Loosening `Task.project` to optional would silently redefine an existing
  feature and break assumptions in the Action Centre, task lists and the
  dashboard's task adoption count.
- A follow-up's purpose ("something to revisit or act on at a particular
  time") differs from a task's ("work that needs doing") and from a note's
  ("information worth preserving"). Encoding three purposes in one model is
  what produces the duplicate/ambiguous behaviour the brief warns about.
- Optional links to an existing record are expressible without touching those
  records: `{ client?, lead?, project?, task?, deliverable?, meeting? }` as
  nullable refs, exactly like `Meeting.project` already is.

The model must work with **only** `owner`, `title` and (optionally) `dueAt`.

## 6. Smallest safe implementation plan (not implemented)

Ordered, each step independently shippable:

1. **Model** `server/src/models/followUp.js`
   `{ owner (required, indexed), title (required), note, dueAt (nullable),
   status: 'Open' | 'Done' | 'Snoozed', completedAt, snoozedUntil,
   client/lead/project/task/deliverable/meeting (all nullable refs),
   createdAt/updatedAt }`, index `{ owner, status, dueAt }`.
   No required relationship.
2. **Routes/controller** `server/src/routes/followUpRoutes.js` +
   controller: list (filters: status, due), create, update, complete, snooze,
   delete. Owner-scoped on every query. Validate optional refs belong to the
   caller (same pattern as `createTask`'s project check).
3. **Activity events**: add `followup.created`, `followup.completed`,
   `followup.snoozed` to the `activityevents` enum; emit after the write
   succeeds. Add `followup.completed` to `CORE_ACTIVITY_TYPES` (it is a real
   product action); give `followup.created`/`completed` an engagement weight
   once the product approves it.
4. **Action Centre**: add a *Follow-ups* section reading persisted follow-ups
   (due/snoozed/overdue). This is the first Action Centre section backed by
   stored state rather than derived records — which is also what makes
   "handled" meaningful.
5. **Client**: sidebar entry + list/detail pages, create form requiring only a
   title; optional link picker.
6. **Dashboard**: `moduleAdoption.followups` becomes
   `distinct(owner)` of follow-ups over `eligibleWorkspaces` (same semantics as
   the other modules), replacing `no_followup_source`.
7. **Measurement** (see §7) and a smoke test covering standalone creation,
   optional links, completion and ownership isolation.

Steps 1–3 are backend-only and reversible; step 5 is what makes the feature
real for users.

## 7. Measuring adoption and lifecycle

Once the write path exists:

- **Adoption** — workspaces with ≥1 follow-up ÷ eligible workspaces (the
  existing module-adoption definition). No longer borrowed from another module.
- **Lifecycle** — created → due → completed/snoozed:
  - completion rate = completed ÷ created in the period;
  - median days from creation to completion;
  - overdue open follow-ups (dueAt < today, status Open);
  - snooze rate (snoozed ÷ created) as a signal of deferral.
- **Engagement** — `followup.completed` carries a weight in the qualified
  engagement score (provisional, like the other weights); creation alone should
  weigh less than completion.
- **Dependency** — lifecycle figures need the events in step 3; without them
  only the current state can be counted, and overdue/median-time cannot be
  reconstructed historically.

## 8. What was implemented

A complete write path exists, so a stored follow-up always corresponds to a
real user action and adoption cannot be a fabricated zero.

| Piece | Where | Notes |
| --- | --- | --- |
| Model | `server/src/models/followUp.js` | `owner` required; `workspace` nullable; `title` required; optional `note`, `dueAt`, `reminderAt`, `priority`; lifecycle `status` Open/Done/Cancelled with `completedAt`, `cancelledAt`, `rescheduledAt`; five optional refs (`client`, `lead`, `project`, `task`, `deliverable`) plus `meeting`. No required relationship. |
| API | `/api/v1/follow-ups` | list, read, create, update, complete, reopen, cancel, reschedule, delete. |
| Access control | `server/src/controllers/followUpController.js` | Owner + active-workspace filter. Every attached record is verified for owner and parent chain (project→client, task/deliverable→project). Cross-account or cross-workspace ids return 404. |
| Events | `followup.created`, `followup.completed`, `followup.rescheduled`, `followup.cancelled` | Emitted after the write succeeds; `followup.created`/`completed` carry engagement weight 1/3, reschedule 0.5, cancel 0. |
| UI | `client/src/pages/followUpsPage/` + `/follow-ups` route | Standalone creation (title only), five optional relationship selects, linked-context chips, unavailable/deleted links shown explicitly, loading/empty/error states. |
| Dashboard | `dashboardMetricsController.computeModuleAdoption` | `FollowUp.distinct("owner")` over the shared eligible-workspace denominator; `moduleAdoption.followups` is now available with source `followups.owner`. |

**Divergence from the §6 plan.** The shipped lifecycle is
Open → Done → (reopen) and Open → Cancelled, with reschedule as a timestamped
action, rather than a `Snoozed` status plus `snoozedUntil`. This keeps one
honest "completed" state and one "cancelled" state; rescheduling is visible
without pretending the follow-up is a different kind of record.
`followup.snoozed` was therefore not added.

**Residual limitation.** Related models store `owner` but no `workspace`.
Workspace isolation for a *linked record* is therefore owner identity plus the
parent chain, not a workspace field. The follow-up itself is strictly
workspace-scoped, and workspace membership is proven from `WorkspaceMember` /
`Workspace.owner`; a legacy workspace with neither is treated as inaccessible
rather than guessed. This is documented in `measurement-status.md` §10.

**Verification.** `server/scripts/followup-smoke.mjs` runs the real controller
against an in-memory MongoDB (**27 checks**): standalone creation, each of the
six optional relationships, cross-account and cross-workspace rejection,
invalid ids, the full lifecycle (idempotent complete, reopen, reschedule no-op,
cancel, invalid transition, delete), event counts, and a user with no workspace.
`client/scripts/followUpRelations.test.mjs` (**8 checks**) covers the pure
relationship/payload helpers.
