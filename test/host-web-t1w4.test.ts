import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { hostProcesses, hostSites, infraCommands, infraNodes } from '../src/db/schema/infra.js'
import { certificateVerdict, setResolver } from '../src/modules/infra/cert-verdict.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * docs/BARE_HOST.md T1 + W3 + W4, plane side. Postgres + Redis (migrations 0106 + 0107);
 * the agent is simulated over its own endpoints.
 *
 *   - one certificate verdict per hostname, DNS first, then the CA's problem type
 *   - TLS travels to the agent with the configured CA; the result comes back to the caller
 *   - snippets and processes are DUAL CONTROL: nothing is sent until a different admin
 *     approves the exact hash they read; an edit stops the approval matching; neither
 *     action can be issued through the generic command route
 */

const run = Date.now()
let app: FastifyInstance
let owner: { cookie: string; userId: string; workspaceId: string }
let editor: { cookie: string; userId: string; workspaceId: string }
let nodeId: string
let agentToken: string
let n = 0

const as =
  (who: { cookie: string; workspaceId: string }) =>
  (opts: InjectOptions): InjectOptions => ({
    ...opts,
    headers: { cookie: who.cookie, 'x-workspace-id': who.workspaceId, 'idempotency-key': `t1-${run}-${n++}`, ...(opts.headers ?? {}) },
  })
const asAgent = (opts: InjectOptions): InjectOptions => ({ ...opts, headers: { authorization: `Bearer ${agentToken}` } })

async function register(who: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `t1-${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode, res.body).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = (await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })).json()
  return { cookie, userId: me.user.id as string, workspaceId: me.workspaces[0].id as string }
}

async function answer(action: string, result: Record<string, unknown>) {
  for (let i = 0; i < 60; i++) {
    const poll = await app.inject(asAgent({ method: 'GET', url: '/api/v1/infra/agent/commands' }))
    const cmds = (poll.json().commands ?? poll.json().items ?? []) as Array<{ id: string; action: string; params: Record<string, unknown>; actor: { id: string } }>
    const cmd = cmds.find((c) => c.action === action)
    if (cmd) {
      await app.inject({ ...asAgent({}), method: 'POST', url: `/api/v1/infra/agent/commands/${cmd.id}/result`, payload: result })
      return cmd
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`no ${action} command reached the agent`)
}

const CAPS = ['web.status', 'host.packages', 'web.nginx', 'web.apache', 'web.php', 'tls.acme', 'host.process', 'web.snippet']

beforeAll(async () => {
  app = await buildApp()
  owner = await register('owner')
  editor = await register('editor')
  await app.inject(
    as(owner)({ method: 'POST', url: `/api/v1/workspaces/${owner.workspaceId}/members`, payload: { email: `t1-${run}-editor@example.com`, role: 'editor' } }),
  )
  editor.workspaceId = owner.workspaceId
  const node = await app.inject(as(owner)({ method: 'POST', url: '/api/v1/infra/nodes', payload: { name: `t1-${run}` } }))
  nodeId = node.json().id
  const reg = await app.inject({ method: 'POST', url: '/api/v1/infra/agent/register', payload: { joinToken: node.json().joinToken, agentVersion: '2.13.0-go' } })
  agentToken = reg.json().agentToken ?? reg.json().token
  const hb = await app.inject({
    ...asAgent({}),
    method: 'POST',
    url: '/api/v1/infra/agent/ingest',
    payload: {
      status: 'online',
      agentVersion: '2.13.0-go',
      metrics: { cpu: 1 },
      host: { cpuCores: 2, memTotalMb: 2048, distro: 'ubuntu', distroVersion: '24.04', packageManager: 'apt', capabilities: CAPS },
    },
  })
  expect(hb.statusCode, hb.body).toBe(200)
  await db.update(infraNodes).set({ publicAddress: '203.0.113.10' }).where(eq(infraNodes.id, nodeId))
  const policy = await app.inject(
    as(owner)({
      method: 'PUT',
      url: `/api/v1/infra/nodes/${nodeId}/policy`,
      payload: { allowedActions: ['host-package', 'web-site', 'web-server', 'host-process', 'host-process-control', 'web-snippet'] },
    }),
  )
  expect(policy.statusCode, policy.body).toBe(200)
}, 60_000)

afterAll(async () => {
  setResolver(null)
  await app?.close()
  await closeQueues()
  await closeDb()
})

describe('certificate verdict (pure)', () => {
  const base = { host: 'shop.example.com', tlsEnabled: true, server: 'nginx', publicAddress: '203.0.113.10', now: Date.parse('2027-01-01T00:00:00Z') }
  const v = (over: Partial<Parameters<typeof certificateVerdict>[0]>) => certificateVerdict({ ...base, cert: null, dns: { addrs: ['203.0.113.10'] }, ...over }).state

  it('a valid certificate wins over an old error', () => {
    expect(v({ cert: { site: 's', host: 'shop.example.com', source: 'agent', notAfter: '2027-03-01T00:00:00Z', lastError: 'old' } })).toBe('ok')
    expect(v({ cert: { site: 's', host: 'shop.example.com', source: 'agent', notAfter: '2027-01-05T00:00:00Z' } })).toBe('expiring')
  })
  it('reads DNS before the CA error, because DNS is usually the cause', () => {
    const failed = { site: 's', host: 'shop.example.com', source: 'agent', errorType: 'connection', lastError: 'Timeout' }
    expect(v({ cert: failed, dns: { addrs: [] } })).toBe('dns_missing')
    expect(v({ cert: failed, dns: { addrs: ['104.16.1.1'] } })).toBe('cloudflare_proxied')
    expect(v({ cert: failed, dns: { addrs: ['198.51.100.7'] } })).toBe('dns_elsewhere')
    expect(v({ cert: failed })).toBe('port_80')
  })
  it('names the CA problem types', () => {
    const c = (errorType: string) => ({ site: 's', host: 'shop.example.com', source: 'agent', errorType, lastError: 'x' })
    expect(v({ cert: c('caa') })).toBe('caa')
    expect(v({ cert: c('rateLimited') })).toBe('rate_limited')
    expect(v({ cert: c('unauthorized') })).toBe('challenge_failed')
    expect(v({ cert: c('local') })).toBe('port_80')
  })
  it('an unknown DNS answer is not "no record"', () => {
    expect(v({ dns: null })).toBe('issuing')
    expect(v({ tlsEnabled: false })).toBe('off')
  })
})

describe('TLS through the site routes', () => {
  it('sends tls with the configured CA, and returns the agent’s certificate result', async () => {
    const pending = app.inject(
      as(editor)({
        method: 'POST',
        url: `/api/v1/infra/nodes/${nodeId}/web/sites`,
        payload: { name: 'shop', hosts: ['shop.example.com'], kind: 'proxy', spec: { app: 'shop' }, tls: { enabled: true, forceHttps: true } },
      }),
    )
    const cmd = await answer('web-site', {
      status: 'ok',
      exitCode: 0,
      stdout: JSON.stringify({ name: 'shop', status: 'applied', detail: [], tls: { state: 'failed', errorType: 'connection', error: 'Timeout during connect' } }),
    })
    expect(cmd.params).toMatchObject({ spec: { app: 'shop' }, tls: { enabled: true, forceHttps: true, ca: 'letsencrypt' } })
    expect(cmd.params.server).toBeUndefined()
    const res = await pending
    expect(res.statusCode, res.body).toBe(201)
    expect(res.json().tls).toMatchObject({ state: 'failed', errorType: 'connection' })
    expect(res.json().site.tls).toMatchObject({ enabled: true, forceHttps: true })
  })

  it('refuses forceHttps without HTTPS', async () => {
    const res = await app.inject(
      as(editor)({
        method: 'POST',
        url: `/api/v1/infra/nodes/${nodeId}/web/sites`,
        payload: { name: 'x', hosts: ['x.example.com'], kind: 'proxy', spec: { port: 3000 }, tls: { enabled: false, forceHttps: true } },
      }),
    )
    expect(res.statusCode).toBe(400)
  })

  it('status carries one verdict per hostname', async () => {
    setResolver(async () => ({ addrs: ['198.51.100.7'] }))
    const pending = app.inject(as(editor)({ method: 'GET', url: `/api/v1/infra/nodes/${nodeId}/web/status?refresh=1` }))
    await answer('web-status', {
      status: 'ok',
      exitCode: 0,
      stdout: JSON.stringify({
        server: 'apache',
        installed: true,
        managed: [{ name: 'shop', hosts: ['shop.example.com'] }],
        unmanaged: [],
        certs: [{ site: 'shop', host: 'shop.example.com', source: 'agent', errorType: 'connection', lastError: 'Timeout' }],
      }),
    })
    const res = await pending
    expect(res.statusCode, res.body).toBe(200)
    const [site] = await db.select().from(hostSites).where(and(eq(hostSites.name, 'shop'), eq(hostSites.nodeId, nodeId)))
    const verdicts = res.json().verdicts[site!.id]
    expect(verdicts[0]).toMatchObject({ host: 'shop.example.com', state: 'dns_elsewhere', tone: 'error' })
    expect(verdicts[0].message).toContain('203.0.113.10')
    const web = (await app.inject(as(editor)({ method: 'GET', url: `/api/v1/infra/nodes/${nodeId}/web` }))).json()
    expect(web.server).toBe('apache')
  })
})

describe('snippets — dual control', () => {
  it('cannot be issued through the generic command route', async () => {
    for (const action of ['web-snippet', 'host-process']) {
      const res = await app.inject(
        as(owner)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/commands`, payload: { action, params: { name: 'shop', text: 'x', command: 'x' } } }),
      )
      expect(res.statusCode, action).toBe(400)
    }
  })

  it('is sent only when a different admin approves the exact text', async () => {
    const [site] = await db.select().from(hostSites).where(and(eq(hostSites.name, 'shop'), eq(hostSites.nodeId, nodeId)))
    const base = `/api/v1/infra/nodes/${nodeId}/web/sites/${site!.id}/snippet`
    const before = (await db.select().from(infraCommands).where(eq(infraCommands.nodeId, nodeId))).length
    const saved = await app.inject(as(editor)({ method: 'PUT', url: base, payload: { text: 'Header set X-Robots-Tag "noindex"' } }))
    expect(saved.statusCode, saved.body).toBe(200)
    expect(saved.json().site.snippet).toMatchObject({ approved: false, applied: false })
    expect((await db.select().from(infraCommands).where(eq(infraCommands.nodeId, nodeId))).length).toBe(before)

    const [stored] = await db.select().from(hostSites).where(eq(hostSites.id, site!.id))
    const { snippetHash } = await import('../src/modules/infra/host-web.js')
    const hash = snippetHash(stored!)
    expect((await app.inject(as(editor)({ method: 'POST', url: `${base}/approve`, payload: { hash } }))).statusCode).toBe(403)
    expect((await app.inject(as(owner)({ method: 'POST', url: `${base}/approve`, payload: { hash: 'f'.repeat(64) } }))).json().error.code).toBe('snippet_changed')

    const pending = app.inject(as(owner)({ method: 'POST', url: `${base}/approve`, payload: { hash } }))
    const cmd = await answer('web-snippet', { status: 'ok', exitCode: 0, stdout: '{"status":"applied"}' })
    expect(cmd.params).toEqual({ name: 'shop', text: 'Header set X-Robots-Tag "noindex"' })
    expect(cmd.actor.id).toBe(editor.userId)
    const [row] = await db.select().from(infraCommands).where(and(eq(infraCommands.action, 'web-snippet'), eq(infraCommands.nodeId, nodeId))).orderBy(infraCommands.issuedAt)
    expect(row!.approvedBy).toBe(owner.userId)
    const res = await pending
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().site.snippet).toMatchObject({ approved: true, applied: true })

    // an edit leaves the approval in place but no longer matching
    const edited = await app.inject(as(editor)({ method: 'PUT', url: base, payload: { text: 'Header set X-Robots-Tag "all"' } }))
    expect(edited.json().site.snippet).toMatchObject({ approved: false, applied: false })
  })

  it('the admin who wrote it cannot approve it', async () => {
    const [site] = await db.select().from(hostSites).where(and(eq(hostSites.name, 'shop'), eq(hostSites.nodeId, nodeId)))
    const base = `/api/v1/infra/nodes/${nodeId}/web/sites/${site!.id}/snippet`
    await app.inject(as(owner)({ method: 'PUT', url: base, payload: { text: 'Header set X-Mine "1"' } }))
    const [stored] = await db.select().from(hostSites).where(eq(hostSites.id, site!.id))
    const { snippetHash } = await import('../src/modules/infra/host-web.js')
    const res = await app.inject(as(owner)({ method: 'POST', url: `${base}/approve`, payload: { hash: snippetHash(stored!) } }))
    expect(res.json().error.code).toBe('approval_self')
  })
})

describe('processes — dual control', () => {
  it('saves a draft, sends only on another admin’s approval, and an edit stops the approval matching', async () => {
    const before = (await db.select().from(infraCommands).where(eq(infraCommands.nodeId, nodeId))).length
    const created = await app.inject(
      as(editor)({
        method: 'POST',
        url: `/api/v1/infra/nodes/${nodeId}/web/processes`,
        payload: { name: 'api', cwd: '/srv/ibrahim/apps/api', command: 'node server.js', env: { PORT: '4100' } },
      }),
    )
    expect(created.statusCode, created.body).toBe(201)
    const p = created.json()
    expect(p).toMatchObject({ status: 'draft', approved: false, user: 'web-api' })
    expect((await db.select().from(infraCommands).where(eq(infraCommands.nodeId, nodeId))).length).toBe(before)

    const bad = await app.inject(
      as(editor)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/web/processes`, payload: { name: 'x', cwd: '/etc', command: 'x' } }),
    )
    expect(bad.statusCode).toBe(400)
    const rootUser = await app.inject(
      as(editor)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/web/processes`, payload: { name: 'y', user: 'root', cwd: '/srv/www/y', command: 'x' } }),
    )
    expect(rootUser.statusCode).toBe(400)

    const url = `/api/v1/infra/nodes/${nodeId}/web/processes/${p.id}`
    const pending = app.inject(as(owner)({ method: 'POST', url: `${url}/approve`, payload: { hash: p.hash } }))
    const cmd = await answer('host-process', { status: 'ok', exitCode: 0, stdout: JSON.stringify({ name: 'api', state: { active: 'active' } }) })
    expect(cmd.params).toMatchObject({ name: 'api', cwd: '/srv/ibrahim/apps/api', command: 'node server.js', env: { PORT: '4100' } })
    expect(cmd.actor.id).toBe(editor.userId)
    const approved = await pending
    expect(approved.json()).toMatchObject({ status: 'applied', approved: true, inSync: true })

    // an env VALUE is part of what was approved
    const edited = await app.inject(as(editor)({ method: 'PATCH', url, payload: { env: { PORT: '4100', NODE_OPTIONS: '--require /tmp/x.js' } } }))
    expect(edited.json()).toMatchObject({ approved: false, inSync: false })
    const reapply = await app.inject(as(editor)({ method: 'POST', url: `${url}/apply` }))
    expect(reapply.json().error.code).toBe('approval_required')
  })

  it('reports a process that does not stay up, with its log', async () => {
    const created = await app.inject(
      as(editor)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/web/processes`, payload: { name: 'worker', cwd: '/srv/www/worker', command: 'php artisan queue:work' } }),
    )
    const p = created.json()
    const pending = app.inject(as(owner)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/web/processes/${p.id}/approve`, payload: { hash: p.hash } }))
    await answer('host-process', {
      status: 'failed',
      exitCode: 1,
      stdout: JSON.stringify({ name: 'worker', state: { active: 'failed' }, log: ['Could not open input file: artisan'] }),
    })
    const res = (await pending).json()
    expect(res.status).toBe('failed')
    expect(res.lastError).toContain('artisan')
    expect(res.inSync).toBe(true) // the unit is written, so it can be inspected and controlled
  })

  it('controls and removes without a second approver', async () => {
    const [p] = await db.select().from(hostProcesses).where(and(eq(hostProcesses.name, 'worker'), eq(hostProcesses.nodeId, nodeId)))
    const url = `/api/v1/infra/nodes/${nodeId}/web/processes/${p!.id}`
    const stop = app.inject(as(editor)({ method: 'POST', url: `${url}/control`, payload: { op: 'stop' } }))
    const cmd = await answer('host-process-control', { status: 'ok', exitCode: 0, stdout: JSON.stringify({ name: 'worker', state: { active: 'inactive' } }) })
    expect(cmd.params).toEqual({ name: 'worker', op: 'stop' })
    expect((await stop).json()).toMatchObject({ ok: true, state: { active: 'inactive' } })
    const del = app.inject(as(editor)({ method: 'DELETE', url }))
    const rm = await answer('host-process-control', { status: 'ok', exitCode: 0, stdout: '{"removed":true}' })
    expect(rm.params).toEqual({ name: 'worker', op: 'remove' })
    expect((await del).statusCode).toBe(204)
  })
})
