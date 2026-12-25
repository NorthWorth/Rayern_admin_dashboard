import { describe, expect, test, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import type { ReactNode } from 'react'

/**
 * Activity page filters.
 *
 * The defect this guards: the page fetched once with the initial filter values
 * and never again, so changing the actor filter (or typing a search) only
 * redrew the controls while the same unfiltered list stayed on screen.
 */

vi.mock('../services/audit', () => ({
  auditService: { list: vi.fn() },
}))

import { auditService } from '../services/audit'
import { ActivityPage } from '../pages/Activity'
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

const EVENT = {
  id: 'a1',
  actor: 'ada@rayern.test',
  actorKind: 'admin' as const,
  action: 'admin.login',
  target: 'dashboard',
  metadata: {},
  timestamp: '2026-11-20T09:00:00.000Z',
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(auditService.list).mockResolvedValue({ items: [EVENT], total: 1, page: 1, pageSize: 50 })
})

describe('Activity filters reach the data source', () => {
  test('the initial fetch carries the default (unfiltered) parameters', async () => {
    renderPage(<ActivityPage />)

    await waitFor(() => expect(auditService.list).toHaveBeenCalledWith({ search: '', actorKind: 'all' }))
  })

  test('changing the actor filter refetches with that actor kind', async () => {
    renderPage(<ActivityPage />)
    await waitFor(() => expect(auditService.list).toHaveBeenCalledTimes(1))

    screen.getByRole('button', { name: 'Admin' }).click()

    await waitFor(() =>
      expect(auditService.list).toHaveBeenLastCalledWith({ search: '', actorKind: 'admin' }),
    )
  })

  test('the All control resets the actor filter and refetches', async () => {
    renderPage(<ActivityPage />)
    await waitFor(() => expect(auditService.list).toHaveBeenCalledTimes(1))

    screen.getByRole('button', { name: 'System' }).click()
    await waitFor(() => expect(auditService.list).toHaveBeenLastCalledWith({ search: '', actorKind: 'system' }))

    screen.getByRole('button', { name: 'All' }).click()
    await waitFor(() => expect(auditService.list).toHaveBeenLastCalledWith({ search: '', actorKind: 'all' }))
  })
})
