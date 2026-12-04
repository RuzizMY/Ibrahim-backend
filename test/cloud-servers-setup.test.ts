import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { infraNodes } from '../src/db/schema/infra.js'
import { createDroplet } from '../src/modules/cloud-servers/do-api.js'
import { driverFor } from '../src/modules/cloud-servers/driver.js'
import {
  advanceSetup,
  agentFlags,
  serverSetupSchema,
  setupActions,
  setupSteps,
  sshCidrOf,
  userDataFor,
  type SetupState,
} from '../src/modules/cloud-servers/setup.js'
import { serverName } from '../src/modules/cloud-servers/service.js'
import type { OnboardingState } from '../src/modules/infra/onboarding.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * docs/BARE_HOST.md C1 — what a created server is set up as. The setup is pure (schema,
 * user-data, flags, firewall rule, capability verdict); the steps run against a real
 * Postgres + Redis with the agent simulated over its own endpoints.
 */

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq3yqRZ6fBvZ0dX9oV0wWv5mWqWqWqWqWqWqWqWqWqW me@laptop'

describe('setup (pure)', () => {
  it('defaults to no SSH, hardening on, no stack', () => {
    const s = serverSetupSchema.parse({})
    expect(s).toEqual({ preset: 'none', harden: true, ssh: { mode: 'off' } })
    expect(sshCidrOf(s)).toBeNull()
  })

  it('SSH stays narrow: a /32 is fine, the world and wide blocks are refused', () => {
    expect(serverSetupSchema.safeParse({ ssh: { mode: 'restricted', cidr: '203.0.113.7/32' } }).success).toBe(true)
    expect(serverSetupSchema.safeParse({ ssh: { mode: 'restricted', cidr: '2001:db8::/64' } }).success).toBe(true)
    for (const cidr of ['0.0.0.0/0', '10.0.0.0/8', '203.0.113.7', '::/0', 'nope/32']) {
      expect(serverSetupSchema.safeParse({ ssh: { mode: 'restricted', cidr } }).success, cidr).toBe(false)
    }
    expect(serverSetupSchema.safeParse({ ssh: { mode: 'restricted' } }).success).toBe(false)
  })

  it('a public key must be one OpenSSH key — nothing a shell would read twice', () => {
    expect(serverSetupSchema.safeParse({ ssh: { mode: 'off', publicKey: KEY } }).success).toBe(true)
    expect(serverSetupSchema.safeParse({ ssh: { mode: 'off', publicKey: `${KEY}'; rm -rf /` } }).success).toBe(false)
    expect(serverSetupSchema.safeParse({ ssh: { mode: 'off', publicKey: 'ssh-rsa AAAA\nssh-rsa BBBB' } }).success).toBe(false)
  })

  it('user data locks root, writes the key only when given, and installs with the preset flags', () => {
    const bare = userDataFor('https://p/api/v1', 'ibrjoin_x', serverSetupSchema.parse({ harden: false }))
    expect(bare).toContain('passwd -l root')
    expect(bare).not.toContain('authorized_keys')
    expect(bare).toContain('--join-token ibrjoin_x --allow-backup')
    expect(bare).not.toContain('--allow-web')

    const full = userDataFor('https://p/api/v1', 'ibrjoin_x', serverSetupSchema.parse({ preset: 'nginx-php', ssh: { mode: 'restricted', cidr: '203.0.113.7/32', publicKey: KEY } }))
    expect(full).toContain(`printf '%s\\n' '${KEY}' >> /root/.ssh/authorized_keys`)
    expect(full).toMatch(/--allow-web --allow-harden --allow-backup\n$/)
    expect(agentFlags(serverSetupSchema.parse({ preset: 'caddy', harden: false }))).toEqual(['--allow-web', '--allow-backup'])
  })

  it('steps run hardening, then the preset’s packages, in order', () => {
    expect(setupSteps(serverSetupSchema.parse({ preset: 'nginx-php' })).map((s) => s.id)).toEqual([
      'harden',
      'package:nginx',
      'package:php@8.3',
      'package:composer',
    ])
    expect(setupSteps(serverSetupSchema.parse({ harden: false }))).toEqual([])
  })

  it('a server name is hostname-safe', () => {
    expect(serverName('Shop API / prod')).toBe('shop-api-prod')
    expect(serverName('---')).toBe('server')
  })
})

describe('capability (pure)', () => {
  const ok = (id: string) => ({ id, label: id, ok: true, detail: 'fine' })
  it('AWS: both dry runs pass → ok; a refused one names the permission', () => {
    const aws = driverFor('aws')
    expect(aws.capability(['assume', 'quota', 'describe', 'image', 'sg', 'run'].map(ok), false).state).toBe('ok')
    const denied = aws.capability([ok('assume'), { id: 'run', label: 'Create a server (dry run)', ok: false, detail: 'UnauthorizedOperation' }], false)
    expect(denied).toMatchObject({ state: 'denied', missing: expect.stringContaining('ec2:RunInstances') })
  })
  it('DigitalOcean: reads alone are unknown until a create proved the writes', () => {
    const d = driverFor('digitalocean')
    expect(d.capability([ok('account'), ok('describe')], false).state).toBe('unknown')
    expect(d.capability([ok('account'), ok('describe')], true).state).toBe('ok')
    expect(d.capability([{ id: 'account', label: 'Read the account', ok: false, detail: '401' }], true)).toMatchObject({ state: 'denied' })
  })
})

describe('firewall SSH rule (stubbed DigitalOcean)', () => {
  afterEach(() => vi.unstubAllGlobals())
  it('opens 22 only to the one block asked for', async () => {
    let fw: { inbound_rules: Array<{ ports: string; sources: { addresses: string[] } }> } | null = null
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname
      if (path === '/v2/firewalls') {
        fw = JSON.parse(String(init.body))
        return new Response(JSON.stringify({ firewall: { id: 'fw' } }), { status: 202 })
      }
      if (path === '/v2/droplets') return new Response(JSON.stringify({ droplet: { id: 1 } }), { status: 202 })
      return new Response('{}', { status: 201 })
    })
    await createDroplet({ token: 't', region: 'fra1' }, { name: 'x', serverTag: 'st', sshCidr: '203.0.113.7/32', plan: { region: 'fra1', size: 's', image: 'u' }, tags: ['st'], userData: '' })
    const ssh = fw!.inbound_rules.find((r) => r.ports === '22')
    expect(ssh?.sources.addresses).toEqual(['203.0.113.7/32'])
  })
})

// ---- steps against the real plane --------------------------------------------------------

const run = Date.now()
let app: FastifyInstance
let owner: { cookie: string; userId: string; workspaceId: string }
let nodeId: string
let agentToken: string
let joinToken: string
let n = 0
const as = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, 'idempotency-key': `cs-${run}-${n++}`, ...(opts.headers ?? {}) },
})
const asAgent = (opts: InjectOptions): InjectOptions => ({ ...opts, headers: { authorization: `Bearer ${agentToken}` } })

type Cmd = { id: string; action: string; params: Record<string, unknown> }
async function nextCommand(action: string): Promise<Cmd> {
  for (let i = 0; i < 60; i++) {
    const poll = await app.inject(asAgent({ method: 'GET', url: '/api/v1/infra/agent/commands' }))
    const cmd = ((poll.json().commands ?? poll.json().items ?? []) as Cmd[]).find((c) => c.action === action)
    if (cmd) return cmd
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`no ${action} command reached the agent`)
}
const answer = (id: string, payload: Record<string, unknown>) =>
  app.inject({ ...asAgent({}), method: 'POST', url: `/api/v1/infra/agent/commands/${id}/result`, payload })

const loadNode = async () => (await db.select().from(infraNodes).where(eq(infraNodes.id, nodeId)).limit(1))[0]!
const setupOf = async () => ((await loadNode()).onboarding as OnboardingState).setup as SetupState

beforeAll(async () => {
  app = await buildApp()
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `cs-${run}@example.com`, password: 'correct-horse-battery', name: 'owner' },
  })
  const cookie = res.headers['set-cookie'] as string
  const me = (await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })).json()
  owner = { cookie, userId: me.user.id, workspaceId: me.workspaces[0].id }

  const node = await app.inject(as({ method: 'POST', url: '/api/v1/infra/nodes', payload: { name: `cs-${run}` } }))
  nodeId = node.json().id
  joinToken = node.json().joinToken
  // what executeCreate writes for an approved server with the nginx + Node preset
  const setup = serverSetupSchema.parse({ preset: 'nginx-node' })
  const onboarding: OnboardingState = {
    startedBy: owner.userId,
    startedAt: new Date().toISOString(),
    makeDefaultTarget: false,
    setup: { preset: setup.preset, harden: setup.harden, approvedBy: owner.userId, steps: setupSteps(setup) },
  }
  await db.update(infraNodes).set({ onboarding }).where(eq(infraNodes.id, nodeId))
}, 60_000)

afterAll(async () => {
  await app?.close()
  await closeQueues()
  await closeDb()
})

describe('setup steps (C1)', () => {
  it('waits for the agent: nothing is sent before it enrolls and reports', async () => {
    await advanceSetup(app.redis, await loadNode())
    expect((await setupOf()).steps.every((s) => s.status === 'waiting')).toBe(true)
  })

  it('enrollment grants the actions the preset needs', async () => {
    const ok = await app.inject({ method: 'POST', url: '/api/v1/infra/agent/register', payload: { joinToken, agentVersion: '2.14.0-go' } })
    expect(ok.statusCode, ok.body).toBeLessThan(300)
    agentToken = ok.json().agentToken ?? ok.json().token
    const hb = await app.inject({
      ...asAgent({}),
      method: 'POST',
      url: '/api/v1/infra/agent/ingest',
      payload: {
        status: 'online',
        agentVersion: '2.14.0-go',
        metrics: { cpu: 1 },
        host: {
          cpuCores: 2,
          memTotalMb: 2048,
          distro: 'ubuntu',
          distroVersion: '24.04',
          packageManager: 'apt',
          capabilities: ['host.inspect', 'host.harden', 'web.status', 'web.nginx', 'host.process', 'host.backup'],
        },
      },
    })
    expect(hb.statusCode, hb.body).toBe(200)
    const policy = await app.inject(as({ method: 'GET', url: `/api/v1/infra/nodes/${nodeId}/policy` }))
    expect(policy.json().allowedActions).toEqual(expect.arrayContaining(setupActions(await setupOf())))
  })

  it('hardening, then each package — one at a time, each settled from the agent’s answer', async () => {
    await advanceSetup(app.redis, await loadNode())
    expect((await setupOf()).steps[0]).toMatchObject({ id: 'harden', status: 'running' })
    const harden = await nextCommand('host-harden')
    expect(harden.params.items).toEqual(['unattended', 'fail2ban', 'ssh-no-root-password', 'ufw'])
    await advanceSetup(app.redis, await loadNode())
    expect((await setupOf()).steps[0]!.status).toBe('running') // no answer yet: still out

    const report = { items: ['unattended', 'fail2ban', 'ssh-no-root-password', 'ufw'].map((item) => ({ item, status: 'applied', detail: '' })) }
    expect((await answer(harden.id, { status: 'ok', stdout: JSON.stringify(report), durationMs: 900 })).statusCode).toBeLessThan(300)
    await advanceSetup(app.redis, await loadNode())
    expect((await setupOf()).steps[0]).toMatchObject({ status: 'done', detail: '4 of 4 in place' })

    await advanceSetup(app.redis, await loadNode())
    const nginx = await nextCommand('host-package')
    expect(nginx.params).toEqual({ id: 'nginx' })
    await answer(nginx.id, { status: 'failed', stderr: 'E: Unable to locate package nginx', durationMs: 50 })
    await advanceSetup(app.redis, await loadNode())
    const s = await setupOf()
    expect(s.steps.map((x) => x.status)).toEqual(['done', 'failed', 'not_run'])
    expect(s.steps[1]!.detail).toMatch(/Unable to locate/)
    expect(s.finishedAt).toBeTruthy()
  })
})
