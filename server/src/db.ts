import { Pool } from 'pg'
import { config, rayernSyncEnabled } from './config'

export const USING_EMBEDDED_DB = !config.databaseUrl

export const EMBEDDED_PG_PORT = Number(process.env.EMBEDDED_PG_PORT ?? 54329)

export const pool = new Pool({
  connectionString: config.databaseCaCert
    ? stripSslModeParam(config.databaseUrl || `postgres://postgres:postgres@127.0.0.1:${EMBEDDED_PG_PORT}/admin`)
    : config.databaseUrl || `postgres://postgres:postgres@127.0.0.1:${EMBEDDED_PG_PORT}/admin`,
  max: USING_EMBEDDED_DB ? 1 : 10,
  idleTimeoutMillis: 30_000,
  ...(config.databaseCaCert
    ? { ssl: { ca: normalizePem(config.databaseCaCert), rejectUnauthorized: true } }
    : {}),
})

function stripSslModeParam(connectionString: string): string {
  try {
    const url = new URL(connectionString)
    for (const key of ['sslmode', 'ssl', 'sslrootcert', 'sslcert', 'sslkey']) {
      url.searchParams.delete(key)
    }
    return url.toString()
  } catch {
    return connectionString
  }
}

function normalizePem(pem: string): string {
  const decoded = pem.includes('\\n') && !pem.includes('\n') ? pem.replace(/\\n/g, '\n') : pem
  return decoded.endsWith('\n') ? decoded : `${decoded}\n`
}

export let dbReady = false
export function setDbReady(ready: boolean): void {
  dbReady = ready
}
export function isDbReady(): boolean {
  return dbReady
}

/**
 * Production must never fall back to the in-memory development database.
 *
 * PGlite is an in-memory Postgres used for zero-config local development: its
 * contents vanish on restart. In production that would silently discard every
 * snapshot, audit event and email record, and make ingestion appear to work
 * while nothing is durable. This check fails fast and loudly instead.
 *
 * Reads process.env directly (rather than the import-time `config` object) so
 * the guard can be tested without reloading modules.
 */
export function assertProductionDatabaseConfigured(): void {
  if (process.env.NODE_ENV !== 'production') return
  const url = process.env.DATABASE_URL?.trim() ?? ''
  if (url) return
  throw new Error(
    'DATABASE_URL is required in production. Refusing to start with the in-memory development database: ' +
      'snapshots, audit events and settings would not survive a restart. Set DATABASE_URL (and DATABASE_CA_CERT ' +
      'for a managed provider) and restart the service.',
  )
}

export async function startEmbeddedDbIfConfigured(): Promise<void> {
  if (!USING_EMBEDDED_DB) return
  const [{ PGlite }, { PGLiteSocketServer }] = await Promise.all([
    import('@electric-sql/pglite'),
    import('@electric-sql/pglite-socket'),
  ])
  const pg = await PGlite.create('memory://')
  const server = new PGLiteSocketServer({ db: pg, host: '127.0.0.1', port: EMBEDDED_PG_PORT, maxConnections: 8 })
  await server.start()
  console.log(`[dashboard-api] embedded Postgres (PGlite) listening on 127.0.0.1:${EMBEDDED_PG_PORT} (dev mode)`)
}

export async function query<T = unknown>(text: string, params: unknown[] = []): Promise<T[]> {
  const res = await pool.query(text, params as never[])
  return res.rows as T[]
}

/**
 * Minimal query executor. Everything that writes is written against this
 * interface so the same code can run inside a transaction or not.
 */
export interface SqlExecutor {
  query<T = unknown>(text: string, params?: unknown[]): Promise<T[]>
}

/** Default executor — the pool, one statement at a time. */
export const db: SqlExecutor = {
  query: <T = unknown>(text: string, params: unknown[] = []) => query<T>(text, params),
}

/**
 * Runs `fn` inside a single database transaction.
 *
 * Snapshot ingestion uses this so a failure halfway through can never leave
 * sections from different snapshots presented as one consistent update: either
 * every section and the snapshot/status bookkeeping commits, or none does.
 */
export async function withTransaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const tx: SqlExecutor = {
      query: async <U = unknown>(text: string, params: unknown[] = []) => {
        const res = await client.query(text, params as never[])
        return res.rows as U[]
      },
    }
    const result = await fn(tx)
    await client.query('COMMIT')
    return result
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // The connection may already be gone; the original error is what matters.
    }
    throw err
  } finally {
    client.release()
  }
}

let initialized = false

/**
 * Optional monitoring measurements must be nullable in every environment.
 *
 * Rayern reports `uptimePct30d: null` when monitoring history is insufficient
 * (and `latencyMsP50`/`latencyMsP95: null` when there are no samples). Those
 * NULLs are meaningful — "not measured" is NOT 0% uptime or 0ms latency — so
 * the column contract accepts them and the API/UI preserve the distinction.
 *
 * This runs as an isolated, introspecting migration rather than a blind ALTER:
 *  - a database created before the column was nullable is repaired on boot;
 *  - a database that still rejects NULL (because this migration could not run
 *    yet) is detected rather than assumed;
 *  - existing rows are never rewritten, so measured values (including a real
 *    0) are left exactly as stored;
 *  - a failure is reported but does not abort the remaining schema setup.
 */
export async function ensureServiceHealthMetricsNullable(): Promise<{
  ok: boolean
  repaired: string[]
  errors: string[]
}> {
  const repaired: string[] = []
  const errors: string[] = []
  const columns = ['uptime_pct_30d', 'latency_p50', 'latency_p95']
  try {
    const rows = await query<{ column_name: string; is_nullable: string }>(
      `SELECT column_name, is_nullable
       FROM information_schema.columns
       WHERE table_schema = current_schema()
         AND table_name = 'service_health'
         AND column_name = ANY($1)`,
      [columns],
    )
    for (const column of columns) {
      const info = rows.find((r) => r.column_name === column)
      if (!info) continue
      if (info.is_nullable === 'YES') continue
      await query(`ALTER TABLE service_health ALTER COLUMN ${column} DROP NOT NULL`)
      await query(`ALTER TABLE service_health ALTER COLUMN ${column} DROP DEFAULT`)
      repaired.push(column)
      console.log(`[dashboard-api] migration: service_health.${column} is now nullable (was NOT NULL)`)
    }
    // Enforce the valid range for NEW rows without rewriting or rejecting
    // pre-existing production data (`NOT VALID` skips the historical scan).
    await query(`ALTER TABLE service_health DROP CONSTRAINT IF EXISTS service_health_uptime_pct_30d_range`)
    await query(
      `ALTER TABLE service_health ADD CONSTRAINT service_health_uptime_pct_30d_range
         CHECK (uptime_pct_30d IS NULL OR (uptime_pct_30d >= 0 AND uptime_pct_30d <= 100)) NOT VALID`,
    )
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    errors.push(message)
    console.error(`[dashboard-api] migration failed (service_health nullable metrics): ${message}`)
  }
  return { ok: errors.length === 0, repaired, errors }
}

export async function initDb(): Promise<void> {
  if (initialized) return
  initialized = true

  await query(`
    CREATE TABLE IF NOT EXISTS admin_users (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name          TEXT NOT NULL,
      email         TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role          TEXT NOT NULL DEFAULT 'admin',
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `)

  // Operator session + second-factor + disable columns (added in place so
  // existing deployments migrate on boot without data loss).
  await query(`ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS disabled_at TIMESTAMPTZ`)
  await query(`ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS totp_enabled BOOLEAN NOT NULL DEFAULT false`)
  await query(`ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS totp_secret TEXT`)
  await query(`ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS totp_pending_secret TEXT`)
  await query(`ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS totp_last_step BIGINT`)
  await query(`ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS totp_enrolled_at TIMESTAMPTZ`)

  // Server-side revocable operator sessions. Every authenticated dashboard
  // request checks the row, so revocation takes effect immediately.
  await query(`
    CREATE TABLE IF NOT EXISTS admin_sessions (
      id          UUID PRIMARY KEY,
      admin_id    UUID NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at  TIMESTAMPTZ NOT NULL,
      revoked_at  TIMESTAMPTZ,
      reauth_at   TIMESTAMPTZ,
      ip          TEXT NOT NULL DEFAULT '',
      user_agent  TEXT NOT NULL DEFAULT ''
    )
  `)
  await query(`CREATE INDEX IF NOT EXISTS idx_admin_sessions_admin ON admin_sessions (admin_id)`)
  await query(`CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires ON admin_sessions (expires_at)`)

  // Cross-instance rollback lock: one row, claimed atomically, expires so a
  // crashed instance can never block rollback forever.
  await query(`
    CREATE TABLE IF NOT EXISTS rollback_locks (
      id          INTEGER PRIMARY KEY CHECK (id = 1),
      owner       TEXT NOT NULL,
      acquired_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at  TIMESTAMPTZ NOT NULL
    )
  `)

  await query(`
    CREATE TABLE IF NOT EXISTS accounts (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name          TEXT NOT NULL,
      email         TEXT UNIQUE NOT NULL,
      verification  TEXT NOT NULL DEFAULT 'unverified'
                    CHECK (verification IN ('verified','unverified','pending')),
      status        TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active','suspended','closed')),
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `)

  await query(`
    CREATE TABLE IF NOT EXISTS workspaces (
      id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name         TEXT NOT NULL,
      member_count INTEGER NOT NULL DEFAULT 1 CHECK (member_count >= 0),
      plan         TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free','pro','team')),
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `)

  await query(`
    CREATE TABLE IF NOT EXISTS emails (
      id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      resend_id   TEXT,
      from_addr   TEXT NOT NULL,
      to_addrs    TEXT[] NOT NULL,
      cc_addrs    TEXT[] NOT NULL DEFAULT '{}',
      bcc_addrs   TEXT[] NOT NULL DEFAULT '{}',
      subject     TEXT NOT NULL,
      body        TEXT NOT NULL DEFAULT '',
      body_type   TEXT NOT NULL DEFAULT 'text',
      type        TEXT NOT NULL DEFAULT 'update'
                  CHECK (type IN ('update','announcement','promotion','notice')),
      status      TEXT NOT NULL DEFAULT 'sent'
                  CHECK (status IN ('queued','sent','delivered','failed','bounced')),
      sent_at     TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `)

  await query(`ALTER TABLE emails ADD COLUMN IF NOT EXISTS body TEXT NOT NULL DEFAULT ''`)
  await query(`ALTER TABLE emails ADD COLUMN IF NOT EXISTS body_type TEXT NOT NULL DEFAULT 'text'`)

  await query(`ALTER TABLE emails ADD COLUMN IF NOT EXISTS idempotency_key TEXT`)
  await query(`ALTER TABLE emails ADD COLUMN IF NOT EXISTS send_group_id TEXT`)
  await query(`ALTER TABLE emails ADD COLUMN IF NOT EXISTS message_count INTEGER NOT NULL DEFAULT 1`)
  await query(`ALTER TABLE emails ADD COLUMN IF NOT EXISTS batch_count INTEGER NOT NULL DEFAULT 0`)
  await query(`ALTER TABLE emails ADD COLUMN IF NOT EXISTS provider_message_id TEXT`)
  await query(`ALTER TABLE emails DROP CONSTRAINT IF EXISTS emails_status_check`)
  await query(`ALTER TABLE emails ADD CONSTRAINT emails_status_check CHECK (status IN ('queued','sent','delivered','accepted','uncertain','failed','bounced'))`)
  await query(`UPDATE emails SET status = 'accepted' WHERE status = 'sent' AND batch_count = 0 AND message_count = 1`)
  await query(`UPDATE emails SET provider_message_id = resend_id WHERE provider_message_id IS NULL AND resend_id IS NOT NULL AND resend_id <> ''`)
  await query(`ALTER TABLE emails ADD COLUMN IF NOT EXISTS group_meta JSONB`)
  await query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_emails_provider_message_id ON emails (provider_message_id) WHERE provider_message_id IS NOT NULL`)
  await query(`CREATE INDEX IF NOT EXISTS idx_emails_status_sent ON emails (status, sent_at)`)

  await query(`CREATE TABLE IF NOT EXISTS marketing_consent (
      account_id UUID PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
      status     TEXT NOT NULL CHECK (status IN ('opted_in','opted_out')),
      source     TEXT NOT NULL DEFAULT 'admin' CHECK (source IN ('admin','sync')),
      updated_by TEXT NOT NULL DEFAULT '',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`)
  await query(`CREATE INDEX IF NOT EXISTS idx_marketing_consent_status ON marketing_consent (status)`)

  await query(`CREATE TABLE IF NOT EXISTS marketing_campaigns (
      id                UUID PRIMARY KEY,
      subject           TEXT NOT NULL,
      body_type         TEXT NOT NULL DEFAULT 'text' CHECK (body_type IN ('text','html')),
      type              TEXT NOT NULL DEFAULT 'promotion' CHECK (type IN ('update','announcement','promotion','notice')),
      audience_count    INTEGER NOT NULL DEFAULT 0 CHECK (audience_count >= 0),
      provider_messages INTEGER NOT NULL DEFAULT 0,
      batch_count       INTEGER NOT NULL DEFAULT 0,
      status            TEXT NOT NULL DEFAULT 'sent' CHECK (status IN ('sent','queued')),
      sent_by           TEXT NOT NULL DEFAULT '',
      sent_at           TIMESTAMPTZ NOT NULL DEFAULT now()
    )`)
  await query(`CREATE INDEX IF NOT EXISTS idx_marketing_campaigns_sent ON marketing_campaigns (sent_at)`)

  await query(`CREATE TABLE IF NOT EXISTS rayern_sync_state (
      key         TEXT PRIMARY KEY,
      payload     JSONB NOT NULL,
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    )`)

  await query(`CREATE TABLE IF NOT EXISTS sync_status (
      id                 INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      last_attempt_at    TIMESTAMPTZ,
      last_success_at    TIMESTAMPTZ,
      last_failure_at    TIMESTAMPTZ,
      last_error         TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      enabled            BOOLEAN NOT NULL DEFAULT false,
      updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
    )`)

  await query(`CREATE TABLE IF NOT EXISTS errors (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      severity      TEXT NOT NULL CHECK (severity IN ('low','medium','high','critical')),
      service       TEXT NOT NULL,
      endpoint      TEXT NOT NULL DEFAULT '',
      method        TEXT NOT NULL DEFAULT '',
      status_code   INTEGER NOT NULL DEFAULT 0,
      message       TEXT NOT NULL,
      trace_id      TEXT,
      count         INTEGER NOT NULL DEFAULT 1,
      first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    )`)

  // Durable, non-secret configuration the API derives for itself. Currently one
  // row: the generated admin JWT secret, so sessions survive a restart or a
  // second instance when ADMIN_JWT_SECRET is not set (see jwtSecret.ts).
  await query(`CREATE TABLE IF NOT EXISTS dashboard_settings (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`)

  await query(`CREATE TABLE IF NOT EXISTS audit_events (
      id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      actor      TEXT NOT NULL,
      actor_kind TEXT NOT NULL DEFAULT 'admin' CHECK (actor_kind IN ('admin','system')),
      action     TEXT NOT NULL,
      target     TEXT NOT NULL DEFAULT '',
      metadata   JSONB NOT NULL DEFAULT '{}',
      timestamp  TIMESTAMPTZ NOT NULL DEFAULT now()
    )`)

  await query(`CREATE TABLE IF NOT EXISTS service_health (
      service          TEXT NOT NULL,
      kind             TEXT NOT NULL,
      status           TEXT NOT NULL DEFAULT 'healthy' CHECK (status IN ('healthy','degraded','failing')),
      uptime_pct_30d   NUMERIC,
      latency_p50      NUMERIC,
      latency_p95      NUMERIC,
      last_incident_at TIMESTAMPTZ,
      PRIMARY KEY (service, kind)
    )`)
  // Repair pre-existing databases immediately, before anything writes a
  // snapshot: an environment created with NOT NULL columns would otherwise
  // reject a valid snapshot carrying an unmeasured uptime value.
  await ensureServiceHealthMetricsNullable()

  await query(`CREATE TABLE IF NOT EXISTS request_log (
      id          BIGSERIAL PRIMARY KEY,
      time        TIMESTAMPTZ NOT NULL DEFAULT now(),
      method      TEXT NOT NULL DEFAULT '',
      endpoint    TEXT NOT NULL DEFAULT '',
      status_code INTEGER NOT NULL DEFAULT 0,
      duration_ms NUMERIC NOT NULL DEFAULT 0
    )`)

  await query(`CREATE TABLE IF NOT EXISTS service_telemetry (
      service        TEXT PRIMARY KEY,
      request_count  BIGINT NOT NULL DEFAULT 0,
      error_rate_pct NUMERIC NOT NULL DEFAULT 0,
      p50            NUMERIC NOT NULL DEFAULT 0,
      p95            NUMERIC NOT NULL DEFAULT 0,
      p99            NUMERIC NOT NULL DEFAULT 0,
      status         TEXT NOT NULL DEFAULT 'healthy' CHECK (status IN ('healthy','degraded','failing')),
      updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
    )`)

  await query(`CREATE TABLE IF NOT EXISTS trace_spans (
      id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      trace_id       TEXT NOT NULL,
      span_id        TEXT NOT NULL,
      parent_span_id TEXT,
      service        TEXT NOT NULL,
      operation      TEXT NOT NULL,
      start_time     TIMESTAMPTZ NOT NULL DEFAULT now(),
      duration_ms    NUMERIC NOT NULL DEFAULT 0,
      status_code    INTEGER NOT NULL DEFAULT 0,
      has_error      BOOLEAN NOT NULL DEFAULT false
    )`)

  await query(`CREATE TABLE IF NOT EXISTS slow_operations (
      id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      service      TEXT NOT NULL,
      operation    TEXT NOT NULL,
      p95          NUMERIC NOT NULL DEFAULT 0,
      occurrences  BIGINT NOT NULL DEFAULT 0,
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (service, operation)
    )`)

  await query(`CREATE TABLE IF NOT EXISTS span_metrics (
      time           TIMESTAMPTZ NOT NULL DEFAULT now(),
      service        TEXT NOT NULL,
      request_count  BIGINT NOT NULL DEFAULT 0,
      error_count    BIGINT NOT NULL DEFAULT 0
    )`)

  await query(`CREATE TABLE IF NOT EXISTS health_transitions (
      id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      service     TEXT NOT NULL,
      from_status TEXT NOT NULL,
      to_status   TEXT NOT NULL,
      reason      TEXT NOT NULL DEFAULT '',
      metric      TEXT NOT NULL DEFAULT '',
      metric_value NUMERIC,
      triggered_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`)
  await query(`CREATE INDEX IF NOT EXISTS idx_health_transitions_time ON health_transitions (triggered_at)`)
  await query(`CREATE INDEX IF NOT EXISTS idx_health_transitions_service ON health_transitions (service, triggered_at)`)

  await query(`CREATE TABLE IF NOT EXISTS service_history (
      bucket_start  TIMESTAMPTZ NOT NULL,
      service       TEXT NOT NULL,
      request_count BIGINT NOT NULL DEFAULT 0,
      error_count   BIGINT NOT NULL DEFAULT 0,
      slow_count    BIGINT NOT NULL DEFAULT 0,
      p50           NUMERIC,
      p95           NUMERIC,
      p99           NUMERIC,
      PRIMARY KEY (service, bucket_start)
    )`)
  await query(`CREATE INDEX IF NOT EXISTS idx_service_history_bucket ON service_history (bucket_start)`)

  await query(`ALTER TABLE service_telemetry DROP CONSTRAINT IF EXISTS service_telemetry_status_check`)
  await query(`ALTER TABLE service_telemetry ADD CONSTRAINT service_telemetry_status_check CHECK (status IN ('healthy','degraded','failing','unknown'))`)

  await query(`CREATE TABLE IF NOT EXISTS rayern_sync_diagnostics (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      occurred_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      source        TEXT NOT NULL DEFAULT 'sync',
      endpoint      TEXT NOT NULL DEFAULT '',
      host          TEXT NOT NULL DEFAULT '',
      method        TEXT NOT NULL DEFAULT 'GET',
      outcome       TEXT NOT NULL DEFAULT 'http_error',
      status        INTEGER,
      duration_ms   NUMERIC NOT NULL DEFAULT 0,
      error_code    TEXT,
      message       TEXT NOT NULL DEFAULT '',
      response_body TEXT,
      headers            JSONB NOT NULL DEFAULT '{}',
      request_id         TEXT,
      final_url          TEXT,
      request_started_at TIMESTAMPTZ,
      reached_application BOOLEAN
    )`)
  await query(`CREATE INDEX IF NOT EXISTS idx_rayern_sync_diagnostics_time ON rayern_sync_diagnostics (occurred_at DESC)`)
  // Re-checked after the rest of the schema work: the earlier call can only
  // run once the table exists, and a repaired database must be verified again
  // after any concurrent migration changes.
  await ensureServiceHealthMetricsNullable()
  await query(`ALTER TABLE rayern_sync_diagnostics ADD COLUMN IF NOT EXISTS final_url TEXT`)
  await query(`ALTER TABLE rayern_sync_diagnostics ADD COLUMN IF NOT EXISTS request_started_at TIMESTAMPTZ`)
  await query(`ALTER TABLE rayern_sync_diagnostics ADD COLUMN IF NOT EXISTS reached_application BOOLEAN`)
  await query(`ALTER TABLE sync_status ADD COLUMN IF NOT EXISTS last_duration_ms INTEGER`)
  await query(`ALTER TABLE sync_status ADD COLUMN IF NOT EXISTS last_http_status INTEGER`)
  await query(`ALTER TABLE sync_status ADD COLUMN IF NOT EXISTS last_success_transport TEXT CHECK (last_success_transport IN ('pull','push'))`)
  // ----------------------------------------------------------------
  // Transport-scoped sync bookkeeping.
  //
  // The legacy columns above belong to the PULL worker. Push receipts keep
  // their own attempt/failure counters so a retired pull process can never be
  // reported as the current transport's last attempt or failure count. The
  // pull history is preserved (never deleted) and surfaced separately as
  // historical evidence.
  // ----------------------------------------------------------------
  await query(`ALTER TABLE sync_status ADD COLUMN IF NOT EXISTS pull_last_success_at TIMESTAMPTZ`)
  await query(`ALTER TABLE sync_status ADD COLUMN IF NOT EXISTS push_last_attempt_at TIMESTAMPTZ`)
  await query(`ALTER TABLE sync_status ADD COLUMN IF NOT EXISTS push_last_success_at TIMESTAMPTZ`)
  await query(`ALTER TABLE sync_status ADD COLUMN IF NOT EXISTS push_last_failure_at TIMESTAMPTZ`)
  await query(`ALTER TABLE sync_status ADD COLUMN IF NOT EXISTS push_last_error TEXT`)
  await query(`ALTER TABLE sync_status ADD COLUMN IF NOT EXISTS push_consecutive_failures INTEGER NOT NULL DEFAULT 0`)
  // Deploy-time backfill: a deployment that has already received a push has
  // proof of a successful push receipt. Its pull counters are NOT copied —
  // they describe a different, retired transport.
  await query(`UPDATE sync_status
               SET push_last_success_at = last_success_at,
                   push_last_attempt_at = last_success_at
               WHERE last_success_transport = 'push'
                 AND last_success_at IS NOT NULL
                 AND push_last_success_at IS NULL`)
  await query(`ALTER TABLE slow_operations ADD COLUMN IF NOT EXISTS avg_ms NUMERIC NOT NULL DEFAULT 0`)
  await query(`ALTER TABLE slow_operations ADD COLUMN IF NOT EXISTS p99 NUMERIC NOT NULL DEFAULT 0`)

  await query(`CREATE INDEX IF NOT EXISTS idx_accounts_created ON accounts (created_at)`)
  await query(`CREATE INDEX IF NOT EXISTS idx_accounts_status ON accounts (status)`)
  await query(`CREATE INDEX IF NOT EXISTS idx_emails_sent_at ON emails (sent_at)`)
  await query(`CREATE INDEX IF NOT EXISTS idx_request_log_time ON request_log (time)`)
  await query(`CREATE INDEX IF NOT EXISTS idx_errors_last_seen ON errors (last_seen_at)`)
  await query(`CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_events (timestamp)`)
  await query(`CREATE INDEX IF NOT EXISTS idx_sync_status_updated ON sync_status (updated_at)`)

  await query(`INSERT INTO sync_status (id, enabled) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET enabled = EXCLUDED.enabled`, [rayernSyncEnabled()])
  await query(`CREATE INDEX IF NOT EXISTS idx_trace_spans_start ON trace_spans (start_time)`)
  await query(`CREATE INDEX IF NOT EXISTS idx_span_metrics_time ON span_metrics (time)`)

  await query(`CREATE TABLE IF NOT EXISTS rayern_snapshots (
      snapshot_id   TEXT PRIMARY KEY,
      received_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      payload       JSONB NOT NULL,
      status        TEXT NOT NULL DEFAULT 'success' CHECK (status IN ('success','failed')),
      error         TEXT,
      generated_at  TEXT
    )`)
  await query(`CREATE INDEX IF NOT EXISTS idx_rayern_snapshots_received ON rayern_snapshots (received_at DESC)`)
  // Per-source persistence outcomes for this snapshot: which sections were
  // written, which kept their last-known-good value, and why. `partial` is a
  // real state: the receipt was valid and some sources persisted, but not all.
  await query(`ALTER TABLE rayern_snapshots ADD COLUMN IF NOT EXISTS sources JSONB`)
  await query(`ALTER TABLE rayern_snapshots DROP CONSTRAINT IF EXISTS rayern_snapshots_status_check`)
  await query(`ALTER TABLE rayern_snapshots ADD CONSTRAINT rayern_snapshots_status_check
               CHECK (status IN ('success','failed','partial'))`)

  // Independent refresh state per snapshot data source. Each source owns its
  // own attempt/success/failure timestamps, sanitized error and counter, so a
  // failure in one never rolls back or invalidates another.
  await query(`CREATE TABLE IF NOT EXISTS rayern_source_status (
      source               TEXT PRIMARY KEY,
      last_attempt_at      TIMESTAMPTZ,
      last_success_at      TIMESTAMPTZ,
      last_failure_at      TIMESTAMPTZ,
      last_error           TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      records_written      INTEGER NOT NULL DEFAULT 0,
      last_snapshot_id     TEXT,
      updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
    )`)

  await query(`CREATE TABLE IF NOT EXISTS rayern_ingestion_status (
      id                    INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      last_snapshot_id      TEXT,
      last_received_at      TIMESTAMPTZ,
      last_success_at       TIMESTAMPTZ,
      last_failure_at       TIMESTAMPTZ,
      last_error            TEXT,
      consecutive_failures  INTEGER NOT NULL DEFAULT 0,
      enabled               BOOLEAN NOT NULL DEFAULT false,
      updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
    )`)
  await query(`INSERT INTO rayern_ingestion_status (id, enabled) VALUES (1, true) ON CONFLICT (id) DO NOTHING`)

  await query(`CREATE TABLE IF NOT EXISTS rayern_audience (
      email           TEXT PRIMARY KEY,
      first_name      TEXT,
      last_name       TEXT,
      status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','closed')),
      email_verified  BOOLEAN NOT NULL DEFAULT false,
      workspace_plan  TEXT,
      subscription_plan TEXT,
      subscription_status TEXT,
      has_paid_access BOOLEAN NOT NULL DEFAULT false,
      consent_opted_in BOOLEAN NOT NULL DEFAULT false,
      consented_at    TIMESTAMPTZ,
      consent_updated_at TIMESTAMPTZ,
      consent_source  TEXT,
      user_updated_at TIMESTAMPTZ,
      synced_at       TIMESTAMPTZ NOT NULL DEFAULT now()
    )`)
  await query(`CREATE INDEX IF NOT EXISTS idx_rayern_audience_consent ON rayern_audience (consent_opted_in, status)`)

  // Waitlist segment carried by the founder snapshot. Rows and the state row
  // are replaced together, so the list and its counts can never disagree.
  await query(`CREATE TABLE IF NOT EXISTS rayern_waitlist_subscribers (
      email             TEXT PRIMARY KEY,
      name              TEXT,
      source            TEXT NOT NULL DEFAULT 'other',
      joined_at         TIMESTAMPTZ,
      subscribed        BOOLEAN NOT NULL,
      unsubscribed_at   TIMESTAMPTZ,
      synced_at         TIMESTAMPTZ NOT NULL DEFAULT now()
    )`)
  await query(`CREATE INDEX IF NOT EXISTS idx_rayern_waitlist_joined ON rayern_waitlist_subscribers (joined_at)`)
  await query(`CREATE INDEX IF NOT EXISTS idx_rayern_waitlist_subscribed ON rayern_waitlist_subscribers (subscribed)`)
  // Hard suppression list: an address here is never mailed by any send path.
  await query(`CREATE TABLE IF NOT EXISTS email_suppressions (
      email       TEXT PRIMARY KEY,
      reason      TEXT NOT NULL,
      source      TEXT NOT NULL,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    )`)
  await query(`CREATE INDEX IF NOT EXISTS idx_email_suppressions_created ON email_suppressions (created_at)`)
  // One row per consumed unsubscribe token. The hash is unique, so a token
  // works once; the row doubles as the unsubscribe audit (a spike in the last
  // 24 hours is a mass unsubscribe).
  await query(`CREATE TABLE IF NOT EXISTS email_unsubscribes (
      id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      email       TEXT NOT NULL,
      token_hash  TEXT NOT NULL UNIQUE,
      reason      TEXT NOT NULL DEFAULT 'unsubscribe',
      source      TEXT NOT NULL DEFAULT 'email-link',
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    )`)
  await query(`CREATE INDEX IF NOT EXISTS idx_email_unsubscribes_created ON email_unsubscribes (created_at DESC)`)
  await query(`CREATE INDEX IF NOT EXISTS idx_email_unsubscribes_email ON email_unsubscribes (email)`)

  await query(`CREATE TABLE IF NOT EXISTS rayern_waitlist_state (
      id            INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
      snapshot_id   TEXT,
      generated_at  TEXT,
      received_at   TIMESTAMPTZ,
      total         INTEGER NOT NULL DEFAULT 0,
      subscribed    INTEGER NOT NULL DEFAULT 0,
      unsubscribed  INTEGER NOT NULL DEFAULT 0,
      dropped       INTEGER NOT NULL DEFAULT 0,
      declared      JSONB,
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
    )`)

  // Deployment rollback history for Rayern: who rolled back which service,
  // when, and from which deployment to which. Written only by the Rollback
  // route; one row per requested rollback (updated with the provider outcome).
  await query(`CREATE TABLE IF NOT EXISTS rayern_rollbacks (
      id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      service            TEXT NOT NULL CHECK (service IN ('backend','frontend')),
      provider           TEXT NOT NULL,
      actor              TEXT NOT NULL,
      from_deployment_id TEXT NOT NULL DEFAULT '',
      from_label         TEXT NOT NULL DEFAULT '',
      to_deployment_id   TEXT NOT NULL,
      to_label           TEXT NOT NULL DEFAULT '',
      status             TEXT NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','succeeded','failed')),
      error              TEXT,
      created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
      completed_at       TIMESTAMPTZ
    )`)
  await query(`CREATE INDEX IF NOT EXISTS idx_rayern_rollbacks_created ON rayern_rollbacks (created_at DESC)`)
}
