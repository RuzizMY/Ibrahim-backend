import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'

/**
 * Plan 05 acceptance tests: cross-process pub/sub fan-out (< 1s), Last-Event-ID
 * resume (in order, no duplicates), ticket auth (expiry + channel scoping),
 * workspace isolation on alerts, heartbeats. Postgres + Redis required.
 *
 * Heartbeat interval is shrunk via env, so all src imports are dynamic — they
 * must not load (and freeze config) before the env override is set.
 */
process.env.REALTIME_HEARTBEAT_MS = '250'

let buildApp: typeof import('../src/app.js').buildApp
let closeDb: typeof import('../src/db/index.js').closeDb

const run = Date.now()

let appA: FastifyInstance // publisher process
let appB: FastifyInstance // subscriber process
let baseB: string // http://127.0.0.1:{port} of appB

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}

let owner: Actor
let outsider: Actor

const asActor = (actor: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: actor.cookie, 'x-workspace-id': actor.workspaceId, ...(opts.headers ?? {}) },
})

async function register(who: string): Promise<Actor> {
  const res = await appB.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `rt${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode).toBe(201)
  const cookie = (res.headers['set-cookie'] as string).split(';')[0]
  const me = await appB.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  const body = me.json()
  return { cookie, userId: body.user.id, workspaceId: body.workspaces[0].id }
}

interface SseClient {
  status: number
  readonly text: string
  events: () => Array<{ id: string; type: string; data: string }>
  waitFor: (predicate: (text: string) => boolean, timeoutMs?: number) => Promise<boolean>
  close: () => void
}

const openClients: SseClient[] = []

/** Streaming SSE client over fetch; accumulates the raw wire text. */
async function openSse(path: string, headers: Record<string, string> = {}): Promise<SseClient> {
  const controller = new AbortController()
  const res = await fetch(baseB + path, { headers, signal: controller.signal })
  let text = ''
  if (res.ok && res.body) {
    const decoder = new TextDecoder()
    const reader = res.body.getReader()
    void (async () => {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        text += decoder.decode(value, { stream: true })
      }
    })().catch(() => {})
  }
  const client: SseClient = {
    status: res.status,
    get text() {
      return text
    },
    events: () =>
      text
        .split('\n\n')
        .filter((block) => block.includes('data: '))
        .map((block) => {
          const field = (name: string) => block.split('\n').find((l) => l.startsWith(`${name}: `))?.slice(name.length + 2)
          return { id: field('id') ?? '', type: field('event') ?? 'message', data: field('data') ?? '' }
        }),
    waitFor: async (predicate, timeoutMs = 3000) => {
      const start = Date.now()
      while (Date.now() - start < timeoutMs) {
        if (predicate(text)) return true
        await new Promise((r) => setTimeout(r, 15))
      }
      return predicate(text)
    },
    close: () => controller.abort(),
  }
  openClients.push(client)
  return client
}

beforeAll(async () => {
  ;({ buildApp } = await import('../src/app.js'))
  ;({ closeDb } = await import('../src/db/index.js'))
  // two API processes sharing one Redis (§2.1 stateless horizontal scaling)
  appA = await buildApp()
  appB = await buildApp()
  await appA.listen({ port: 0, host: '127.0.0.1' })
  await appB.listen({ port: 0, host: '127.0.0.1' })
  baseB = `http://127.0.0.1:${(appB.server.address() as { port: number }).port}`
  owner = await register('owner')
  outsider = await register('outsider')
})

afterAll(async () => {
  for (const client of openClients) client.close()
  await appA.close()
  await appB.close()
  await closeDb()
})

describe('realtime hub (§20, plan 05)', () => {
  it('fans out across processes in < 1s (publish on A, SSE client on B)', async () => {
    const channel = `notifications:${owner.userId}`
    const sse = await openSse(`/api/v1/stream/${channel}`, { cookie: owner.cookie })
    expect(sse.status).toBe(200)

    const started = Date.now()
    await appA.realtime.notifyUser(owner.userId, { kind: 'deploy_finished', run })
    expect(await sse.waitFor((t) => t.includes('deploy_finished'), 1000)).toBe(true)
    expect(Date.now() - started).toBeLessThan(1000)

    const [event] = sse.events()
    expect(event.type).toBe('notification')
    expect(JSON.parse(event.data)).toEqual({ kind: 'deploy_finished', run })
    sse.close()
  })

  it('resumes from Last-Event-ID: missed events replayed in order, no duplicates', async () => {
    const channel = `notifications:${owner.userId}`
    const first = await openSse(`/api/v1/stream/${channel}`, { cookie: owner.cookie })
    await appA.realtime.publish(channel, { seq: 1 })
    await appA.realtime.publish(channel, { seq: 2 })
    expect(await first.waitFor((t) => t.includes('"seq":2'))).toBe(true)
    const lastId = first.events().at(-1)!.id
    first.close() // client dies mid-stream

    await appA.realtime.publish(channel, { seq: 3 })
    await appA.realtime.publish(channel, { seq: 4 })

    const resumed = await openSse(`/api/v1/stream/${channel}`, {
      cookie: owner.cookie,
      'last-event-id': lastId,
    })
    await appA.realtime.publish(channel, { seq: 5 }) // live event after reconnect
    expect(await resumed.waitFor((t) => t.includes('"seq":5'))).toBe(true)

    const seqs = resumed.events().map((e) => JSON.parse(e.data).seq)
    expect(seqs).toEqual([3, 4, 5]) // ordered, nothing duplicated, nothing before lastId
    resumed.close()
  })

  it('issues channel-scoped tickets and accepts them via ?token=', async () => {
    const channel = `notifications:${owner.userId}`
    const res = await appB.inject(
      asActor(owner, { method: 'POST', url: '/api/v1/realtime/ticket', payload: { channels: [channel] } }),
    )
    expect(res.statusCode).toBe(201)
    const { token, expiresAt } = res.json()
    expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now())

    // no cookie — ticket alone must authenticate (EventSource cannot set headers)
    const sse = await openSse(`/api/v1/stream/${channel}?token=${encodeURIComponent(token)}`)
    expect(sse.status).toBe(200)
    await appA.realtime.publish(channel, { via: 'ticket' })
    expect(await sse.waitFor((t) => t.includes('"via":"ticket"'))).toBe(true)
    sse.close()
  })

  it('rejects expired tickets with 401', async () => {
    const channel = `notifications:${owner.userId}`
    const { token } = appB.realtime.createTicket(owner.userId, [channel], -1)
    const res = await fetch(`${baseB}/api/v1/stream/${channel}?token=${encodeURIComponent(token)}`)
    expect(res.status).toBe(401)
  })

  it('ticket for channel A cannot open channel B', async () => {
    const { token } = appB.realtime.createTicket(owner.userId, [`notifications:${owner.userId}`])
    const res = await fetch(
      `${baseB}/api/v1/stream/alerts:${owner.workspaceId}?token=${encodeURIComponent(token)}`,
    )
    expect(res.status).toBe(403)
  })

  it('rejects tampered tickets', async () => {
    const { token } = appB.realtime.createTicket(outsider.userId, [`notifications:${owner.userId}`])
    const [body] = token.split('.')
    const res = await fetch(`${baseB}/api/v1/stream/notifications:${owner.userId}?token=${body}.forged`)
    expect(res.status).toBe(401)
  })

  it('member of workspace X cannot subscribe to workspace Y alerts', async () => {
    // outsider is not a member of owner's workspace
    const denied = await fetch(`${baseB}/api/v1/alerts/stream?workspaceId=${owner.workspaceId}`, {
      headers: { cookie: outsider.cookie },
    })
    expect(denied.status).toBe(403)

    const ticketRes = await appB.inject(
      asActor(outsider, {
        method: 'POST',
        url: '/api/v1/realtime/ticket',
        payload: { channels: [`alerts:${owner.workspaceId}`] },
      }),
    )
    expect(ticketRes.statusCode).toBe(403)

    // the actual member streams fine via the alias route
    const allowed = await openSse(`/api/v1/alerts/stream?workspaceId=${owner.workspaceId}`, {
      cookie: owner.cookie,
    })
    expect(allowed.status).toBe(200)
    await appA.realtime.publish(`alerts:${owner.workspaceId}`, { alert: 'cpu_high' }, 'alert')
    expect(await allowed.waitFor((t) => t.includes('cpu_high'))).toBe(true)
    expect(allowed.events()[0].type).toBe('alert')
    allowed.close()
  })

  it('notifications alias maps to the caller user channel', async () => {
    const sse = await openSse('/api/v1/notifications/stream', { cookie: owner.cookie })
    expect(sse.status).toBe(200)
    await appA.realtime.notifyUser(owner.userId, { hello: 'alias' })
    await appA.realtime.notifyUser(outsider.userId, { hello: 'other-user' })
    expect(await sse.waitFor((t) => t.includes('"hello":"alias"'))).toBe(true)
    expect(sse.text).not.toContain('other-user')
    sse.close()
  })

  it('sends heartbeat comments to keep idle connections alive', async () => {
    // interval shrunk to 250ms via env; production default is 15s
    const sse = await openSse(`/api/v1/stream/notifications:${owner.userId}`, { cookie: owner.cookie })
    expect(await sse.waitFor((t) => t.split(': hb').length > 2, 2000)).toBe(true) // ≥ 2 heartbeats, no events
    sse.close()
  })

  it('denies unauthenticated and unknown-prefix subscriptions', async () => {
    const anon = await fetch(`${baseB}/api/v1/stream/notifications:${owner.userId}`)
    expect(anon.status).toBe(401)
    // workflow-run registers its authorizer in plan 06 — until then, deny
    const unknown = await fetch(`${baseB}/api/v1/stream/workflow-run:xyz`, {
      headers: { cookie: owner.cookie },
    })
    expect(unknown.status).toBe(403)
  })
})
