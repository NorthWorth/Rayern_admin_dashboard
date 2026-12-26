import { describe, expect, test } from 'vitest'
import { render, screen } from '@testing-library/react'
import { ErrorState } from '../components/ui/states'
import { errorMessage, HttpError, NETWORK_ERROR_MESSAGE } from '../lib/api'

describe('ErrorState', () => {
  test('shows a title, the detail message, status/code and a next step', () => {
    render(
      <ErrorState
        message="Rayern admin API is not configured"
        errorInfo={{
          status: 503,
          code: 'RAYERN_ADMIN_API_UNAVAILABLE',
          nextStep: 'Wait a minute, then select Try again.',
        }}
      />,
    )

    expect(screen.getByText('Something went wrong')).toBeInTheDocument()
    expect(screen.getByText('Rayern admin API is not configured')).toBeInTheDocument()
    expect(screen.getByText('HTTP 503 · RAYERN_ADMIN_API_UNAVAILABLE')).toBeInTheDocument()
    expect(screen.getByText('Next step: Wait a minute, then select Try again.')).toBeInTheDocument()
  })

  test('derives a next step from the status when none is supplied', () => {
    render(<ErrorState message="Not found" errorInfo={{ status: 404 }} />)
    expect(screen.getByText(/Next step: Check that the Render backend/)).toBeInTheDocument()
  })

  test('keeps working with only a message', () => {
    render(<ErrorState message="Plain failure" />)
    expect(screen.getByText('Plain failure')).toBeInTheDocument()
    expect(screen.getByText(/Next step:/)).toBeInTheDocument()
  })
})

describe('errorMessage', () => {
  test('replaces raw browser fetch text with the shared wording', () => {
    expect(errorMessage(new TypeError('Failed to fetch'), 'fallback')).toBe(NETWORK_ERROR_MESSAGE)
  })

  test('keeps descriptive HttpError and plain Error messages', () => {
    expect(errorMessage(new HttpError('Rayern rejected the request', 502), 'fallback')).toBe('Rayern rejected the request')
    expect(errorMessage(new Error('The code could not be verified.'), 'fallback')).toBe('The code could not be verified.')
    expect(errorMessage('unknown', 'fallback')).toBe('fallback')
  })
})
