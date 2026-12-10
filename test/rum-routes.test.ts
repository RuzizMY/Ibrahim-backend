import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { applications } from '../src/db/schema/applications.js'
import { closeRumGuards } from '../src/modules/rum/guards.js'
import { closeQueues, getQueue } from '../src/queue/index.js'

/**
 * docs/ANALYTICS.md R0 exit check, over HTTP:
 *   - events from a test page land scrubbed (here: in the queue job the worker writes from);
 *   - a wrong origin is refused, and so is a missing one;
 *   - erasure removes a subject (needs Elasticsearch — skipped when none is running).
 * Plus: the key is write-only and app-bound, a revoked key stops at once, bots are counted
 * and never stored, a resent beacon is a duplicate, the CORS preflight answers.
 *
 * Postgres + Redis required; Elasticsearch optional.
 */

const run = Date.now()
const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const ORIGIN = 'https://shop.example.com'

let app: FastifyInstance

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}
let owner: Actor
let outsider: Actor
let appId: string
let key: string
let keyId: string
let esUp = false

const asActor = (actor: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: actor.cookie, 'x-workspace-id': actor.workspaceId, ...(opts.headers ?? {}) },
})

async function register(who: string): Promise<Actor> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  const body = me.json()
  return { cookie, userId: body.user.id, workspaceId: body.workspaces[0].id }
}

const sessionId = `sess-${run}`
const batch = (events: unknown[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({ session: { id: sessionId }, app: { env: 'production', version: '2.0.0' }, events, ...extra })

const ingest = (opts: { body: string; origin?: string | null; ua?: string; k?: string | null }) =>
  app.inject({
    method: 'POST',
    url: `/api/v1/rum/v1/events${opts.k === null ? '' : `?key=${opts.k ?? key}`}`,
    headers: {
      'content-type': 'text/plain;charset=UTF-8',
      'user-agent': opts.ua ?? CHROME,
      ...(opts.origin === null ? {} : { origin: opts.origin ?? ORIGIN }),
    },
    payload: opts.body,
  })

async function queuedDocsFor(workspaceId: string): Promise<Array<Record<string, any>>> {
  const jobs = await getQueue('rum-ingest').getJobs(['waiting', 'delayed', 'active', 'completed'])
  return jobs.filter((j) => j?.data?.meta?.workspaceId === workspaceId).flatMap((j) => j.data.docs as Array<Record<string, any>>)
}

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('rum-owner')
  outsider = await register('rum-outsider')
  const [row] = await db
    .insert(applications)
    .values({ workspaceId: owner.workspaceId, slug: `rum-shop-${run}`, name: 'Shop' })
    .returning()
  appId = row!.id
  esUp = await fetch(`${process.env.ES_URL ?? 'http://localhost:9200'}`, { signal: AbortSignal.timeout(1500) })
    .then((r) => r.ok)
    .catch(() => false)
})

afterAll(async () => {
  await app?.close()
  closeRumGuards()
  await closeQueues()
  await closeDb()
})

describe('RUM keys', () => {
  it('starts with no key and the default per-app limits', async () => {
    const res = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/applications/${appId}/rum` }))
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.keys).toEqual([])
    expect(body.limits.eventsPerDay).toEqual({ value: 2_000_000, source: 'default' })
    expect(body.settings.defaultQueryAllowList).toEqual(['utm_*'])
  })

  it('refuses something that is not an origin, and creates an origin-bound rum_ key', async () => {
    const bad = await app.inject(
      asActor(owner, { method: 'POST', url: `/api/v1/applications/${appId}/rum/keys`, payload: { origins: ['shop.example.com'] } }),
    )
    expect(bad.statusCode).toBe(400)
    expect(bad.json().error.code).toBe('invalid_origin')

    const res = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/applications/${appId}/rum/keys`,
        payload: { origins: ['https://Shop.Example.com/', 'http://localhost:5173'] },
      }),
    )
    expect(res.statusCode).toBe(201)
    const body = res.json()
    expect(body.key).toMatch(/^rum_[A-Za-z0-9_-]{32}$/)
    expect(body.origins).toEqual([ORIGIN, 'http://localhost:5173'])
    key = body.key
    keyId = body.id
  })

  it('is invisible to another workspace', async () => {
    const res = await app.inject(asActor(outsider, { method: 'GET', url: `/api/v1/applications/${appId}/rum` }))
    expect(res.statusCode).toBe(404)
  })

  it('never authorizes a management read', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/applications/${appId}/rum`,
      headers: { authorization: `Bearer ${key}`, 'x-workspace-id': owner.workspaceId },
    })
    expect(res.statusCode).toBe(401)
  })
})

describe('RUM ingest', () => {
  it('answers the CORS preflight', async () => {
    const res = await app.inject({
      method: 'OPTIONS',
      url: `/api/v1/rum/v1/events?key=${key}`,
      headers: { origin: ORIGIN, 'access-control-request-method': 'POST' },
    })
    expect(res.statusCode).toBeLessThan(300)
    expect(res.headers['access-control-allow-origin']).toBe(ORIGIN)
  })

  it('refuses no key, an unknown key, a wrong origin and a missing origin', async () => {
    const body = batch([{ id: `e-${run}-0`, type: 'page_view', ts: Date.now(), page: { url: '/' } }])
    expect((await ingest({ body, k: null })).statusCode).toBe(401)
    expect((await ingest({ body, k: `rum_${'x'.repeat(32)}` })).statusCode).toBe(401)
    const wrong = await ingest({ body, origin: 'https://evil.example.net' })
    expect(wrong.statusCode).toBe(403)
    expect(wrong.json().error.code).toBe('rum_origin_refused')
    expect((await ingest({ body, origin: null })).statusCode).toBe(403)
  })

  it('lands events scrubbed, tenant from the key', async () => {
    const res = await ingest({
      body: batch([
        {
          id: `e-${run}-1`,
          type: 'page_view',
          ts: Date.now(),
          page: { url: `${ORIGIN}/account/jane@example.com/orders/1234?email=jane@example.com&utm_source=mail`, referrer: 'https://www.google.com/' },
          props: { email: 'jane@example.com', plan: 'pro' },
        },
        {
          id: `e-${run}-2`,
          type: 'error',
          ts: Date.now(),
          user: { id: `user-${run}` },
          error: { message: 'Card 4242 4242 4242 4242 declined for jane@example.com', stack: `at ${ORIGIN}/app.js?token=abc:3:9` },
        },
        { id: `e-${run}-3`, type: 'vital' },
      ]),
    })
    expect(res.statusCode).toBe(202)
    expect(res.json()).toMatchObject({ accepted: 2, dropped: 1 })

    const docs = await queuedDocsFor(owner.workspaceId)
    const view = docs.find((d) => d.event.id === `e-${run}-1`)!
    const error = docs.find((d) => d.event.id === `e-${run}-2`)!
    expect(view.app).toEqual({ id: appId, env: 'production', version: '2.0.0' })
    expect(view.page).toEqual({ path: '/account/:email/orders/:id', query: 'utm_source=mail', referrer: 'www.google.com' })
    expect(view.props).toEqual({ email: '[redacted]', plan: 'pro' })
    expect(error.error.message).toBe('Card [card] declined for [email]')
    expect(error.error.stack).toBe(`at ${ORIGIN}/app.js:3:9`)
    expect(error.user).toEqual({ id: `user-${run}` })
    expect(JSON.stringify(docs)).not.toContain('jane@example.com')
  })

  it('treats a resent beacon as duplicates', async () => {
    const res = await ingest({ body: batch([{ id: `e-${run}-1`, type: 'page_view', ts: Date.now(), page: { url: '/' } }]) })
    expect(res.json()).toMatchObject({ accepted: 0, duplicates: 1 })
  })

  it('counts bots and stores nothing for them', async () => {
    const before = (await queuedDocsFor(owner.workspaceId)).length
    const bot = await ingest({
      body: batch([{ id: `e-${run}-bot`, type: 'page_view', ts: Date.now(), page: { url: '/' } }]),
      ua: 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    })
    expect(bot.statusCode).toBe(202)
    const headless = await ingest({
      body: batch([{ id: `e-${run}-wd`, type: 'page_view', ts: Date.now(), page: { url: '/' } }], { context: { webdriver: true } }),
    })
    expect(headless.json()).toMatchObject({ accepted: 0 })
    expect((await queuedDocsFor(owner.workspaceId)).length).toBe(before)

    const usage = (await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/applications/${appId}/rum` }))).json().usage
    expect(usage[0].bots).toBeGreaterThanOrEqual(2)
    expect(usage[0].events).toBeGreaterThanOrEqual(2)
  })

  it('stops a revoked key at once', async () => {
    const res = await app.inject(asActor(owner, { method: 'DELETE', url: `/api/v1/applications/${appId}/rum/keys/${keyId}` }))
    expect(res.statusCode).toBe(200)
    expect(res.json().revokedAt).toBeTruthy()
    const after = await ingest({ body: batch([{ id: `e-${run}-9`, type: 'page_view', ts: Date.now(), page: { url: '/' } }]) })
    expect(after.statusCode).toBe(401)
  })
})

describe('RUM reads (R2)', () => {
  const read = (path: string, who: Actor = owner) =>
    app.inject(asActor(who, { method: 'GET', url: `/api/v1/applications/${appId}/rum/${path}` }))

  it('refuses a read without a time range, or wider than the RUM ceiling', async () => {
    const none = await read('overview')
    expect(none.statusCode).toBe(400)
    expect(none.json().error.code).toBe('time_range_required')
    const wide = await read('sessions?from=now-90d')
    expect(wide.statusCode).toBe(400)
    expect(wide.json().error.code).toBe('time_range_too_wide')
  })

  it('is invisible to another workspace', async () => {
    const res = await read('overview?from=now-1h', outsider)
    expect(res.statusCode).toBe(404)
  })

  it('refuses a session id that is not one', async () => {
    const res = await read('sessions/..%2F..%2Fx?from=now-1h')
    expect(res.statusCode).toBe(400)
  })

  it('reads back what was ingested: overview, pages, errors, sessions, one session', async (ctx) => {
    if (!esUp) ctx.skip()
    const { processRumIngest } = await import('../src/modules/rum/queue.js')
    const docs = await queuedDocsFor(owner.workspaceId)
    await processRumIngest({ data: { meta: { workspaceId: owner.workspaceId, enqueuedAt: '' }, docs } } as never)
    await fetch(`${process.env.ES_URL ?? 'http://localhost:9200'}/ibrahim-rum*/_refresh`, { method: 'POST' })

    const overview = (await read('overview?from=now-1h')).json()
    expect(overview.totals.pageViews).toBeGreaterThanOrEqual(1)
    expect(overview.totals.errors).toBeGreaterThanOrEqual(1)
    expect(overview.totals.sessions).toBe(1)
    expect(overview.errorRate).toBe(1)
    expect(overview.versions.map((v: { version: string }) => v.version)).toContain('2.0.0')
    // R3: every version says which deployment shipped it — none here, the app has no service
    expect(overview.versions[0]).toHaveProperty('deploymentId', null)
    expect(overview.deployments).toMatchObject({ available: true, items: [] })

    const pages = (await read('pages?from=now-1h')).json()
    expect(pages.items[0].path).toBe('/account/:email/orders/:id')

    const errs = (await read('errors?from=now-1h')).json()
    expect(errs.items[0].group).toBe('Error: Card [card] declined for [email]')
    expect(errs.items[0].sample.sessionId).toBe(sessionId)

    const sessions = (await read('sessions?from=now-1h&hasError=true')).json()
    expect(sessions.items.map((x: { id: string }) => x.id)).toEqual([sessionId])
    expect(sessions.items[0]).toMatchObject({ views: 1, errors: 1, userId: `user-${run}`, entryPath: '/account/:email/orders/:id' })
    const slow = (await read('sessions?from=now-1h&slowLcp=true')).json()
    expect(slow.items).toEqual([])

    const one = (await read(`sessions/${sessionId}?from=now-1h`)).json()
    expect(one.events.map((e: { type: string }) => e.type)).toEqual(['page_view', 'error'])
    expect(JSON.stringify(one)).not.toContain(owner.workspaceId)
    expect((await read('sessions/sess-does-not-exist?from=now-1h')).statusCode).toBe(404)
    expect(one.cases).toMatchObject({ allowed: true })

    const loads = (await read('slow-loads?from=now-1h')).json()
    expect(Array.isArray(loads.items)).toBe(true)

    // the workspace-wide page sees the same numbers, keyed by application
    const all = (await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/rum/apps?from=now-1h' }))).json()
    const shop = all.items.find((x: { id: string }) => x.id === appId)
    expect(shop).toMatchObject({ name: 'Shop', kind: expect.any(String), installed: true, sessions: 1, errorRate: 1 })
    expect(shop.vitals.map((v: { name: string }) => v.name)).toEqual(['LCP', 'INP', 'CLS'])
  })

  it('workspace-wide: refuses a read without a time range, and never lists another workspace\'s apps', async () => {
    const none = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/rum/apps' }))
    expect(none.statusCode).toBe(400)
    expect(none.json().error.code).toBe('time_range_required')
    const theirs = await app.inject(asActor(outsider, { method: 'GET', url: '/api/v1/rum/apps?from=now-1h' }))
    expect(theirs.statusCode).toBe(200)
    expect(theirs.json().items.map((x: { id: string }) => x.id)).not.toContain(appId)
  })
})

describe('RUM correlation (R3)', () => {
  const read = (path: string, who: Actor = owner) =>
    app.inject(asActor(who, { method: 'GET', url: `/api/v1/applications/${appId}/rum/${path}` }))

  async function supportToken(actor: Actor): Promise<string> {
    const res = await app.inject(
      asActor(actor, { method: 'POST', url: '/api/v1/api-tokens', payload: { name: `ingest-${run}`, scopes: ['ingest:support'] } }),
    )
    expect(res.statusCode, res.body).toBe(201)
    return res.json().token
  }

  const report = (bearer: string, payload: Record<string, unknown>) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/support/diagnostics/browser',
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ description: 'checkout broke', user: {}, ...payload }),
    })

  const linksOf = async (actor: Actor, caseId: string) =>
    (await app.inject(asActor(actor, { method: 'GET', url: `/api/v1/support/cases/${caseId}/links` }))).json().items as Array<
      Record<string, any>
    >

  it('refuses slow-loads without a time range', async () => {
    const res = await read('slow-loads')
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('time_range_required')
  })

  it('links a browser report to the real-user session it was filed from', async () => {
    const res = await report(await supportToken(owner), { applicationId: appId, rumSessionId: sessionId })
    expect(res.statusCode, res.body).toBe(201)
    const links = await linksOf(owner, res.json().caseId)
    const link = links.find((l) => l.targetType === 'rum_session')!
    expect(link.targetId).toBe(sessionId)
    expect(link.data.href).toBe(`/apps/${appId}/rum/sessions/${sessionId}`)
  })

  it('never points a case at another workspace\'s application, and drops a malformed session id', async () => {
    const bearer = await supportToken(outsider)
    const foreign = await report(bearer, { applicationId: appId, rumSessionId: sessionId })
    expect(foreign.statusCode, foreign.body).toBe(201)
    const link = (await linksOf(outsider, foreign.json().caseId)).find((l) => l.targetType === 'rum_session')!
    expect(link.data.href).toBeNull()
    expect(link.data.appId).toBeNull()

    const bad = await report(bearer, { rumSessionId: '../../x' })
    expect(bad.statusCode, bad.body).toBe(201)
    expect((await linksOf(outsider, bad.json().caseId)).some((l) => l.targetType === 'rum_session')).toBe(false)
  })
})

describe('RUM erasure', () => {
  it('needs exactly one subject', async () => {
    const both = await app.inject(
      asActor(owner, { method: 'DELETE', url: '/api/v1/rum/subjects', payload: { userId: 'a', sessionId: 'b' } }),
    )
    expect(both.statusCode).toBe(400)
    const none = await app.inject(asActor(owner, { method: 'DELETE', url: '/api/v1/rum/subjects', payload: {} }))
    expect(none.statusCode).toBe(400)
  })

  it('removes a subject from ibrahim-rum', async (ctx) => {
    if (!esUp) ctx.skip()
    const { processRumIngest } = await import('../src/modules/rum/queue.js')
    const docs = (await queuedDocsFor(owner.workspaceId)).filter((d) => d.user?.id === `user-${run}`)
    await processRumIngest({ data: { meta: { workspaceId: owner.workspaceId, enqueuedAt: '' }, docs } } as never)
    const res = await app.inject(
      asActor(owner, { method: 'DELETE', url: '/api/v1/rum/subjects', payload: { applicationId: appId, userId: `user-${run}` } }),
    )
    expect(res.statusCode).toBe(200)
    expect(res.json().deleted).toBe(docs.length)
  })
})
