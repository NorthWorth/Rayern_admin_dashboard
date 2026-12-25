/**
 * Rayern rollback routes — mounted at /rollback behind requireAdmin.
 *
 *   GET  /rollback/overview  current live backend (Render) and frontend (Vercel)
 *                            deployments, recent deploy history, Rayern health,
 *                            and the local rollback history
 *   POST /rollback           roll one service back to a chosen earlier deployment
 *
 * The rollback acts on Rayern itself (Render backend or Vercel frontend),
 * never on this dashboard. Only deployment rollback is supported — no code
 * commit rollback. Every rollback is recorded (who, when, from, to) and audited.
 * Provider credentials stay server-side and are never returned to the browser.
 */
import { Router, type Request, type Response, type NextFunction } from 'express'
import { z } from 'zod'
import crypto from 'node:crypto'
import { query } from '../db'
import { requireReauth } from '../auth'
import { adminActor, recordAudit } from '../audit'
import {
  checkRayernHealth,
  fetchRenderState,
  fetchVercelState,
  finishRollbackRecord,
  listRollbackHistory,
  startRollbackRecord,
  triggerRollback,
  type RollbackServiceState,
} from '../rayernRollback'

const router = Router()

/**
 * One rollback at a time across every instance: a database row is claimed
 * atomically and expires, so a crashed instance cannot block rollback forever.
 */
async function acquireRollbackLock(): Promise<string | null> {
  const owner = crypto.randomUUID()
  const rows = await query<{ owner: string }>(
    `INSERT INTO rollback_locks (id, owner, acquired_at, expires_at)
     VALUES (1, $1, now(), now() + interval '15 minutes')
     ON CONFLICT (id) DO UPDATE
       SET owner = EXCLUDED.owner, acquired_at = now(), expires_at = now() + interval '15 minutes'
       WHERE rollback_locks.expires_at <= now()
     RETURNING owner`,
    [owner],
  )
  return rows.length > 0 && rows[0].owner === owner ? owner : null
}

async function releaseRollbackLock(owner: string): Promise<void> {
  await query(`DELETE FROM rollback_locks WHERE id = 1 AND owner = $1`, [owner])
}

/* ------------------------------- Overview --------------------------------- */

router.get('/overview', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const [backend, frontend, health, history] = await Promise.all([
      fetchRenderState(),
      fetchVercelState(),
      checkRayernHealth(),
      listRollbackHistory(),
    ])
    res.json({ backend, frontend, health, history, fetchedAt: new Date().toISOString() })
  } catch (err) {
    next(err)
  }
})

/* -------------------------------- Rollback -------------------------------- */

const RollbackBody = z.object({
  service: z.enum(['backend', 'frontend']),
  targetDeploymentId: z.string().trim().min(1).max(200),
})

function fail(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ success: false, error: { code, message } })
}

router.post('/', requireReauth, async (req: Request, res: Response, next: NextFunction) => {
  const parsed = RollbackBody.safeParse(req.body)
  if (!parsed.success) {
    fail(res, 400, 'VALIDATION_ERROR', 'service must be backend or frontend, and targetDeploymentId is required.')
    return
  }
  const { service, targetDeploymentId } = parsed.data

  let lockOwner: string | null = null
  try {
    lockOwner = await acquireRollbackLock()
  } catch (err) {
    next(err)
    return
  }
  if (!lockOwner) {
    fail(res, 409, 'ROLLBACK_IN_PROGRESS', 'Another rollback is already in progress. Wait for it to finish.')
    return
  }

  try {
    const state: RollbackServiceState = service === 'backend' ? await fetchRenderState() : await fetchVercelState()

    if (!state.configured) {
      fail(
        res,
        503,
        'ROLLBACK_NOT_CONFIGURED',
        `${state.displayName} rollback is not configured. Missing: ${state.missing.join(', ')}.`,
      )
      return
    }
    if (state.error) {
      fail(res, 502, 'PROVIDER_UNAVAILABLE', state.error)
      return
    }

    const target = state.deployments.find((d) => d.id === targetDeploymentId)
    if (!target) {
      fail(res, 400, 'TARGET_NOT_FOUND', 'The target deployment is not in the recent deployments for this service.')
      return
    }
    if (target.isCurrent) {
      fail(res, 400, 'TARGET_IS_CURRENT', 'The chosen deployment is already the live deployment.')
      return
    }
    if (!target.rollbackable) {
      fail(
        res,
        400,
        'TARGET_NOT_ROLLBACKABLE',
        'The chosen deployment cannot be used as a rollback target. Choose an earlier working deployment.',
      )
      return
    }

    const actor = req.admin ? adminActor(req.admin) : 'unknown-admin'
    const record = await startRollbackRecord({
      service,
      provider: state.provider,
      actor,
      current: state.current,
      target,
    })

    const outcome = await triggerRollback(service, target.id)
    const finished = await finishRollbackRecord(record.id, outcome.ok ? 'succeeded' : 'failed', outcome.error)

    await recordAudit(actor, 'admin', 'rayern.rollback', service, {
      provider: state.provider,
      from: state.current?.id ?? '',
      to: target.id,
      result: outcome.ok ? 'succeeded' : 'failed',
      ...(outcome.error ? { error: outcome.error } : {}),
    }).catch(() => undefined)

    // Always report Rayern's health after the attempt so the operator sees
    // the live result alongside the rollback outcome.
    const health = await checkRayernHealth()

    res.json({
      ok: outcome.ok,
      error: outcome.error,
      service,
      provider: state.provider,
      rollback: finished ?? record,
      health,
    })
  } catch (err) {
    next(err)
  } finally {
    await releaseRollbackLock(lockOwner).catch(() => undefined)
  }
})

export default router
