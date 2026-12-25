/**
 * Errors routes — operational debugging info for dashboard/platform services.
 * Contains service/endpoint/status/message/trace — never customer content.
 */
import { Router } from 'express'
import { z } from 'zod'
import { query } from '../db'
import { requireReauth } from '../auth'
import { adminActor, recordAudit } from '../audit'

const router = Router()

const ListQuery = z.object({
  search: z.string().max(200).optional(),
  severity: z.enum(['low', 'medium', 'high', 'critical', 'all']).optional(),
})

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`)
}

router.get('/', async (req, res, next) => {
  try {
    const q = ListQuery.parse(req.query)
    const conditions: string[] = []
    const params: string[] = []

    if (q.search) {
      params.push(`%${escapeLike(q.search)}%`)
      const p = params.length
      conditions.push(
        `(service ILIKE $${p} ESCAPE '\\' OR endpoint ILIKE $${p} ESCAPE '\\' OR message ILIKE $${p} ESCAPE '\\' OR trace_id ILIKE $${p} ESCAPE '\\')`,
      )
    }
    if (q.severity && q.severity !== 'all') {
      params.push(q.severity)
      conditions.push(`severity = $${params.length}`)
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const rows = await query<{
      id: string
      severity: string
      service: string
      endpoint: string
      method: string
      status_code: number
      message: string
      trace_id: string | null
      count: number
      first_seen_at: Date
      last_seen_at: Date
    }>(
      `SELECT id, severity, service, endpoint, method, status_code, message, trace_id, count, first_seen_at, last_seen_at
       FROM errors ${where} ORDER BY last_seen_at DESC LIMIT 500`,
      params,
    )

    res.json(
      rows.map((r) => ({
        id: r.id,
        severity: r.severity,
        service: r.service,
        endpoint: r.endpoint,
        method: r.method,
        statusCode: r.status_code,
        // Bounded status class (2xx/3xx/4xx/5xx) for grouping — derived from
        // the status code only, never from user-controlled content.
        statusClass: r.status_code >= 100 && r.status_code < 600 ? `${Math.floor(r.status_code / 100)}xx` : 'n/a',
        message: r.message,
        traceId: r.trace_id ?? null,
        count: r.count,
        firstSeenAt: r.first_seen_at.toISOString(),
        lastSeenAt: r.last_seen_at.toISOString(),
      })),
    )
  } catch (err) {
    next(err)
  }
})

/* ----------------------------- Clearing rows ----------------------------- */
/*
 * Historical error records are operational noise once they are old; the founder
 * must be able to clear them without touching anything else. Both forms are
 * admin-only (the router is mounted behind requireAdmin), audited, and scoped
 * to the `errors` table only — snapshots, analytics, accounts, service health
 * and audit rows are never part of these statements.
 *
 *   DELETE /errors/:id            one record
 *   DELETE /errors?before=<ISO>   every record last seen before the cutoff
 *
 * `before` is mandatory for the bulk form and must be in the past, so no
 * request can wipe the list without stating what it treats as historical.
 * The audit entry is written AFTER a successful delete and carries counts only.
 */

const ErrorId = z.string().uuid()
const ClearQuery = z.object({ before: z.string().datetime() })

router.delete('/:id', requireReauth, async (req, res, next) => {
  try {
    const id = ErrorId.safeParse(req.params.id)
    if (!id.success) {
      res.status(400).json({ error: 'id must be a UUID' })
      return
    }
    const rows = await query<{ id: string }>(`DELETE FROM errors WHERE id = $1 RETURNING id`, [id.data])
    if (rows.length === 0) {
      res.status(404).json({ error: 'No error record with that id' })
      return
    }
    await recordAudit(
      req.admin ? adminActor(req.admin) : 'unknown-admin',
      'admin',
      'errors.deleted',
      id.data,
      { deleted: String(rows.length) },
    ).catch(() => undefined)
    res.json({ success: true, deleted: rows.length })
  } catch (err) {
    next(err)
  }
})

router.delete('/', requireReauth, async (req, res, next) => {
  try {
    const parsed = ClearQuery.safeParse(req.query)
    if (!parsed.success) {
      res.status(400).json({ error: 'before must be an ISO-8601 timestamp' })
      return
    }
    const before = new Date(parsed.data.before)
    if (Number.isNaN(before.getTime()) || before.getTime() > Date.now()) {
      res.status(400).json({ error: 'before must be a valid timestamp in the past' })
      return
    }
    const rows = await query<{ id: string }>(
      `DELETE FROM errors WHERE last_seen_at < $1 RETURNING id`,
      [before.toISOString()],
    )
    await recordAudit(
      req.admin ? adminActor(req.admin) : 'unknown-admin',
      'admin',
      'errors.cleared',
      'errors',
      { deleted: String(rows.length), before: before.toISOString() },
    ).catch(() => undefined)
    res.json({ success: true, deleted: rows.length })
  } catch (err) {
    next(err)
  }
})

export default router
