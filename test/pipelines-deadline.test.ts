import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { JobDeadline } from '../src/modules/pipelines/deadline.js'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

test('fires after the limit when never paused', () => {
  const fired = vi.fn()
  new JobDeadline(1000, fired)
  vi.advanceTimersByTime(999)
  expect(fired).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(fired).toHaveBeenCalledOnce()
})

test('time spent paused is not counted', () => {
  const fired = vi.fn()
  const d = new JobDeadline(1000, fired)
  vi.advanceTimersByTime(400)
  d.pause()
  vi.advanceTimersByTime(10_000) // queued for the Docker host
  expect(fired).not.toHaveBeenCalled()
  expect(d.remaining()).toBe(600)
  d.resume()
  vi.advanceTimersByTime(599)
  expect(fired).not.toHaveBeenCalled()
  expect(d.remaining()).toBe(1)
  vi.advanceTimersByTime(1)
  expect(fired).toHaveBeenCalledOnce()
  expect(d.expired).toBe(true)
  expect(d.remaining()).toBe(0)
})

test('overlapping pauses count once', () => {
  const fired = vi.fn()
  const d = new JobDeadline(1000, fired)
  d.pause()
  d.pause()
  vi.advanceTimersByTime(5000)
  d.resume()
  vi.advanceTimersByTime(5000)
  expect(fired).not.toHaveBeenCalled() // still paused once
  d.resume()
  vi.advanceTimersByTime(1000)
  expect(fired).toHaveBeenCalledOnce()
})

test('a resume without a pause gives no time back', () => {
  const fired = vi.fn()
  const d = new JobDeadline(1000, fired)
  vi.advanceTimersByTime(500)
  d.resume()
  vi.advanceTimersByTime(500)
  expect(fired).toHaveBeenCalledOnce()
})

test('clear stops it for good', () => {
  const fired = vi.fn()
  const d = new JobDeadline(1000, fired)
  d.pause()
  d.clear()
  d.resume()
  vi.advanceTimersByTime(5000)
  expect(fired).not.toHaveBeenCalled()
})

test('whenExpired resolves when the deadline fires, and at once after it has', async () => {
  const d = new JobDeadline(1000, () => {})
  let woke = false
  void d.whenExpired().then(() => (woke = true))
  await vi.advanceTimersByTimeAsync(999)
  expect(woke).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(woke).toBe(true)
  let late = false
  void d.whenExpired().then(() => (late = true))
  await vi.advanceTimersByTimeAsync(0)
  expect(late).toBe(true)
})

test('whenExpired never resolves for a job that finished in time', async () => {
  const d = new JobDeadline(1000, () => {})
  let woke = false
  void d.whenExpired().then(() => (woke = true))
  d.clear()
  await vi.advanceTimersByTimeAsync(5000)
  expect(woke).toBe(false)
})
