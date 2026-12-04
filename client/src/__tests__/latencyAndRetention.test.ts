import { describe, expect, test } from 'vitest'
import {
  formatDuration,
  formatLatency,
  formatMs,
  formatUptime,
  logRetentionBoundary,
  logSinceForRange,
} from '../lib/utils'

describe('latency formatting', () => {
  test('milliseconds below 1,000 with at most two decimals', () => {
    expect(formatDuration(5.735494)).toBe('5.74 ms')
    expect(formatDuration(12)).toBe('12 ms')
    expect(formatDuration(0)).toBe('0 ms')
    expect(formatDuration(369.416)).toBe('369.42 ms')
    // The floating-point tails that used to leak into the UI are gone.
    expect(formatDuration(4736.267419850001)).toBe('4.74 s')
    expect(formatDuration(5.735494000000472)).toBe('5.74 ms')
    expect(formatDuration(5391.063317269987)).toBe('5.39 s')
  })

  test('seconds at or above 1,000', () => {
    expect(formatDuration(4736.267419)).toBe('4.74 s')
    expect(formatDuration(5391.063317)).toBe('5.39 s')
    expect(formatDuration(1000)).toBe('1 s')
    expect(formatDuration(2000)).toBe('2 s')
  })

  test('unit is chosen from the rounded value, so nothing renders as 1000 ms', () => {
    expect(formatDuration(999.994)).toBe('999.99 ms')
    expect(formatDuration(999.999)).toBe('1 s')
  })

  test('trailing zeros are removed', () => {
    expect(formatDuration(5)).toBe('5 ms')
    expect(formatDuration(5.7)).toBe('5.7 ms')
    expect(formatDuration(5.704)).toBe('5.7 ms')
    expect(formatDuration(5.006)).toBe('5.01 ms')
    expect(formatDuration(4500)).toBe('4.5 s')
    expect(formatDuration(4000)).toBe('4 s')
  })

  test('unavailable values never render NaN, Infinity or long decimals', () => {
    expect(formatDuration(null)).toBe('—')
    expect(formatDuration(undefined)).toBe('—')
    expect(formatDuration(Number.NaN)).toBe('—')
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe('—')
    expect(formatDuration(Number.NEGATIVE_INFINITY)).toBe('—')
  })

  test('formatting is presentation only and never mutates or rescales the input', () => {
    const samples = [5.735494, 999.999, 1000, 4736.267419850001]
    const copy = [...samples]
    samples.forEach((value) => formatDuration(value))
    expect(samples).toEqual(copy)
    expect(formatLatency(4736.267419)).toBe('4.74 s')
    expect(formatMs(86)).toBe('86 ms')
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
