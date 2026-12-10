/**
 * Stable admin JWT secret.
 *
 * When `ADMIN_JWT_SECRET` is set it is authoritative and nothing here runs.
 * When it is unset — the documented dev convenience — config.ts generates an
 * ephemeral random secret. On a real deployment that is a bug: every restart
 * (or every second instance) signs with a different secret, so a token that
 * was valid a moment ago is rejected by the next process. The operator sees
 * "session ended, the server rejected the token", signs in again, and the loop
 * repeats as soon as another instance answers.
 *
 * The fix keeps the convenience but makes the generated secret durable: it is
 * created once and stored in `dashboard_settings` (never in the repo, never in
 * an environment value). Every instance and every restart then verifies with
 * the same secret. Setting `ADMIN_JWT_SECRET` still overrides it completely.
 *
 * A failure here is not fatal: startup keeps the ephemeral secret and logs the
 * reason, so a database problem can never stop the API from serving.
 */
import crypto from 'node:crypto'
import { config } from './config'
import { query } from './db'

const SETTING_KEY = 'admin_jwt_secret'

export interface SecretStore {
  query<T>(text: string, params?: unknown[]): Promise<T[]>
}

const defaultStore: SecretStore = { query }

export type SecretSource = 'environment' | 'reused' | 'generated'

export async function ensureStableJwtSecret(
  store: SecretStore = defaultStore,
): Promise<{ source: SecretSource; value: string }> {
  const fromEnv = process.env.ADMIN_JWT_SECRET?.trim()
  if (fromEnv) return { source: 'environment', value: fromEnv }

  const existing = await store.query<{ value: string }>(
    `SELECT value FROM dashboard_settings WHERE key = $1`,
    [SETTING_KEY],
  )
  if (existing[0]?.value) {
    config.jwtSecret = existing[0].value
    return { source: 'reused', value: existing[0].value }
  }

  const candidate = crypto.randomBytes(32).toString('hex')
  // Two instances booting together both insert; ON CONFLICT keeps the first
  // winner, and both then read that same value below.
  await store.query(
    `INSERT INTO dashboard_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`,
    [SETTING_KEY, candidate],
  )
  const rows = await store.query<{ value: string }>(
    `SELECT value FROM dashboard_settings WHERE key = $1`,
    [SETTING_KEY],
  )
  const value = rows[0]?.value ?? candidate
  config.jwtSecret = value
  return { source: 'generated', value }
}
