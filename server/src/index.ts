/**
 * Rayern Admin Dashboard backend — entrypoint.
 *
 * Completely separate from the Rayern application. Serves the dashboard API
 * and (in production) the compiled dashboard frontend from /dist.
 *
 * Data flow with Rayern (never bidirectional):
 *  - Aggregates (accounts/workspaces/billing) arrive via the dashboard-side
 *    pull-sync worker (rayernSync.ts), which outbound-GETs the configured
 *    Rayern endpoint with the monitoring token. Rayern never calls this API.
 *  - The browser never talks to Rayern directly: `/api/v1/admin/users` and
 *    `/api/v1/admin/campaigns/*` are proxied server-side to Rayern
 *    (routes/rayernAdmin.ts) with the configured Rayern admin service
 *    account; consent and authorization are still enforced by Rayern.
 */
import express from 'express'
import cors from 'cors'
import { buildCorsOptions } from './cors'
import helmet from 'helmet'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import bcrypt from 'bcryptjs'
import { config, rayernSyncEnabled } from './config'
import { SERVER_VERSION } from './version'
import {
  initDb,
  pool,
  isDbReady,
  setDbReady,
  startEmbeddedDbIfConfigured,
  assertProductionDatabaseConfigured,
} from './db'
import { authenticate, requireAdmin, rateLimit } from './auth'
import { recordAudit } from './audit'
import { ensureStableJwtSecret } from './jwtSecret'

import authRoutes from './routes/auth'
import unsubscribeRoutes from './routes/unsubscribe'
import usersRoutes from './routes/users'
import workspacesRoutes from './routes/workspaces'
import platformMetricsRoutes from './routes/platformMetrics'
import emailsRoutes from './routes/emails'
import systemRoutes from './routes/system'
import errorsRoutes from './routes/errors'
import observabilityRoutes from './routes/observability'
import auditRoutes from './routes/audit'
import marketingRoutes from './routes/marketing'
import rayernAdminRoutes from './routes/rayernAdmin'
import rayernInternalRoutes from './routes/rayernInternal'
import rayernPushRoutes from './routes/rayernPush'
import rollbackRoutes from './routes/rollback'
import adminsRoutes from './routes/admins'
import { metricsRouter, METRICS_EXEMPT_PATHS } from './routes/metrics'
import { startSyncWorker } from './rayernSync'
import { initTelemetry, telemetryMiddleware } from './telemetry'
import { correlationMiddleware } from './requestContext'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// OpenTelemetry + local telemetry pipeline: optional, env-configured, and
// fail-safe (a telemetry problem can never stop the API from starting).
// Must initialize before the first database query so the pg patch is active.
initTelemetry()

const app = express()
app.set('trust proxy', 1)
app.disable('x-powered-by')

// First middleware: spans every request (incl. preflight/static/404/401) and
// provides the parent context for downstream DB and internal spans.
app.use(telemetryMiddleware)
// Correlation IDs + request/outbound-Rayern tracing for Update flow diagnosis.
app.use(correlationMiddleware)

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        fontSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'self'"],
      },
    },
    crossOriginEmbedderPolicy: false,
  }),
)

app.use(cors(buildCorsOptions(config.corsOrigins)))

app.use(express.json({ limit: '1mb' }))
// Global 300/min/IP limiter. The metrics endpoints are exempt by exact path
// (contract §7) so the dashboard can refresh them freely; every other route —
// including similarly-named paths — stays limited.
app.use(rateLimit({ windowMs: 60_000, max: 300, key: 'global', exemptPaths: [...METRICS_EXEMPT_PATHS, '/internal/dashboard/rayern-snapshot'] }))

/* --------------------------------- Routes --------------------------------- */

app.get('/healthz', async (_req, res) => {
  let db = false
  try {
    await pool.query('SELECT 1')
    db = true
  } catch {
    db = false
  }
  res.json({ ok: true, db, version: SERVER_VERSION, uptimeSec: Math.floor(process.uptime()) })
})

// Parses/verifies the admin JWT when present. Never rejects on its own — the
// route guards below answer 401/403.
app.use(authenticate)

app.use('/auth', authRoutes)
// Public unsubscribe page API. No dashboard login: the signed token in the
// URL is the credential (see server/src/unsubscribe.ts).
app.use('/unsubscribe', unsubscribeRoutes)

// Metrics contract endpoints. The router carries its own guards per route:
//   GET /api/v1/admin/metrics         → requireAuth + requireAdmin (session)
//   GET /internal/dashboard-metrics   → requireMonitoringToken (service token)
// Both are mounted at root; the session route embeds its full contract path.
app.use(metricsRouter)
app.use(rayernPushRoutes)

// Rayern admin API proxy (contract §4/§5) — verbatim pass-through, server-side
// credentials only. Consent revalidation happens on Rayern's side.
app.use('/api/v1', rayernAdminRoutes)

// All data routes require an authenticated dashboard admin.
app.use('/users', requireAdmin, usersRoutes)
app.use('/workspaces', requireAdmin, workspacesRoutes)
app.use('/platform-metrics', requireAdmin, platformMetricsRoutes)
app.use('/emails', requireAdmin, emailsRoutes)
app.use('/system', requireAdmin, systemRoutes)
app.use('/errors', requireAdmin, errorsRoutes)
app.use('/observability', requireAdmin, observabilityRoutes)
app.use('/audit', requireAdmin, auditRoutes)
// Marketing (consent-gated campaign metrics/directory of the dashboard's own
// accounts) — same root-mounted, no-prefix convention as every other group.
app.use('/marketing', requireAdmin, marketingRoutes)
// Rayern instrumentation & monitoring (dashboard-side view of the synced metric
// blocks, plus server-to-server access to Rayern's monitoring-token endpoints).
// Admin-only; the monitoring token never reaches the browser.
app.use('/rayern', requireAdmin, rayernInternalRoutes)
// Rayern deployment rollback (Render backend, Vercel frontend). Admin-only;
// provider credentials stay on this server and never reach the browser.
app.use('/rollback', requireAdmin, rollbackRoutes)
// Dashboard operator management (list, disable, re-enable). Admin-only.
app.use('/admins', requireAdmin, adminsRoutes)

/* ------------------------------ Static SPA -------------------------------- */

const distDir = path.resolve(__dirname, '../..', 'dist')
if (config.serveStatic) {
  app.use(express.static(distDir))
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/auth') || req.path === '/healthz') {
      next()
      return
    }
    res.sendFile(path.join(distDir, 'index.html'))
  })
}

/* ------------------------------- Errors ----------------------------------- */

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' })
})

// eslint-disable-next-line @typescript-eslint/no-unused-vars
app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err instanceof Error && err.message === 'Not allowed by CORS') {
    res.status(403).json({ error: 'Origin not allowed' })
    return
  }
  if (err && typeof err === 'object' && 'type' in err && (err as { type: string }).type === 'entity.too.large') {
    res.status(413).json({ error: 'Payload too large' })
    return
  }
  if (err && typeof err === 'object' && 'type' in err && (err as { type: string }).type === 'entity.parse.failed') {
    res.status(400).json({ error: 'Invalid JSON body' })
    return
  }
  console.error('[dashboard-api] unhandled error:', err)
  res.status(500).json({ error: 'Internal server error' })
})

/* ------------------------------ Bootstrap --------------------------------- */

async function bootstrapAdmin(): Promise<void> {
  if (!config.bootstrap.email || !config.bootstrap.password) return
  const email = config.bootstrap.email.toLowerCase()
  const existing = await pool.query('SELECT id FROM admin_users WHERE email = $1', [email])
  if (existing.rows.length > 0) return
  const hash = await bcrypt.hash(config.bootstrap.password, 12)
  await pool.query('INSERT INTO admin_users (name, email, password_hash, role) VALUES ($1, $2, $3, $4)', [
    config.bootstrap.name,
    email,
    hash,
    'admin',
  ])
  await recordAudit(config.bootstrap.email, 'system', 'admin.created', config.bootstrap.email, {})
  console.log(`[dashboard-api] bootstrap admin created: ${email}`)
}

async function start(): Promise<void> {
  // Fail fast and clearly: a production deployment without DATABASE_URL must
  // never start on the in-memory development database (it would silently lose
  // all data on the next restart). No degraded-mode fallback here.
  try {
    assertProductionDatabaseConfigured()
  } catch (err) {
    console.error(`[dashboard-api] FATAL: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }

  try {
    await startEmbeddedDbIfConfigured()
    await initDb()
    setDbReady(true)
    // A token must keep verifying across restarts and instances. When
    // ADMIN_JWT_SECRET is unset the generated secret is persisted once instead
    // of changing on every boot (see jwtSecret.ts). Never fatal.
    try {
      const secret = await ensureStableJwtSecret()
      if (secret.source !== 'environment') {
        console.log(
          `[dashboard-api] ADMIN_JWT_SECRET is not set — reusing the persisted generated secret (${secret.source}). Set it explicitly in production.`,
        )
      }
    } catch (err) {
      console.error(
        '[dashboard-api] could not persist the generated JWT secret; sessions will end on restart:',
        err instanceof Error ? err.message : err,
      )
    }
    await bootstrapAdmin()
  } catch (err) {
    setDbReady(false)
    console.error('[dashboard-api] database init failed — running in degraded mode:', err)
  }

  app.listen(config.port, () => {
    console.log(`[dashboard-api] listening on port ${config.port} (db: ${isDbReady() ? 'ready' : 'degraded'})`)
  })

  // This dashboard owns NO snapshot schedule. Scheduled triggering belongs to
  // the GitHub Actions workflow in the Rayern repository, which wakes Rayern and
  // has Rayern push its snapshot to the ingestion endpoint below. The only
  // background worker here is the explicitly opt-in legacy pull fallback.
  if (isDbReady()) {
    if (config.rayern.pullFallbackEnabled || rayernSyncEnabled()) {
      console.log('[dashboard-sync] legacy pull-sync fallback enabled')
      startSyncWorker()
    } else {
      console.log('[dashboard-sync] push ingestion awaiting snapshots — no dashboard-side scheduler is running')
    }
  }
}

void start()

export default app
