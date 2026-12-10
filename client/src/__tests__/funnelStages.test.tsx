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

vi.mock('../services/users', () => ({
  usersService: { stats: vi.fn() },
}))

vi.mock('../services/revenue', () => ({
  revenueService: { state: vi.fn() },
}))

import { rayernService } from '../services/rayern'
import { usersService } from '../services/users'
import { revenueService } from '../services/revenue'
import { FunnelsPage } from '../pages/Funnels'
import { RefreshProvider } from '../hooks/usePageRefresh'
import { ToastProvider } from '../components/ui/Toast'
import type { InstrumentationResponse, OnboardingBlock } from '../lib/types'

/**
 * Funnel stage states.
 *
 * The defects this guards: the onboarding stage hid its completion rate when
 * the aggregate could not produce one, the activation card called a proposed
 * definition "authoritative", and the retained stage must stay explicitly
 * unmeasured rather than borrow weekly cohort retention.
 */

const ACTIVATION = {
  definitionsVersion: '2026-11-20.v1',
  generatedAt: '2026-12-07T06:00:00.000Z',
  window: { activationWindowDays: 14, cohortDays: 90 },
  eligibleRegistrations: 30,
  activatedUsers: 9,
  activationRatePct: 30,
  immatureRegistrations: 10,
  noQualifyingAction: 21,
  timeToActivationDays: { median: 2.5, average: 3.1, p90: 6, samples: 9 },
  byCohort: [],
}

function instrumentation(onboarding: OnboardingBlock | null): InstrumentationResponse {
  return {
    blocks: {
      funnel: {
        hasVisitorData: false,
        visits30d: null,
        signupIntents30d: null,
        registrations30d: 20,
        activated30d: 4,
        attributedSignups30d: 10,
        daily: [],
        topSources: [],
        conversion: {
          visitToIntentPct: null,
          intentToRegistrationPct: null,
          registrationToActivationPct: 20,
          visitToRegistrationPct: null,
        },
        attributionCoveragePct: 50,
      },
      clientErrors: null,
      endpointHealth: null,
      dependencyConfig: null,
      syntheticMonitoring: null,
      productAdoption: null,
      moduleAdoption: null,
      onboarding,
      marketingConsent: null,
      engagement: null,
    },
    syncedAt: '2026-12-07T06:00:00.000Z',
    received: onboarding ? ['funnel', 'onboarding'] : ['funnel'],
    analytics: {
      activation: ACTIVATION,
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
          <FunnelsPage />
        </MemoryRouter>
      </ToastProvider>
    </RefreshProvider>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(usersService.stats).mockResolvedValue({
    totalUsers: 40,
    newUsers7d: 3,
    verified: 30,
    unverified: 10,
    deleted30d: null,
  })
  vi.mocked(revenueService.state).mockResolvedValue({ kind: 'empty' } as never)
})

describe('onboarding stage', () => {
  test('shows the completed-account count and the completion rate from the aggregate', async () => {
    vi.mocked(rayernService.blocks).mockResolvedValue(
      instrumentation({
        available: true,
        totalAccounts: 12,
        completedAccounts: 7,
        incompleteAccounts: 5,
        completed30d: 2,
        completionRatePct: 58.3,
      }),
    )
    renderPage()

    await waitFor(() => expect(screen.getByText(/7 of 12 accounts/)).toBeInTheDocument())
    expect(screen.getByText(/completion rate 58\.3%/)).toBeInTheDocument()
    expect(screen.getByText(/2 completed in the last 30 days/)).toBeInTheDocument()
  })

  test('a null rate renders as unavailable, never as 0%', async () => {
    vi.mocked(rayernService.blocks).mockResolvedValue(
      instrumentation({
        available: true,
        totalAccounts: 0,
        completedAccounts: 0,
        incompleteAccounts: 0,
        completed30d: 0,
        completionRatePct: null,
      }),
    )
    renderPage()

    await waitFor(() => expect(screen.getByText(/completion rate —/)).toBeInTheDocument())
    expect(screen.queryByText(/completion rate 0\.0%/)).not.toBeInTheDocument()
  })

  test('an unavailable aggregate is reported, not filled with a number', async () => {
    vi.mocked(rayernService.blocks).mockResolvedValue(
      instrumentation({
        available: false,
        totalAccounts: null,
        completedAccounts: null,
        incompleteAccounts: null,
        completed30d: null,
        completionRatePct: null,
      }),
    )
    renderPage()

    await waitFor(() =>
      expect(
        screen.getByText(/Rayern reported the onboarding aggregate as unavailable/),
      ).toBeInTheDocument(),
    )
  })
})

describe('activation and retained stage wording', () => {
  test('activation is labelled an implemented calculation of a proposed definition', async () => {
    vi.mocked(rayernService.blocks).mockResolvedValue(instrumentation(null))
    renderPage()

    await waitFor(() =>
      expect(
        screen.getByRole('heading', { name: /Activation \(implemented calculation — proposed definition\)/i }),
      ).toBeInTheDocument(),
    )
    expect(screen.getByText('Proposed — not an approved KPI')).toBeInTheDocument()
    expect(screen.queryByText(/authoritative definition/i)).not.toBeInTheDocument()
  })

  test('the retained stage stays explicitly unmeasured and borrows no rate', async () => {
    vi.mocked(rayernService.blocks).mockResolvedValue(instrumentation(null))
    renderPage()

    await waitFor(() =>
      expect(screen.getByText(/The funnel block carries no retained-stage count/)).toBeInTheDocument(),
    )

    const retained = screen.getByText('Retained').closest('li')
    expect(retained).toHaveTextContent('Not measured')
    // No percentage and no cohort-retention figure is shown for this stage.
    expect(retained).not.toHaveTextContent('%')
  })
})
