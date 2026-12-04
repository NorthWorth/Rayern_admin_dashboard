import { describe, expect, it } from 'vitest'
import {
  normalizeInstrumentation,
  normalizeModuleAdoption,
  normalizeOnboarding,
} from '../instrumentation'

/**
 * Module adoption and onboarding completion, as Rayern reports them.
 *
 * Both blocks must preserve "not measurable" instead of substituting a number:
 * a module without a data source stays unavailable with its own reason, and an
 * onboarding block without a completed count is unavailable rather than 0%.
 */
describe('normalizeModuleAdoption', () => {
  const payload = {
    eligibleWorkspaces: 40,
    modules: [
      { module: 'clients', label: 'Clients', workspacesUsing: 30, eligibleWorkspaces: 40, usagePct: 75 },
      { module: 'projects', label: 'Projects', workspacesUsing: 12, eligibleWorkspaces: 40, usagePct: 30 },
      {
        module: 'followups',
        label: 'Follow-ups',
        workspacesUsing: null,
        usagePct: null,
        available: false,
        reason: 'no_followup_source',
      },
    ],
  }

  it('keeps each module, its denominator and its share', () => {
    const dto = normalizeModuleAdoption(payload)

    expect(dto.available).toBe(true)
    expect(dto.eligibleWorkspaces).toBe(40)
    expect(dto.modules.map((m) => [m.module, m.workspacesUsing, m.usagePct])).toEqual([
      ['clients', 30, 75],
      ['projects', 12, 30],
      ['followups', null, null],
    ])
  })

  it('reports a module without a data source separately instead of zeroing it', () => {
    const followups = normalizeModuleAdoption(payload).modules.find((m) => m.module === 'followups')

    expect(followups).toMatchObject({ available: false, workspacesUsing: null, reason: 'no_followup_source' })
  })

  it('an empty module list is unavailable, not an empty "all good" table', () => {
    expect(normalizeModuleAdoption({ modules: [] }).available).toBe(false)
  })
})

describe('normalizeOnboarding', () => {
  it('reports the completed count and the share of all accounts', () => {
    const dto = normalizeOnboarding({
      totalAccounts: 118,
      completedAccounts: 52,
      incompleteAccounts: 66,
      completed30d: 9,
      completionRatePct: 44.07,
    })

    expect(dto).toMatchObject({
      available: true,
      totalAccounts: 118,
      completedAccounts: 52,
      incompleteAccounts: 66,
      completed30d: 9,
      completionRatePct: 44.07,
    })
  })

  it('derives the rate when Rayern sends counts only', () => {
    const dto = normalizeOnboarding({ totalAccounts: 200, completedAccounts: 50 })

    expect(dto.completionRatePct).toBe(25)
    expect(dto.incompleteAccounts).toBe(150)
  })

  it('without a completed count the block is unavailable, never 0%', () => {
    const dto = normalizeOnboarding({ totalAccounts: 10 })

    expect(dto.available).toBe(false)
    expect(dto.completedAccounts).toBeNull()
    expect(dto.completionRatePct).toBeNull()
  })

  it('an empty account base has no completion rate', () => {
    expect(normalizeOnboarding({ totalAccounts: 0, completedAccounts: 0 }).completionRatePct).toBeNull()
  })
})

describe('normalizeInstrumentation wiring', () => {
  it('carries both new blocks and nulls them when absent', () => {
    const dto = normalizeInstrumentation({
      onboarding: { totalAccounts: 4, completedAccounts: 1 },
      moduleAdoption: { eligibleWorkspaces: 4, modules: [{ module: 'tasks', workspacesUsing: 3 }] },
    })

    expect(dto.onboarding?.completedAccounts).toBe(1)
    expect(dto.moduleAdoption?.modules[0]).toMatchObject({ module: 'tasks', workspacesUsing: 3 })

    const empty = normalizeInstrumentation({})
    expect(empty.onboarding).toBeNull()
    expect(empty.moduleAdoption).toBeNull()
  })
})
