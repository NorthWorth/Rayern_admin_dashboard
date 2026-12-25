# Rayern Founder Dashboard: Security and Capability Audit

*As of 2026-12-25 · Freebuff*

**Scope and basis.** This audit is read-only. It is based on the code on `main` of `NorthWorth/Rayern_admin_dashboard` (commit `013f072`), and the `main` branch of `NorthWorth/KlientBond-codespace` as visible on GitHub on 2026-12-25. The recurring billing work from 25 Dec (USD plans, retry engine, card security, custom-plan checkout) is still uncommitted in the build workspace, so it is not part of this audit. No code was changed. No customer secrets or data are included.

---

## A. Executive summary

The Founder Dashboard is a real, working, separate application. It has its own frontend, its own Express API, its own Postgres database and its own admin login. It is not a thin page over the Rayern app. Access to every data route is enforced on the server by `requireAdmin`. A frontend `isAdmin` check is not used. That is the right foundation and it should be kept.

Rayern's main backend also has an admin API (`/api/v1/admin/*`). It is protected by `requireAuth` (valid JWT, live session, active user) and `requireAdmin` (email on the `ADMIN_EMAILS` allow-list). The dashboard proxies part of it with a stored service account.

Out of the 12 capabilities, 1 is implemented, 6 are partial, and 5 are missing:

- Implemented: signup date.
- Partial: list users, subscription plan, user search, account blocking, errors, audit log.
- Missing: last login, view-only user inspection, founder-initiated password reset, refunds, feature flags.

The main security weaknesses are: founder access rests on an email allow-list plus an ordinary account password on each app, with no second factor; the dashboard keeps its 12-hour admin token in `localStorage` with no server-side revocation; and several sensitive admin actions have no audit record (campaign send, support-code issue, and any future account or billing control).

Do not build a second admin app. Extend this one, and add the missing controls to the main Rayern admin API behind the same `requireAdmin` guard.

---

## B. Twelve-capability assessment

| # | Capability | Status | Frontend evidence | Backend / API evidence | Security assessment | Missing work |
|---|---|---|---|---|---|---|
| 1 | List all users | Partial | `/users` route now redirects to `/metrics` (`client/src/App.tsx`); no dedicated directory page | Dashboard `GET /users` lists the synced `accounts` table (id, name, email, verification, status, created_at), search, filters, pagination max 200 (`server/src/routes/users.ts`). Proxy `GET /api/v1/admin/users` → main `listAdminUsers` returns id, email, names, verified flag, status, workspace plan, subscription summary, consent | Server-side guard on both layers. No password, token or reset fields returned | One view that shows the user list. Main endpoint has no text search. Custom plan not shown |
| 2 | Signup date | Implemented | Users list from `/users`; audit and metrics show dates | `User` schema has `timestamps: true` → `createdAt` (`server/src/models/user.js`); `listAdminUsers` returns `createdAt`; dashboard `accounts.created_at`; sorted newest first | Read-only. Timestamps are ISO UTC | Nothing |
| 3 | Last login | Missing | No field or page | `User` has no `lastLoginAt`. `Session` has `createdAt`/`updatedAt` (`server/src/models/session.js`) but no admin read and no per-login update seen | n/a | Record `lastLoginAt` on successful login only; expose a read field in the admin users list |
| 4 | Current subscription plan | Partial | Revenue and metrics pages use synced aggregates; users list is redirected | `listAdminUsers` returns plan, status (`active`, `non_renewing`, `past_due`, `canceled`, `expired`, `none`), interval, period end, cancel flag, `hasPaidAccess`. Dashboard proxy accepts `plan` up to `premium` | Read-only | `isCustom`, custom amount and custom limits are not returned, so a custom plan cannot be told apart from standard Premium. No "trialling" state exists in the model |
| 5 | User search | Partial | Search input exists on the old users page and on other lists | Dashboard `GET /users?search=` does server-side `ILIKE` on name and email (escaped), paginated, max 200. Main `GET /api/v1/admin/users` has no search; only plan, status, consent filters. Global 300/min rate limit per IP | NoSQL injection not possible (Mongoose filter built from enum schema). LIKE wildcards escaped | Add email/name search on main endpoint, or rely on dashboard synced list and restore the page |
| 6 | View-only user inspection | Missing | No page, no "view as" control | No impersonation code. Dashboard deliberately has no per-user detail endpoint (`server/src/routes/users.ts` header) | No risk today because it does not exist | Read-only, isolated, audited support view: server endpoint that returns an allow-listed set of fields and records the view. No session swap, no writes |
| 7 | Founder-initiated password reset | Missing | No control | Main app has self-service reset (`passwordResetTokenHash`, `passwordResetExpiresAt`, hashed token, expiry). No admin route triggers it; no admin "revoke sessions" route | Founder cannot read or set a password today, which is correct | Admin endpoint that triggers the existing reset email and revokes other sessions; audit both |
| 8 | Refunds | Missing | No page | No refund route in `adminRoutes.js`. Paystack use there is only `reconcileStuckPayments` | n/a | Refund workflow on the original verified transaction, partial/full, confirmation, duplicate guard, sync to billing, audit. Never call Paystack during audit |
| 9 | Account blocking | Partial | Dashboard `accounts.status` has `active`, `suspended`, `closed` and filters for it (`users.ts`, `db.ts`) | Main `User.status` allows `suspended`; `authMiddleware` rejects any user whose status is not `active` on every request, so existing access and refresh use stops at once. No API sets `suspended`; no reason, actor, timestamp or restore route | Enforcement exists in the auth chain. Trigger does not exist | Suspend and restore endpoints with reason, actor, time; revoke sessions on suspend; audit; UI |
| 10 | Errors and affected users | Partial | Errors page: list, search, severity filter, delete one, clear old (`client/src/pages/Errors.tsx`) | `GET /errors` reads aggregated `errors` table: severity, service, endpoint, method, status, message, trace id, count, first/last seen. Deletes are audited (`errors.deleted`, `errors.cleared`). Telemetry sanitizer strips emails, ids and quoted literals; bodies and headers are never read (`telemetry/sanitize.ts`) | Aggregated and sanitised. No stack traces stored or shown. No customer content | No user id or request id on error rows (trace id only). No per-user link, by design; if added, keep it to a user id behind admin access and audit the lookup |
| 11 | Feature flags | Missing | None | No flag table, config or check found in either repo | n/a | Small flag table plus server-side check for flagged behaviour, change confirmation, audit of each change |
| 12 | Founder/admin activity log | Partial | Audit log page: list and search and actor kind filter (`client/src/pages/Audit.tsx`) | `audit_events` written by `recordAudit`. Present: `admin.login`, `admin.created`, `feedback.status_update`, `errors.deleted`, `errors.cleared`, `rayern.rollback`. `GET /audit` searchable by actor, action, target, metadata and actor kind, last 500. No delete or update route | Append only by API. Actor is the admin email. No secrets stored | Missing events: campaign send, support-code issue, custom-plan change, any suspension, reset, refund, flag change. Add pagination, date filter. Main app has no admin audit collection: support code only keeps `issuedBy` |

---

## C. Security findings

### Critical
None found. All admin routes inspected have server-side authentication and authorization.

### High

**H1. Founder rights come from an email allow-list on an ordinary user account.**
- Component: `server/src/middleware/adminMiddleware.js` (main Rayern).
- Evidence: `requireAdmin` builds a list from `env.ADMIN_EMAILS` and passes when `req.user.email` is in it. It does not check a dedicated role or a separate admin identity.
- Impact: Any account whose email is on the list gets admin. If an allow-listed email is ever free to register, whoever registers it gets admin. The founder's admin access also depends on the same password reset and profile rules as any customer account. A stolen founder password on Rayern gives admin.
- Remediation: add a server-only admin flag or role on the user record, set only in the database or by a script, and keep `ADMIN_EMAILS` as an extra check. Add a second factor for admin logins. Re-check admin identity at login, not only from env.

**H2. Dashboard admin token sits in `localStorage` and cannot be revoked.**
- Component: `client/src/lib/api.ts`, `server/src/auth.ts`, `server/src/routes/auth.ts`.
- Evidence: token saved under `rayern_admin_token`; signed with `signAdminToken`, `expiresIn: '12h'`; no server-side session record; no logout endpoint; `requireAdmin` trusts the signed claims until expiry.
- Impact: A script running on the dashboard origin (XSS, bad dependency) can read the token and use it for up to 12 hours. A stolen token stays valid after the operator changes the password.
- Remediation: keep the token in memory plus an httpOnly cookie, or add a session id stored in the database and checked per request. Add logout and "sign out everywhere". Shorten the lifetime. Add re-authentication for rollback, refund, suspension and flag changes.

**H3. No second factor and no re-authentication for sensitive actions.**
- Component: dashboard login (`routes/auth.ts`) and all `POST` routes; main app admin login.
- Evidence: login takes email and password only; rollback, feedback change, campaign send and error deletion rely on the same 12-hour token.
- Impact: One stolen password or open browser session is enough to roll back production, message customers or clear errors.
- Remediation: TOTP second factor for dashboard operators and the Rayern admin account. Require password again within the last few minutes for destructive calls.

### Medium

**M1. Dashboard holds a Rayern admin service account password and caches its JWT in memory.**
- Component: `server/src/config.ts`, `server/src/routes/rayernAdmin.ts`.
- Evidence: uses `RAYERN_ADMIN_EMAIL` and `RAYERN_ADMIN_PASSWORD` to log in to `/api/v1/auth/login`; caches the token for 10 minutes.
- Impact: Compromise of the dashboard server gives admin API access to Rayern. Rotation means changing the password on both deployments.
- Remediation: prefer a scoped server-to-server token (fixed actions only) over a full admin login. Document the rotation steps. Keep it server-side only, as now.

**M2. Main admin users list exposes every customer email to the dashboard, with no search or per-view audit.**
- Component: `server/src/controllers/adminUserController.js`.
- Evidence: returns email, names, workspace name, subscription summary for every account.
- Impact: A stolen dashboard token dumps the full customer list. That is expected for support, but the minimum needed should be reviewed and each lookup of one account should be auditable.
- Remediation: keep the list behind admin, add a per-account view that is audited, and consider masking most of the email in list rows.

**M3. Several admin actions leave no audit trail.**
- Component: `routes/rayernAdmin.ts` (campaign send), main `supportCodeController.js`, future account and billing controls.
- Evidence: feedback status, error deletions and rollback call `recordAudit`; campaign send and support-code issue do not. Support code keeps only `issuedBy`/`issuedAt` on the code row. There is no general admin audit in the main app.
- Impact: Cannot answer who sent a campaign, who issued or changed a code, or who suspended an account.
- Remediation: add an append-only admin audit collection in the main app, or write through to the dashboard audit, and record every listed action with actor, time, target and result. Never store code plaintext or secrets.

**M4. Support codes lack expiry, deactivation and redemption limits.**
- Component: `server/src/models/supportCode.js`, `server/src/controllers/supportCodeController.js` (main).
- Evidence: schema has `status: pending|redeemed` only; no expiry field; no deactivate route; no redemption limit setting; no billing interval or entitlements. Plaintext code returned once, only hash and last 4 stored.
- Impact: A code issued to the wrong account cannot be cancelled. Future custom plans cannot be expressed safely.
- Remediation: extend the model (expiry, max redemptions, status `pending|redeemed|revoked`, currency, interval, entitlements) and add a deactivate endpoint that only blocks future redemption. Reject reuse with an atomic conditional update. (The uncommitted 25 Dec work may cover part of this; confirm against that tree before building.)

**M5. The dashboard's User directory page is redirected away while the API remains.**
- Component: `client/src/App.tsx`.
- Evidence: `/users` redirects to `/metrics`; `GET /users` and the client service still exist.
- Impact: No direct security impact. The founder has no screen to inspect accounts, so the feature looks missing.
- Remediation: restore a directory view in the existing app, built on the existing endpoint.

### Low

**L1. Rollback in-flight lock is per process.** `server/src/routes/rollback.ts` uses a module boolean. A second instance would allow two rollbacks at once. Use a database lock or row. Rollback is validated against the provider's recent list and audited.

**L2. Error deletion allows clearing many rows with one call.** `DELETE /errors?before=...` is audited and bounded to past dates. It is fine for the founder. Keep the audit row.

**L3. Dashboard CORS allows `https://admin.rayern.com.ng` by default; token uses a bearer header, so classic CSRF is not open.** Keep the explicit allow-list.

**L4. No admin-account management for the dashboard.** Admins exist only from bootstrap env vars or `ADMIN_EMAILS`. There is no way to remove a leaver without a deployment change. Add a disable flag or a database-managed list.

---

## D. Architecture assessment

Two apps, one direction of data:

1. **Founder Dashboard** (`Rayern_admin_dashboard`): React SPA plus Express API in TypeScript with Postgres. Own `admin_users` table, bcrypt passwords, 12-hour JWT, `requireAdmin` on every mounting point except `/auth`, `/unsubscribe` (signed token), metrics routes (own guards), the snapshot push endpoint (service token) and `/healthz`. It stores synced aggregates (accounts, workspaces, revenue, errors, telemetry), email campaigns and a rollback history.
2. **Rayern app** (`KlientBond-codespace`): Express API with MongoDB. Admin API under `/api/v1/admin/*` with `requireAuth` (access token, live session, active user) then `requireAdmin` (`ADMIN_EMAILS`). Provides metrics, users, campaigns, waitlist, feedback, support codes and billing reconcile.
3. **Between them**: Rayern pushes snapshots and aggregates to the dashboard; the dashboard pulls only if the legacy fallback is enabled. For live user and campaign actions, the browser calls the dashboard API, which proxies to Rayern with a stored service account.

**Verdict: extend this architecture, and split work by the repo that owns the data.**
- Account controls (last login, suspension, reset, refunds, feature flags, audit, admin role) belong in the main Rayern backend, because that is where users, sessions, subscriptions and Paystack live.
- Presentation, operator login and the combined audit and error views belong in the dashboard.
- Do not build a second admin app. Do not copy account data into the dashboard for writes. Proxy the new main-app admin endpoints through the existing `rayernAdmin.ts` pattern.

Keep the privacy-first model: aggregates for product analytics, narrowly allow-listed fields for support, and no customer content, tokens, passwords or card data in the dashboard.

---

## E. Prioritized recommendations

**Critical security fixes**
1. Add a database-backed admin flag or role on the Rayern user record, checked alongside `ADMIN_EMAILS`; add TOTP second factor for the dashboard login and the Rayern admin account.
2. Move the dashboard session to an httpOnly cookie plus a server-side session row; add logout, "sign out everywhere" and shorter lifetime; re-authenticate before rollback, refunds, suspensions and flag changes.
3. Add an append-only admin audit trail in the main app covering every listed action, and stop relying on row fields.

**Essential founder operations**
4. Account suspension and restore with reason, actor, timestamp, session revocation and audit; enforce on every route (already partly present via `status`).
5. Founder-initiated password reset through the existing self-service reset mechanism, with other sessions revoked and audited; founder never sees or sets a password.
6. Refund workflow on the original verified Paystack transaction, partial or full, confirmation step, duplicate guard, sync to billing, audit; no Paystack call during this work.
7. Fix custom-plan data: return `isCustom`, custom price and limits in the admin users list; add expiry, deactivation, redemption limits and currency/interval/entitlements to support codes.

**User support capabilities**
8. Read-only user inspection: a single server endpoint returning a fixed field set for one account, no session swap, no writes, every view audited.
9. Restore the Users directory screen; add email search on the main admin users endpoint.
10. Record and show last login (written only after successful authentication).

**Monitoring and operational improvements**
11. Add a small feature flag table and server-side checks, with confirmation and audit on every change.
12. Add request id and, where safe, a user id to error records; keep stack traces out of the dashboard and keep the current sanitisation.
13. Add date filters and pagination to the audit log.

**Nice to have**
14. Dashboard operator management: disable or remove an admin without a redeploy.
15. Alert the founder by email on new high-severity errors and failed renewals.

---

## F. Implementation roadmap

| Step | Work | Repo | Depends on |
|---|---|---|---|
| 1 | Admin role or flag on User, checked with `ADMIN_EMAILS`; TOTP for dashboard and admin login | main + dashboard | none |
| 2 | Dashboard server-side sessions, cookie, logout, re-auth; audit every login and logout | dashboard | 1 |
| 3 | Admin audit model and helper in main; write from support codes, campaign send, reconcile; proxy view in dashboard Audit page | main + dashboard | 1 |
| 4 | Suspend and restore endpoints: reason, actor, time, revoke sessions, audit; dashboard buttons | main + dashboard | 3 |
| 5 | Founder reset endpoint using the existing reset token and email, revoke other sessions, audit | main + dashboard | 1, 3 |
| 6 | Refund service and routes on Paystack transaction verify and refund, idempotency key, billing record sync, audit | main + dashboard | 1, 3 |
| 7 | Support-code extensions: expiry, deactivate, redemption limits, currency, interval, entitlements; custom fields in admin users list | main | 3 |
| 8 | Read-only user inspection endpoint (fixed fields, audited) and restored Users page | main + dashboard | 3 |
| 9 | `lastLoginAt` on login; show in users list | main + dashboard | 8 |
| 10 | Feature flags table, server checks, dashboard toggle with confirm and audit | main + dashboard | 3 |
| 11 | Error rows: request id and safe user id; audit page pagination | dashboard | none |

Affected main files: `server/src/models/user.js`, `supportCode.js`, new `adminAudit.js`; `server/src/middleware/adminMiddleware.js`, `authMiddleware.js`; `server/src/routes/adminRoutes.js`, `authRoutes.js`, `billingRoutes.js`; `server/src/controllers/adminUserController.js`, `authController.js`, `supportCodeController.js`; new `refundService.js`.

Affected dashboard files: `server/src/auth.ts`, `routes/auth.ts`, `routes/rayernAdmin.ts`, `routes/users.ts`, `routes/audit.ts`, `db.ts`, `client/src/lib/api.ts`, `App.tsx`, `pages/Users` (new), `pages/Audit.tsx`, `pages/Rollback.tsx`.

---

## G. Existing functionality to preserve

- The separate dashboard app, its Postgres database and its `admin_users` login. Do not merge it into the Rayern backend.
- `requireAuth` then `requireAdmin` on every admin route in both apps, and the 503 `ADMIN_NOT_CONFIGURED` fail-closed behaviour.
- The session model in Rayern: every request checks live user status and a non-revoked, unexpired session. Suspension already works through it.
- Snapshot push ingestion, aggregate platform and revenue metrics, and the privacy-first rule that product analytics stay aggregate.
- The rollback feature: provider credentials server-side only, target validated against the provider's deployment list, one action at a time, audited, with history rows.
- Error telemetry: aggregated rows only, sanitised messages, no request bodies or headers, no customer content, audited deletes.
- The admin audit table and its read-only, append-only route.
- The `rayernAdmin.ts` proxy pattern: allow-listed inputs, verbatim responses, upstream auth failures mapped to 502 so an operator is not logged out.
- Support-code hashing: plaintext shown once, only hash and last 4 stored, bound to one account, issued-by recorded.
- The confirmation-step and env-only secret approach for the new controls.
