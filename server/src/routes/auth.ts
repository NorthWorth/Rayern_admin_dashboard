/**
 * Dashboard admin authentication:
 *  - POST /auth/login      password (+ TOTP when enrolled) -> httpOnly session cookie
 *  - POST /auth/logout     revoke the current session
 *  - POST /auth/logout-all revoke every session for the operator
 *  - GET  /auth/me         current operator (session checked against the database)
 *  - POST /auth/reauth     confirm password again for sensitive actions
 *  - POST /auth/totp/enroll / POST /auth/totp/verify  second factor setup
 */
import { Router } from 'express'
import bcrypt from 'bcryptjs'
import { z } from 'zod'
import { query } from '../db'
import {
  clearSessionCookie,
  rateLimit,
  requireAuth,
  setSessionCookie,
  signAdminToken,
} from '../auth'
import { adminActor, recordAudit } from '../audit'
import {
  createAdminSession,
  markReauthenticated,
  revokeAllSessions,
  revokeSession,
} from '../sessions'
import { generateTotpSecret, totpUri, verifyTotp } from '../totp'

const router = Router()

const LoginBody = z.object({
  email: z.string().email().max(254),
  password: z.string().min(1).max(1024),
  totp: z.string().trim().max(16).optional(),
})

router.post(
  '/login',
  rateLimit({ windowMs: 15 * 60_000, max: 10, key: 'login' }),
  async (req, res, next) => {
    try {
      const parsed = LoginBody.safeParse(req.body)
      if (!parsed.success) {
        res.status(400).json({ error: 'Email and password are required' })
        return
      }
      const { email, password, totp } = parsed.data

      const rows = await query<{
        id: string
        name: string
        email: string
        password_hash: string
        role: string
        disabled_at: Date | null
        totp_enabled: boolean
        totp_secret: string | null
        totp_last_step: string | null
      }>(
        `SELECT id, name, email, password_hash, role, disabled_at, totp_enabled, totp_secret, totp_last_step
         FROM admin_users WHERE email = $1 LIMIT 1`,
        [email.toLowerCase()],
      )
      const admin = rows[0]
      const ok = admin ? await bcrypt.compare(password, admin.password_hash) : false
      if (!admin || !ok) {
        res.status(401).json({ error: 'Invalid email or password' })
        return
      }
      if (admin.disabled_at) {
        res.status(403).json({ error: 'This admin account is disabled', code: 'ADMIN_DISABLED' })
        return
      }

      if (admin.totp_enabled) {
        if (!totp) {
          // Password was correct; the client now asks for the authenticator code.
          res.json({ totpRequired: true })
          return
        }
        const result = verifyTotp(admin.totp_secret ?? '', totp)
        const lastStep = admin.totp_last_step !== null ? Number(admin.totp_last_step) : null
        if (!result.valid || result.step === undefined || (lastStep !== null && result.step <= lastStep)) {
          res.status(401).json({ error: 'Invalid authentication code', code: 'TOTP_INVALID' })
          return
        }
        await query(`UPDATE admin_users SET totp_last_step = $1 WHERE id = $2`, [result.step, admin.id])
      }

      const session = await createAdminSession(admin.id, {
        ip: req.ip ?? '',
        userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : '',
      })
      const token = signAdminToken({
        sub: admin.id,
        email: admin.email,
        name: admin.name,
        role: admin.role,
        sid: session.id,
      })
      setSessionCookie(res, token)
      await recordAudit(admin.email, 'admin', 'admin.login', 'dashboard', { ip: req.ip ?? '' })
      res.json({
        operator: {
          name: admin.name,
          email: admin.email,
          role: admin.role,
          totpEnabled: admin.totp_enabled === true,
        },
        expiresAt: session.expiresAt.toISOString(),
      })
    } catch (err) {
      next(err)
    }
  },
)

/**
 * POST /auth/logout — revoke the current session row and clear the cookie.
 * Always answers success so the client can clear its state even when the
 * session was already gone.
 */
router.post('/logout', async (req, res, next) => {
  try {
    const admin = req.admin
    if (admin?.sid) {
      const revoked = await revokeSession(admin.sid)
      if (revoked) {
        await recordAudit(admin.email, 'admin', 'admin.logout', admin.sid, { ip: req.ip ?? '' }).catch(
          () => undefined,
        )
      }
    }
    clearSessionCookie(res)
    res.json({ ok: true })
  } catch (err) {
    clearSessionCookie(res)
    next(err)
  }
})

/** POST /auth/logout-all — sign out everywhere (revokes every live session). */
router.post('/logout-all', requireAuth, async (req, res, next) => {
  try {
    const session = req.adminSession!
    const revoked = await revokeAllSessions(session.adminId)
    clearSessionCookie(res)
    await recordAudit(adminActor(req.admin!), 'admin', 'session.revoked', 'all', {
      scope: 'all',
      revoked: String(revoked),
      ip: req.ip ?? '',
    }).catch(() => undefined)
    res.json({ ok: true, revoked })
  } catch (err) {
    next(err)
  }
})

/** GET /auth/me — does this session still authenticate a dashboard admin? */
router.get('/me', requireAuth, (req, res) => {
  const session = req.adminSession
  res.json({
    operator: {
      name: session?.name ?? req.admin?.name ?? '',
      email: session?.email ?? req.admin?.email ?? '',
      role: session?.role ?? req.admin?.role ?? 'admin',
      totpEnabled: session?.totpEnabled === true,
    },
  })
})

/* ------------------------------ Re-authentication -------------------------- */

const ReauthBody = z.object({ password: z.string().min(1).max(1024) })

router.post(
  '/reauth',
  rateLimit({ windowMs: 15 * 60_000, max: 10, key: 'reauth' }),
  requireAuth,
  async (req, res, next) => {
    try {
      const parsed = ReauthBody.safeParse(req.body)
      if (!parsed.success) {
        res.status(400).json({ error: 'Password is required' })
        return
      }
      const session = req.adminSession!
      const rows = await query<{ password_hash: string }>(
        `SELECT password_hash FROM admin_users WHERE id = $1 LIMIT 1`,
        [session.adminId],
      )
      const ok = rows[0] ? await bcrypt.compare(parsed.data.password, rows[0].password_hash) : false
      if (!ok) {
        await recordAudit(adminActor(req.admin!), 'admin', 'admin.reauth_failed', 'dashboard', {
          ip: req.ip ?? '',
        }).catch(() => undefined)
        res.status(403).json({
          success: false,
          error: { code: 'REAUTH_FAILED', message: 'Password is incorrect' },
        })
        return
      }
      await markReauthenticated(session.id)
      await recordAudit(adminActor(req.admin!), 'admin', 'admin.reauth', 'dashboard', {
        ip: req.ip ?? '',
      }).catch(() => undefined)
      res.json({ ok: true })
    } catch (err) {
      next(err)
    }
  },
)

/* ------------------------------- Second factor ----------------------------- */

router.post('/totp/enroll', requireAuth, async (req, res, next) => {
  try {
    const session = req.adminSession!
    if (session.totpEnabled) {
      res.status(409).json({ error: 'Two-factor authentication is already enabled' })
      return
    }
    const secret = generateTotpSecret()
    await query(`UPDATE admin_users SET totp_pending_secret = $1 WHERE id = $2`, [secret, session.adminId])
    // The secret is returned once for the operator to add to an authenticator
    // app. It is never logged and never written to the audit trail.
    res.json({ secret, otpauthUri: totpUri(secret, session.email) })
  } catch (err) {
    next(err)
  }
})

const TotpVerifyBody = z.object({ code: z.string().trim().min(6).max(12) })

router.post('/totp/verify', requireAuth, async (req, res, next) => {
  try {
    const parsed = TotpVerifyBody.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'A 6-digit authentication code is required' })
      return
    }
    const session = req.adminSession!
    const rows = await query<{ totp_pending_secret: string | null; totp_enabled: boolean }>(
      `SELECT totp_pending_secret, totp_enabled FROM admin_users WHERE id = $1 LIMIT 1`,
      [session.adminId],
    )
    const admin = rows[0]
    if (!admin) {
      res.status(401).json({ success: false, error: { code: 'UNAUTHENTICATED', message: 'Authentication required' } })
      return
    }
    if (admin.totp_enabled) {
      res.status(409).json({ error: 'Two-factor authentication is already enabled' })
      return
    }
    if (!admin.totp_pending_secret) {
      res.status(400).json({ error: 'Start enrollment first' })
      return
    }
    const result = verifyTotp(admin.totp_pending_secret, parsed.data.code)
    if (!result.valid || result.step === undefined) {
      res.status(400).json({ error: 'That code is not valid. Check your authenticator app and try again.' })
      return
    }
    await query(
      `UPDATE admin_users
       SET totp_secret = totp_pending_secret,
           totp_pending_secret = NULL,
           totp_enabled = true,
           totp_last_step = $1,
           totp_enrolled_at = now()
       WHERE id = $2`,
      [result.step, session.adminId],
    )
    await recordAudit(adminActor(req.admin!), 'admin', 'admin.totp_enrolled', 'dashboard', {}).catch(
      () => undefined,
    )
    res.json({ ok: true })
  } catch (err) {
    next(err)
  }
})

export default router
