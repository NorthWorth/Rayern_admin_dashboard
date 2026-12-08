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
  rayernService: {
    blocks: vi.fn(),
    logs: vi.fn(),
    syntheticMonitoring: vi.fn(),
    syncDiagnostics: vi.fn(),
  },
}))

vi.mock('../services/platformMetrics', () => ({
  platformMetricsService: { overview: vi.fn() },
}))

import { rayernService } from '../services/rayern'
import { platformMetricsService } from '../services/platformMetrics'
import { RetentionPage } from '../pages/Retention'
import { RefreshProvider } from '../hooks/usePageRefresh'
import type { EngagementBlock, InstrumentationResponse } from '../lib/types'

const QUALIFIED = {
  available: true,
  reason: null,
  definitionVersion: '2026-12-04.v2',
  provisional: true,
  timezone: 'UTC',
  registeredUsers: 9,
  dailyThreshold: 10,
  wauMinDays: 3,
  mauMinDays: 15,
  dau: {
    value: 2,
    denominator: 9,
    ratePct: 22.2,
    previousValue: 1,
    deltaPct: 100,
    rule: 'qualifying users on the current UTC day',
    periodStart: '2026-12-07',
    periodEnd: '2026-12-07',
    provisional: true,
    provisionalReason: 'calendar_period_in_progress',
  },
  wau: {
    value: 3,
    denominator: 9,
    ratePct: 33.3,
    previousValue: 2,
    deltaPct: 50,
    rule: '3+ qualifying days this week',
    periodStart: '2026-12-07',
    periodEnd: '2026-12-13',
    provisional: true,
    provisionalReason: 'calendar_period_in_progress',
  },
  mau: {
    value: null,
    denominator: 9,
    ratePct: null,
    previousValue: null,
    deltaPct: null,
    rule: '15+ qualifying days this month',
    periodStart: '2026-12-01',
    periodEnd: '2026-12-31',
    provisional: true,
    provisionalReason: 'calendar_period_in_progress',
  },
  monthlyBands: { current: null, previous: null },
  daily: [{ date: '2026-12-07', qualifiedUsers: 2, registeredUsers: 9, qualificationRatePct: 22.2 }],
  weights: { 'client.created': 4, 'user.logged_in': 0.1 },
  caps: { 'client.created': 5 },
  limitations: [],
}

function engagementBlock(overrides: Partial<EngagementBlock> = {}): EngagementBlock {
  return {
    available: true,
    reason: null,
    // Deliberately different legacy values: they must never be displayed.
    dau: 7,
    wau: 11,
    mau: 20,
    definitionVersion: '2026-12-04.v2',
    qualification: { timezone: 'UTC', dailyThreshold: 10, wauMinDays: 3, mauMinDays: 15 },
    dailyActiveUsers: [{ date: '2026-12-07', count: 2 }],
    activityCounts: { usersWithAnyEventToday: 7, usersWithAnyEvent7d: 11, usersWithAnyEvent30d: 20 },
    cohorts: [
      { weekStart: '2026-11-23', size: 4, retainedNextWeek: 2, retentionPct: 50, mature: true },
    ],
    qualified: QUALIFIED,
    ...overrides,
  }
}

function instrumentation(engagement: EngagementBlock | null): InstrumentationResponse {
  return {
    blocks: {
      funnel: null,
      clientErrors: null,
      endpointHealth: null,
      dependencyConfig: null,
      syntheticMonitoring: null,
      productAdoption: null,
      marketingConsent: null,
      engagement,
    },
    syncedAt: '2026-12-07T06:00:00.000Z',
    received: engagement ? ['engagement'] : [],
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
  }
}

function renderPage(): void {
  render(
    <RefreshProvider>
      <MemoryRouter>
        <RetentionPage />
      </MemoryRouter>
    </RefreshProvider>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(platformMetricsService.overview).mockResolvedValue({
    registeredAccounts: 9,
    newAccounts30d: 1,
    verifiedAccounts: 7,
    unverifiedAccounts: 2,
    deletedAccounts30d: null,
    deletionRequestsPending: null,
    totalWorkspaces: 1,
    newWorkspaces30d: 0,
    avgMembersPerWorkspace: 1,
    registrationsTrend: [],
    planBreakdown: [],
    dataSource: 'rayern-sync',
    syncedAt: null,
  })
})

describe('Retention — unified active-user definition', () => {
  test('headline DAU/WAU/MAU are the qualified values, not the legacy any-event counts', async () => {
    vi.mocked(rayernService.blocks).mockResolvedValue(instrumentation(engagementBlock()))

    renderPage()

    await waitFor(() => expect(screen.getByText('DAU').parentElement).toHaveTextContent('2'))

    expect(screen.getByText('DAU').parentElement).not.toHaveTextContent('7')
    expect(screen.getByText('DAU').parentElement).toHaveTextContent('Qualified')
    expect(screen.getByText('WAU').parentElement).toHaveTextContent('3')
    // A null qualified MAU stays an em dash, never the legacy 20.
    expect(screen.getByText('MAU').parentElement).toHaveTextContent('—')

    // The old general-activity definition is gone from the page.
    expect(screen.queryByText(/General activity \(DAU/)).not.toBeInTheDocument()
    expect(screen.getByText(/DAU \/ WAU \/ MAU \(qualified\)/)).toBeInTheDocument()
  })

  test('cohort retention stays visible when qualified engagement is unavailable', async () => {
    vi.mocked(rayernService.blocks).mockResolvedValue(
      instrumentation(
        engagementBlock({
          dau: null,
          wau: null,
          mau: null,
          qualified: {
            ...QUALIFIED,
            available: false,
            reason: 'no_activity_data_yet',
            dau: null,
            wau: null,
            mau: null,
            daily: [],
          },
        }),
      ),
    )

    renderPage()

    await waitFor(() => expect(screen.getByText('Weekly retention cohorts')).toBeInTheDocument())

    expect(screen.getByText('DAU').parentElement).toHaveTextContent('—')
    expect(screen.getByText('1 of 1 matured')).toBeInTheDocument()
    expect(screen.getAllByText(/50\.0%/).length).toBeGreaterThan(0)
  })
})
