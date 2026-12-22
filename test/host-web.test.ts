import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { hostSites, infraCommands } from '../src/db/schema/infra.js'
import { sha512Crypt } from '../src/lib/sha512-crypt.js'
import { webSupport } from '../src/modules/infra/host-web.js'
import type { InfraNodeRow } from '../src/modules/infra/service.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * docs/BARE_HOST.md W1 + W2 — nginx sites and the install catalog, plane side. Postgres +
 * Redis required (migration 0106 applied); the agent is simulated over its own endpoints.
 *
 * Under test:
 *   - support names why a node cannot host sites (opt-in, version, OS, policy)
 *   - a site row follows the host: a refused apply stores nothing (create) or keeps the old
 *     row (edit); an applied one is stored with the hash of what was sent
 *   - the basic-auth password never leaves the plane — the agent gets a $6$ hash, the API
 *     returns only the user
 *   - hostname clashes and PHP name limits are refused before anything is sent
 *   - removing software is admin-only
 */

const run = Date.now()
let app: FastifyInstance
let owner: { cookie: string; userId: string; workspaceId: string }
let editor: { cookie: string; userId: string; workspaceId: string }
let nodeId: string
let agentToken: string
let keyN = 0

const as =
  (who: { cookie: string; workspaceId: string }) =>
  (opts: InjectOptions): InjectOptions => ({
    ...opts,
    headers: {
      cookie: who.cookie,
      'x-workspace-id': who.workspaceId,
      'idempotency-key': `w1-${run}-${keyN++}`,
      ...(opts.headers ?? {}),
    },
  })
const asAgent = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { authorization: `Bearer ${agentToken}`, ...(opts.headers ?? {}) },
})

async function register(who: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `w1-${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode, res.body).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = (await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })).json()
  return { cookie, userId: me.user.id as string, workspaceId: me.workspaces[0].id as string }
}

async function heartbeat(capabilities: string[]) {
  const res = await app.inject(
    asAgent({
      method: 'POST',
      url: '/api/v1/infra/agent/ingest',
      payload: {
        status: 'online',
        agentVersion: '2.12.0-go',
        metrics: { cpu: 1 },
        host: { cpuCores: 2, memTotalMb: 2048, distro: 'ubuntu', distroVersion: '24.04', packageManager: 'apt', capabilities },
      },
    }),
  )
  expect(res.statusCode, res.body).toBe(200)
}

/** Answer the next `action` command; returns its params. */
async function answer(action: string, result: Record<string, unknown>): Promise<Record<string, unknown>> {
  for (let i = 0; i < 60; i++) {
    const poll = await app.inject(asAgent({ method: 'GET', url: '/api/v1/infra/agent/commands' }))
    const cmds = (poll.json().commands ?? poll.json().items ?? []) as Array<{ id: string; action: string; params: Record<string, unknown> }>
    const cmd = cmds.find((c) => c.action === action)
    if (cmd) {
      const res = await app.inject(asAgent({ method: 'POST', url: `/api/v1/infra/agent/commands/${cmd.id}/result`, payload: result }))
      expect(res.statusCode, res.body).toBeLessThan(300)
      return cmd.params
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`no ${action} command reached the agent`)
}

const applied = (name: string) => ({ status: 'ok', exitCode: 0, stdout: JSON.stringify({ name, status: 'applied', detail: ['ok'] }) })
const ALL = ['web.status', 'host.packages', 'web.nginx', 'web.php']

beforeAll(async () => {
  app = await buildApp()
  owner = await register('owner')
  editor = await register('editor')
  const invite = await app.inject(
    as(owner)({
      method: 'POST',
      url: `/api/v1/workspaces/${owner.workspaceId}/members`,
      payload: { email: `w1-${run}-editor@example.com`, role: 'editor' },
    }),
  )
  expect(invite.statusCode, invite.body).toBe(201)
  editor.workspaceId = owner.workspaceId
  const node = await app.inject(as(owner)({ method: 'POST', url: '/api/v1/infra/nodes', payload: { name: `w1-${run}` } }))
  expect(node.statusCode, node.body).toBe(201)
  nodeId = node.json().id
  const reg = await app.inject({
    method: 'POST',
    url: '/api/v1/infra/agent/register',
    payload: { joinToken: node.json().joinToken, agentVersion: '2.12.0-go' },
  })
  expect(reg.statusCode, reg.body).toBeLessThan(300)
  agentToken = reg.json().agentToken ?? reg.json().token
}, 60_000)

afterAll(async () => {
  await app?.close()
  await closeQueues()
  await closeDb()
})

describe('pure', () => {
  it('sha512Crypt matches the spec vector nginx/glibc check', () => {
    expect(sha512Crypt('Hello world!', 'saltstring')).toBe(
      '$6$saltstring$svn8UoSVapNtMuq1ukKS4tPQd8iKwSMHWjl/O817G3uBnIFNjnQJuesI68u4OTLiBFdcbYEdFCoEOfaS35inz1',
    )
    expect(sha512Crypt('x')).toMatch(/^\$6\$[./A-Za-z0-9]{16}\$[./A-Za-z0-9]{86}$/)
  })

  it('support names each reason in order', () => {
    const node = (caps: string[], v = '2.12.0-go') =>
      ({
        agentTokenHash: 'x',
        agentVersion: v,
        status: 'online',
        lastSeenAt: new Date().toISOString(),
        host: { distro: 'ubuntu', distroVersion: '24.04', packageManager: 'apt', capabilities: caps },
      }) as unknown as InfraNodeRow
    expect(webSupport(node([], '2.11.0-go'), []).statusReason).toContain('2.12.0')
    expect(webSupport(node(['web.status']), []).manageBlock?.code).toBe('web_not_enabled')
    const p = webSupport(node(ALL), ['web-site'])
    expect(p.manageBlock?.code).toBe('policy')
    expect(p.manageBlock?.missingActions).toEqual(['host-package', 'web-server'])
    expect(webSupport(node(ALL), ['host-package', 'web-site', 'web-server']).manage).toBe(true)
  })
})

describe('web routes', () => {
  it('refuses to manage until the host opts in and the policy allows it', async () => {
    await heartbeat(['web.status'])
    const res = await app.inject(
      as(owner)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/web/sites`, payload: { name: 'docs', hosts: ['docs.example.com'], kind: 'static' } }),
    )
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('web_not_enabled')

    await heartbeat(ALL)
    const blocked = await app.inject(
      as(owner)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/web/sites`, payload: { name: 'docs', hosts: ['docs.example.com'], kind: 'static' } }),
    )
    expect(blocked.json().error.code).toBe('policy')
    const policy = await app.inject(
      as(owner)({
        method: 'PUT',
        url: `/api/v1/infra/nodes/${nodeId}/policy`,
        payload: { allowedActions: ['host-package', 'web-site', 'web-server'] },
      }),
    )
    expect(policy.statusCode, policy.body).toBe(200)
    const view = (await app.inject(as(editor)({ method: 'GET', url: `/api/v1/infra/nodes/${nodeId}/web` }))).json()
    expect(view.support.manage).toBe(true)
    expect(view.catalog.map((c: { id: string }) => c.id)).toContain('php@8.3')
  })

  it('refuses bad input before anything is sent', async () => {
    const bad = [
      { name: 'Docs', hosts: ['docs.example.com'], kind: 'static' },
      { name: 'docs', hosts: ['docs.example.com;'], kind: 'static' },
      { name: 'docs', hosts: ['docs.example.com'], kind: 'static', spec: { root: '/etc' } },
      { name: 'docs', hosts: ['docs.example.com'], kind: 'static', spec: { root: '/srv/www/../etc' } },
      { name: 'r', hosts: ['r.example.com'], kind: 'redirect', spec: { to: 'https://x.example; return 200' } },
      { name: 'p', hosts: ['p.example.com'], kind: 'proxy' },
      { name: 'a'.repeat(29), hosts: ['p.example.com'], kind: 'php', spec: { phpVersion: '8.3' } },
      { name: 'p', hosts: ['p.example.com'], kind: 'php', spec: { phpVersion: '7.4' } },
      { name: 'p', hosts: ['p.example.com'], kind: 'static', options: { basicAuth: { user: 'ops' } } },
    ]
    const before = await db.select({ id: infraCommands.id }).from(infraCommands).where(eq(infraCommands.nodeId, nodeId))
    for (const payload of bad) {
      const res = await app.inject(as(editor)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/web/sites`, payload }))
      expect(res.statusCode, JSON.stringify(payload)).toBe(400)
    }
    const after = await db.select({ id: infraCommands.id }).from(infraCommands).where(eq(infraCommands.nodeId, nodeId))
    expect(after.length).toBe(before.length)
  })

  it('stores nothing when the agent refuses a new site', async () => {
    const pending = app.inject(
      as(editor)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/web/sites`, payload: { name: 'clash', hosts: ['legacy.example.com'], kind: 'static' } }),
    )
    await answer('web-site', { status: 'rejected', stderr: 'host_in_use: legacy.example.com is already served by /etc/nginx/sites-enabled/legacy' })
    const res = await pending
    expect(res.statusCode).toBe(409)
    expect(res.json().error.message).toContain('legacy')
    const rows = await db.select().from(hostSites).where(eq(hostSites.nodeId, nodeId))
    expect(rows.find((r) => r.name === 'clash')).toBeUndefined()
  })

  it('creates a PHP site with basic auth; only the hash reaches the agent', async () => {
    const pending = app.inject(
      as(editor)({
        method: 'POST',
        url: `/api/v1/infra/nodes/${nodeId}/web/sites`,
        payload: {
          name: 'shop',
          hosts: ['Shop.Example.com.', 'www.shop.example.com'],
          kind: 'php',
          spec: { phpVersion: '8.3', preset: 'laravel' },
          options: { basicAuth: { user: 'ops', password: 'correct-horse' } },
        },
      }),
    )
    const params = await answer('web-site', applied('shop'))
    const res = await pending
    expect(res.statusCode, res.body).toBe(201)
    expect(params).toMatchObject({
      name: 'shop',
      hosts: ['shop.example.com', 'www.shop.example.com'],
      kind: 'php',
      spec: { root: '/srv/www/shop', phpVersion: '8.3', preset: 'laravel' },
    })
    const auth = (params.options as { basicAuth: { user: string; hash: string } }).basicAuth
    expect(auth.hash).toMatch(/^\$6\$/)
    expect(JSON.stringify(params)).not.toContain('correct-horse')
    const site = res.json().site
    expect(site).toMatchObject({ status: 'applied', inSync: true, options: { basicAuth: { user: 'ops' } } })
    expect(JSON.stringify(res.json())).not.toContain('$6$')
  })

  it('refuses a hostname another site on this host already serves', async () => {
    const res = await app.inject(
      as(editor)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/web/sites`, payload: { name: 'shop2', hosts: ['shop.example.com'], kind: 'static' } }),
    )
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('host_in_use')
  })

  it('keeps the row as it was when the agent refuses an edit, and keeps the hash when no password is sent', async () => {
    const [row] = await db.select().from(hostSites).where(and(eq(hostSites.name, 'shop'), eq(hostSites.nodeId, nodeId)))
    const url = `/api/v1/infra/nodes/${nodeId}/web/sites/${row!.id}`
    const refused = app.inject(as(editor)({ method: 'PATCH', url, payload: { spec: { phpVersion: '8.4' } } }))
    await answer('web-site', { status: 'rejected', stderr: 'php_not_installed: PHP 8.4 is not installed on this host' })
    expect((await refused).statusCode).toBe(409)
    const [kept] = await db.select().from(hostSites).where(eq(hostSites.id, row!.id))
    expect((kept!.spec as { phpVersion: string }).phpVersion).toBe('8.3')
    expect(kept!.lastError).toContain('8.4')

    const ok = app.inject(as(editor)({ method: 'PATCH', url, payload: { spec: { phpVersion: '8.2' }, options: { basicAuth: { user: 'ops' } } } }))
    const params = await answer('web-site', applied('shop'))
    expect((await ok).statusCode).toBe(200)
    expect((params.options as { basicAuth: { hash: string } }).basicAuth.hash).toBe(
      (row!.options as { basicAuth: { hash: string } }).basicAuth.hash,
    )
    const [moved] = await db.select().from(hostSites).where(eq(hostSites.id, row!.id))
    expect(moved!.spec).toMatchObject({ phpVersion: '8.2', preset: 'laravel' })
    expect(moved!.lastError).toBeNull()
  })

  it('deletes a site only once the agent removed it', async () => {
    const [row] = await db.select().from(hostSites).where(and(eq(hostSites.name, 'shop'), eq(hostSites.nodeId, nodeId)))
    const pending = app.inject(as(editor)({ method: 'DELETE', url: `/api/v1/infra/nodes/${nodeId}/web/sites/${row!.id}` }))
    const params = await answer('web-site', { status: 'ok', exitCode: 0, stdout: JSON.stringify({ name: 'shop', status: 'removed' }) })
    expect(params).toMatchObject({ name: 'shop', remove: true })
    expect((await pending).statusCode).toBe(204)
    expect(await db.select().from(hostSites).where(eq(hostSites.id, row!.id))).toHaveLength(0)
  })

  it('installs from the catalog as an editor; removing is admin-only', async () => {
    const remove = await app.inject(
      as(editor)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/web/packages`, payload: { id: 'nginx', remove: true } }),
    )
    expect(remove.statusCode).toBe(403)
    const notInCatalog = await app.inject(
      as(owner)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/web/packages`, payload: { id: 'curl-pipe-bash' } }),
    )
    expect(notInCatalog.statusCode).toBe(400)

    const started = await app.inject(as(editor)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/web/packages`, payload: { id: 'php@8.3' } }))
    expect(started.statusCode, started.body).toBe(202)
    const runUrl = `/api/v1/infra/nodes/${nodeId}/host/runs/${started.json().commandId}`
    expect((await app.inject(as(editor)({ method: 'GET', url: runUrl }))).json()).toMatchObject({ done: false })
    await answer('host-package', {
      status: 'ok',
      exitCode: 0,
      stdout: JSON.stringify({ id: 'php@8.3', status: 'installed', version: '8.3.14-1+ubuntu24.04.1', detail: [] }),
    })
    expect((await app.inject(as(editor)({ method: 'GET', url: runUrl }))).json()).toMatchObject({
      done: true,
      error: null,
      result: { id: 'php@8.3', status: 'installed' },
    })
  })

  it('reads the live status through the agent', async () => {
    const pending = app.inject(as(editor)({ method: 'GET', url: `/api/v1/infra/nodes/${nodeId}/web/status?refresh=1` }))
    await answer('web-status', {
      status: 'ok',
      exitCode: 0,
      stdout: JSON.stringify({ server: 'nginx', installed: true, active: true, managed: [], unmanaged: [{ file: '/etc/nginx/sites-enabled/default', serverNames: ['_'] }] }),
    })
    const res = await pending
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().report.unmanaged[0].file).toContain('default')
  })
})
