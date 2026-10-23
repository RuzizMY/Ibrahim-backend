import { request } from 'node:http'
import type { AddressInfo } from 'node:net'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { buildRuntimeApp } from '../src/runtime.js'
import { buildIngestApp } from '../src/ingest.js'
import { resolveDbSettings, isTransactionPoolerUrl } from '../src/db/index.js'
import { config } from '../src/config.js'
import {
  closeFastify,
  installGracefulShutdown,
  isShuttingDown,
  markShuttingDown,
  resetShutdownState,
} from '../src/lib/shutdown.js'

const silent = { info: () => {}, warn: () => {}, error: () => {} }

describe('readiness flips on shutdown', () => {
  let api: FastifyInstance
  let runtime: FastifyInstance
  let ingest: FastifyInstance
  beforeAll(async () => {
    api = await buildApp()
    runtime = await buildRuntimeApp()
    ingest = await buildIngestApp()
    await Promise.all([api.ready(), runtime.ready(), ingest.ready()])
  })
  afterAll(async () => {
    await Promise.all([api.close(), runtime.close(), ingest.close()])
  })
  afterEach(() => resetShutdownState())

  it('/readyz answers 503 shuttingDown once shutdown begins, /healthz stays up', async () => {
    for (const app of [api, runtime, ingest]) {
      const before = await app.inject({ method: 'GET', url: '/readyz' })
      expect(before.json().shuttingDown).toBeUndefined()
    }
    markShuttingDown()
    for (const app of [api, runtime, ingest]) {
      const res = await app.inject({ method: 'GET', url: '/readyz' })
      expect(res.statusCode).toBe(503)
      expect(res.json()).toEqual({ ready: false, shuttingDown: true })
      expect((await app.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200)
    }
  })
})

describe('installGracefulShutdown', () => {
  const before = { SIGINT: process.listeners('SIGINT'), SIGTERM: process.listeners('SIGTERM') }
  afterEach(() => {
    resetShutdownState()
    for (const sig of ['SIGINT', 'SIGTERM'] as const) {
      for (const l of process.listeners(sig)) if (!before[sig].includes(l)) process.removeListener(sig, l)
    }
  })

  it('fails readiness, drains, closes once, exits 0; a second signal is ignored', async () => {
    const order: string[] = []
    const exits: number[] = []
    const handler = installGracefulShutdown({
      log: silent,
      name: 'test',
      drainMs: 30,
      close: async () => {
        order.push(`close:${isShuttingDown()}`)
      },
      exit: (c) => exits.push(c),
    })
    const first = handler('SIGTERM')
    expect(isShuttingDown()).toBe(true)
    await handler('SIGTERM')
    await first
    expect(order).toEqual(['close:true'])
    expect(exits).toEqual([0])
  })

  it('hard-exits 1 when close hangs past the timeout', async () => {
    const exits: number[] = []
    const handler = installGracefulShutdown({
      log: silent,
      name: 'test',
      drainMs: 0,
      timeoutMs: 50,
      close: () => new Promise(() => {}),
      exit: (c) => exits.push(c),
    })
    void handler('SIGTERM')
    await new Promise((r) => setTimeout(r, 120))
    expect(exits).toEqual([1])
  })
})

describe('closeFastify', () => {
  it('cuts a never-ending SSE stream after the grace period', async () => {
    const app = Fastify()
    app.get('/stream', (_req, reply) => {
      reply.hijack()
      reply.raw.writeHead(200, { 'content-type': 'text/event-stream' })
      reply.raw.write(': open\n\n')
    })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const { port } = app.server.address() as AddressInfo
    const streamClosed = new Promise<void>((resolve) => {
      request({ port, host: '127.0.0.1', path: '/stream' }, (res) => {
        res.on('data', () => {})
        res.on('close', () => resolve())
        res.on('error', () => resolve())
      })
        .on('error', () => resolve())
        .end()
    })
    await new Promise((r) => setTimeout(r, 50))
    const started = Date.now()
    await closeFastify(app, 100)
    await streamClosed
    expect(Date.now() - started).toBeLessThan(2_000)
  })
})

describe('db pool settings', () => {
  it('detects the Supabase transaction pooler and turns prepared statements off', () => {
    expect(isTransactionPoolerUrl('postgres://u:p@aws-0.pooler.supabase.com:6543/postgres')).toBe(true)
    expect(isTransactionPoolerUrl('postgres://localhost:5432/ibrahim')).toBe(false)
    const s = resolveDbSettings({ ...config, DATABASE_URL: 'postgres://u:p@h:6543/db', DB_PREPARE: undefined })
    expect(s.prepare).toBe(false)
    expect(s.transactionPooling).toBe(true)
    // an explicit setting wins
    expect(resolveDbSettings({ ...config, DATABASE_URL: 'postgres://u:p@h:6543/db', DB_PREPARE: true }).prepare).toBe(true)
  })

  it('sizes the pool per role with DB_POOL_MAX as the fallback', () => {
    const base = { ...config, DB_POOL_MAX: 4, DB_POOL_MAX_WORKER: 9 }
    expect(resolveDbSettings({ ...base, PROCESS_ROLE: 'worker' }).max).toBe(9)
    expect(resolveDbSettings({ ...base, PROCESS_ROLE: 'ingest' }).max).toBe(4)
    expect(resolveDbSettings({ ...base, PROCESS_ROLE: undefined }).role).toBe('api')
  })
})
