/**
 * Rayern admin API proxy — the contract endpoints the dashboard frontend uses
 * for recipient selection and campaigns
 * (docs/ADMIN_DASHBOARD_BILLING_CONTRACT.md §4 and §5):
 *
 *   GET   /api/v1/admin/users              (page/limit/plan/subscriptionStatus/consent)
 *   POST  /api/v1/admin/campaigns/preview ({ audience })
 *   POST  /api/v1/admin/campaigns/send    ({ subject, bodyHtml, audience, idempotencyKey })
 *   GET   /api/v1/admin/feedback          (page/limit/category/status/sort)
 *   GET   /api/v1/admin/feedback/summary  (aggregate counts only, never bodies)
 *   PATCH /api/v1/admin/feedback/:id      ({ status })
 *
 * Every one of these is admin-only on both sides: the dashboard requires
 * requireAuth + requireAdmin, and Rayern repeats requireAuth + requireAdmin, so
 * there is no path on which a non-administrator reaches customer feedback.
 *
 * Design rules:
 *  - Requests and responses are forwarded VERBATIM to Rayern. No field is
 *    added, renamed or invented here; the dashboard speaks the contract.
 *  - Authorization and consent enforcement stay with Rayern. The audience
 *    selector is a request, never an authorization: Rayern resolves it inside
 *    the send call and revalidates consent per recipient, so this proxy can
 *    never widen the audience a caller may reach.
 *  - The browser never talks to Rayern directly and Rayern credentials never
 *    reach the frontend: the proxy authenticates server-side with the
 *    configured Rayern admin service account (RAYERN_API_BASE_URL +
 *    RAYERN_ADMIN_EMAIL + RAYERN_ADMIN_PASSWORD) and caches the short-lived
 *    session JWT, re-login-once on 401.
 *  - Unconfigured integration fails closed with 503 (never a silent empty
 *    audience), matching Rayern's own EMAIL_NOT_CONFIGURED behavior.
 */
import { Router } from 'express'
import type { Response as ExpressResponse } from 'express'
import { z } from 'zod'
import { config, rayernAdminProxyEnabled } from '../config'
import { requireAuth, requireAdmin, requireReauth } from '../auth'
import { adminActor, recordAudit } from '../audit'
import { logOutboundRayern } from '../requestContext'

const router = Router()

/* ------------------------------ Upstream auth ----------------------------- */

let cachedSession: { token: string; expiresAt: number } | null = null
let loginInFlight: Promise<string> | null = null
let loginBackoffUntil = 0

/** Error carrying the HTTP status so responses can be mirrored faithfully. */
function statusError(status: number, message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status })
}

/**
 * Extracts the session JWT from a Rayern login response. The contract documents
 * the login as the source of the admin access token but not the exact field
 * name, so the known envelope shapes are accepted defensively; an unrecognized
 * response fails loudly instead of silently issuing bad requests.
 */
function extractLoginToken(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) return null
  const root = payload as Record<string, unknown>
  const candidates: unknown[] = [root.data, root]
  for (const candidate of candidates) {
    if (typeof candidate !== 'object' || candidate === null) continue
    const obj = candidate as Record<string, unknown>
    for (const key of ['accessToken', 'token', 'access_token', 'jwt']) {
      const value = obj[key]
      // Accept any opaque token of plausible length (Rayern documents a JWT;
      // an empty/absent value must still fail loudly).
      if (typeof value === 'string' && value.trim().length >= 8) return value.trim()
    }
  }
  return null
}

/**
 * Reads a short, safe error identifier from a Rayern error response (its
 * `error.code` or `error.message` string) for diagnostics. It only reads the
 * parsed upstream error payload — never the request body or credentials — and
 * caps the length so an unexpected body cannot flood a message or a log.
 */
function upstreamErrorDetail(payload: unknown): string {
  if (typeof payload !== 'object' || payload === null) return ''
  const err = (payload as Record<string, unknown>).error
  let raw = ''
  if (typeof err === 'string') {
    raw = err
  } else if (typeof err === 'object' && err !== null) {
    const obj = err as Record<string, unknown>
    if (typeof obj.code === 'string' && obj.code.trim()) raw = obj.code
    else if (typeof obj.message === 'string') raw = obj.message
  }
  return raw.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80)
}

/** Rayern access tokens live ~15 minutes; refresh a little before expiry. */
const SESSION_TTL_MS = 10 * 60_000

/** Parses Retry-After: delta-seconds or an HTTP date. Null when absent/invalid. */
function parseRetryAfter(header: string | null): number | null {
  if (!header) return null
  const secs = Number(header)
  if (Number.isFinite(secs) && secs >= 0) return Math.floor(secs)
  const dateMs = Date.parse(header)
  if (!Number.isNaN(dateMs)) return Math.max(0, Math.ceil((dateMs - Date.now()) / 1000))
  return null
}

async function rayernSessionToken(): Promise<string> {
  if (cachedSession && cachedSession.expiresAt > Date.now()) return cachedSession.token

  // Never hammer Rayern's login endpoint: if a recent attempt was rate-limited,
  // honour its backoff window instead of issuing another login.
  if (Date.now() < loginBackoffUntil) {
    const waitSec = Math.ceil((loginBackoffUntil - Date.now()) / 1000)
    throw statusError(429, `Rayern admin login is backing off after HTTP 429 (retry in ${waitSec}s)`)
  }

  // Single-flight: concurrent proxy requests share one login instead of each
  // triggering its own (which is what exhausted Rayern's credential limiter).
  if (loginInFlight) return loginInFlight

  loginInFlight = (async () => {
    const loginUrl = `${config.rayern.apiBaseUrl}/api/v1/auth/login`
    logOutboundRayern({ operation: 'admin-login', destination: loginUrl, method: 'POST', status: null, outcome: 'attempt' })
    const res = await fetch(loginUrl, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: config.rayern.adminEmail, password: config.rayern.adminPassword }),
    })

    let payload: unknown = null
    try {
      payload = await res.json()
    } catch {
      payload = null
    }

    const token = res.ok ? extractLoginToken(payload) : null
    if (!token) {
      logOutboundRayern({ operation: 'admin-login', destination: `${config.rayern.apiBaseUrl}/api/v1/auth/login`, method: 'POST', status: res.status, outcome: 'http_error', error: `HTTP ${res.status}` })
      // Honour Retry-After on a rate-limited login so we do not retry into a 429.
      if (res.status === 429) {
        const retryAfterSec = parseRetryAfter(res.headers.get('retry-after'))
        const backoffMs = retryAfterSec !== null ? Math.min(retryAfterSec, 3600) * 1000 : 60_000
        loginBackoffUntil = Date.now() + backoffMs
      }
      // Never log credentials or tokens — only the upstream status and a
      // short error identifier taken from the upstream error payload.
      const detail = upstreamErrorDetail(payload)
      throw statusError(
        res.status >= 400 && res.status < 600 ? res.status : 502,
        `Rayern admin login failed (HTTP ${res.status}${detail ? `, ${detail}` : ''}); check RAYERN_ADMIN_EMAIL / RAYERN_ADMIN_PASSWORD`,
      )
    }

    logOutboundRayern({ operation: 'admin-login', destination: `${config.rayern.apiBaseUrl}/api/v1/auth/login`, method: 'POST', status: res.status, outcome: 'success' })
    cachedSession = { token, expiresAt: Date.now() + SESSION_TTL_MS }
    return token
  })()

  try {
    return await loginInFlight
  } finally {
    loginInFlight = null
  }
}

interface UpstreamResponse {
  status: number
  payload: unknown
  retryAfterSec?: number
}

/** Forwards an authenticated request to Rayern, re-login once on 401. */
async function forwardToRayern(
  method: 'GET' | 'POST' | 'PATCH' | 'PUT',
  path: string,
  body?: unknown,
): Promise<UpstreamResponse> {
  if (!rayernAdminProxyEnabled()) {
    throw statusError(
      503,
      'Rayern admin API is not configured (set RAYERN_API_BASE_URL, RAYERN_ADMIN_EMAIL and RAYERN_ADMIN_PASSWORD)',
    )
  }

  const call = async (attempt: number): Promise<Response> => {
    const token = await rayernSessionToken()
    const destination = `${config.rayern.apiBaseUrl}${path}`
    logOutboundRayern({ operation: `admin-proxy:${method} ${path}#${attempt}`, destination, method, status: null, outcome: 'attempt' })
    const res = await fetch(destination, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        Authorization: `Bearer ${token}`,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    logOutboundRayern({ operation: `admin-proxy:${method} ${path}#${attempt}`, destination, method, status: res.status, outcome: res.ok ? 'success' : 'http_error', error: res.ok ? null : `HTTP ${res.status}` })
    return res
  }

  let res = await call(1)
  if (res.status === 401) {
    // Session expired (or was rotated): drop the cached token and retry once.
    cachedSession = null
    res = await call(2)
  }

  // Surface an upstream rate limit (including Retry-After) instead of retrying
  // into it. Rayern's 429 is a real signal, never a reason to re-login.
  let retryAfterSec: number | undefined
  if (res.status === 429) {
    const raw = res.headers.get('retry-after')
    const secs = raw !== null ? Number(raw) : Number.NaN
    retryAfterSec = Number.isFinite(secs) && secs >= 0 ? Math.ceil(secs) : undefined
  }

  let payload: unknown = null
  try {
    payload = await res.json()
  } catch {
    payload = null
  }

  if (payload === null) {
    throw statusError(502, `Rayern responded with an unreadable payload (HTTP ${res.status})`)
  }

  return { status: res.status, payload, retryAfterSec }
}

function relay(res: ExpressResponse, upstream: UpstreamResponse): void {
  // The Rayern envelope ({ success, data } / { success, error }) and its HTTP
  // status are passed through unchanged so the frontend sees the contract.
  if (upstream.retryAfterSec !== undefined) {
    res.setHeader('Retry-After', String(upstream.retryAfterSec))
  }

  // An upstream 401/403 is NEVER the administrator's session failing: the
  // dashboard's own requireAuth + requireAdmin guards have already passed for
  // this request, so Rayern is rejecting the dashboard's service account (bad
  // credentials, revoked token, Rayern's own admin check). Relaying 401 makes
  // the browser treat a perfectly valid admin session as expired and sign the
  // operator out of every page — the Users/Feedback logout loop. Answer as a
  // server-side integration failure instead, with a code the frontend can tell
  // apart from its own session expiry.
  if (upstream.status === 401 || upstream.status === 403) {
    res.status(502).json({
      success: false,
      error: {
        code: upstream.status === 401 ? 'RAYERN_ADMIN_UNAUTHENTICATED' : 'RAYERN_ADMIN_FORBIDDEN',
        message:
          upstream.status === 401
            ? 'Rayern rejected the dashboard service account (HTTP 401). Check RAYERN_ADMIN_EMAIL / RAYERN_ADMIN_PASSWORD.'
            : 'Rayern refused the dashboard service account admin access (HTTP 403).',
        upstreamStatus: upstream.status,
      },
    })
    return
  }

  res.status(upstream.status).json(upstream.payload)
}

/** Maps upstream/proxy failures onto the Rayern error envelope. */
function relayError(res: ExpressResponse, err: unknown): void {
  const raw = typeof err === 'object' && err !== null && 'status' in err ? Number((err as { status: number }).status) : 502
  const message = err instanceof Error ? err.message : 'Unexpected error contacting the Rayern API'

  // Same rule as relay(): a 401/403 produced while contacting Rayern (login or
  // proxy) belongs to the SERVICE ACCOUNT, never to the operator's dashboard
  // session. Re-emitting it as 401 is what signed admins out of pages whose data
  // is proxied. Report it as an integration failure with its own code.
  const upstreamAuth = raw === 401 || raw === 403
  const status = upstreamAuth ? 502 : Number.isFinite(raw) && raw >= 400 && raw < 600 ? raw : 502
  const code = upstreamAuth
    ? raw === 401
      ? 'RAYERN_ADMIN_UNAUTHENTICATED'
      : 'RAYERN_ADMIN_FORBIDDEN'
    : status === 503
      ? 'RAYERN_ADMIN_API_UNAVAILABLE'
      : 'RAYERN_UPSTREAM_ERROR'
  res.status(status).json({
    success: false,
    error: { code, message, ...(upstreamAuth ? { upstreamStatus: raw } : {}) },
  })
}

/* ------------------------------- Validation -------------------------------- */

const Plan = z.enum(['starter', 'pro', 'business', 'premium'])
const SubscriptionStatus = z.enum(['none', 'active', 'non_renewing', 'past_due', 'canceled', 'expired'])

/**
 * Audience selector (contract §5.1). Zod strips anything outside this schema,
 * so a tampered body can never smuggle unknown fields upstream.
 */
const Audience = z.union([
  z.object({ type: z.literal('all_eligible') }),
  z.object({
    type: z.literal('filters'),
    plan: Plan.optional(),
    subscriptionStatus: SubscriptionStatus.optional(),
  }),
  z.object({
    type: z.literal('manual_emails'),
    emails: z
      .array(z.string().trim().min(3).max(254))
      .min(1)
      .max(500)
      .transform((emails) => [...new Set(emails.map((e) => e.toLowerCase()))]),
  }),
])

const UsersQuery = z.object({
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  plan: Plan.optional(),
  subscriptionStatus: SubscriptionStatus.optional(),
  consent: z.enum(['opted_in', 'opted_out']).optional(),
})

/**
 * Feedback review queue (Rayern `src/routes/adminRoutes.js` + feedbackController).
 * `category` is one of Rayern's four stored feedback types, `status` is the
 * review state, and sorting is `<field>:<dir>`; there is no free-text search
 * upstream, so none is offered here.
 */
const FeedbackCategory = z.enum(['General feedback', 'Feature request', 'Bug report', 'Something is confusing'])
const FeedbackStatus = z.enum(['open', 'reviewed', 'resolved'])

const FeedbackQuery = z.object({
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  category: FeedbackCategory.optional(),
  status: FeedbackStatus.optional(),
  sort: z
    .string()
    .regex(/^(createdAt|updatedAt):(asc|desc)$/)
    .optional(),
})

const FeedbackUpdateBody = z.object({ status: FeedbackStatus })

/** Mongo ObjectId, exactly as Rayern validates it. */
const FeedbackId = z.string().regex(/^[0-9a-fA-F]{24}$/)

const PreviewBody = z.object({ audience: Audience })

const SendBody = z.object({
  subject: z.string().trim().min(1).max(200),
  bodyHtml: z.string().min(1).max(100_000),
  bodyText: z.string().max(200_000).optional(),
  audience: Audience,
  idempotencyKey: z.string().min(8).max(128).optional(),
})

/* --------------------------------- Routes ---------------------------------- */

router.get('/admin/users', requireAuth, requireAdmin, async (req, res) => {
  try {
    const parsed = UsersQuery.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Invalid admin-users query (page ≥ 1, limit 1–100, plan/subscriptionStatus/consent from the contract enums)',
        },
      })
      return
    }
    const params = new URLSearchParams()
    if (parsed.data.page !== undefined) params.set('page', String(parsed.data.page))
    if (parsed.data.limit !== undefined) params.set('limit', String(parsed.data.limit))
    if (parsed.data.plan !== undefined) params.set('plan', parsed.data.plan)
    if (parsed.data.subscriptionStatus !== undefined) params.set('subscriptionStatus', parsed.data.subscriptionStatus)
    if (parsed.data.consent !== undefined) params.set('consent', parsed.data.consent)
    const qs = params.toString()
    relay(res, await forwardToRayern('GET', `/api/v1/admin/users${qs ? `?${qs}` : ''}`))
  } catch (err) {
    relayError(res, err)
  }
})

router.get('/admin/feedback/summary', requireAuth, requireAdmin, async (_req, res) => {
  try {
    relay(res, await forwardToRayern('GET', '/api/v1/admin/feedback/summary'))
  } catch (err) {
    relayError(res, err)
  }
})

router.get('/admin/feedback', requireAuth, requireAdmin, async (req, res) => {
  try {
    const parsed = FeedbackQuery.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message:
            'Invalid feedback query (page ≥ 1, limit 1–100, category from Rayern\'s feedback types, status open|reviewed|resolved, sort createdAt|updatedAt:asc|desc)',
        },
      })
      return
    }
    const params = new URLSearchParams()
    for (const key of ['page', 'limit', 'category', 'status', 'sort'] as const) {
      const value = parsed.data[key]
      if (value !== undefined) params.set(key, String(value))
    }
    const qs = params.toString()
    relay(res, await forwardToRayern('GET', `/api/v1/admin/feedback${qs ? `?${qs}` : ''}`))
  } catch (err) {
    relayError(res, err)
  }
})

/**
 * Status transition only — the single mutation Rayern supports on feedback.
 *
 * The audit record stores the id and the new status. It deliberately does not
 * contain the category or the message: audit rows are searchable and exportable
 * from the Audit page, and feedback bodies are customer content that must never
 * surface there.
 */
router.patch('/admin/feedback/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = FeedbackId.safeParse(req.params.id)
    const body = FeedbackUpdateBody.safeParse(req.body)
    if (!id.success || !body.success) {
      res.status(400).json({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Body must be { status: "open" | "reviewed" | "resolved" } and the id must be a 24-character hex identifier',
        },
      })
      return
    }

    const upstream = await forwardToRayern('PATCH', `/api/v1/admin/feedback/${id.data}`, body.data)

    // Only a confirmed upstream change is audited; a rejected transition leaves
    // the audit trail untouched so it reflects what actually happened.
    if (upstream.status >= 200 && upstream.status < 300) {
      try {
        await recordAudit(
          req.admin ? adminActor(req.admin) : 'unknown-admin',
          'admin',
          'feedback.status_update',
          id.data,
          { status: body.data.status },
        )
      } catch {
        // Audit bookkeeping never fails a completed administrative action.
      }
    }

    relay(res, upstream)
  } catch (err) {
    relayError(res, err)
  }
})

router.post('/admin/campaigns/preview', requireAuth, requireAdmin, async (req, res) => {
  try {
    const parsed = PreviewBody.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Body must be { audience } with a contract audience selector' },
      })
      return
    }
    relay(res, await forwardToRayern('POST', '/api/v1/admin/campaigns/preview', { audience: parsed.data.audience }))
  } catch (err) {
    relayError(res, err)
  }
})

router.post('/admin/campaigns/send', requireAuth, requireAdmin, requireReauth, async (req, res) => {
  try {
    const parsed = SendBody.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Body must be { subject (≤200), bodyHtml (≤100000), audience, idempotencyKey? (≥8 chars) }',
        },
      })
      return
    }
    // Idempotency travels in the body (contract §5.3) so Rayern replays a
    // duplicate send instead of dispatching twice.
    const upstream = await forwardToRayern('POST', '/api/v1/admin/campaigns/send', parsed.data)
    if (upstream.status >= 200 && upstream.status < 300) {
      // Subject line and audience type only — never the body or recipient emails.
      await recordAudit(
        req.admin ? adminActor(req.admin) : 'unknown-admin',
        'admin',
        'campaign.sent',
        'campaign',
        { subject: parsed.data.subject, audienceType: parsed.data.audience.type },
      ).catch(() => undefined)
    }
    relay(res, upstream)
  } catch (err) {
    relayError(res, err)
  }
})

/* --------------------------- Admin controls (new) -------------------------- */

/** Mongo ObjectId, exactly as Rayern validates it. */
const ObjectId = z.string().regex(/^[0-9a-fA-F]{24}$/)

const ReasonBody = z.object({ reason: z.string().trim().min(3).max(500) })

const RefundCreateBody = z.object({
  paymentId: ObjectId.optional(),
  paymentReference: z.string().trim().min(1).max(160).optional(),
  amountMinor: z.number().int().min(1).optional(),
  reason: z.string().trim().max(500).optional(),
  confirm: z.literal(true),
  idempotencyKey: z.string().trim().min(8).max(128),
}).strict().refine(
  (d) => (d.paymentId != null) !== (d.paymentReference != null),
  { message: 'Provide exactly one of paymentId or paymentReference.', path: ['paymentId'] },
)

const RefundListQuery = z.object({
  paymentReference: z.string().trim().min(1).max(160).optional(),
  status: z.enum(['pending', 'processing', 'processed', 'success', 'failed']).optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
})

const AuditQuery = z.object({
  action: z.string().trim().min(1).max(120).optional(),
  actorEmail: z.string().trim().toLowerCase().email().optional(),
  targetType: z.string().trim().min(1).max(80).optional(),
  targetId: z.string().trim().min(1).max(120).optional(),
  from: z.string().trim().optional(),
  to: z.string().trim().optional(),
  page: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
})

const FeatureFlagSetBody = z.object({
  enabled: z.boolean(),
  description: z.string().trim().max(500).optional(),
  confirm: z.literal(true),
}).strict()

const SupportCodeIssueBody = z.object({
  accountEmail: z.string().trim().toLowerCase().email(),
  planId: z.enum(['pro', 'business', 'premium']),
  monthlyAmountMinor: z.number().int().min(1).optional(),
  intervalAmountMinor: z.number().int().min(1).optional(),
  annualAmountMinor: z.number().int().min(1).optional(),
  currency: z.string().trim().regex(/^[A-Za-z]{3}$/).optional(),
  billingInterval: z.enum(['monthly', 'annual']).optional(),
  maxWorkspaces: z.number().int().min(1),
  maxTeamSeats: z.number().int().min(1),
  entitlements: z.record(z.string(), z.union([z.boolean(), z.number()])).optional(),
  additionalEntitlements: z.record(z.string(), z.union([z.boolean(), z.number()])).optional(),
  maxRedemptions: z.number().int().min(1).optional(),
  expiresAt: z.string().trim().min(1).nullable().optional(),
  customPlanRequestId: ObjectId.optional(),
}).strict().refine(
  (d) => d.monthlyAmountMinor != null || d.intervalAmountMinor != null || d.annualAmountMinor != null,
  { message: 'A custom price is required', path: ['monthlyAmountMinor'] },
)

/* --- User inspection (read-only) --- */
router.get('/admin/users/:id/inspection', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = ObjectId.safeParse(req.params.id)
    if (!id.success) {
      res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid user id' } })
      return
    }
    relay(res, await forwardToRayern('GET', `/api/v1/admin/users/${id.data}/inspection`))
  } catch (err) {
    relayError(res, err)
  }
})

/* --- Suspend / restore / password reset --- */
router.post('/admin/users/:id/suspend', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = ObjectId.safeParse(req.params.id)
    const body = ReasonBody.safeParse(req.body)
    if (!id.success || !body.success) {
      res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Body must be { reason } (3-500 chars) and id a 24-char hex id' } })
      return
    }
    relay(res, await forwardToRayern('POST', `/api/v1/admin/users/${id.data}/suspend`, body.data))
  } catch (err) {
    relayError(res, err)
  }
})

router.post('/admin/users/:id/restore', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = ObjectId.safeParse(req.params.id)
    const body = ReasonBody.safeParse(req.body)
    if (!id.success || !body.success) {
      res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Body must be { reason } (3-500 chars) and id a 24-char hex id' } })
      return
    }
    relay(res, await forwardToRayern('POST', `/api/v1/admin/users/${id.data}/restore`, body.data))
  } catch (err) {
    relayError(res, err)
  }
})

router.post('/admin/users/:id/send-password-reset', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = ObjectId.safeParse(req.params.id)
    if (!id.success) {
      res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid user id' } })
      return
    }
    relay(res, await forwardToRayern('POST', `/api/v1/admin/users/${id.data}/send-password-reset`))
  } catch (err) {
    relayError(res, err)
  }
})

/* --- Support codes --- */
router.get('/admin/support-codes', requireAuth, requireAdmin, async (_req, res) => {
  try {
    relay(res, await forwardToRayern('GET', '/api/v1/admin/support-codes'))
  } catch (err) {
    relayError(res, err)
  }
})

router.post('/admin/support-codes', requireAuth, requireAdmin, async (req, res) => {
  try {
    const parsed = SupportCodeIssueBody.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid support code issue payload' } })
      return
    }
    relay(res, await forwardToRayern('POST', '/api/v1/admin/support-codes', parsed.data))
  } catch (err) {
    relayError(res, err)
  }
})

router.post('/admin/support-codes/:id/deactivate', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = ObjectId.safeParse(req.params.id)
    if (!id.success) {
      res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid support code id' } })
      return
    }
    relay(res, await forwardToRayern('POST', `/api/v1/admin/support-codes/${id.data}/deactivate`))
  } catch (err) {
    relayError(res, err)
  }
})

/* --- Refunds --- */
router.get('/admin/refunds', requireAuth, requireAdmin, async (req, res) => {
  try {
    const parsed = RefundListQuery.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid refunds query' } })
      return
    }
    const params = new URLSearchParams()
    if (parsed.data.paymentReference !== undefined) params.set('paymentReference', parsed.data.paymentReference)
    if (parsed.data.status !== undefined) params.set('status', parsed.data.status)
    if (parsed.data.page !== undefined) params.set('page', String(parsed.data.page))
    if (parsed.data.limit !== undefined) params.set('limit', String(parsed.data.limit))
    const qs = params.toString()
    relay(res, await forwardToRayern('GET', `/api/v1/admin/refunds${qs ? `?${qs}` : ''}`))
  } catch (err) {
    relayError(res, err)
  }
})

router.post('/admin/refunds', requireAuth, requireAdmin, async (req, res) => {
  try {
    const parsed = RefundCreateBody.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid refund payload (confirm:true and idempotencyKey required)' } })
      return
    }
    relay(res, await forwardToRayern('POST', '/api/v1/admin/refunds', parsed.data))
  } catch (err) {
    relayError(res, err)
  }
})

/* --- Audit log --- */
router.get('/admin/audit', requireAuth, requireAdmin, async (req, res) => {
  try {
    const parsed = AuditQuery.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid audit query' } })
      return
    }
    const params = new URLSearchParams()
    for (const key of ['action', 'actorEmail', 'targetType', 'targetId', 'from', 'to'] as const) {
      const value = parsed.data[key]
      if (value !== undefined) params.set(key, String(value))
    }
    if (parsed.data.page !== undefined) params.set('page', String(parsed.data.page))
    if (parsed.data.limit !== undefined) params.set('limit', String(parsed.data.limit))
    const qs = params.toString()
    relay(res, await forwardToRayern('GET', `/api/v1/admin/audit${qs ? `?${qs}` : ''}`))
  } catch (err) {
    relayError(res, err)
  }
})

/* --- Feature flags --- */
router.get('/admin/feature-flags', requireAuth, requireAdmin, async (_req, res) => {
  try {
    relay(res, await forwardToRayern('GET', '/api/v1/admin/feature-flags'))
  } catch (err) {
    relayError(res, err)
  }
})

router.put('/admin/feature-flags/:key', requireAuth, requireAdmin, async (req, res) => {
  try {
    const parsed = FeatureFlagSetBody.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: 'Body must be { enabled, confirm:true, description? }' } })
      return
    }
    relay(res, await forwardToRayern('PUT', `/api/v1/admin/feature-flags/${encodeURIComponent(req.params.key)}`, parsed.data))
  } catch (err) {
    relayError(res, err)
  }
})

export default router
