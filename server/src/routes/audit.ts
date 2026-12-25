/**
 * Audit route — administrative/system events performed through the dashboard.
 * Not a window into customer activity; only dashboard-originated events exist.
 *
 * Supports search, actor kind, date range (from/to) and pagination.
 */
import { Router } from 'express'
import { z } from 'zod'
import { query } from '../db'
import { toAuditEvent, type AuditRow } from '../format'

const router = Router()

const ListQuery = z.object({
  search: z.string().max(200).optional(),
  actorKind: z.enum(['admin', 'system', 'all']).optional(),
  from: z.string().max(40).optional(),
  to: z.string().max(40).optional(),
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
})

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`)
}

/** Parses an ISO date/datetime boundary. Date-only `to` covers the whole day (UTC). */
function parseBoundary(value: string, endOfDay: boolean): Date | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(trimmed)
  const date = dateOnly && endOfDay ? new Date(`${trimmed}T23:59:59.999Z`) : new Date(trimmed)
  return Number.isNaN(date.getTime()) ? null : date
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
        `(actor ILIKE $${p} ESCAPE '\\' OR action ILIKE $${p} ESCAPE '\\' OR target ILIKE $${p} ESCAPE '\\' OR metadata::text ILIKE $${p} ESCAPE '\\')`,
      )
    }
    if (q.actorKind && q.actorKind !== 'all') {
      params.push(q.actorKind)
      conditions.push(`actor_kind = $${params.length}`)
    }
    if (q.from && q.from.trim()) {
      const from = parseBoundary(q.from, false)
      if (!from) {
        res.status(400).json({ error: 'from must be an ISO date or timestamp' })
        return
      }
      params.push(from.toISOString())
      conditions.push(`timestamp >= $${params.length}`)
    }
    if (q.to && q.to.trim()) {
      const to = parseBoundary(q.to, true)
      if (!to) {
        res.status(400).json({ error: 'to must be an ISO date or timestamp' })
        return
      }
      params.push(to.toISOString())
      conditions.push(`timestamp <= $${params.length}`)
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const pageSize = q.pageSize ?? 50
    const page = q.page ?? 1
    const offset = (page - 1) * pageSize

    const totalRows = await query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM audit_events ${where}`,
      params,
    )
    const rows = await query<AuditRow>(
      `SELECT id, actor, actor_kind, action, target, metadata, timestamp
       FROM audit_events ${where}
       ORDER BY timestamp DESC
       LIMIT ${pageSize} OFFSET ${offset}`,
      params,
    )
    res.json({
      items: rows.map(toAuditEvent),
      total: Number(totalRows[0]?.count ?? 0),
      page,
      pageSize,
    })
  } catch (err) {
    next(err)
  }
})

export default router
