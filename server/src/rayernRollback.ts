/**
 * Rayern deployment rollback — dashboard-side provider integration.
 *
 * Lists Rayern's live deployments on Render (backend) and Vercel (frontend),
 * triggers a deployment rollback, checks Rayern's health endpoints, and keeps
 * the local rollback history. No commit rollback: only deployments.
 *
 * Provider credentials come from environment variables (config.rollback) and
 * never leave this process. Nothing here is triggered at startup; rollbacks
 * run only when an authenticated dashboard admin confirms one.
 */
import { config, rayernInternalOrigin } from './config'
import { query } from './db'

export type RollbackService = 'backend' | 'frontend'
export type RollbackStatus = 'requested' | 'succeeded' | 'failed'

export interface RollbackDeployment {
  id: string
  label: string
  commitMessage: string | null
  commitRef: string | null
  status: string
  createdAt: string | null
  updatedAt: string | null
  url: string | null
  /** True when this deployment can be chosen as a rollback target. */
  rollbackable: boolean
  isCurrent: boolean
}

export interface RollbackServiceState {
  service: RollbackService
  provider: 'render' | 'vercel'
  displayName: string
  configured: boolean
  /** Names of the environment values that are missing (never values). */
  missing: string[]
  current: RollbackDeployment | null
  deployments: RollbackDeployment[]
  error: string | null
  fetchedAt: string
}

export interface RollbackHealthProbe {
  endpoint: string
  /** null = not checked (not configured). */
  ok: boolean | null
  httpStatus: number | null
  latencyMs: number | null
  checkedAt: string
  error: string | null
  payload: unknown
}

export interface RollbackHealth {
  configured: boolean
  baseUrl: string | null
  live: RollbackHealthProbe
  ready: RollbackHealthProbe
  status: RollbackHealthProbe
  checkedAt: string
}

export interface RollbackHistoryEntry {
  id: string
  service: RollbackService
  provider: string
  actor: string
  fromDeploymentId: string
  fromLabel: string
  toDeploymentId: string
  toLabel: string
  status: RollbackStatus
  error: string | null
  createdAt: string
  completedAt: string | null
}

const PROVIDER_TIMEOUT_MS = 15_000
const HEALTH_TIMEOUT_MS = 8_000
const RENDER_API = 'https://api.render.com/v1'
const VERCEL_API = 'https://api.vercel.com'

function truncate(value: string, max = 120): string {
  const clean = value.replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== 'string' || value === '') return null
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? null : new Date(ms).toISOString()
}

function isoFromEpochMs(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return new Date(value).toISOString()
}

/** Reads a provider error message without ever echoing credentials. */
async function providerErrorMessage(res: Response, provider: string): Promise<string> {
  let detail = ''
  try {
    const text = await res.text()
    if (text) {
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>
        if (typeof parsed.message === 'string') detail = parsed.message
        else if (typeof parsed.error === 'string') detail = parsed.error
        else if (parsed.error && typeof parsed.error === 'object') {
          const nested = parsed.error as Record<string, unknown>
          if (typeof nested.message === 'string') detail = nested.message
        }
      } catch {
        detail = text.slice(0, 200)
      }
    }
  } catch {
    // ignore body read failures
  }
  const base = `${provider} API returned HTTP ${res.status}`
  return detail ? `${base}: ${truncate(detail, 240)}` : base
}

/* --------------------------------- Render --------------------------------- */

export function renderMissingConfig(): string[] {
  const missing: string[] = []
  if (!config.rollback.renderApiKey) missing.push('RAYERN_RENDER_API_KEY')
  if (!config.rollback.renderServiceId) missing.push('RAYERN_RENDER_SERVICE_ID')
  return missing
}

export async function fetchRenderState(): Promise<RollbackServiceState> {
  const fetchedAt = new Date().toISOString()
  const missing = renderMissingConfig()
  const base: RollbackServiceState = {
    service: 'backend',
    provider: 'render',
    displayName: 'Backend (Render)',
    configured: missing.length === 0,
    missing,
    current: null,
    deployments: [],
    error: null,
    fetchedAt,
  }
  if (missing.length > 0) return base

  try {
    const url = `${RENDER_API}/services/${encodeURIComponent(config.rollback.renderServiceId)}/deploys?limit=20`
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${config.rollback.renderApiKey}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    })
    if (!res.ok) {
      return { ...base, error: await providerErrorMessage(res, 'Render') }
    }
    const raw = (await res.json()) as unknown
    const items = Array.isArray(raw) ? raw : []
    const deployRows = items
      .map((entry) => {
        if (entry && typeof entry === 'object' && 'deploy' in entry) {
          return (entry as { deploy: Record<string, unknown> }).deploy
        }
        return entry as Record<string, unknown>
      })
      .filter((d): d is Record<string, unknown> => Boolean(d) && typeof d === 'object')

    const parsed = deployRows.map((d) => {
      const commit = (d.commit && typeof d.commit === 'object' ? d.commit : {}) as Record<string, unknown>
      const id = typeof d.id === 'string' ? d.id : ''
      const status = typeof d.status === 'string' ? d.status : 'unknown'
      const commitMessage = typeof commit.message === 'string' ? truncate(commit.message.split('\n')[0] ?? '') : null
      const commitRef = typeof commit.id === 'string' ? commit.id : null
      const label = commitMessage || (id ? `deploy ${id.slice(0, 8)}` : 'deploy')
      return {
        id,
        label,
        commitMessage,
        commitRef,
        status,
        createdAt: isoOrNull(d.createdAt),
        updatedAt: isoOrNull(d.finishedAt) ?? isoOrNull(d.updatedAt),
        url: typeof (d as { url?: unknown }).url === 'string' ? ((d as { url?: unknown }).url as string) : null,
      }
    }).filter((d) => d.id !== '')

    // The live deployment is the current one. A previously live deployment is
    // deactivated by Render and stays eligible as a rollback target.
    const currentRaw = parsed.find((d) => d.status === 'live') ?? null
    const deployments: RollbackDeployment[] = parsed.map((d) => ({
      ...d,
      rollbackable: d.status === 'deactivated',
      isCurrent: currentRaw !== null && d.id === currentRaw.id,
    }))
    // Only previously live (deactivated) deploys are offered as targets.
    const current: RollbackDeployment | null = currentRaw
      ? deployments.find((d) => d.id === currentRaw.id) ?? { ...currentRaw, rollbackable: false, isCurrent: true }
      : null

    return { ...base, deployments, current }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { ...base, error: `Render request failed: ${truncate(message, 200)}` }
  }
}

/* --------------------------------- Vercel --------------------------------- */

export function vercelMissingConfig(): string[] {
  const missing: string[] = []
  if (!config.rollback.vercelApiToken) missing.push('RAYERN_VERCEL_API_TOKEN')
  if (!config.rollback.vercelProjectId) missing.push('RAYERN_VERCEL_PROJECT_ID')
  return missing
}

function vercelTeamQuery(): string {
  return config.rollback.vercelTeamId ? `&teamId=${encodeURIComponent(config.rollback.vercelTeamId)}` : ''
}

export async function fetchVercelState(): Promise<RollbackServiceState> {
  const fetchedAt = new Date().toISOString()
  const missing = vercelMissingConfig()
  const base: RollbackServiceState = {
    service: 'frontend',
    provider: 'vercel',
    displayName: 'Frontend (Vercel)',
    configured: missing.length === 0,
    missing,
    current: null,
    deployments: [],
    error: null,
    fetchedAt,
  }
  if (missing.length > 0) return base

  try {
    const url = `${VERCEL_API}/v6/deployments?projectId=${encodeURIComponent(config.rollback.vercelProjectId)}&target=production&limit=20${vercelTeamQuery()}`
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${config.rollback.vercelApiToken}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    })
    if (!res.ok) {
      return { ...base, error: await providerErrorMessage(res, 'Vercel') }
    }
    const raw = (await res.json()) as { deployments?: unknown }
    const rows = Array.isArray(raw.deployments) ? raw.deployments : []
    const parsed = rows
      .filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === 'object')
      .map((d) => {
        const meta = (d.meta && typeof d.meta === 'object' ? d.meta : {}) as Record<string, unknown>
        const id = typeof d.uid === 'string' ? d.uid : typeof d.id === 'string' ? d.id : ''
        const state = typeof d.state === 'string' ? d.state : typeof d.readyState === 'string' ? d.readyState : 'unknown'
        const commitMessage =
          typeof meta.githubCommitMessage === 'string' ? truncate(meta.githubCommitMessage.split('\n')[0] ?? '') : null
        const commitRef =
          typeof meta.githubCommitRef === 'string'
            ? meta.githubCommitRef
            : typeof meta.githubCommitSha === 'string'
              ? meta.githubCommitSha.slice(0, 7)
              : null
        const host = typeof d.url === 'string' && d.url ? d.url : null
        const label = commitMessage || host || (id ? `deployment ${id.slice(0, 8)}` : 'deployment')
        return {
          id,
          label,
          commitMessage,
          commitRef,
          status: state,
          createdAt: isoFromEpochMs(d.created) ?? isoOrNull(d.createdAt),
          updatedAt: isoOrNull(d.ready) ?? isoFromEpochMs(d.created),
          url: host ? `https://${host.replace(/^https?:\/\//, '')}` : null,
        }
      })
      .filter((d) => d.id !== '')

    // The current production deployment is the newest READY production deploy.
    // An errored newer deploy never takes live traffic, so it is not current.
    const currentRaw = parsed.find((d) => d.status === 'READY') ?? null
    const deployments: RollbackDeployment[] = parsed.map((d) => ({
      ...d,
      rollbackable: d.status === 'READY' && currentRaw !== null && d.id !== currentRaw.id,
      isCurrent: currentRaw !== null && d.id === currentRaw.id,
    }))
    const current: RollbackDeployment | null = currentRaw
      ? deployments.find((d) => d.id === currentRaw.id) ?? { ...currentRaw, rollbackable: false, isCurrent: true }
      : null

    return { ...base, deployments, current }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { ...base, error: `Vercel request failed: ${truncate(message, 200)}` }
  }
}

export function fetchServiceState(service: RollbackService): Promise<RollbackServiceState> {
  return service === 'backend' ? fetchRenderState() : fetchVercelState()
}

/* ------------------------------- Rollback -------------------------------- */

export interface TriggerOutcome {
  ok: boolean
  error: string | null
}

/**
 * Triggers a provider deployment rollback. Callers must already have validated
 * the target against the fresh deployment list. Throws never; errors are
 * returned as text.
 */
export async function triggerRollback(service: RollbackService, targetDeploymentId: string): Promise<TriggerOutcome> {
  try {
    if (service === 'backend') {
      const url = `${RENDER_API}/services/${encodeURIComponent(config.rollback.renderServiceId)}/rollback`
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.rollback.renderApiKey}`,
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ deployId: targetDeploymentId }),
        signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
      })
      if (!res.ok) return { ok: false, error: await providerErrorMessage(res, 'Render') }
      return { ok: true, error: null }
    }

    const team = config.rollback.vercelTeamId ? `?teamId=${encodeURIComponent(config.rollback.vercelTeamId)}` : ''
    const url = `${VERCEL_API}/v1/projects/${encodeURIComponent(config.rollback.vercelProjectId)}/rollback/${encodeURIComponent(targetDeploymentId)}${team}`
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.rollback.vercelApiToken}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    })
    if (!res.ok) return { ok: false, error: await providerErrorMessage(res, 'Vercel') }
    return { ok: true, error: null }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { ok: false, error: `Rollback request failed: ${truncate(message, 200)}` }
  }
}

/* --------------------------------- Health --------------------------------- */

async function probeHealth(
  path: string,
  token: string | null,
  missingTokenName: string | null,
): Promise<RollbackHealthProbe> {
  const base = rayernInternalOrigin()
  const checkedAt = new Date().toISOString()
  if (!base) {
    return {
      endpoint: path,
      ok: null,
      httpStatus: null,
      latencyMs: null,
      checkedAt,
      error: 'RAYERN_API_BASE_URL is not set',
      payload: null,
    }
  }
  if (missingTokenName) {
    return {
      endpoint: path,
      ok: null,
      httpStatus: null,
      latencyMs: null,
      checkedAt,
      error: `${missingTokenName} is not set`,
      payload: null,
    }
  }
  const started = Date.now()
  try {
    const res = await fetch(`${base}${path}`, {
      headers: {
        Accept: 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    })
    const latencyMs = Date.now() - started
    let payload: unknown = null
    try {
      const text = await res.text()
      if (text) {
        try {
          payload = JSON.parse(text)
        } catch {
          payload = { body: text.slice(0, 500) }
        }
      }
    } catch {
      payload = null
    }
    return {
      endpoint: path,
      ok: res.ok,
      httpStatus: res.status,
      latencyMs,
      checkedAt: new Date().toISOString(),
      error: res.ok ? null : `Endpoint returned HTTP ${res.status}`,
      payload,
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return {
      endpoint: path,
      ok: false,
      httpStatus: null,
      latencyMs: Date.now() - started,
      checkedAt: new Date().toISOString(),
      error: `Health check failed: ${truncate(message, 200)}`,
      payload: null,
    }
  }
}

/** Live health of Rayern: liveness, readiness, and authenticated status. */
export async function checkRayernHealth(): Promise<RollbackHealth> {
  const base = rayernInternalOrigin() || null
  const checkedAt = new Date().toISOString()
  const [live, ready, status] = await Promise.all([
    probeHealth('/api/v1/health/live', null, null),
    probeHealth('/api/v1/health/ready', null, null),
    probeHealth(
      '/api/v1/health/status',
      config.rayern.monitoringToken || null,
      config.rayern.monitoringToken ? null : 'RAYERN_MONITORING_TOKEN',
    ),
  ])
  return { configured: base !== null, baseUrl: base, live, ready, status, checkedAt }
}

/* --------------------------------- History -------------------------------- */

interface RollbackRow {
  id: string
  service: string
  provider: string
  actor: string
  from_deployment_id: string
  from_label: string
  to_deployment_id: string
  to_label: string
  status: string
  error: string | null
  created_at: Date
  completed_at: Date | null
}

function toHistoryEntry(r: RollbackRow): RollbackHistoryEntry {
  return {
    id: r.id,
    service: r.service as RollbackService,
    provider: r.provider,
    actor: r.actor,
    fromDeploymentId: r.from_deployment_id,
    fromLabel: r.from_label,
    toDeploymentId: r.to_deployment_id,
    toLabel: r.to_label,
    status: r.status as RollbackStatus,
    error: r.error,
    createdAt: r.created_at.toISOString(),
    completedAt: r.completed_at ? r.completed_at.toISOString() : null,
  }
}

export async function listRollbackHistory(limit = 50): Promise<RollbackHistoryEntry[]> {
  const rows = await query<RollbackRow>(
    `SELECT id, service, provider, actor, from_deployment_id, from_label, to_deployment_id, to_label,
            status, error, created_at, completed_at
     FROM rayern_rollbacks ORDER BY created_at DESC LIMIT $1`,
    [limit],
  )
  return rows.map(toHistoryEntry)
}

export async function startRollbackRecord(input: {
  service: RollbackService
  provider: string
  actor: string
  current: RollbackDeployment | null
  target: RollbackDeployment
}): Promise<RollbackHistoryEntry> {
  const rows = await query<RollbackRow>(
    `INSERT INTO rayern_rollbacks
       (service, provider, actor, from_deployment_id, from_label, to_deployment_id, to_label, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'requested')
     RETURNING id, service, provider, actor, from_deployment_id, from_label, to_deployment_id, to_label,
               status, error, created_at, completed_at`,
    [
      input.service,
      input.provider,
      input.actor,
      input.current?.id ?? '',
      input.current?.label ?? '',
      input.target.id,
      input.target.label,
    ],
  )
  return toHistoryEntry(rows[0])
}

export async function finishRollbackRecord(
  id: string,
  status: 'succeeded' | 'failed',
  error: string | null,
): Promise<RollbackHistoryEntry | null> {
  const rows = await query<RollbackRow>(
    `UPDATE rayern_rollbacks
     SET status = $2, error = $3, completed_at = now()
     WHERE id = $1
     RETURNING id, service, provider, actor, from_deployment_id, from_label, to_deployment_id, to_label,
               status, error, created_at, completed_at`,
    [id, status, error],
  )
  return rows[0] ? toHistoryEntry(rows[0]) : null
}
