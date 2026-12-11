import { Router, type Request, type Response, type NextFunction } from 'express'
import { z } from 'zod'
import { requireRayernSnapshotToken } from '../auth/rayernSnapshotToken'
import { requireMonitoringToken } from '../auth/monitoringToken'
import { rateLimit } from '../auth'
import { ingestRayernSnapshot } from '../rayernIngestion'
import { ingestRayernAudience } from '../rayernAudienceIngestion'
import { SUPPRESSION_LOOKUP_MAX, lookupSuppressions } from '../suppression'

export const rayernPushRouter = Router()

rayernPushRouter.post('/internal/dashboard/rayern-snapshot', requireRayernSnapshotToken, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await ingestRayernSnapshot(req.body)
    if (!result.ok) {
      res.status(result.status ?? 400).json({
        success: false,
        error: { code: 'SNAPSHOT_REJECTED', message: result.error ?? 'Snapshot rejected' },
        snapshotId: result.snapshotId ?? null,
      })
      return
    }
    res.status(200).json({
      success: true,
      snapshotId: result.snapshotId ?? null,
      idempotent: Boolean(result.idempotent),
      sections: result.sections ?? [],
    })
  } catch (err) {
    next(err)
  }
})

rayernPushRouter.post('/internal/dashboard/rayern-audience', requireMonitoringToken, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await ingestRayernAudience(req.body)
    if (!result.ok) {
      res.status(result.status ?? 400).json({
        success: false,
        error: { code: 'AUDIENCE_REJECTED', message: result.error ?? 'Audience rejected' },
      })
      return
    }
    res.status(200).json({
      success: true,
      syncId: result.syncId ?? null,
      received: result.received ?? 0,
      upserted: result.upserted ?? 0,
      removed: result.removed ?? 0,
    })
  } catch (err) {
    next(err)
  }
})

/* ----------------------- Suppression lookup (Rayern) ----------------------- */

/**
 * The same service token Rayern already presents for the audience push. The
 * lookup replaces a whole-table read on Rayern's side: it can only ask about
 * the addresses of one send batch.
 */
const requireSuppressionLookupToken = (req: Request, res: Response, next: NextFunction): void => {
  requireMonitoringToken(req, res, next, { label: 'Suppression lookup' })
}

const SuppressionLookupBody = z.object({
  emails: z.array(z.string().trim().min(3).max(254)).min(1).max(SUPPRESSION_LOOKUP_MAX),
  purpose: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .regex(/^[A-Za-z0-9_-]+$/, 'purpose must be a short tag such as campaign or transactional'),
})

/**
 * POST /internal/dashboard/suppressions
 *
 * Server-to-server only. Called by the Rayern API before a send to learn which
 * addresses of its batch are on this dashboard's hard suppression list.
 *
 * Auth: `Authorization: Bearer <RAYERN_MONITORING_TOKEN>` (fail-closed while
 * unset), the same service account the admin proxy and the audience push use.
 * Rate limited to 60 requests/minute per IP; one request asks about at most
 * 100 addresses. Only the requested addresses are echoed back. An address
 * with no suppression row is returned as not suppressed.
 */
rayernPushRouter.post(
  '/internal/dashboard/suppressions',
  requireSuppressionLookupToken,
  rateLimit({ windowMs: 60_000, max: 60, key: 'suppression-lookup' }),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = SuppressionLookupBody.safeParse(req.body)
      if (!parsed.success) {
        res.status(400).json({
          success: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: `Body must be { emails: string[1-${SUPPRESSION_LOOKUP_MAX}], purpose: short tag }. Each address must be 3-254 characters.`,
          },
        })
        return
      }

      const { suppressed, notSuppressed } = await lookupSuppressions(parsed.data.emails)
      res.json({
        success: true,
        purpose: parsed.data.purpose,
        checked: suppressed.length + notSuppressed.length,
        suppressed,
        notSuppressed,
      })
    } catch (err) {
      next(err)
    }
  },
)

export default rayernPushRouter