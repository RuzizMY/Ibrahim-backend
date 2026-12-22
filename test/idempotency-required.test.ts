import Fastify, { type FastifyInstance } from 'fastify'
import type { Redis } from 'ioredis'
import { afterEach, describe, expect, it } from 'vitest'
import { registerIdempotency } from '../src/plugins/idempotency.js'

// in-memory stand-in — the 428 path never reaches redis, the keyed path only get/set
function fakeRedis(): Redis {
  const store = new Map<string, string>()
  return {
    get: async (k: string) => store.get(k) ?? null,
    set: async (k: string, v: string) => {
      store.set(k, v)
      return 'OK'
    },
  } as unknown as Redis
}

let app: FastifyInstance

async function build(enforce: boolean): Promise<FastifyInstance> {
  app = Fastify()
  registerIdempotency(app, fakeRedis(), { enforce })
  let n = 0
  app.post('/provision', { config: { requireIdempotency: true } }, async () => ({ n: ++n }))
  app.get('/provision', { config: { requireIdempotency: true } }, async () => ({ ok: true }))
  app.post('/plain', async () => ({ ok: true }))
  await app.ready()
  return app
}

afterEach(async () => {
  await app?.close()
})

describe('requireIdempotency', () => {
  it('enforced: missing key on a marked route → 428 idempotency_key_required', async () => {
    await build(true)
    const res = await app.inject({ method: 'POST', url: '/provision', payload: {} })
    expect(res.statusCode).toBe(428)
    expect(res.json()).toEqual({
      error: { code: 'idempotency_key_required', message: expect.any(String) },
    })
  })

  it('enforced: a key lets it through and a retry replays', async () => {
    await build(true)
    const headers = { 'idempotency-key': 'k-1' }
    const first = await app.inject({ method: 'POST', url: '/provision', headers, payload: { a: 1 } })
    const retry = await app.inject({ method: 'POST', url: '/provision', headers, payload: { a: 1 } })
    expect(first.statusCode).toBe(200)
    expect(retry.json()).toEqual(first.json())
  })

  it('enforced: reads and unmarked routes are untouched', async () => {
    await build(true)
    expect((await app.inject({ method: 'GET', url: '/provision' })).statusCode).toBe(200)
    expect((await app.inject({ method: 'POST', url: '/plain', payload: {} })).statusCode).toBe(200)
  })

  it('not enforced (default rollout): missing key is allowed', async () => {
    await build(false)
    const res = await app.inject({ method: 'POST', url: '/provision', payload: {} })
    expect(res.statusCode).toBe(200)
  })
})
