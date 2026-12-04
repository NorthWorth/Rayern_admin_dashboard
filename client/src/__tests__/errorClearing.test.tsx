import { describe, expect, test, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import type { ReactNode } from 'react'

/**
 * Clearing historical operational noise.
 *
 * Requirements this guards: bulk clearing takes a second, explicit press; the
 * reported count comes back from the server; a failure is reported instead of
 * being shown as success; and a single record can be deleted without a
 * confirmation step. The two stores (the `errors` table and the outbound sync
 * diagnostics) are cleared independently.
 */

vi.mock('../services/rayern', () => ({
  rayernService: {
    blocks: vi.fn(),
    syncDiagnostics: vi.fn(),
    removeDiagnostic: vi.fn(),
    clearDiagnostics: vi.fn(),
  },
}))

vi.mock('../services/errors', () => ({
  errorsService: {
    list: vi.fn(),
    remove: vi.fn(),
    clear: vi.fn(),
  },
}))

import { errorsService } from '../services/errors'
import { rayernService } from '../services/rayern'
import { ErrorsPage } from '../pages/Errors'
import { RefreshProvider } from '../hooks/usePageRefresh'
import { ToastProvider } from '../components/ui/Toast'

function renderPage(ui: ReactNode): void {
  render(
    <RefreshProvider>
      <MemoryRouter>
        <ToastProvider>{ui}</ToastProvider>
      </MemoryRouter>
    </RefreshProvider>,
  )
}

const ERROR_ROW = {
  id: 'e1',
  severity: 'high' as const,
  service: 'dashboard-api',
  endpoint: '/system/overview',
  method: 'GET',
  statusCode: 500,
  statusClass: '5xx',
  message: 'Aggregation failed',
  traceId: 'trace_1',
  count: 3,
  firstSeenAt: '2026-11-01T00:00:00.000Z',
  lastSeenAt: '2026-11-02T00:00:00.000Z',
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(errorsService.list).mockResolvedValue([ERROR_ROW])
  vi.mocked(rayernService.blocks).mockResolvedValue({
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
    syncedAt: null,
    received: [],
  } as never)
  vi.mocked(rayernService.syncDiagnostics).mockResolvedValue({
    diagnostics: [
      {
        id: 'd1',
        occurredAt: '2026-11-01T00:00:00.000Z',
        source: 'sync' as const,
        endpoint: '/internal/dashboard-metrics',
        host: 'api.rayern.test',
        method: 'GET',
        outcome: 'http_error' as const,
        status: 429,
        durationMs: 120,
        errorCode: 'UPSTREAM_429',
        message: 'Rate limited',
        responseBody: null,
        headers: {},
        requestId: null,
        startedAt: null,
        finalUrl: null,
        reachedApplication: true,
      },
    ],
    meta: {
      maxEntries: 200,
      retention: 'bounded',
      fetchedAt: '2026-11-20T00:00:00.000Z',
      note: 'captured on the dashboard backend',
    },
  } as never)
})

async function openErrorList(): Promise<void> {
  renderPage(<ErrorsPage />)
  await waitFor(() => expect(screen.getByText('Aggregation failed')).toBeInTheDocument())
}

describe('error history clearing', () => {
  test('bulk clearing requires a confirmation press before anything is deleted', async () => {
    await openErrorList()

    fireEvent.click(screen.getByRole('button', { name: 'Clear errors' }))

    // First press only arms the confirmation.
    expect(errorsService.clear).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm clear errors' })).toBeInTheDocument())

    vi.mocked(errorsService.clear).mockResolvedValue(4)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm clear errors' }))

    await waitFor(() => expect(errorsService.clear).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByText('Cleared 4 error record(s).')).toBeInTheDocument())
    // The list is refreshed from the server, not assumed empty locally.
    expect(errorsService.list).toHaveBeenCalledTimes(2)
  })

  test('cancelling the confirmation deletes nothing', async () => {
    await openErrorList()

    fireEvent.click(screen.getByRole('button', { name: 'Clear errors' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(errorsService.clear).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Clear errors' })).toBeInTheDocument())
  })

  test('a failed clear is reported instead of being shown as success', async () => {
    await openErrorList()

    vi.mocked(errorsService.clear).mockRejectedValue(new Error('database unavailable'))
    fireEvent.click(screen.getByRole('button', { name: 'Clear errors' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm clear errors' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Confirm clear errors' }))

    await waitFor(() => expect(screen.getByText(/Clear failed: database unavailable/)).toBeInTheDocument())
  })

  test('a single error record can be deleted from its detail view', async () => {
    await openErrorList()

    fireEvent.click(screen.getByText('Aggregation failed'))
    await waitFor(() => expect(screen.getByText('Error detail')).toBeInTheDocument())

    vi.mocked(errorsService.remove).mockResolvedValue(1)
    fireEvent.click(screen.getByRole('button', { name: 'Delete this record' }))

    await waitFor(() => expect(errorsService.remove).toHaveBeenCalledWith('e1'))
    expect(errorsService.list).toHaveBeenCalledTimes(2)
  })
})

describe('sync diagnostics clearing', () => {
  test('the diagnostics store is cleared separately and requires confirmation', async () => {
    await openErrorList()

    vi.mocked(rayernService.clearDiagnostics).mockResolvedValue(2)
    fireEvent.click(screen.getByRole('button', { name: 'Clear diagnostics' }))
    expect(rayernService.clearDiagnostics).not.toHaveBeenCalled()

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Confirm clear diagnostics' })).toBeInTheDocument(),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Confirm clear diagnostics' }))

    await waitFor(() => expect(rayernService.clearDiagnostics).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByText('Cleared 2 diagnostic record(s).')).toBeInTheDocument())
    // It never touches the `errors` table.
    expect(errorsService.clear).not.toHaveBeenCalled()
  })
})
