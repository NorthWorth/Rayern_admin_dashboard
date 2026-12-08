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

vi.mock('../services/platformMetrics', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/platformMetrics')>()
  return {
    ...actual,
    platformMetricsService: { overview: vi.fn() },
  }
})

import { platformMetricsService, normalizePlatformMetrics } from '../services/platformMetrics'
import { MetricsPage } from '../pages/Metrics'
import { RefreshProvider } from '../hooks/usePageRefresh'
import type { PlatformMetricsOverview } from '../lib/types'

const COMPLETE: PlatformMetricsOverview = {
  registeredAccounts: 42,
  newAccounts30d: 5,
  verifiedAccounts: 30,
  unverifiedAccounts: 12,
  deletedAccounts30d: null,
  deletionRequestsPending: null,
  totalWorkspaces: 7,
  newWorkspaces30d: 2,
  avgMembersPerWorkspace: 3.5,
  registrationsTrend: [
    { date: '2026-12-01', count: 3 },
    { date: '2026-12-02', count: 1 },
  ],
  planBreakdown: [
    { plan: 'free', count: 5 },
    { plan: 'pro', count: 2 },
  ],
  dataSource: 'rayern-sync',
  syncedAt: '2026-12-02T06:00:00.000Z',
}

function renderPage(): void {
  render(
    <RefreshProvider>
      <MemoryRouter>
        <MetricsPage />
      </MemoryRouter>
    </RefreshProvider>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('Platform metrics page', () => {
  test('renders the loading state, then the report with valid data', async () => {
    let resolve!: (value: PlatformMetricsOverview) => void
    vi.mocked(platformMetricsService.overview).mockReturnValue(
      new Promise<PlatformMetricsOverview>((r) => {
        resolve = r
      }),
    )

    renderPage()

    expect(screen.getByText('Registered accounts').parentElement).toHaveTextContent('—')
    expect(screen.getByText('New registrations')).toBeInTheDocument()

    resolve(COMPLETE)

    await waitFor(() => expect(screen.getByText('Registered accounts').parentElement).toHaveTextContent('42'))
    expect(screen.getByText('New accounts (30d)').parentElement).toHaveTextContent('5')
    expect(screen.getByText('Total workspaces').parentElement).toHaveTextContent('7')
    expect(screen.getByText('Workspace plans')).toBeInTheDocument()
    // The page is still mounted after all promises settle.
    expect(screen.getByText('Account verification')).toBeInTheDocument()
  })

  test('regression: a partial snapshot without collection fields still renders', async () => {
    // This is the exact production shape that blanked the page: the stored
    // accounts aggregate predates `registrationsTrend`, so the API omitted it.
    const partial = {
      ...COMPLETE,
      registrationsTrend: undefined,
      planBreakdown: undefined,
    } as unknown as PlatformMetricsOverview
    vi.mocked(platformMetricsService.overview).mockResolvedValue(partial)

    renderPage()

    await waitFor(() => expect(screen.getByText('Registered accounts').parentElement).toHaveTextContent('42'))
    expect(screen.getByText('No registration series')).toBeInTheDocument()
    expect(screen.getByText('No plan breakdown')).toBeInTheDocument()
    expect(screen.getByText('Account verification')).toBeInTheDocument()
  })

  test('renders sensible empty states when no series or plans exist', async () => {
    vi.mocked(platformMetricsService.overview).mockResolvedValue({
      ...COMPLETE,
      registrationsTrend: [],
      planBreakdown: [],
    })

    renderPage()

    await waitFor(() => expect(screen.getByText('No registration series')).toBeInTheDocument())
    expect(screen.getByText('No plan breakdown')).toBeInTheDocument()
    // A measured zero remains a zero, not an unavailable dash.
    expect(screen.getByText('New accounts (30d)').parentElement).toHaveTextContent('5')
  })

  test('shows a retryable error state when the request fails', async () => {
    vi.mocked(platformMetricsService.overview).mockRejectedValue(new Error('Internal server error'))

    renderPage()

    await waitFor(() => expect(screen.getAllByText('Something went wrong').length).toBeGreaterThan(0))
    expect(screen.getAllByText('Internal server error').length).toBeGreaterThan(0)
    expect(screen.getAllByRole('button', { name: /try again/i }).length).toBeGreaterThan(0)
  })
})

describe('normalizePlatformMetrics', () => {
  test('defaults absent collection fields to empty arrays without inventing counts', () => {
    const normalized = normalizePlatformMetrics({
      registeredAccounts: 42,
      newAccounts30d: 5,
      verifiedAccounts: 30,
      unverifiedAccounts: 12,
      totalWorkspaces: null,
    })

    expect(normalized.registrationsTrend).toEqual([])
    expect(normalized.planBreakdown).toEqual([])
    expect(normalized.totalWorkspaces).toBeNull()
    expect(normalized.deletedAccounts30d).toBeNull()
  })

  test('drops malformed series entries instead of rendering undefined values', () => {
    const normalized = normalizePlatformMetrics({
      ...COMPLETE,
      registrationsTrend: [{ date: '2026-12-01', count: 3 }, { date: null, count: 2 }, { date: '2026-12-03' }],
      planBreakdown: [{ plan: 'pro', count: 1 }, { plan: '', count: 2 }],
    })

    expect(normalized.registrationsTrend).toEqual([{ date: '2026-12-01', count: 3 }])
    expect(normalized.planBreakdown).toEqual([{ plan: 'pro', count: 1 }])
  })

  test('rejects a response missing required account counts', () => {
    expect(() => normalizePlatformMetrics({ totalWorkspaces: 3 })).toThrow(/missing its account counts/i)
  })
})
