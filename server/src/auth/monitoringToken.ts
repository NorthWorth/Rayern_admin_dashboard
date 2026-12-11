import type { Request, Response, NextFunction } from 'express'
import { config } from '../config'
import { constantTimeEqual } from './constantTimeEqual'

/**
 * Fail-closed service-token guard for `GET /internal/dashboard-metrics`.
 *
 * Per the backend contract, this endpoint is mounted outside `/api` and is
 * gated by `RAYERN_MONITORING_TOKEN`. While that env var is unset, every
 * request is rejected with 401 so the dashboard backend can never accidentally
 * expose metrics without an explicit service token being configured.
 *
 * Both `/internal/dashboard-metrics` (service token) and
 * `/api/v1/admin/metrics` (session admin) return the same payload shape.
 */
export function requireMonitoringToken(
  req: Request,
  res: Response,
  next: NextFunction,
  options: { label?: string } = {},
): void {
  const expected = config.rayern.monitoringToken
  if (!expected) {
    reject(req, res, 'MONITORING_TOKEN_REQUIRED', 'Monitoring token is not configured', options.label)
    return
  }

  const header = req.headers.authorization
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
    reject(req, res, 'MONITORING_TOKEN_REQUIRED', 'Missing or malformed Authorization header', options.label)
    return
  }

  // Constant-time: a byte-wise `!==` leaks how much of the token matched.
  const token = header.slice('Bearer '.length)
  if (!constantTimeEqual(token, expected)) {
    reject(req, res, 'MONITORING_TOKEN_INVALID', 'Invalid monitoring token', options.label)
    return
  }

  next()
}

/**
 * A refused service-token request is worth a warning: it is either a
 * misconfigured caller or an unauthorised one. Only the route and the client
 * address are logged — never the presented token or the expected one.
 */
function reject(
  req: Request,
  res: Response,
  code: string,
  message: string,
  label?: string,
): void {
  if (label) {
    console.warn(
      `[dashboard-api] WARNING: ${label} rejected ${req.method} ${req.originalUrl ?? req.path ?? ''} from ${req.ip ?? 'unknown'} (${code})`,
    )
  }
  res.status(401).json({ success: false, error: { code, message } })
}
