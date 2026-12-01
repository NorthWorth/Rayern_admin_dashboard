// Generates a REAL Rayern snapshot through the production generation path
// (syncService.generateSnapshot → getDashboardMetrics) against an in-memory
// MongoDB, and writes it to /tmp/rayern-snapshot.json.
//
// Purpose: verify what the dashboard actually receives, rather than a fixture.
//
// Usage (from this directory, with the Rayern backend checked out elsewhere):
//   RAYERN_SERVER_DIR=/path/to/Rayern-backend/server node e2e-generate-rayern-snapshot.mjs
// then feed it through ingestion + API:
//   npx tsx src/scripts/e2e-ingest-snapshot.ts
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const rayernDir = process.env.RAYERN_SERVER_DIR
if (!rayernDir) {
  console.error('Set RAYERN_SERVER_DIR to the Rayern backend server checkout (contains src/services/syncService.js).')
  process.exit(1)
}
const { MongoMemoryServer } = createRequire(path.join(rayernDir, 'package.json'))('mongodb-memory-server')

process.env.NODE_ENV = 'development'
process.env.PORT = '5077'
process.env.CLIENT_URL = 'http://localhost:5173'
process.env.JWT_ACCESS_SECRET = 'e2e-access-secret-0123456789abcdef0123'
process.env.JWT_REFRESH_SECRET = 'e2e-refresh-secret-0123456789abcdef01'
process.env.MOCK_STORAGE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'rayern-e2e-'))
process.env.RAYERN_MONITORING_TOKEN = 'monitoring-secret-0123456789abcdef0123456789'
process.env.PAYSTACK_CURRENCY = 'USD'

const mongod = await MongoMemoryServer.create()
process.env.MONGODB_URI = mongod.getUri('rayern-e2e')

const src = (rel) => pathToFileURL(path.resolve(rayernDir, rel)).href

const { connectDatabase, disconnectDatabase } = await import(src('src/database/connection.js'))
const { User } = await import(src('src/models/user.js'))
const { Workspace } = await import(src('src/models/workspace.js'))
const { Client } = await import(src('src/models/client.js'))
const { Project } = await import(src('src/models/project.js'))
const { Subscription } = await import(src('src/models/subscription.js'))
const { Payment } = await import(src('src/models/payment.js'))
const { generateSnapshot } = await import(src('src/services/syncService.js'))

await connectDatabase()

const DAY = 24 * 60 * 60 * 1000
const daysAgo = (n) => new Date(Date.now() - n * DAY)

async function backdate(Model, id, date) {
  await Model.collection.updateOne({ _id: id }, { $set: { createdAt: date, updatedAt: date } })
}

const user = await User.create({
  firstName: 'E2E',
  lastName: 'Owner',
  email: 'e2e-owner@example.test',
  password: 'supersecret123',
  emailVerified: true,
})
await backdate(User, user._id, daysAgo(40))

const ws = await Workspace.create({ name: 'E2E workspace', owner: user._id, plan: 'pro', subscriptionStatus: 'active' })
await backdate(Workspace, ws._id, daysAgo(40))

const client = await Client.create({ owner: user._id, name: 'E2E client', status: 'Active' })
await backdate(Client, client._id, daysAgo(38))

const project = await Project.create({ owner: user._id, client: client._id, name: 'E2E project', status: 'Active' })
await backdate(Project, project._id, daysAgo(36))

await Subscription.create({
  workspaceId: ws._id,
  plan: 'pro',
  billingInterval: 'monthly',
  status: 'active',
  currentPeriodEnd: daysAgo(-20),
})

await Payment.create({
  reference: 'e2e-ref-1',
  workspaceId: ws._id,
  userId: user._id,
  plan: 'pro',
  billingInterval: 'monthly',
  amountMinor: 1900,
  currency: 'USD',
  status: 'success',
  fulfillmentStatus: 'fulfilled',
  verifiedAt: daysAgo(1),
  fulfilledAt: daysAgo(1),
})

const snapshot = await generateSnapshot()
const payload = { snapshotId: `e2e-${Date.now()}`, generatedAt: new Date().toISOString(), ...snapshot }

fs.writeFileSync('/tmp/rayern-snapshot.json', JSON.stringify(payload, null, 2))

const blockKeys = [
  'activation',
  'userActivity',
  'retention',
  'timeToFirstActivity',
  'workspaceAdoption',
  'cohortAdoption',
  'workspaceHealth',
  'subscriptionReconciliation',
  'analyticsMeta',
]

console.log('snapshotId:', payload.snapshotId)
console.log('top-level keys:', Object.keys(payload).sort().join(','))
for (const key of blockKeys) console.log(`  ${key}: ${payload[key] === undefined ? 'ABSENT' : payload[key] === null ? 'null' : 'object'}`)
console.log('activation:', JSON.stringify({
  eligible: payload.activation?.eligibleRegistrations,
  activated: payload.activation?.activatedUsers,
  rate: payload.activation?.activationRatePct,
  version: payload.activation?.definitionsVersion,
}))
console.log('workspaceHealth buckets:', JSON.stringify(payload.workspaceHealth?.byDuration))
console.log('retention d1:', JSON.stringify(payload.retention?.summary?.d1))
console.log('ttfa cohort keys:', JSON.stringify(Object.keys(payload.timeToFirstActivity?.byCohort?.[0] ?? {})))
console.log('reconciliation currencies:', JSON.stringify(payload.subscriptionReconciliation?.currencies))

await disconnectDatabase()
await mongod.stop()
process.exit(0)
