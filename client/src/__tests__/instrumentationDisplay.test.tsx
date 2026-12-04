import { describe, expect, test, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import type { ReactNode } from 'react'

/**
 * The charts used by these pages need a ResizeObserver, which jsdom lacks —
 * the same stub the refresh suite uses.
 */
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
    sources: vi.fn(),
    retrySource: vi.fn(),
  },
}))

vi.mock('../services/system', () => ({
  systemService: { overview: vi.fn(), scheduler: vi.fn() },
}))

vi.mock('../services/emails', () => ({
  emailsService: { list: vi.fn(), stats: vi.fn(), send: vi.fn(), audience: vi.fn() },
  audienceScopeFor: () => 'promotional',
  AUDIENCE_SCOPE_RULE: {
    promotional: 'Recipient scope: promotional — opted in, active and email verified only.',
    operational: 'Recipient scope: operational — every synchronized recipient.',
  },
}))

import { rayernService } from '../services/rayern'
import { systemService } from '../services/system'
import { emailsService } from '../services/emails'
import { SystemPage } from '../pages/System'
import { ErrorsPage } from '../pages/Errors'
import { EmailsPage } from '../pages/Emails'
import { RefreshProvider } from '../hooks/usePageRefresh'
import { ToastProvider } from '../components/ui/Toast'
import type { InstrumentationResponse, SyncDiagnosticsResponse, SyntheticResponse } from '../lib/types'

const NO_BLOCKS: InstrumentationResponse = {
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
  syncedAt: '2026-10-28T06:00:00.000Z',
  received: [],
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

const SYSTEM_OVERVIEW = {
  overall: 'healthy',
  services: [],
  requestVolume: [],
  errorRatePct: 0,
  requestCount24h: 10,
  latency: { p50: 10, p90: 20, p95: 30, p99: 40 },
  recentFailures: [],
  sync: {
    enabled: false,
    status: 'healthy',
    lastSuccessAt: null,
    lastAttemptAt: null,
    lastFailureAt: null,
    lastError: null,
    consecutiveFailures: 0,
    stale: false,
    running: false,
  },
}

function blocksWith(partial: Partial<InstrumentationResponse['blocks']>): InstrumentationResponse {
  return { ...NO_BLOCKS, blocks: { ...NO_BLOCKS.blocks, ...partial } }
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
  vi.mocked(systemService.overview).mockResolvedValue(SYSTEM_OVERVIEW as never)
  // Scheduler status is a separate service; default to "not configured" so the
  // existing System assertions are unaffected.
  vi.mocked(systemService.scheduler).mockResolvedValue({
    configured: false,
    reachable: false,
    reason: 'not configured in this test',
    checkedAt: new Date().toISOString(),
    status: null,
  } as never)
  vi.mocked(emailsService.list).mockResolvedValue([])
  vi.mocked(emailsService.stats).mockResolvedValue({
    totalSent: 0,
    delivered: 0,
    failed: 0,
    bounced: 0,
    byType: [],
    daily: [],
  } as never)
  vi.mocked(rayernService.blocks).mockResolvedValue(NO_BLOCKS)
  vi.mocked(rayernService.syncDiagnostics).mockResolvedValue({
    diagnostics: [],
    meta: {
      maxEntries: 200,
      retention: 'newest-first bounded store; older failures are discarded',
      fetchedAt: '2026-10-28T06:00:00.000Z',
      note: 'Captured on the dashboard backend for outbound Rayern requests.',
    },
  } as SyncDiagnosticsResponse)
  vi.mocked(rayernService.sources).mockResolvedValue({
    sources: ['accounts', 'workspaces', 'billing', 'services', 'instrumentation', 'analytics'].map((source) => ({
      source,
      status: 'never_received' as const,
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastFailureAt: null,
      lastError: null,
      consecutiveFailures: 0,
      recordsWritten: 0,
      lastSnapshotId: null,
    })),
    receipt: { snapshotId: null, status: null, generatedAt: null, receivedAt: null, error: null, sources: null },
    meta: { freshnessWindowMs: 18_000_000, transport: 'none' as const, note: 'No snapshot received in this test.' },
  })
  vi.mocked(rayernService.syntheticMonitoring).mockResolvedValue({
    synthetic: {
      available: false,
      reason: 'no_checks_run',
      lastCheckedAt: null,
      lastSuccessfulCheckAt: null,
      checks: [],
    },
    meta: {
      source: '/internal/synthetic-monitoring',
      requestId: null,
      fetchedAt: '2026-10-28T06:00:00.000Z',
      durable: false,
      note: 'Produced by an external scheduler.',
    },
  } as SyntheticResponse)
})

describe('System — Rayern dependency configuration', () => {
  test('renders presence flags without ever exposing values', async () => {
    vi.mocked(rayernService.blocks).mockResolvedValue(
      blocksWith({
        dependencyConfig: {
          available: true,
          items: [
            { group: 'Email', name: 'Resend', label: 'Resend configured', configured: true, detail: null },
            { group: 'Email', name: 'EmailJS', label: 'EmailJS configured', configured: false, detail: null },
            { group: 'Billing', name: 'Paystack', label: 'Paystack configured', configured: true, detail: 'NGN' },
            { group: 'Waitlist', name: 'Proxy', label: 'Waitlist proxy configured', configured: null, detail: null },
          ],
        },
      }),
    )

    renderPage(<SystemPage />)

    await waitFor(() => expect(screen.getByText('Resend configured')).toBeInTheDocument())

    expect(screen.getByText('Resend configured').closest('li')).toHaveTextContent('Configured')
    expect(screen.getByText('EmailJS configured').closest('li')).toHaveTextContent('Not configured')
    // An unreported flag is "Unknown", not "Not configured".
    expect(screen.getByText('Waitlist proxy configured').closest('li')).toHaveTextContent('Unknown')
    // Non-secret adjacent metadata is shown…
    expect(screen.getByText(/NGN/)).toBeInTheDocument()
    // …and the panel states presence is not health.
    expect(screen.getByText(/does not prove the integration is reachable/)).toBeInTheDocument()
  })

  test('explains a never-synchronized payload instead of showing an empty table', async () => {
    renderPage(<SystemPage />)

    await waitFor(() => expect(screen.getByText('Dependency configuration not reported')).toBeInTheDocument())
    expect(screen.getByText(/No instrumentation payload has been synchronized yet/)).toBeInTheDocument()
  })
})

describe('System — synthetic monitoring', () => {
  test('"no checks run" is unavailable, never healthy', async () => {
    renderPage(<SystemPage />)

    await waitFor(() => expect(screen.getByText('No synthetic checks recorded')).toBeInTheDocument())
    expect(screen.getByText(/Missing checks are not treated as healthy/)).toBeInTheDocument()
    expect(screen.getByText(/Schedule scripts\/synthetic-monitor\.mjs/)).toBeInTheDocument()
    // No fabricated check rows.
    expect(screen.queryByText('Up')).not.toBeInTheDocument()
  })

  test('shows real check results with status, HTTP code and history context', async () => {
    vi.mocked(rayernService.syntheticMonitoring).mockResolvedValue({
      synthetic: {
        available: true,
        reason: null,
        lastCheckedAt: '2026-10-28T06:00:00.000Z',
        lastSuccessfulCheckAt: '2026-10-28T06:00:00.000Z',
        checks: [
          {
            name: 'api_health',
            status: 'up',
            httpStatus: 200,
            latencyMs: 91,
            p95Ms: 140,
            reason: null,
            consecutiveFailures: 0,
            lastSuccessAt: '2026-10-28T06:00:00.000Z',
            lastFailureAt: null,
            lastRecoveredAt: null,
            history: [],
          },
          {
            name: 'internal_metrics_fails_closed',
            status: 'down',
            httpStatus: 500,
            latencyMs: 1200,
            p95Ms: null,
            reason: 'unexpected_status',
            consecutiveFailures: 3,
            lastSuccessAt: '2026-10-27T06:00:00.000Z',
            lastFailureAt: '2026-10-28T06:00:00.000Z',
            lastRecoveredAt: null,
            history: [],
          },
        ],
      },
      meta: {
        source: '/internal/synthetic-monitoring',
        requestId: null,
        fetchedAt: '2026-10-28T06:01:00.000Z',
        durable: false,
        note: 'Produced by an external scheduler.',
      },
    } as SyntheticResponse)

    renderPage(<SystemPage />)

    await waitFor(() => expect(screen.getByText('api_health')).toBeInTheDocument())

    const upRow = screen.getByText('api_health').closest('li')
    expect(upRow).toHaveTextContent('Up')
    expect(upRow).toHaveTextContent('HTTP 200')

    const downRow = screen.getByText('internal_metrics_fails_closed').closest('li')
    expect(downRow).toHaveTextContent('Down')
    expect(downRow).toHaveTextContent('3× in a row')

    // The dashboard never claims uptime it cannot prove.
    expect(screen.getByText(/no historical\s+uptime percentage is claimed/)).toBeInTheDocument()
  })
})

describe('Emails — marketing consent (Rayern)', () => {
  test('shows reported figures and flags inconsistencies without correcting them', async () => {
    vi.mocked(rayernService.blocks).mockResolvedValue(
      blocksWith({
        marketingConsent: {
          totalRegisteredUsers: 10,
          optedIn: 6,
          optedOut: 3,
          optedInPct: 60,
          reconciles: false,
        },
      }),
    )

    renderPage(<EmailsPage />)

    await waitFor(() => expect(screen.getByText('Marketing consent (Rayern)')).toBeInTheDocument())

    expect(screen.getByText('Opted in').nextElementSibling).toHaveTextContent('6')
    expect(screen.getByText('Opted out').nextElementSibling).toHaveTextContent('3')
    expect(screen.getByText('Registered users').nextElementSibling).toHaveTextContent('10')

    // The mismatch is surfaced, the numbers are untouched.
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Inconsistent report')
    expect(alert).toHaveTextContent('shown exactly as Rayern reported them')
  })

  test('keeps consent distinct from verification and states the backend revalidates', async () => {
    vi.mocked(rayernService.blocks).mockResolvedValue(
      blocksWith({
        marketingConsent: { totalRegisteredUsers: 10, optedIn: 6, optedOut: 4, optedInPct: 60, reconciles: true },
      }),
    )

    renderPage(<EmailsPage />)

    await waitFor(() => expect(screen.getByText('Opt-in share')).toBeInTheDocument())
    expect(screen.getByText('60.0%')).toBeInTheDocument()
    expect(screen.getByText(/separate from registration and email verification/)).toBeInTheDocument()
    expect(screen.getByText(/revalidates consent on its own backend when a campaign is sent/)).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  test('an unsynchronized consent block renders an unavailable state, not zeros', async () => {
    renderPage(<EmailsPage />)

    await waitFor(() => expect(screen.getByText('Marketing consent not reported')).toBeInTheDocument())
    expect(screen.queryByText('Opted in')).not.toBeInTheDocument()
  })
})

describe('Errors — server-side Rayern sync diagnostics', () => {
  const FAILURE = {
    id: 'd1',
    occurredAt: '2026-10-28T05:59:00.000Z',
    source: 'sync' as const,
    endpoint: '/internal/dashboard-metrics',
    host: 'api.rayern.test',
    method: 'GET',
    outcome: 'http_error' as const,
    status: 500,
    durationMs: 412,
    errorCode: 'UPSTREAM_500',
    message: 'Rayern responded with HTTP 500 Internal Server Error',
    responseBody: '{"error":{"message":"aggregation failed for [redacted-email]"}}',
    headers: { 'retry-after': '30', server: 'rayern-edge', 'x-request-id': 'req_diag_500' },
    requestId: 'req_diag_500',
    startedAt: '2026-10-28T05:58:59.000Z',
    finalUrl: 'https://api.rayern.test/internal/dashboard-metrics',
    reachedApplication: false,
  }

  test('renders the failure details captured at the outbound HTTP layer', async () => {
    vi.mocked(rayernService.syncDiagnostics).mockResolvedValue({
      diagnostics: [FAILURE],
      meta: {
        maxEntries: 200,
        retention: 'newest-first bounded store; older failures are discarded',
        fetchedAt: '2026-10-28T06:00:00.000Z',
        note: 'Captured on the dashboard backend for outbound Rayern requests.',
      },
    })

    renderPage(<ErrorsPage />)

    await waitFor(() => expect(screen.getByText('Rayern sync diagnostics')).toBeInTheDocument())

    expect(screen.getByText('HTTP error')).toBeInTheDocument()

    const row = screen.getByText('GET /internal/dashboard-metrics').closest('li')
    expect(row).not.toBeNull()
    expect(row).toHaveTextContent('HTTP 500')
    expect(row).toHaveTextContent('412 ms')
    expect(row).toHaveTextContent('api.rayern.test')
    expect(row).toHaveTextContent('UPSTREAM_500')
    expect(row).toHaveTextContent('Rayern responded with HTTP 500')
    expect(row).toHaveTextContent('pull-sync')

    // Sanitized body and diagnostic headers are shown verbatim…
    expect(row).toHaveTextContent(/aggregation failed for \[redacted-email\]/)
    expect(row).toHaveTextContent('retry-after: 30')
    expect(row).toHaveTextContent('server: rayern-edge')
    // …with the correlation id copyable.
    expect(screen.getByLabelText('Copy request id req_diag_500')).toBeInTheDocument()
  })

  test('distinguishes "nothing failed" from "diagnostics unavailable"', async () => {
    renderPage(<ErrorsPage />)

    await waitFor(() => expect(screen.getByText('No failed Rayern requests recorded')).toBeInTheDocument())
    expect(screen.getByText(/Only failures are stored/)).toBeInTheDocument()
  })

  test('surfaces a diagnostics request failure instead of an empty list', async () => {
    vi.mocked(rayernService.syncDiagnostics).mockRejectedValue(new Error('diagnostics store unavailable'))

    renderPage(<ErrorsPage />)

    await waitFor(() => expect(screen.getByText(/diagnostics store unavailable/)).toBeInTheDocument())
    expect(screen.queryByText('No failed Rayern requests recorded')).not.toBeInTheDocument()
  })
})
