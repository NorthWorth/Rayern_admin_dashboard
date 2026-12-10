import { beforeEach, describe, expect, test, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

vi.hoisted(() => {
  class ResizeObserverStub {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub
})

vi.mock('../services/rayern', () => ({
  rayernService: { blocks: vi.fn() },
}))

vi.mock('../services/workspaces', () => ({
  workspacesService: { stats: vi.fn() },
}))

vi.mock('../services/platformMetrics', () => ({
  platformMetricsService: { overview: vi.fn() },
}))

import { rayernService } from '../services/rayern'
import { workspacesService } from '../services/workspaces'
import { platformMetricsService } from '../services/platformMetrics'
import { AdoptionPage } from '../pages/Adoption'
import { RefreshProvider } from '../hooks/usePageRefresh'
import { ToastProvider } from '../components/ui/Toast'
import type { InstrumentationResponse, ModuleAdoptionBlock } from '../lib/types'

/**
 * Module adoption.
 *
 * The defects this guards: a second, hard-coded "Module adoption" table sat
 * above the real one and marked every module "Not measured", and the workspace
 * KPIs rendered 0 when the aggregate was unavailable. A module Rayern cannot
 * measure must be reported on its own, with its reason, while the other rows
 * keep their real values.
 */

function instrumentation(moduleAdoption: ModuleAdoptionBlock | null): InstrumentationResponse {
  return {
    blocks: {
      funnel: null,
      clientErrors: null,
      endpointHealth: null,
      dependencyConfig: null,
      syntheticMonitoring: null,
      productAdoption: null,
      moduleAdoption,
      marketingConsent: null,
      engagement: null,
    },
    syncedAt: '2026-12-07T06:00:00.000Z',
    received: moduleAdoption ? ['moduleAdoption'] : [],
    analytics: {
      activation: null,
      userActivity: null,
      retention: null,
      timeToFirstActivity: null,
      workspaceAdoption: null,
      cohortAdoption: null,
      workspaceHealth: null,
      subscriptionReconciliation: null,
    },
    analyticsMeta: null,
    analyticsReceived: [],
    analyticsUnavailable: [],
    analyticsSyncedAt: null,
    definitionsVersion: null,
    analyticsGeneratedAt: null,
  } as unknown as InstrumentationResponse
}

function renderPage(): void {
  render(
    <RefreshProvider>
      <ToastProvider>
        <MemoryRouter>
          <AdoptionPage />
        </MemoryRouter>
      </ToastProvider>
    </RefreshProvider>,
  )
}

const MODULES: ModuleAdoptionBlock = {
  available: true,
  eligibleWorkspaces: 10,
  modules: [
    { module: 'clients', label: 'Clients', workspacesUsing: 6, eligibleWorkspaces: 10, usagePct: 60, available: true, reason: null },
    { module: 'tasks', label: 'Tasks', workspacesUsing: 0, eligibleWorkspaces: 10, usagePct: 0, available: true, reason: null },
    {
      module: 'follow_ups',
      label: 'Follow-ups',
      workspacesUsing: null,
      eligibleWorkspaces: 10,
      usagePct: null,
      available: false,
      reason: 'no persisted follow-up source',
    },
  ],
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(platformMetricsService.overview).mockResolvedValue(null as never)
  vi.mocked(workspacesService.stats).mockResolvedValue({
    total: 10,
    newWorkspaces30d: 2,
    avgMembersPerWorkspace: 3,
    proWorkspaces: 1,
    teamWorkspaces: 0,
  })
})

describe('module adoption table', () => {
  test('renders each module from the report and names the unmeasurable one', async () => {
    vi.mocked(rayernService.blocks).mockResolvedValue(instrumentation(MODULES))
    renderPage()

    await waitFor(() => expect(screen.getByText('Clients')).toBeInTheDocument())

    // The measured module keeps its real share.
    const clientsRow = screen.getByText('Clients').closest('tr')
    expect(clientsRow).toHaveTextContent('6')
    expect(clientsRow).toHaveTextContent('60.0%')

    // A measured zero stays a zero.
    const tasksRow = screen.getByText('Tasks').closest('tr')
    expect(tasksRow).toHaveTextContent('0')
    expect(tasksRow).toHaveTextContent('0.0%')

    // The unavailable module is reported separately, with its reason.
    const followUpsRow = screen.getByText('Follow-ups').closest('tr')
    expect(followUpsRow).toHaveTextContent('Not measurable: no persisted follow-up source')
    expect(followUpsRow).not.toHaveTextContent('0')
  })

  test('no longer renders a second hard-coded table that marks everything unmeasured', async () => {
    vi.mocked(rayernService.blocks).mockResolvedValue(instrumentation(MODULES))
    renderPage()

    await waitFor(() => expect(screen.getByText('Clients')).toBeInTheDocument())

    // Exactly one "Module adoption" card remains.
    expect(screen.getAllByText('Module adoption')).toHaveLength(1)
    // The stale table's columns and badge are gone.
    expect(screen.queryByText('Awaiting instrumentation')).not.toBeInTheDocument()
    expect(screen.queryByText('Measurement level')).not.toBeInTheDocument()
    expect(screen.queryByText('Workspaces using it')).not.toBeInTheDocument()
  })

  test('workspace KPIs show unavailable, not zero, when the aggregate is missing', async () => {
    vi.mocked(rayernService.blocks).mockResolvedValue(instrumentation(null))
    vi.mocked(workspacesService.stats).mockRejectedValue(new Error('aggregate failed'))
    renderPage()

    await waitFor(() =>
      expect(screen.getByText('Workspaces').parentElement).toHaveTextContent('—'),
    )
    expect(screen.getByText('Workspaces').parentElement).not.toHaveTextContent(/\b0\b/)
    expect(screen.getByText('New workspaces · 30d').parentElement).toHaveTextContent('—')
  })
})
