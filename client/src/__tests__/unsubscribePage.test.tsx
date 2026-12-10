import { describe, expect, test, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'

vi.mock('../services/unsubscribe', () => ({
  unsubscribeService: { check: vi.fn(), confirm: vi.fn() },
}))

import { unsubscribeService } from '../services/unsubscribe'
import { UnsubscribePage } from '../pages/Unsubscribe'
import { HttpError } from '../lib/api'

function renderPage(token = 'signed-token') {
  return render(
    <MemoryRouter initialEntries={[`/unsubscribe/${token}`]}>
      <Routes>
        <Route path="/unsubscribe/:token" element={<UnsubscribePage />} />
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.mocked(unsubscribeService.check).mockReset()
  vi.mocked(unsubscribeService.confirm).mockReset()
})

describe('unsubscribe page', () => {
  test('shows the address and unsubscribes on one click', async () => {
    vi.mocked(unsubscribeService.check).mockResolvedValue({
      state: 'valid',
      email: 'ada@example.com',
      alreadySuppressed: false,
    })
    vi.mocked(unsubscribeService.confirm).mockResolvedValue({
      state: 'unsubscribed',
      email: 'ada@example.com',
    })

    renderPage()

    expect(await screen.findByText(/ada@example.com will get no more email/i)).toBeInTheDocument()
    const button = await screen.findByRole('button', { name: /unsubscribe/i })
    fireEvent.click(button)

    expect(await screen.findByText(/you are unsubscribed/i)).toBeInTheDocument()
    expect(unsubscribeService.confirm).toHaveBeenCalledWith('signed-token')
    expect(screen.queryByRole('button', { name: /unsubscribe/i })).not.toBeInTheDocument()
  })

  test('shows the plain invalid state for a used, expired or tampered token', async () => {
    vi.mocked(unsubscribeService.check).mockRejectedValue(new HttpError('invalid', 410))

    renderPage()

    expect(await screen.findByText(/this link is invalid/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /unsubscribe/i })).not.toBeInTheDocument()
  })

  test('shows the invalid state when the confirm is rejected as used', async () => {
    vi.mocked(unsubscribeService.check).mockResolvedValue({
      state: 'valid',
      email: 'grace@example.com',
      alreadySuppressed: false,
    })
    vi.mocked(unsubscribeService.confirm).mockRejectedValue(new HttpError('invalid', 410))

    renderPage()
    fireEvent.click(await screen.findByRole('button', { name: /unsubscribe/i }))

    expect(await screen.findByText(/this link is invalid/i)).toBeInTheDocument()
  })
})
