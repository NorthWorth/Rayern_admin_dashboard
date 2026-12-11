# Unsubscribe contract

This document is the exact contract for the public unsubscribe link, the local
suppression list, and what Rayern must do to record an unsubscribe upstream.

## 1. Token

A link carries one signed token:

```
u1.<payload>.<signature>
```

- `payload` = `base64url(JSON)` of:

  ```json
  { "v": 1, "e": "person@example.com", "p": "unsubscribe", "exp": 1799999999 }
  ```

  - `v` — token version (currently `1`).
  - `e` — the address, lowercased and trimmed.
  - `p` — purpose tag, always `unsubscribe`.
  - `exp` — expiry, Unix seconds.

- `signature` = `base64url(HMAC-SHA256(secret, payload))`.

The secret is `UNSUBSCRIBE_TOKEN_SECRET`. When it is unset, the dashboard falls
back to `ADMIN_JWT_SECRET`. Changing the secret invalidates every link already
delivered.

The default expiry is `UNSUBSCRIBE_TOKEN_TTL_DAYS` (365 days), so a link in an
old email still works. The address and the purpose are inside the signed
payload: a link cannot be edited to unsubscribe another address, and a token
signed for another purpose is rejected.

Tokens are signed per recipient per send. The raw token is never stored. Only
its SHA-256 hash is stored, with a unique constraint, so a token works once.

## 2. Routes

### Page

`GET /unsubscribe/:token` on the dashboard frontend.

- Public. No login, no session, no cookie.
- Shows the address and one line: it will get no more email.
- One click confirms.
- A bad, expired or already-used token shows “This link is invalid”.

### API

| Method | Path | Result |
| --- | --- | --- |
| `GET` | `/unsubscribe/:token` | `200 { state: "valid", email, alreadySuppressed }` or `410 { state: "invalid" }` |
| `POST` | `/unsubscribe/:token` | `200 { state: "unsubscribed", email }` or `410 { state: "invalid" }` |

Both responses carry `Cache-Control: no-store`. The token is the only
credential; there is no way to name a different address.

## 3. Suppression fields

### `email_suppressions` — the hard list

| Column | Meaning |
| --- | --- |
| `email` | Primary key, lowercased address |
| `reason` | Why it is blocked, e.g. `unsubscribe` |
| `source` | Where it came from, e.g. `email-link` |
| `created_at` | When the block started |
| `updated_at` | Last change |

An address on this list is never sent email by any dashboard send path.

### `email_unsubscribes` — the audit

| Column | Meaning |
| --- | --- |
| `id` | Row id |
| `email` | Address that unsubscribed |
| `token_hash` | SHA-256 of the token (unique, so a token works once) |
| `reason` | Event reason, e.g. `unsubscribe` |
| `source` | `email-link` |
| `created_at` | When the link was confirmed |

`GET /marketing/unsubscribes` (admin) returns `total`, `last24h` and the newest
events. A spike in `last24h` is how an accidental mass unsubscribe becomes
noticeable.

## 4. Which sends honour it

| Send path | Suppression check |
| --- | --- |
| `POST /emails/send` (normal and expanded) | Before quota and before any provider call. Removed addresses are dropped from `to`/`cc`/`bcc`; the response reports `skipped`. |
| `GET /emails/audience` (“select all”) | Suppressed addresses are removed from the list and counted in `excluded.suppressed`. |
| `POST /marketing/campaigns/send` (accounts + waitlist) | At resolve time. `audienceCount`, `totals.resolved`, `marketing_campaigns.audience_count` and the stored email rows only count addresses that were actually sent. `totals.skipped` includes suppressed addresses. |
| Waitlist audience (`resolveWaitlistAudience`) | The hard list plus consent rules. A snapshot row with `subscribed: true` can never re-subscribe someone who unsubscribed locally. |
| Reconciliation of uncertain sends | Rebuilds each message from the stored body and adds a fresh footer link and headers. |

### Email content

- Every message carries an unsubscribe footer link.
- A single-recipient message (every campaign message) also carries:

  ```
  List-Unsubscribe: <https://.../unsubscribe/<token>>
  List-Unsubscribe-Post: List-Unsubscribe=One-Click
  ```

- A visible message with several To/CC recipients is still one message. It
  carries one footer link per recipient, but no `List-Unsubscribe` header,
  because one header cannot be correct for several addresses.

| `POST /api/v1/admin/campaigns/send` (Rayern-side send) | Rayern cannot read this table, so it calls `POST /internal/dashboard/suppressions` with its batch before each send and skips every suppressed address. See §4.1. |

### Not covered: the Rayern campaign proxy

`POST /api/v1/admin/campaigns/send` is forwarded verbatim to Rayern. Rayern
builds and sends that email, so the dashboard cannot add a footer or headers to
it. Rayern must add the unsubscribe link and headers itself (see §5).

### 4.1 Suppression lookup for the Rayern API

The Rayern API sends campaign email through Resend, so it must ask this
dashboard before each send. One route answers it.

- **Route:** `POST /internal/dashboard/suppressions`
- **Auth:** `Authorization: Bearer <RAYERN_MONITORING_TOKEN>`. This is the same
  service account used by the other Rayern-to-dashboard calls. The route fails
  closed (401) while the token is unset. It is not public and it does not use
  the dashboard admin session.
- **Rate limit:** 60 requests per minute per IP.
- **Request:**

  ```json
  {
    "purpose": "campaign",
    "emails": ["person@example.com", "other@example.com"]
  }
  ```

  `purpose` is a short tag (`A-Z`, `a-z`, `0-9`, `_`, `-`, up to 40 characters).
  `emails` holds 1 to 100 addresses. Each address is 3 to 254 characters;
  duplicates and letter case are normalised.

- **Response (200):**

  ```json
  {
    "success": true,
    "purpose": "campaign",
    "checked": 2,
    "suppressed": [
      { "email": "person@example.com", "suppressedAt": "2026-01-02T03:04:05.000Z", "reason": "unsubscribe" }
    ],
    "notSuppressed": ["other@example.com"]
  }
  ```

  `suppressedAt` is the time the block started. An address with no suppression
  record is returned in `notSuppressed`. The response never contains an address
  the caller did not send.

- **Errors:** `401` for a missing, wrong or unconfigured service token; `400`
  for a malformed body or a batch above 100 addresses; `429` when the rate
  limit is hit.

The Rayern API calls this route before every send and removes every address in
`suppressed` from its recipient list. A 401 or a failed lookup must stop the
send, not be treated as "nothing is suppressed".

## 5. What Rayern must do upstream

The waitlist service is behind `WAITLIST_API_URL` and lives in another
repository. This dashboard does **not** write to it and does not pretend that it
did. A local unsubscribe is authoritative for dashboard sends whether or not
Rayern is updated.

To record an unsubscribe in the upstream waitlist, Rayern must provide:

1. An endpoint on the waitlist service that records a single unsubscribe.
   The dashboard needs the method, the path under `WAITLIST_API_URL`, the
   authentication scheme, and the response codes.
2. The request body must carry at least these values. The dashboard cannot
   guess the field names; they must come from Rayern's API specification:
   - the address being unsubscribed,
   - the time of the unsubscribe,
   - a source tag that identifies the dashboard unsubscribe link.
3. The endpoint must be idempotent: a second call for the same address must
   succeed without changing the result.
4. Rayern must publish the unsubscribe time through the next founder snapshot
   as `waitlistSubscribers[].subscribed: false` and
   `waitlistSubscribers[].unsubscribedAt`.

Until those details are confirmed, the dashboard keeps the address on its own
suppression list and never re-subscribes it, even when a snapshot row says
`subscribed: true`.

## 6. Environment values

| Variable | Needed for |
| --- | --- |
| `UNSUBSCRIBE_TOKEN_SECRET` | Stable signing secret. Required in production (falls back to `ADMIN_JWT_SECRET`). |
| `DASHBOARD_PUBLIC_URL` | Absolute origin used in email links, e.g. `https://admin.rayern.com.ng`. When unset the request origin is used. |
| `UNSUBSCRIBE_TOKEN_TTL_DAYS` | Link lifetime in days. Default 365. |

## 7. Tests

`server/src/__tests__/unsubscribe.test.ts` covers:

- valid token confirm,
- reused token,
- expired token,
- tampered token,
- an address already suppressed,
- the suppression check on every dashboard send path,
- a skipped address not counted as sent,
- a later snapshot row with `subscribed: true` not re-subscribing someone,
- the footer link and one-click headers.

`client/src/__tests__/unsubscribePage.test.tsx` covers the page states.
