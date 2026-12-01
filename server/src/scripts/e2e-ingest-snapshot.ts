/**
 * Cross-service verification (no live Rayern instance needed):
 *
 *   /tmp/rayern-snapshot.json  (produced by the REAL Rayern
 *   syncService.generateSnapshot against an in-memory MongoDB)
 *        → dashboard ingestRayernSnapshot (validation + transaction)
 *        → embedded Postgres (rayern_sync_state)
 *        → GET /rayern/blocks (the dashboard API the UI reads)
 *
 * Run with: npx tsx src/scripts/e2e-ingest-snapshot.ts
 */
import fs from 'node:fs'
import { createServer } from 'node:http'
import express from 'express'

process.env.EMBEDDED_PG_PORT = process.env.EMBEDDED_PG_PORT ?? '54394'
process.env.RAYERN_SNAPSHOT_TOKEN = process.env.RAYERN_SNAPSHOT_TOKEN ?? 'e2e-snapshot-token'
process.env.TELEMETRY_ENABLED = 'false'
delete process.env.DATABASE_URL

const db = await import('../db')
await db.startEmbeddedDbIfConfigured()
await db.initDb()
db.setDbReady(true)

const { ingestRayernSnapshot } = await import('../rayernIngestion')
const { readAnalyticsBlocks, normalizeAnalytics } = await import('../analytics')
const { rayernInternalRouter } = await import('../routes/rayernInternal')

const payload = JSON.parse(fs.readFileSync('/tmp/rayern-snapshot.json', 'utf8')) as Record<string, unknown>

const result = await ingestRayernSnapshot(payload)
console.log('ingest:', JSON.stringify({ ok: result.ok, idempotent: result.idempotent ?? false, sections: result.sections, error: result.error }))

const stored = await readAnalyticsBlocks()
const dto = normalizeAnalytics(stored)
console.log('stored received:', dto.received.join(','))
console.log('stored unavailable:', dto.unavailable.join(',') || '(none)')
console.log('definitionsVersion:', dto.definitionsVersion, '· generatedAt:', dto.generatedAt, '· syncedAt:', dto.syncedAt)

const activation = dto.analytics.activation as Record<string, unknown> | null
const health = dto.analytics.workspaceHealth as unknown as { byDuration: Record<string, number> } | null
const retention = dto.analytics.retention as unknown as {
  summary: { d1: { retainedUsers: number | null; retentionPct: number | null; insufficientObservation: boolean } }
} | null
const reconciliation = dto.analytics.subscriptionReconciliation as unknown as {
  lastReconciliationAt: string | null
  subscriptions: { unpaidSubscriptions: number }
} | null

console.log('activation:', JSON.stringify({ eligible: activation?.eligibleRegistrations, activated: activation?.activatedUsers, rate: activation?.activationRatePct }))
console.log('workspaceHealth.byDuration:', JSON.stringify(health?.byDuration))
console.log('retention.d1:', JSON.stringify(retention?.summary.d1))
console.log('reconciliation:', JSON.stringify({ unpaid: reconciliation?.subscriptions.unpaidSubscriptions, lastReconciliationAt: reconciliation?.lastReconciliationAt }))

// Serve the API exactly as the deployed router is mounted (auth is applied by
// the app mount; this checks the response contract the frontend consumes).
const app = express()
app.use('/rayern', rayernInternalRouter)
const server = createServer(app)
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
const port = (server.address() as { port: number }).port

const res = await fetch(`http://127.0.0.1:${port}/rayern/blocks`)
const body = (await res.json()) as Record<string, unknown>
const analytics = body.analytics as Record<string, unknown>
const apiHealth = analytics.workspaceHealth as { byDuration: Record<string, number> } | null
const apiActivation = analytics.activation as Record<string, unknown> | null

console.log('GET /rayern/blocks:', res.status)
console.log('  analyticsReceived:', JSON.stringify(body.analyticsReceived))
console.log('  analyticsUnavailable:', JSON.stringify(body.analyticsUnavailable))
console.log('  analyticsSyncedAt:', body.analyticsSyncedAt)
console.log('  activation via API:', JSON.stringify({ activated: apiActivation?.activatedUsers, rate: apiActivation?.activationRatePct }))
console.log('  buckets via API:', JSON.stringify(apiHealth?.byDuration))

await new Promise<void>((resolve) => server.close(() => resolve()))
process.exit(0)
