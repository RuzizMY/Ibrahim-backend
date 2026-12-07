import { Readable } from 'node:stream'
import { gzipSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { and, eq } from 'drizzle-orm'

/**
 * docs/ANALYTICS.md R4 — session replay, server side:
 *   - replay is OFF by default: the config says so, and a segment is refused (404) and stored nowhere;
 *   - only an admin turns it on, audited; the config then carries the rates;
 *   - a segment is checked (key, origin, shape, size, quota) before its body is read, stored as
 *     sent under rum-replay/<ws>/<app>/<day>/<session>/<seq>, and listed by a replay_segment event;
 *   - per-app sessions/day quota refuses NEW sessions, never an open one;
 *   - watching needs the app's replay role (admin by default) and, for a token, `view:replay` —
 *     `read:*` is not enough; segments are served only against the audited view's grant;
 *   - the sweep deletes day folders past retention and nothing newer.
 *
 * Object storage is an in-memory stand-in (the platform's is MinIO/S3, not part of a unit run);
 * Postgres + Redis required; the read-back case needs Elasticsearch and skips without it.
 */

const store = new Map<string, Buffer>()
vi.mock('../src/lib/storage.js', async (orig) => {
  const real = await orig<typeof import('../src/lib/storage.js')>()
  return {
    ...real,
    s3Configured: () => true,
    putObject: async (key: string, body: Buffer) => void store.set(key, Buffer.from(body)),
    deleteObject: async (key: string) => void store.delete(key),
    getObjectStream: async (key: string) => {
      const b = store.get(key)
      if (!b) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' })
      return Readable.from([b])
    },
    listObjectKeys: async (prefix: string) =>
      [...store.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key, size: store.get(key)!.length, lastModified: null })),
    listPrefixes: async (prefix: string) => {
      const out = new Set<string>()
      for (const k of store.keys()) {
        if (!k.startsWith(prefix)) continue
        const rest = k.slice(prefix.length)
        const i = rest.indexOf('/')
        if (i >= 0) out.add(prefix + rest.slice(0, i + 1))
      }
      return [...out]
    },
  }
})

const { buildApp } = await import('../src/app.js')
const { closeDb, db } = await import('../src/db/index.js')
const { applications } = await import('../src/db/schema/applications.js')
const { auditLogs } = await import('../src/db/schema/auth.js')
const { rumAppSettings } = await import('../src/db/schema/rum.js')
const { closeRumGuards } = await import('../src/modules/rum/guards.js')
const { invalidateRumKeys } = await import('../src/modules/rum/keys.js')
const { segmentBodyOk, sweepReplays } = await import('../src/modules/rum/replay-store.js')
const { closeQueues, getQueue } = await import('../src/queue/index.js')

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
let appId: string
let key: string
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

const segment = (events: unknown[]) => gzipSync(Buffer.from(JSON.stringify(events)))

const upload = (opts: { session: string; seq: number; body: Buffer; enc?: string; origin?: string; k?: string; extra?: string }) =>
  app.inject({
    method: 'POST',
    url: `/api/v1/rum/v1/replay?key=${opts.k ?? key}&session=${opts.session}&seq=${opts.seq}&enc=${opts.enc ?? 'gzip'}${opts.extra ?? ''}`,
    headers: { 'content-type': 'text/plain', 'user-agent': CHROME, origin: opts.origin ?? ORIGIN },
    payload: opts.body,
  })

const keysUnder = (sessionId: string) => [...store.keys()].filter((k) => k.includes(`/${sessionId}/`))

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('replay-owner')
  const [row] = await db
    .insert(applications)
    .values({ workspaceId: owner.workspaceId, slug: `replay-shop-${run}`, name: 'Shop' })
    .returning()
  appId = row!.id
  const k = await app.inject(
    asActor(owner, { method: 'POST', url: `/api/v1/applications/${appId}/rum/keys`, payload: { origins: [ORIGIN] } }),
  )
  key = k.json().key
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

describe('segment shape', () => {
  it('accepts gzip and a plain JSON array, nothing else', () => {
    expect(segmentBodyOk(segment([{ type: 4 }]), 'gzip')).toBe(true)
    expect(segmentBodyOk(Buffer.from('  [{"type":4}]'), 'none')).toBe(true)
    expect(segmentBodyOk(Buffer.from('<html>'), 'none')).toBe(false)
    expect(segmentBodyOk(Buffer.from('[1]'), 'gzip')).toBe(false)
    expect(segmentBodyOk(Buffer.alloc(0), 'none')).toBe(false)
  })
})

describe('replay is off by default', () => {
  it('says so in the config and stores nothing', async () => {
    const cfg = await app.inject({ method: 'GET', url: `/api/v1/rum/v1/config?key=${key}`, headers: { origin: ORIGIN } })
    expect(cfg.statusCode).toBe(200)
    expect(cfg.json()).toEqual({ replay: { enabled: false } })

    const res = await upload({ session: `off-${run}`, seq: 0, body: segment([{ type: 4 }]) })
    expect(res.statusCode).toBe(404)
    expect(res.json().error.code).toBe('replay_disabled')
    expect(keysUnder(`off-${run}`)).toEqual([])
  })

  it('refuses the config to an origin off the allow-list', async () => {
    const cfg = await app.inject({ method: 'GET', url: `/api/v1/rum/v1/config?key=${key}`, headers: { origin: 'https://evil.test' } })
    expect(cfg.statusCode).toBe(403)
  })
})

describe('turning replay on', () => {
  it('is admin-only and audited, and the config then carries the rates', async () => {
    const readOnlyToken = await app.inject(
      asActor(owner, { method: 'POST', url: '/api/v1/api-tokens', payload: { name: `r-${run}`, scopes: ['read:*'] } }),
    )
    const bad = await app.inject({
      method: 'PATCH',
      url: `/api/v1/applications/${appId}/rum/replay`,
      headers: { authorization: `Bearer ${readOnlyToken.json().token}`, 'x-workspace-id': owner.workspaceId },
      payload: { enabled: true },
    })
    expect(bad.statusCode).toBe(403)

    const res = await app.inject(
      asActor(owner, {
        method: 'PATCH',
        url: `/api/v1/applications/${appId}/rum/replay`,
        payload: { enabled: true, sampleRate: 0.5, onErrorSampleRate: 0.2 },
      }),
    )
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({ enabled: true, sampleRate: 0.5, allowUnmask: false, viewerRole: 'admin' })
    const rows = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.workspaceId, owner.workspaceId), eq(auditLogs.action, 'rum.replay_settings_update')))
    expect(rows).toHaveLength(1)

    const cfg = await app.inject({ method: 'GET', url: `/api/v1/rum/v1/config?key=${key}`, headers: { origin: ORIGIN } })
    expect(cfg.json().replay).toMatchObject({ enabled: true, sampleRate: 0.5, onErrorSampleRate: 0.2, allowUnmask: false })
  })
})

describe('uploading a segment', () => {
  const session = `sess-${run}-a`

  it('stores it as sent under the session prefix and writes a replay_segment event', async () => {
    const body = segment([{ type: 4, data: { href: 'https://shop.example.com/' }, timestamp: Date.now() }])
    const res = await upload({ session, seq: 0, body })
    expect(res.statusCode, res.body).toBe(201)
    const [stored] = keysUnder(session)
    expect(stored).toMatch(new RegExp(`^rum-replay/${owner.workspaceId}/${appId}/\\d{4}-\\d{2}-\\d{2}/${session}/00000\\.json\\.gz$`))
    expect(store.get(stored!)!.equals(body)).toBe(true) // never decompressed or rewritten

    const jobs = await getQueue('rum-ingest').getJobs(['waiting', 'delayed', 'active', 'completed'])
    const doc = jobs
      .filter((j) => j?.data?.meta?.workspaceId === owner.workspaceId)
      .flatMap((j) => j.data.docs as Array<Record<string, any>>)
      .find((d) => d.event.type === 'replay_segment')!
    expect(doc).toMatchObject({ session: { id: session, replay: true }, replay: { seq: 0, bytes: body.length, enc: 'gzip' } })
  })

  it('refuses a body that is not what it claims, a wrong origin, and an oversize segment — before storing', async () => {
    const notGzip = await upload({ session, seq: 1, body: Buffer.from('[{"type":4}]') })
    expect(notGzip.statusCode).toBe(400)
    const html = await upload({ session, seq: 1, enc: 'none', body: Buffer.from('<script>alert(1)</script>') })
    expect(html.statusCode).toBe(400)
    const origin = await upload({ session, seq: 1, body: segment([]), origin: 'https://evil.test' })
    expect(origin.statusCode).toBe(403)
    const big = await upload({ session, seq: 1, body: Buffer.alloc(1024 * 1024 + 10, 1) })
    expect(big.statusCode).toBe(413)
    const badSeq = await upload({ session: '../../x', seq: 1, body: segment([]) })
    expect(badSeq.statusCode).toBe(400)
    expect(keysUnder(session)).toHaveLength(1)
  })

  it('keeps a session it already records when the sessions/day quota is reached, and refuses new ones', async () => {
    await db.update(rumAppSettings).set({ replaySessionsPerDay: 1 }).where(eq(rumAppSettings.applicationId, appId))
    invalidateRumKeys()
    // `session` already holds today's one slot
    const more = await upload({ session, seq: 1, body: segment([{ type: 3 }]) })
    expect(more.statusCode, more.body).toBe(201)
    const fresh = await upload({ session: `sess-${run}-b`, seq: 0, body: segment([{ type: 4 }]) })
    expect(fresh.statusCode).toBe(429)
    expect(fresh.json().error.code).toBe('rum_replay_sessions_exceeded')
    expect(keysUnder(`sess-${run}-b`)).toEqual([])
    await db.update(rumAppSettings).set({ replaySessionsPerDay: null }).where(eq(rumAppSettings.applicationId, appId))
    invalidateRumKeys()
  })
})

describe('watching a replay', () => {
  const base = () => `/api/v1/applications/${appId}/rum/sessions/sess-${run}-a/replay`

  it('needs view:replay on a token — read:* is not enough', async () => {
    const t = await app.inject(
      asActor(owner, { method: 'POST', url: '/api/v1/api-tokens', payload: { name: `v-${run}`, scopes: ['read:*'] } }),
    )
    const res = await app.inject({
      method: 'GET',
      url: base(),
      headers: { authorization: `Bearer ${t.json().token}`, 'x-workspace-id': owner.workspaceId },
    })
    expect(res.statusCode).toBe(403)
    expect(res.json().error.code).toBe('replay_forbidden')

    const ok = await app.inject(
      asActor(owner, { method: 'POST', url: '/api/v1/api-tokens', payload: { name: `w-${run}`, scopes: ['read:*', 'view:replay'] } }),
    )
    expect(ok.statusCode, ok.body).toBe(201)
  })

  it('serves a segment only against the grant of an audited view', async () => {
    const res = await app.inject(asActor(owner, { method: 'GET', url: `${base()}/0?view=forged-grant-123456` }))
    expect(res.statusCode).toBe(403)
    expect(res.json().error.code).toBe('replay_grant_invalid')
  })

  it('reads back the manifest, audits the view, and streams the stored bytes', async (ctx) => {
    if (!esUp) ctx.skip()
    const { processRumIngest } = await import('../src/modules/rum/queue.js')
    const jobs = await getQueue('rum-ingest').getJobs(['waiting', 'delayed', 'active', 'completed'])
    const docs = jobs.filter((j) => j?.data?.meta?.workspaceId === owner.workspaceId).flatMap((j) => j.data.docs)
    await processRumIngest({ data: { meta: { workspaceId: owner.workspaceId, enqueuedAt: '' }, docs } } as never)
    await fetch(`${process.env.ES_URL ?? 'http://localhost:9200'}/ibrahim-rum*/_refresh`, { method: 'POST' })

    const m = await app.inject(asActor(owner, { method: 'GET', url: base() }))
    expect(m.statusCode, m.body).toBe(200)
    const manifest = m.json()
    expect(manifest.segments.map((s: { seq: number }) => s.seq)).toEqual([0, 1])
    expect(manifest.gaps).toEqual([])
    const seg = await app.inject(asActor(owner, { method: 'GET', url: `${base()}/0?view=${manifest.grant}` }))
    expect(seg.statusCode).toBe(200)
    expect(seg.headers['x-replay-encoding']).toBe('gzip')
    const audits = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.workspaceId, owner.workspaceId), eq(auditLogs.action, 'rum.replay_view')))
    expect(audits.length).toBeGreaterThanOrEqual(1)
  })
})

describe('retention sweep', () => {
  it('deletes day folders past retention and nothing newer', async () => {
    const old = `rum-replay/${owner.workspaceId}/${appId}/2020-01-01/old-session/00000.json.gz`
    const odd = `rum-replay/${owner.workspaceId}/${appId}/not-a-day/x/00000.json.gz`
    store.set(old, segment([]))
    store.set(odd, segment([]))
    const before = keysUnder(`sess-${run}-a`).length
    const res = await sweepReplays()
    expect(res.deleted).toBeGreaterThanOrEqual(1)
    expect(store.has(old)).toBe(false)
    expect(store.has(odd)).toBe(true) // a folder that is not a day is not ours to judge
    expect(keysUnder(`sess-${run}-a`)).toHaveLength(before)
  })
})
