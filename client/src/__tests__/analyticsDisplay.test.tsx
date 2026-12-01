import { describe, expect, test, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import type { ReactNode } from 'react'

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

vi.mock('../services/workspaces', () => ({
  workspacesService: { stats: vi.fn(), list: vi.fn() },
}))

vi.mock('../services/revenue', () => ({
  revenueService: { state: vi.fn() },
}))

import { rayernService } from '../services/rayern'
import { platformMetricsService } from '../services/platformMetrics'
import { workspacesService } from '../services/workspaces'
import { revenueService } from '../services/revenue'
import { RetentionPage } from '../pages/Retention'
import { AdoptionPage } from '../pages/Adoption'
import { AcquisitionPage } from '../pages/Acquisition'
import { RevenuePage } from '../pages/Revenue'
import { RefreshProvider } from '../hooks/usePageRefresh'
import { ToastProvider } from '../components/ui/Toast'
import type { AnalyticsBlocks, InstrumentationResponse } from '../lib/types'

const EMPTY_ANALYTICS: AnalyticsBlocks = {
  activation: null,
  userActivity: null,
  retention: null,
  timeToFirstActivity: null,
  workspaceAdoption: null,
  cohortAdoption: null,
  workspaceHealth: null,
  subscriptionReconciliation: null,
}

const BASE: InstrumentationResponse = {
  blocks: {
    funnel: null,
    clientErrors: null,
    endpointHealth: null,
    dependencyConfig: null,
    syntheticMonitoring: null,
    productAdoption: null,
    marketingConsent: null,
    engagement: null,
  },
  syncedAt: '2026-11-22T06:00:00.000Z',
  received: [],
  analytics: EMPTY_ANALYTICS,
  analyticsMeta: null,
  analyticsReceived: [],
  analyticsUnavailable: [],
  analyticsSyncedAt: '2026-11-22T06:00:00.000Z',
  definitionsVersion: '2026-11-20.v1',
  analyticsGeneratedAt: '2026-11-22T06:00:00.000Z',
}

function withAnalytics(partial: Partial<AnalyticsBlocks>): InstrumentationResponse {
  return { ...BASE, analytics: { ...EMPTY_ANALYTICS, ...partial } }
}

const RUNTIME = {
  definitionsVersion: '2026-11-20.v1',
  generatedAt: '2026-11-22T06:00:00.000Z',
}

const RETENTION = {
  ...RUNTIME,
  available: true,
  reason: null,
  window: { cohortDays: 90, retentionDays: [1, 7, 30] },
  summary: {
    d1: { cohortMembersConsidered: 10, retainedUsers: 4, retentionPct: 40, insufficientObservation: false },
    d7: { cohortMembersConsidered: 10, retainedUsers: 2, retentionPct: 20, insufficientObservation: false },
    d30: { cohortMembersConsidered: 0, retainedUsers: null, retentionPct: null, insufficientObservation: true },
  },
  cohorts: [
    {
      weekStart: '2026-11-02',
      cohortSize: 6,
      observationComplete: { d1: true, d7: true, d30: false },
      retained: { d1: 2, d7: 1, d30: null },
      retentionPct: { d1: 33.33, d7: 16.67, d30: null },
    },
  ],
}

const TTFA = {
  ...RUNTIME,
  window: { cohortDays: 180, observationDays: 14 },
  eligibleUsers: 6,
  usersWithQualifyingAction: 4,
  usersWithoutQualifyingAction: 2,
  pendingObservationUsers: 0,
  medianDays: 5.5,
  averageDays: 8.25,
  p90Days: 20,
  samples: 4,
  byCohort: [
    {
      weekStart: '2026-11-16',
      eligible: 2,
      withAction: null,
      medianDays: null,
      observationComplete: false,
      observationCompleteAt: '2026-12-07T00:00:00.000Z',
    },
  ],
}

const WORKSPACE_HEALTH = {
  ...RUNTIME,
  window: { inactivityDays: 30 },
  totalEligibleWorkspaces: 10,
  activeWorkspaces: 5,
  inactiveWorkspaces: 2,
  newWorkspacesNoActivity: 1,
  unknownNoActivityHistory: 2,
  inactivityRatePct: 28.57,
  byDuration: {
    active_0_7d: 3,
    active_8_30d: 2,
    inactive_31_60d: 1,
    inactive_61_90d: 1,
    inactive_over_90d: 0,
  },
  monthlyTrend: [],
}

const COHORT_ADOPTION = {
  ...RUNTIME,
  window: { cohortDays: 90, milestoneDays: 14 },
  matureCohorts: 1,
  immatureCohorts: 1,
  overallAdoptionRatePct: 33.33,
  cohorts: [
    {
      weekStart: '2026-10-19',
      cohortSize: 3,
      observationComplete: true,
      usersWithFirstAction: 2,
      usersActivatedWithin14d: 1,
      adoptionRatePct: 33.33,
      medianDaysToFirstAction: 4,
      usersActiveAfterRegistration: 2,
    },
    {
      weekStart: '2026-11-16',
      cohortSize: 2,
      observationComplete: false,
      usersWithFirstAction: null,
      usersActivatedWithin14d: null,
      adoptionRatePct: null,
      medianDaysToFirstAction: null,
      usersActiveAfterRegistration: null,
    },
  ],
}

const WORKSPACE_ADOPTION = {
  ...RUNTIME,
  window: { activityDays: 30, trendWeeks: 12 },
  attribution: 'owner_derived',
  ambiguousOwnerWorkspaces: 2,
  totals: {
    eligibleWorkspaces: 10,
    withMeaningfulActivity: 4,
    withActiveProjects: 3,
    withOpenTasks: 3,
    withActiveClients: 3,
    withDeliverableActivity: 1,
    withReviewActivity: 1,
  },
  adoptionRatePct: 40,
  weekly: [],
  entityContext: { clients: { total: 12, owners: 5 } },
}

const USER_ACTIVITY = {
  ...RUNTIME,
  available: true,
  reason: null,
  window: { dailyDays: 30, weeklyWeeks: 12 },
  daily: [],
  weekly: [{ weekStart: '2026-11-16', newUsers: 4, returningUsers: 6, activeUsers: 10 }],
  totals: { newUsers: 4, returningUsers: 6, activeUsers: 10 },
}

const RECONCILIATION = {
  ...RUNTIME,
  subscriptions: {
    totalSubscriptions: 4,
    activeSubscriptions: 2,
    nonRenewingSubscriptions: 0,
    pastDueSubscriptions: 1,
    cancelledSubscriptions: 1,
    expiredSubscriptions: 0,
    unpaidSubscriptions: 2,
    statusDistribution: { active: 2, past_due: 1, canceled: 1 },
  },
  payments: {
    totalPayments: 3,
    reconciledSuccess: 1,
    unfulfilledSuccess: 1,
    failedPayments: 1,
    stalePending: 0,
    byCurrency: [
      { currency: 'USD', total: 2, success: 1, failed: 1, pending: 0, successAmountMinor: 1900 },
      { currency: 'NGN', total: 1, success: 1, failed: 0, pending: 0, successAmountMinor: 5000000 },
    ],
  },
  mismatches: { subscriptionWithoutSuccessfulPayment: 2, workspaceMirrorMismatch: 1, successPaymentNotFulfilled: 1 },
  lastPaymentVerifiedAt: '2026-11-21T06:00:00.000Z',
  lastFulfillmentAt: null,
  lastReconciliationAt: null,
  lastReconciliationReason: 'the reconciliation scheduler does not persist a run log',
  currency: 'mixed',
  currencies: ['NGN', 'USD'],
}

function renderPage(ui: ReactNode): void {
  render(
    <RefreshProvider>
      <MemoryRouter>
        <ToastProvider>{ui}</ToastProvider>
      </MemoryRouter>
    </RefreshProvider>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(rayernService.blocks).mockResolvedValue(BASE)
  vi.mocked(platformMetricsService.overview).mockResolvedValue({
    registeredAccounts: 0,
    newAccounts30d: 0,
    verifiedAccounts: 0,
    unverifiedAccounts: 0,
    deletedAccounts30d: null,
    deletionRequestsPending: null,
    totalWorkspaces: null,
    newWorkspaces30d: null,
    registrationsTrend: [],
    planBreakdown: [],
    dataSource: 'rayern-sync',
    syncedAt: null,
  } as never)
  vi.mocked(workspacesService.stats).mockResolvedValue({
    total: 10,
    newWorkspaces30d: 1,
    avgMembersPerWorkspace: 1.2,
    proWorkspaces: 0,
    teamWorkspaces: 0,
  } as never)
  vi.mocked(revenueService.state).mockResolvedValue({ kind: 'unavailable' } as never)
})

describe('Retention — day-N retention and time to first activity', () => {
  test('renders D1/D7 and keeps an immature D30 empty instead of 0%', async () => {
    vi.mocked(rayernService.blocks).mockResolvedValue(withAnalytics({ retention: RETENTION, timeToFirstActivity: TTFA }))

    renderPage(<RetentionPage />)

    await waitFor(() => expect(screen.getByText('40.0%')).toBeInTheDocument())

    expect(screen.getByText('20.0%')).toBeInTheDocument()
    // The immature D30 KPI shows an em dash, and its card says why.
    const d30Card = screen.getByText('D30 retention').parentElement
    expect(d30Card).toHaveTextContent('—')
    expect(d30Card).toHaveTextContent('not a 0% result')
    // The cohort row marks D30 as immature rather than showing a rate.
    const cohortRow = screen.getByText('33.3%').closest('tr')
    expect(cohortRow).toHaveTextContent('immature')
    expect(cohortRow).toHaveTextContent('16.7%')
  })

  test('renders time-to-first-activity with separate no-action users and cohort maturity', async () => {
    vi.mocked(rayernService.blocks).mockResolvedValue(withAnalytics({ timeToFirstActivity: TTFA }))

    renderPage(<RetentionPage />)

    await waitFor(() => expect(screen.getByText('5.5')).toBeInTheDocument())
    expect(screen.getByText(/4 of 6/)).toBeInTheDocument()
    expect(screen.getByText(/never treated as 0 days/)).toBeInTheDocument()
    expect(screen.getByText(/1 still inside their 14-day window/)).toBeInTheDocument()
  })

  test('shows an unavailable state when the retention block was never synchronized', async () => {
    renderPage(<RetentionPage />)

    await waitFor(() => expect(screen.getAllByText('Day-N retention').length).toBeGreaterThan(0))
    expect(screen.getByText(/Rayern’s `retention` analytics block/)).toBeInTheDocument()
  })
})

describe('Adoption — workspace health and adoption', () => {
  test('renders the exact duration buckets and never counts new/unknown as inactive', async () => {
    vi.mocked(rayernService.blocks).mockResolvedValue(
      withAnalytics({ workspaceHealth: WORKSPACE_HEALTH, workspaceAdoption: WORKSPACE_ADOPTION }),
    )

    renderPage(<AdoptionPage />)

    await waitFor(() => expect(screen.getByText('Workspace health')).toBeInTheDocument())

    for (const key of [
      'active_0_7d',
      'active_8_30d',
      'inactive_31_60d',
      'inactive_61_90d',
      'inactive_over_90d',
    ]) {
      expect(screen.getByText(key)).toBeInTheDocument()
    }
    expect(screen.getByText('active_0_7d').closest('tr')).toHaveTextContent('3')
    expect(screen.getByText('inactive_31_60d').closest('tr')).toHaveTextContent('1')

    // Inactive is 2; new (1) and unknown (2) are reported separately.
    const inactiveCard = screen.getByText('Inactive').parentElement
    expect(inactiveCard).toHaveTextContent('2')
    expect(inactiveCard).toHaveTextContent('No owner activity for 30+ days')
    expect(screen.getByText('New · no activity yet').parentElement).toHaveTextContent('not inactive')
    expect(screen.getByText('Unknown history').parentElement).toHaveTextContent('not inactive')
    // The partition statement uses active + inactive (7), not all workspaces.
    expect(screen.getByText(/7 classified workspaces/)).toBeInTheDocument()
  })

  test('marks immature cohort adoption as immature with no rate', async () => {
    vi.mocked(rayernService.blocks).mockResolvedValue(withAnalytics({ cohortAdoption: COHORT_ADOPTION }))

    renderPage(<AdoptionPage />)

    await waitFor(() => expect(screen.getAllByText('Immature').length).toBeGreaterThan(0))
    expect(screen.getAllByText('33.3%').length).toBeGreaterThan(0)
    expect(screen.getByText(/not 0% adoption/)).toBeInTheDocument()
  })
})

describe('Acquisition — new vs returning active users', () => {
  test('renders the split and its totals without confusing them with registrations', async () => {
    vi.mocked(rayernService.blocks).mockResolvedValue(withAnalytics({ userActivity: USER_ACTIVITY }))

    renderPage(<AcquisitionPage />)

    await waitFor(() => expect(screen.getByText('New vs returning active users')).toBeInTheDocument())
    expect(screen.getByText('New active').parentElement).toHaveTextContent('4')
    expect(screen.getByText('Returning active').parentElement).toHaveTextContent('6')
    expect(screen.getByText('Active (sum of days)').parentElement).toHaveTextContent('10')
    expect(screen.getByText(/not a distinct-user count/)).toBeInTheDocument()
  })
})

describe('Revenue — subscription reconciliation', () => {
  test('renders reconciliation counts and leaves an absent run timestamp unavailable', async () => {
    vi.mocked(rayernService.blocks).mockResolvedValue(
      withAnalytics({ subscriptionReconciliation: RECONCILIATION }),
    )

    renderPage(<RevenuePage />)

    await waitFor(() => expect(screen.getByText('Subscription reconciliation')).toBeInTheDocument())

    expect(screen.getByText('Unpaid subscriptions').parentElement).toHaveTextContent('2')
    expect(screen.getByText('Unfulfilled successful payments').parentElement).toHaveTextContent('1')
    expect(screen.getByText('Mirror mismatches').parentElement).toHaveTextContent('1')

    // Per-currency totals are preserved separately…
    expect(screen.getByText('USD').closest('tr')).toHaveTextContent('2')
    expect(screen.getByText('NGN').closest('tr')).toHaveTextContent('5,000,000')

    // …and the missing reconciliation run is never replaced by a payment time.
    expect(screen.getByText('Last reconciliation run').parentElement).toHaveTextContent('Not recorded')
    expect(screen.getByText('Last payment verified').parentElement).toHaveTextContent(/Nov 21/)
    expect(screen.getByText('Last payment fulfilled').parentElement).toHaveTextContent('Never recorded')
  })
})
