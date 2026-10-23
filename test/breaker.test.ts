import { describe, expect, it } from 'vitest'
import { BreakerOpenError, CircuitBreaker, isDependencyFailure } from '../src/lib/breaker.js'

const fail = () => Promise.reject(new Error('ECONNREFUSED'))
const ok = () => Promise.resolve('ok')

function clock() {
  let t = 1_000
  return { now: () => t, advance: (ms: number) => (t += ms) }
}

describe('CircuitBreaker', () => {
  it('opens after the failure threshold and fails fast while open', async () => {
    const c = clock()
    const b = new CircuitBreaker('dep', { failureThreshold: 3, cooldownMs: 10_000, now: c.now })
    for (let i = 0; i < 3; i++) await expect(b.exec(fail)).rejects.toThrow('ECONNREFUSED')
    expect(b.currentState).toBe('open')
    let called = false
    const err = await b
      .exec(async () => {
        called = true
        return 1
      })
      .catch((e) => e)
    expect(err).toBeInstanceOf(BreakerOpenError)
    expect((err as BreakerOpenError).statusCode).toBe(503)
    expect(called).toBe(false)
  })

  it('a success resets the consecutive-failure count', async () => {
    const b = new CircuitBreaker('dep', { failureThreshold: 2 })
    await b.exec(fail).catch(() => {})
    await b.exec(ok)
    await b.exec(fail).catch(() => {})
    expect(b.currentState).toBe('closed')
  })

  it('half-open after the cooldown: one trial; success closes, failure re-opens', async () => {
    const c = clock()
    const b = new CircuitBreaker('dep', { failureThreshold: 1, cooldownMs: 5_000, now: c.now })
    await b.exec(fail).catch(() => {})
    expect(b.currentState).toBe('open')
    c.advance(5_000)
    expect(b.currentState).toBe('half-open')
    await b.exec(fail).catch(() => {})
    expect(b.currentState).toBe('open')
    c.advance(5_000)
    await expect(b.exec(ok)).resolves.toBe('ok')
    expect(b.currentState).toBe('closed')
  })

  it('limits concurrent trial calls while half-open', async () => {
    const c = clock()
    const b = new CircuitBreaker('dep', { failureThreshold: 1, cooldownMs: 1_000, now: c.now })
    await b.exec(fail).catch(() => {})
    c.advance(1_000)
    let release!: () => void
    const trial = b.exec(() => new Promise<string>((r) => (release = () => r('done'))))
    await expect(b.exec(ok)).rejects.toBeInstanceOf(BreakerOpenError)
    release()
    await expect(trial).resolves.toBe('done')
    expect(b.currentState).toBe('closed')
  })

  it('errors isFailure rejects do not count', async () => {
    const b = new CircuitBreaker('dep', { failureThreshold: 1, isFailure: isDependencyFailure })
    const notFound = Object.assign(new Error('nope'), { meta: { statusCode: 404 } })
    await b.exec(() => Promise.reject(notFound)).catch(() => {})
    expect(b.currentState).toBe('closed')
    const down = Object.assign(new Error('bad gateway'), { statusCode: 502 })
    await b.exec(() => Promise.reject(down)).catch(() => {})
    expect(b.currentState).toBe('open')
  })

  it('enabled: false is a pass-through', async () => {
    const b = new CircuitBreaker('dep', { failureThreshold: 1, enabled: false })
    await b.exec(fail).catch(() => {})
    await b.exec(fail).catch(() => {})
    await expect(b.exec(ok)).resolves.toBe('ok')
  })
})

describe('isDependencyFailure', () => {
  it('classifies network errors, 5xx and 429 as failures; 4xx as answers', () => {
    expect(isDependencyFailure(new TypeError('fetch failed'))).toBe(true)
    expect(isDependencyFailure({ status: 503 })).toBe(true)
    expect(isDependencyFailure({ statusCode: 429 })).toBe(true)
    expect(isDependencyFailure({ meta: { statusCode: 400 } })).toBe(false)
    expect(isDependencyFailure(new BreakerOpenError('x', 1))).toBe(false)
  })
})
