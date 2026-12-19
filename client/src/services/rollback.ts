import { apiRequest, USE_DEMO_DATA } from '../lib/api'
import type {
  RollbackHealthProbe,
  RollbackOverview,
  RollbackResult,
  RollbackService,
  RollbackServiceState,
} from '../lib/types'

function delay<T>(value: T, ms = 240): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), ms))
}

function probe(endpoint: string, error: string): RollbackHealthProbe {
  return {
    endpoint,
    ok: null,
    httpStatus: null,
    latencyMs: null,
    checkedAt: new Date().toISOString(),
    error,
    payload: null,
  }
}

function unconfigured(service: RollbackService): RollbackServiceState {
  const backend = service === 'backend'
  return {
    service,
    provider: backend ? 'render' : 'vercel',
    displayName: backend ? 'Backend (Render)' : 'Frontend (Vercel)',
    configured: false,
    missing: backend
      ? ['RAYERN_RENDER_API_KEY', 'RAYERN_RENDER_SERVICE_ID']
      : ['RAYERN_VERCEL_API_TOKEN', 'RAYERN_VERCEL_PROJECT_ID'],
    current: null,
    deployments: [],
    error: null,
    fetchedAt: new Date().toISOString(),
  }
}

const DEMO_OVERVIEW: RollbackOverview = {
  backend: unconfigured('backend'),
  frontend: unconfigured('frontend'),
  health: {
    configured: false,
    baseUrl: null,
    live: probe('/api/v1/health/live', 'Demo mode — no dashboard backend is connected.'),
    ready: probe('/api/v1/health/ready', 'Demo mode — no dashboard backend is connected.'),
    status: probe('/api/v1/health/status', 'Demo mode — no dashboard backend is connected.'),
    checkedAt: new Date().toISOString(),
  },
  history: [],
  fetchedAt: new Date().toISOString(),
}

/**
 * Rayern rollback service. The browser only talks to the dashboard backend:
 * Render and Vercel credentials stay server-side, and the backend validates the
 * target deployment before it triggers anything.
 */
export const rollbackService = {
  overview(): Promise<RollbackOverview> {
    if (USE_DEMO_DATA) return delay(DEMO_OVERVIEW)
    return apiRequest<RollbackOverview>('/rollback/overview')
  },

  rollback(service: RollbackService, targetDeploymentId: string): Promise<RollbackResult> {
    if (USE_DEMO_DATA) {
      return delay({
        ok: false,
        error: 'Demo mode — no dashboard backend is connected, so nothing was rolled back.',
        service,
        provider: service === 'backend' ? 'render' : 'vercel',
        rollback: {
          id: 'demo',
          service,
          provider: service === 'backend' ? 'render' : 'vercel',
          actor: 'demo',
          fromDeploymentId: '',
          fromLabel: '',
          toDeploymentId: targetDeploymentId,
          toLabel: targetDeploymentId,
          status: 'failed',
          error: 'Demo mode — no dashboard backend is connected.',
          createdAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
        },
        health: DEMO_OVERVIEW.health,
      })
    }
    return apiRequest<RollbackResult>('/rollback', {
      method: 'POST',
      body: { service, targetDeploymentId },
    })
  },
}
