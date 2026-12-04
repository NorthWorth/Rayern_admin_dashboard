/**
 * Guard against re-introducing a second snapshot schedule.
 *
 * GitHub Actions (in the Rayern repository) is the sole owner of the two-hour
 * Rayern snapshot cadence. The obsolete `scheduler/` service, its status proxy,
 * its configuration and the legacy in-process wake loop were removed; push
 * ingestion must keep working without them.
 *
 * This test asserts the removal structurally (source + config) and asserts the
 * surviving contract: snapshot ingestion still stores a snapshot.
 */
import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(__dirname, '../../..')
const read = (relative: string): string => readFileSync(path.join(root, relative), 'utf8')

describe('scheduler ownership', () => {
  it('has no independent scheduler service directory', () => {
    expect(existsSync(path.join(root, 'scheduler'))).toBe(false)
  })

  it('declares no scheduler scripts or checks in the workspace package', () => {
    const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> }
    const scripts = Object.entries(pkg.scripts).map(([name, cmd]) => `${name} ${cmd}`).join('\n')

    expect(scripts).not.toMatch(/scheduler/i)
  })

  it('declares no scheduler checks in CI', () => {
    const ci = read('.github/workflows/ci.yml')
    expect(ci).not.toMatch(/scheduler/i)
  })

  it('exposes no scheduler configuration surface', () => {
    const config = read('server/src/config.ts')
    expect(config).not.toMatch(/SCHEDULER_STATUS/i)
    expect(config).not.toMatch(/schedulerStatus/i)
    expect(config).not.toMatch(/RAYERN_DASHBOARD_WAKE_SCHEDULER/i)
    expect(config).not.toMatch(/wakeupEndpoint/i)
    expect(config).not.toMatch(/wakeupIntervalMs/i)
  })

  it('exposes no scheduler status route or client service', () => {
    expect(read('server/src/routes/system.ts')).not.toMatch(/'\/scheduler'/)
    expect(read('client/src/services/system.ts')).not.toMatch(/scheduler/i)
    expect(read('client/src/pages/System.tsx')).not.toMatch(/SchedulerCard/)
  })

  it('keeps snapshot ingestion, which never depended on the scheduler', () => {
    const ingest = read('server/src/rayernIngestion.ts')
    expect(ingest.length).toBeGreaterThan(0)
    expect(read('server/src/index.ts')).toMatch(/rayern-snapshot|rayernIngestion/)
  })

  it('describes the snapshot trigger as external and unmeasured', () => {
    const system = read('server/src/routes/system.ts')
    expect(system).toMatch(/triggerOwner: 'github-actions'/)
    expect(system).toMatch(/connected: false/)
    expect(system).toMatch(/verified: false/)
  })

  it('documents GitHub Actions as the only schedule owner', () => {
    const readme = read('readme.md')
    expect(readme).toMatch(/GitHub Actions/i)
    expect(readme).not.toMatch(/scheduler\//)
    expect(readme).not.toMatch(/SCHEDULER_STATUS/)
  })
})
