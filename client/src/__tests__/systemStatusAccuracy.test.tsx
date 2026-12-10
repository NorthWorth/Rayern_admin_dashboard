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

vi.mock('../services/system', () => ({
  systemService: { overview: vi.fn() },
}))

vi.mock('../services/rayern', () => ({
  rayernService: {
    blocks: vi.fn(),
    syntheticMonitoring: vi.fn(),
    sources: vi.fn(),
    retrySource: vi.fn(),
  },
}))

import { systemService } from '../services/system'
import { rayernService } from '../services/rayern'
import { SystemPage } from '../pages/System'
import { RefreshProvider } from '../hooks/usePageRefresh'
import { ToastProvider } from '../components/ui/Toast'

/**
 * System page accuracy.
 *
 * The defects this guards: the page repeated the Errors page's historical
 * error list, described GitHub Actions as a current connection, let a retired
 * pull transport colour the current push integration, and pointed the founder
 * at a synthetic probe script that does not exist in this repository.
 */

const PULL_HISTORY = {
  configured: false,
  retired: true,
  lastAttemptAt: '2026-11-21T06:00:00.000Z',
  lastSuccessAt: null,
  lastFailureAt: '2026-11-21T06:00:00.000Z',
  lastError: 'uptime_pct_30d constraint violation',
  consecutiveFailures: 4,
  lastHttpStatus: 500,
  lastDurationMs: 120,
}

const SYNC = {
  enabled: true,
  status: 'healthy',
  lastSuccessAt: '2026-12-07T06:00:00.000Z',
  lastSuccessTransport: 'push',
  lastAttemptAt: '2026-12-07T06:00:00.000Z',
  lastFailureAt: null,
  lastError: null,
  consecutiveFailures: 0,
  stale: false,
  running: false,
  transport: 'push',
  currentTransport: 'push',
  evidence: 'Derived from authenticated snapshot receipts.',
  pullEnabled: false,
  pushEnabled: true,
  expectedIntervalMs: 7_200_000,
  freshnessWindowMs: 18_000_000,
  lastHttpStatus: null,
  dataUpdatedAt: '2026-12-07T06:00:00.000Z',
  rateLimitedUntil: null,
  lastDurationMs: null,
  intervalMs: 7_200_000,
  pullHistory: PULL_HISTORY,
  pushHistory: PULL_HISTORY,
}

const SYSTEM = {
  overall: 'healthy',
  services: [],
  dependencies: [],
  requestVolume: [{ time: '2026-12-07T06:00', count: 3, errors: 0 }],
  errorRatePct: 0,
  requestCount24h: 3,
  latency: { p50: 12, p90: 20, p95: 30, p99: 40 },
  recentFailures: [
    {
      id: 'f1',
      service: 'dashboard-api',
      route: 'GET /errors',
      statusCategory: '5xx',
      time: '2026-12-07T05:00:00.000Z',
      firstSeenAt: '2026-12-07T05:00:00.000Z',
      lastSeenAt: '2026-12-07T05:00:00.000Z',
      message: 'Historical failure that belongs on the Errors page',
      count: 2,
    },
  ],
  sync: SYNC,
  scheduling: { triggerOwner: 'github-actions', connected: false, verified: false, note: '' },
  meta: {
    processUptimeSec: 10,
    dbLatencyMs: 2,
    rssBytes: 1,
    heapUsedBytes: 1,
    heapTotalBytes: 1,
    cpuPercent: null,
    eventLoopDelayP95Ms: null,
    pool: { total: 1, idle: 1, waiting: 0 },
    telemetryStaleMs: 1,
    healthThresholds: {
      errorRateDegradedPct: 1,
      errorRateFailingPct: 5,
      latencyP95DegradedMs: 500,
      latencyP95FailingMs: 2000,
    },
  },
  overallSummary: { failing: [], degraded: [], healthy: 2, unknown: 0 },
  metricsSync: { status: 'healthy', reason: 'snapshots are being received', dataAgeMs: 1000 },
}

const SYNTHETIC_UNAVAILABLE = {
  synthetic: {
    available: false,
    reason: 'no_checks_run',
    lastCheckedAt: null,
    lastSuccessfulCheckAt: null,
    checks: [],
  },
  meta: { note: 'Results are produced by Rayern’s probe.' },
}

function renderPage(): void {
  render(
    <RefreshProvider>
      <ToastProvider>
        <MemoryRouter>
          <SystemPage />
        </MemoryRouter>
      </ToastProvider>
    </RefreshProvider>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(systemService.overview).mockResolvedValue(SYSTEM as never)
  vi.mocked(rayernService.blocks).mockResolvedValue({
    blocks: {
      funnel: null,
      clientErrors: null,
      endpointHealth: null,
      dependencyConfig: null,
      syntheticMonitoring: null,
      productAdoption: null,
      moduleAdoption: null,
      marketingConsent: null,
      engagement: null,
    },
    syncedAt: null,
    received: [],
  } as never)
  vi.mocked(rayernService.syntheticMonitoring).mockResolvedValue(SYNTHETIC_UNAVAILABLE as never)
  vi.mocked(rayernService.sources).mockResolvedValue({
    sources: [],
    receipt: {
      snapshotId: null,
      status: null,
      generatedAt: null,
      receivedAt: null,
      error: null,
      sources: null,
    },
    meta: { freshnessWindowMs: 1, transport: 'push', note: 'no sources yet' },
  } as never)
})

describe('scheduler status', () => {
  test('names GitHub Actions and says scheduling is not measured', async () => {
    renderPage()

    const line = await screen.findByText(/Schedule owner:/)
    expect(line.parentElement).toHaveTextContent('GitHub Actions workflow in the Rayern repository')
    expect(line).toHaveTextContent(/not measured/)
    // It must not claim the workflow is healthy or connected.
    expect(line).not.toHaveTextContent(/healthy/i)
    expect(line).not.toHaveTextContent(/connected here\b.*\bhealthy/i)
  })

  test('a retired pull transport is historical and does not colour the push status', async () => {
    renderPage()

    await waitFor(() =>
      expect(screen.getByText(/Legacy pull \(retired — historical only\):/)).toBeInTheDocument(),
    )
    expect(screen.getByText(/not counted against/)).toBeInTheDocument()
    // The current transport is healthy and the old constraint error is not the
    // current receipt error.
    const sync = screen.getByText('Rayern synchronization').closest('section')
    expect(sync).toHaveTextContent('Healthy')
    expect(sync).not.toHaveTextContent(/Last receipt error/)
    // The historical constraint error is present only inside the history note.
    expect(sync).toHaveTextContent(/not counted against/)
  })
})

describe('error listings', () => {
  test('System does not repeat the historical error list owned by the Errors page', async () => {
    renderPage()

    await screen.findByText(/Schedule owner:/)
    expect(screen.queryByText('Recent failures')).not.toBeInTheDocument()
    expect(
      screen.queryByText('Historical failure that belongs on the Errors page'),
    ).not.toBeInTheDocument()
  })
})

describe('synthetic monitoring status', () => {
  test('unavailable checks are not shown as healthy and name the exact configuration', async () => {
    renderPage()

    await waitFor(() => expect(screen.getByText('No synthetic checks recorded')).toBeInTheDocument())
    expect(screen.getByText(/server\/scripts\/synthetic-monitor\.mjs in the Rayern repository/)).toBeInTheDocument()
    expect(screen.getByText(/RAYERN_API_BASE_URL and MONGODB_URI/)).toBeInTheDocument()
    expect(screen.getByText(/This repository has no probe runner or schedule of its own/)).toBeInTheDocument()
    const card = screen.getByText('Synthetic monitoring').closest('section')
    expect(card).not.toHaveTextContent(/\bHealthy\b/)
    expect(card).toHaveTextContent('Not measured')
  })
})
