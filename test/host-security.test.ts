import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { infraCommands } from '../src/db/schema/infra.js'
import { findingsFrom, hostSupport, type HostInspection } from '../src/modules/infra/host.js'
import type { InfraNodeRow } from '../src/modules/infra/service.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * docs/BARE_HOST.md H1 — host inspection + hardening on the plane. Postgres + Redis
 * required; the agent is simulated over its own token endpoints, the way agent-go talks.
 *
 * Under test:
 *   - support is read from what the agent REPORTS (capabilities, version, distro) + policy,
 *     and every "no" names its reason
 *   - findings: keys-only SSH is blocked without a key and never "recommended"; anything
 *     the agent could not read is `unknown`, never `ok`
 *   - host-harden is refused on the generic command route; only the admin host route issues it
 *   - inspect round-trips through the agent and is cached; a hardening run is read per item
 */

const run = Date.now()
let app: FastifyInstance
let owner: { cookie: string; userId: string; workspaceId: string }
let editor: { cookie: string; userId: string; workspaceId: string }
let nodeId: string
let agentToken: string

const as =
  (who: { cookie: string; workspaceId: string }) =>
  (opts: InjectOptions): InjectOptions => ({
    ...opts,
    headers: { cookie: who.cookie, 'x-workspace-id': who.workspaceId, ...(opts.headers ?? {}) },
  })
const asAgent = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { authorization: `Bearer ${agentToken}`, ...(opts.headers ?? {}) },
})

async function register(who: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `h1-${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode, res.body).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = (await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })).json()
  return { cookie, userId: me.user.id as string, workspaceId: me.workspaces[0].id as string }
}

async function heartbeat(capabilities: string[], distro = { distro: 'ubuntu', distroVersion: '24.04' }) {
  const res = await app.inject(
    asAgent({
      method: 'POST',
      url: '/api/v1/infra/agent/ingest',
      payload: {
        status: 'online',
        agentVersion: '2.11.0-go',
        metrics: { cpu: 1 },
        host: { cpuCores: 2, memTotalMb: 2048, ...distro, distroFamily: 'debian', packageManager: 'apt', capabilities },
      },
    }),
  )
  expect(res.statusCode, res.body).toBe(200)
}

/** Drain the agent queue and answer the first command of `action` with `result`. */
async function answer(action: string, result: Record<string, unknown>): Promise<string> {
  for (let i = 0; i < 40; i++) {
    const poll = await app.inject(asAgent({ method: 'GET', url: '/api/v1/infra/agent/commands' }))
    const cmds = (poll.json().commands ?? poll.json().items ?? []) as Array<{ id: string; action: string }>
    const cmd = cmds.find((c) => c.action === action)
    if (cmd) {
      const res = await app.inject(
        asAgent({ method: 'POST', url: `/api/v1/infra/agent/commands/${cmd.id}/result`, payload: result }),
      )
      expect(res.statusCode, res.body).toBeLessThan(300)
      return cmd.id
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`no ${action} command reached the agent`)
}

const inspection = (over: Partial<HostInspection> = {}): HostInspection => ({
  distro: 'ubuntu',
  distroVersion: '24.04',
  packageManager: 'apt',
  supported: true,
  root: true,
  listening: [22, 443],
  webServer: true,
  docker: false,
  ufw: { installed: true, active: false, rules: [] },
  fail2ban: { installed: false, active: false, jails: [] },
  unattended: { installed: true, enabled: false },
  sshd: {
    installed: true,
    ports: [22],
    passwordAuthentication: 'yes',
    kbdInteractiveAuthentication: 'no',
    permitRootLogin: 'yes',
    pubkeyAuthentication: 'yes',
    includesDropIns: true,
  },
  loginUsers: ['root', 'deploy'],
  keyUsers: [],
  managed: [],
  allowHarden: true,
  ...over,
})

beforeAll(async () => {
  app = await buildApp()
  owner = await register('owner')
  editor = await register('editor')
  const invite = await app.inject(
    as(owner)({
      method: 'POST',
      url: `/api/v1/workspaces/${owner.workspaceId}/members`,
      payload: { email: `h1-${run}-editor@example.com`, role: 'editor' },
    }),
  )
  expect(invite.statusCode, invite.body).toBe(201)
  editor.workspaceId = owner.workspaceId

  const node = await app.inject(as(owner)({ method: 'POST', url: '/api/v1/infra/nodes', payload: { name: `h1-${run}` } }))
  expect(node.statusCode, node.body).toBe(201)
  nodeId = node.json().id
  const reg = await app.inject({
    method: 'POST',
    url: '/api/v1/infra/agent/register',
    payload: { joinToken: node.json().joinToken, agentVersion: '2.11.0-go' },
  })
  expect(reg.statusCode, reg.body).toBeLessThan(300)
  agentToken = reg.json().agentToken ?? reg.json().token
  expect(agentToken).toBeTruthy()
}, 60_000)

afterAll(async () => {
  await app?.close()
  await closeQueues()
  await closeDb()
})

describe('findings (pure)', () => {
  it('blocks keys-only SSH while nobody has a key, names who to add one for, and never recommends it', () => {
    const f = findingsFrom(inspection()).find((x) => x.item === 'ssh-keys-only')!
    expect(f.state).toBe('blocked')
    expect(f.detail).toContain('deploy')
    expect(f.recommended).toBe(false)
    const withKey = findingsFrom(inspection({ keyUsers: ['deploy'] })).find((x) => x.item === 'ssh-keys-only')!
    expect(withKey.state).toBe('attention')
  })

  it('reads what the agent could not read as unknown, never ok', () => {
    const f = findingsFrom(
      inspection({ sshd: { installed: true, ports: [], includesDropIns: true, error: 'sshd -T: permission denied' } }),
    )
    expect(f.find((x) => x.item === 'ssh-no-root-password')!.state).toBe('unknown')
    expect(f.find((x) => x.item === 'ssh-keys-only')!.state).toBe('unknown')
    // no readable SSH port → a firewall would be a guess, so it is blocked rather than offered
    expect(f.find((x) => x.item === 'ufw')!.state).toBe('blocked')
  })

  it('marks SSH items not applicable when there is no SSH server', () => {
    const f = findingsFrom(inspection({ sshd: { installed: false, ports: [], includesDropIns: false } }))
    for (const item of ['fail2ban', 'ssh-no-root-password', 'ssh-keys-only'] as const) {
      expect(f.find((x) => x.item === item)!.state).toBe('not_applicable')
    }
  })

  it('says what UFW will allow before it denies', () => {
    const ufw = findingsFrom(inspection()).find((x) => x.item === 'ufw')!
    expect(ufw.effect).toContain('22/tcp')
    expect(ufw.effect).toContain('443/tcp')
  })
})

describe('support (pure)', () => {
  const node = (host: Record<string, unknown>, agentVersion = '2.11.0-go') =>
    ({
      agentTokenHash: 'x',
      agentVersion,
      status: 'online',
      lastSeenAt: new Date().toISOString(),
      host,
    }) as unknown as InfraNodeRow
  const linux = { distro: 'ubuntu', distroVersion: '24.04', packageManager: 'apt' }

  it('names an agent too old to inspect', () => {
    const s = hostSupport(node({ ...linux }, '2.10.0-go'), true)
    expect(s.inspect).toBe(false)
    expect(s.inspectReason).toContain('2.11.0')
  })
  it('lets a capable agent be inspected but not hardened without --allow-harden', () => {
    const s = hostSupport(node({ ...linux, capabilities: ['host.inspect'] }), true)
    expect(s.inspect).toBe(true)
    expect(s.hardenBlock?.code).toBe('harden_not_enabled')
  })
  it('refuses an unsupported distribution by name', () => {
    const s = hostSupport(node({ distro: 'rocky', distroVersion: '9.3', packageManager: 'dnf', capabilities: ['host.inspect', 'host.harden'] }), true)
    expect(s.hardenBlock?.code).toBe('unsupported_os')
    expect(s.hardenBlock?.message).toContain('rocky')
  })
  it('needs the node policy too', () => {
    const caps = { ...linux, capabilities: ['host.inspect', 'host.harden'] }
    expect(hostSupport(node(caps), false).hardenBlock?.code).toBe('policy')
    expect(hostSupport(node(caps), true).harden).toBe(true)
  })
})

describe('host routes', () => {
  it('refuses host-harden on the generic command route', async () => {
    await heartbeat(['host.inspect', 'host.harden'])
    const res = await app.inject(
      as(owner)({
        method: 'POST',
        url: `/api/v1/infra/nodes/${nodeId}/commands`,
        headers: { 'idempotency-key': `h1-generic-${run}` },
        payload: { action: 'host-harden', params: { items: ['ufw'] } },
      }),
    )
    expect(res.statusCode, res.body).toBe(400)
    expect(res.json().error.code).toBe('host_harden_via_security')
  })

  it('names why hardening is unavailable until the agent opts in', async () => {
    await heartbeat(['host.inspect'])
    const support = await app.inject(as(owner)({ method: 'GET', url: `/api/v1/infra/nodes/${nodeId}/host/support` }))
    expect(support.json()).toMatchObject({ inspect: true, harden: false, hardenBlock: { code: 'harden_not_enabled' } })
    const res = await app.inject(
      as(owner)({
        method: 'POST',
        url: `/api/v1/infra/nodes/${nodeId}/host/harden`,
        headers: { 'idempotency-key': `h1-optin-${run}` },
        payload: { items: ['ufw'] },
      }),
    )
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('harden_not_enabled')
  })

  it('inspects through the agent and caches the answer', async () => {
    await heartbeat(['host.inspect'])
    const pending = app.inject(as(editor)({ method: 'GET', url: `/api/v1/infra/nodes/${nodeId}/host/inspect?refresh=1` }))
    await answer('host-inspect', { status: 'ok', exitCode: 0, stdout: JSON.stringify(inspection({ keyUsers: ['deploy'] })) })
    const res = await pending
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json()
    expect(body.report.sshd.ports).toEqual([22])
    expect(body.findings.find((f: { item: string }) => f.item === 'ufw').state).toBe('attention')

    const before = await db.select({ id: infraCommands.id }).from(infraCommands).where(eq(infraCommands.nodeId, nodeId))
    const cached = await app.inject(as(editor)({ method: 'GET', url: `/api/v1/infra/nodes/${nodeId}/host/inspect` }))
    expect(cached.json().observedAt).toBe(body.observedAt)
    const after = await db.select({ id: infraCommands.id }).from(infraCommands).where(eq(infraCommands.nodeId, nodeId))
    expect(after.length).toBe(before.length)
  })

  it('is admin-only, needs the policy, and reports each item', async () => {
    await heartbeat(['host.inspect', 'host.harden'])
    const harden = (who: typeof owner, key: string) =>
      app.inject(
        as(who)({
          method: 'POST',
          url: `/api/v1/infra/nodes/${nodeId}/host/harden`,
          headers: { 'idempotency-key': key },
          payload: { items: ['ufw', 'fail2ban'], extraPorts: [8443] },
        }),
      )
    expect((await harden(editor, `h1-editor-${run}`)).statusCode).toBe(403)

    const blocked = await harden(owner, `h1-policy-${run}`)
    expect(blocked.statusCode).toBe(409)
    expect(blocked.json().error.code).toBe('policy')

    const policy = await app.inject(
      as(owner)({ method: 'PUT', url: `/api/v1/infra/nodes/${nodeId}/policy`, payload: { allowedActions: ['host-harden'] } }),
    )
    expect(policy.statusCode, policy.body).toBe(200)

    const started = await harden(owner, `h1-ok-${run}`)
    expect(started.statusCode, started.body).toBe(202)
    const { commandId } = started.json()
    const [row] = await db.select().from(infraCommands).where(eq(infraCommands.id, commandId))
    expect(row?.params).toEqual({ items: ['ufw', 'fail2ban'], extraPorts: [8443] })

    const runUrl = `/api/v1/infra/nodes/${nodeId}/host/harden/${commandId}`
    expect((await app.inject(as(editor)({ method: 'GET', url: runUrl }))).json()).toMatchObject({ done: false, report: null })

    await answer('host-harden', {
      status: 'failed',
      exitCode: 1,
      stdout: JSON.stringify({
        items: [
          { item: 'fail2ban', status: 'applied', detail: 'jail on' },
          { item: 'ufw', status: 'failed', detail: 'ufw --force enable: iptables' },
        ],
        notes: ['The Ibrahim agent connects out to the platform.'],
      }),
    })
    const done = (await app.inject(as(editor)({ method: 'GET', url: runUrl }))).json()
    expect(done.done).toBe(true)
    expect(done.error).toBeNull()
    expect(done.report.items.map((i: { status: string }) => i.status)).toEqual(['applied', 'failed'])
  })

  it('surfaces an agent refusal as the error, not as an empty report', async () => {
    const started = await app.inject(
      as(owner)({
        method: 'POST',
        url: `/api/v1/infra/nodes/${nodeId}/host/harden`,
        headers: { 'idempotency-key': `h1-reject-${run}` },
        payload: { items: ['unattended'] },
      }),
    )
    expect(started.statusCode, started.body).toBe(202)
    await answer('host-harden', { status: 'rejected', stderr: 'host-harden needs the agent to run as root' })
    const done = (
      await app.inject(as(owner)({ method: 'GET', url: `/api/v1/infra/nodes/${nodeId}/host/harden/${started.json().commandId}` }))
    ).json()
    expect(done.report).toBeNull()
    expect(done.error).toContain('root')
  })
})
