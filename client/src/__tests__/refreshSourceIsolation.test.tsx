import { describe, expect, test, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { RefreshControl } from '../components/RefreshControl'
import { RefreshProvider, usePageRefresh, type RefreshableQuery } from '../hooks/usePageRefresh'

/**
 * A page registering three independent refresh sources. The refresh control
 * must name the failed source, name the sources that updated, and must start
 * every refetch even when one throws.
 */
function Harness({ queries }: { queries: RefreshableQuery[] }): JSX.Element {
  usePageRefresh(queries, ['Service telemetry', 'Rayern metric blocks', 'Server log'])
  return <RefreshControl />
}

function query(overrides: Partial<RefreshableQuery> = {}): RefreshableQuery {
  return {
    refetch: vi.fn(),
    loading: false,
    error: null,
    errorInfo: null,
    ...overrides,
  }
}

describe('independent data-source refresh', () => {
  test('names the failed source and the sources that updated', () => {
    const queries = [
      query(),
      query(),
      query({
        error: 'since cannot be older than the 7-day log retention window',
        errorInfo: { message: 'since cannot be older than the 7-day log retention window', status: 400, code: 'INVALID_LOG_QUERY' },
      }),
    ]

    render(
      <RefreshProvider>
        <Harness queries={queries} />
      </RefreshProvider>,
    )

    expect(screen.getByText('1 of 3 data sources failed to update')).toBeInTheDocument()
    expect(screen.getByText(/Server log/)).toBeInTheDocument()
    expect(screen.getByText(/Updated: Service telemetry, Rayern metric blocks/)).toBeInTheDocument()
  })

  test('one refetch throwing does not stop the other sources', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const second = vi.fn()
    const third = vi.fn()
    const queries = [
      query({
        refetch: () => {
          throw new Error('boom')
        },
      }),
      query({ refetch: second }),
      query({ refetch: third }),
    ]

    render(
      <RefreshProvider>
        <Harness queries={queries} />
      </RefreshProvider>,
    )

    fireEvent.click(screen.getByRole('button', { name: /Update/ }))

    expect(second).toHaveBeenCalledTimes(1)
    expect(third).toHaveBeenCalledTimes(1)
    errorSpy.mockRestore()
  })
})
