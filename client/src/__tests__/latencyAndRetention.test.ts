import { describe, expect, test } from 'vitest'
import {
  formatDuration,
  formatUptime,
  logRetentionBoundary,
  logSinceForRange,
} from '../lib/utils'

describe('latency formatting', () => {
  test('milliseconds below 1,000 with at most two decimals', () => {
    expect(formatDuration(5.735494)).toBe('5.74ms')
    expect(formatDuration(12)).toBe('12ms')
    expect(formatDuration(0)).toBe('0ms')
    // Trailing zeros are removed.
    expect(formatDuration(5.7)).toBe('5.7ms')
    expect(formatDuration(5.704)).toBe('5.7ms')
  })

  test('seconds at or above 1,000', () => {
    expect(formatDuration(4736.267419)).toBe('4.74s')
    expect(formatDuration(5391.063317)).toBe('5.39s')
    expect(formatDuration(1000)).toBe('1s')
    expect(formatDuration(2000)).toBe('2s')
  })

  test('unavailable values never render NaN, Infinity or long decimals', () => {
    expect(formatDuration(null)).toBe('—')
    expect(formatDuration(undefined)).toBe('—')
    expect(formatDuration(Number.NaN)).toBe('—')
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe('—')
  })
})

describe('uptime rendering', () => {
  test('a measured zero stays zero, NULL is explicitly not measured', () => {
    expect(formatUptime(0)).toBe('0.00%')
    expect(formatUptime(99.5)).toBe('99.50%')
    expect(formatUptime(null)).toBe('Not measured')
    expect(formatUptime(undefined)).toBe('Not measured')
    expect(formatUptime(Number.NaN)).toBe('Not measured')
  })
})

describe('log range retention', () => {
  test('a seven-day range never asks outside the retention window', () => {
    const now = Date.UTC(2026, 11, 3, 12, 0, 0)
    const since = Date.parse(logSinceForRange('7d', now))
    expect(since).toBeGreaterThanOrEqual(logRetentionBoundary(now))
    // A small safety margin keeps clock skew from crossing the boundary.
    expect(since).toBeGreaterThan(logRetentionBoundary(now))
  })

  test('24h and "all" stay inside the window', () => {
    const now = Date.UTC(2026, 11, 3, 12, 0, 0)
    expect(Date.parse(logSinceForRange('24h', now))).toBeGreaterThan(logRetentionBoundary(now))
    const all = Date.parse(logSinceForRange('all', now))
    expect(all).toBeGreaterThan(logRetentionBoundary(now))
    expect(all).toBeLessThan(now)
  })
})
