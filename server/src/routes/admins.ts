/**
 * Dashboard operator management — mounted at /admins behind requireAdmin.
 * Lists dashboard admins and disables / re-enables one. Disabling revokes all
 * of that admin's sessions and prevents login. An operator can never disable
 * their own account.
 */
import { Router, type Request, type Response, type NextFunction } from 'express'
import { z } from 'zod'
import { query } from '../db'
import type { AuthenticatedRequest } from '../auth'
import { adminActor, recordAudit } from '../audit'
import { revokeAllSessions } from '../sessions'

const router = Router()
const AdminId = z.string().uuid()

interface AdminRow {
  id: string
  name: string
  email: string
  role: string
  totp_enabled: boolean
  disabled_at: Date | null
  created_at: Date
}

router.get('/', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const rows = await query<AdminRow>(
      `SELECT id, name, email, role, totp_enabled, disabled_at, created_at
       FROM admin_users ORDER BY created_at ASC`,
    )
    res.json({
      items: rows.map((r) => ({
        id: r.id,
        name: r.name,
        email: r.email,
        role: r.role,
        totpEnabled: r.totp_enabled === true,
        disabled: r.disabled_at !== null,
        disabledAt: r.disabled_at ? r.disabled_at.toISOString() : null,
        createdAt: r.created_at.toISOString(),
      })),
    })
  } catch (err) {
    next(err)
  }
})

router.post('/:id/disable', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = AdminId.safeParse(req.params.id)
    if (!id.success) {
      res.status(400).json({ error: 'id must be a UUID' })
      return
    }
    const authReq = req as AuthenticatedRequest
    const selfId = authReq.adminSession?.adminId ?? authReq.user?.id
    if (selfId && id.data === selfId) {
      res.status(400).json({ error: 'You cannot disable your own account' })
      return
    }
    const rows = await query<{ id: string; email: string }>(
      `UPDATE admin_users SET disabled_at = now()
       WHERE id = $1 AND disabled_at IS NULL
       RETURNING id, email`,
      [id.data],
    )
    const target = rows[0]
    if (!target) {
      const existing = await query<{ id: string; disabled_at: Date | null }>(
        `SELECT id, disabled_at FROM admin_users WHERE id = $1 LIMIT 1`,
        [id.data],
      )
      if (existing.length === 0) {
        res.status(404).json({ error: 'Admin not found' })
        return
      }
      res.json({ ok: true, sessionsRevoked: 0 })
      return
    }
    const revoked = await revokeAllSessions(target.id)
    await recordAudit(adminActor(req.admin!), 'admin', 'admin.disabled', target.email, {
      sessionsRevoked: String(revoked),
    }).catch(() => undefined)
    res.json({ ok: true, sessionsRevoked: revoked })
  } catch (err) {
    next(err)
  }
})

router.post('/:id/enable', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = AdminId.safeParse(req.params.id)
    if (!id.success) {
      res.status(400).json({ error: 'id must be a UUID' })
      return
    }
    const rows = await query<{ id: string; email: string }>(
      `UPDATE admin_users SET disabled_at = NULL
       WHERE id = $1 AND disabled_at IS NOT NULL
       RETURNING id, email`,
      [id.data],
    )
    const target = rows[0]
    if (!target) {
      const existing = await query<{ id: string }>(`SELECT id FROM admin_users WHERE id = $1 LIMIT 1`, [
        id.data,
      ])
      if (existing.length === 0) {
        res.status(404).json({ error: 'Admin not found' })
        return
      }
      res.json({ ok: true })
      return
    }
    await recordAudit(adminActor(req.admin!), 'admin', 'admin.enabled', target.email, {}).catch(
      () => undefined,
    )
    res.json({ ok: true })
  } catch (err) {
    next(err)
  }
})

export default router
