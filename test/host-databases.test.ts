import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { eq } from 'drizzle-orm'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { hostDatabases, infraCommands } from '../src/db/schema/infra.js'
import { connectionUrls, generatePassword } from '../src/modules/infra/host-databases.js'
import { vault } from '../src/lib/vault.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * One-click databases, plane side. Postgres + Redis (migration 0116); the agent is
 * simulated over its own endpoints.
 *
 *   - a node is refused by name until the agent, the host owner's flag, Docker and the
 *     node policy all allow it; an admin opens the policy gate in one call
 *   - create sends a TYPED command with no password in it; the agent fetches the password,
 *     and only the owning node, only while the create is pending
 *   - a failed create says why and can be retried; a slow one is settled on a later read
 *   - public access is an admin's choice; delete needs the name typed back
 *   - neither action can be issued through the generic command route
 */

const run = Date.now()
let app: FastifyInstance
let owner: { cookie: string; userId: string; workspaceId: string }
let editor: { cookie: string; userId: string; workspaceId: string }
let nodeId: string
let agentToken: string
let otherAgentToken: string
let n = 0

const as =
  (who: { cookie: string; workspaceId: string }) =>
  (opts: InjectOptions): InjectOptions => ({
    ...opts,
    headers: { cookie: who.cookie, 'x-workspace-id': who.workspaceId, 'idempotency-key': `db-${run}-${n++}`, ...(opts.headers ?? {}) },
  })
const asAgent = (opts: InjectOptions, token = agentToken): InjectOptions => ({ ...opts, headers: { authorization: `Bearer ${token}` } })

async function register(who: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `db-${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode, res.body).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = (await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })).json()
  return { cookie, userId: me.user.id as string, workspaceId: me.workspaces[0].id as string }
}

type Cmd = { id: string; action: string; params: Record<string, unknown> }

/** Wait for a command of this action, let the fake agent act on it, then answer it. */
async function answer(action: string, result: Record<string, unknown>, before?: (cmd: Cmd) => Promise<void>): Promise<Cmd> {
  for (let i = 0; i < 100; i++) {
    const poll = await app.inject(asAgent({ method: 'GET', url: '/api/v1/infra/agent/commands' }))
    const cmds = (poll.json().commands ?? poll.json().items ?? []) as Cmd[]
    const cmd = cmds.find((c) => c.action === action)
    if (cmd) {
      await before?.(cmd)
      await app.inject({ ...asAgent({}), method: 'POST', url: `/api/v1/infra/agent/commands/${cmd.id}/result`, payload: result })
      return cmd
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`no ${action} command reached the agent`)
}

async function enroll(name: string, host: Record<string, unknown>, agentVersion = '2.15.0-go') {
  const node = await app.inject(as(owner)({ method: 'POST', url: '/api/v1/infra/nodes', payload: { name } }))
  const id = node.json().id as string
  const reg = await app.inject({ method: 'POST', url: '/api/v1/infra/agent/register', payload: { joinToken: node.json().joinToken, agentVersion } })
  const token = (reg.json().agentToken ?? reg.json().token) as string
  const hb = await app.inject({
    ...asAgent({}, token),
    method: 'POST',
    url: '/api/v1/infra/agent/ingest',
    payload: { status: 'online', agentVersion, metrics: { cpu: 1 }, host },
  })
  expect(hb.statusCode, hb.body).toBe(200)
  return { id, token }
}

const HOST = { cpuCores: 2, memTotalMb: 4096, docker: { ok: true, version: '27.3.1' }, capabilities: ['host.database'] }
const ok = (extra: Record<string, unknown> = {}) => ({
  status: 'ok',
  exitCode: 0,
  stdout: JSON.stringify({ name: 'x', container: 'ibr-db-x', state: 'running', health: 'healthy', detail: [], ...extra }),
})

beforeAll(async () => {
  app = await buildApp()
  owner = await register('owner')
  editor = await register('editor')
  await app.inject(
    as(owner)({ method: 'POST', url: `/api/v1/workspaces/${owner.workspaceId}/members`, payload: { email: `db-${run}-editor@example.com`, role: 'editor' } }),
  )
  editor.workspaceId = owner.workspaceId
  const main = await enroll(`db-${run}`, HOST)
  nodeId = main.id
  agentToken = main.token
  otherAgentToken = (await enroll(`db-other-${run}`, HOST)).token
}, 60_000)

afterAll(async () => {
  await app?.close()
  await closeQueues()
  await closeDb()
})

describe('pure pieces', () => {
  it('passwords are letters and digits only', () => {
    const p = generatePassword()
    expect(p).toMatch(/^[A-Za-z0-9]{32}$/)
    expect(generatePassword()).not.toBe(p)
  })
  it('connection strings per engine', () => {
    const base = { name: 'orders', port: 15432, secondaryPort: null, username: 'postgres', database: 'orders' }
    expect(connectionUrls({ ...base, engine: 'postgres' }, 'pw', '127.0.0.1', false)[0]!.url).toBe('postgresql://postgres:pw@127.0.0.1:15432/orders')
    // a container on the ibrahim network uses the name and the engine's own port
    expect(connectionUrls({ ...base, engine: 'postgres' }, 'pw', 'orders', true)[0]!.url).toBe('postgresql://postgres:pw@orders:5432/orders')
    expect(connectionUrls({ ...base, engine: 'elasticsearch', username: 'elastic', port: 9200 }, 'pw', '127.0.0.1', false)[0]!.url).toBe('http://elastic:pw@127.0.0.1:9200')
    const ch = connectionUrls({ ...base, engine: 'clickhouse', username: 'app', port: 8123, secondaryPort: 9000 }, 'pw', '127.0.0.1', false)
    expect(ch.map((c) => c.url)).toEqual(['http://app:pw@127.0.0.1:8123/?database=orders', 'clickhouse://app:pw@127.0.0.1:9000/orders'])
  })
})

describe('support', () => {
  it('names what is missing, in order, and the catalog includes Elasticsearch and ClickHouse', async () => {
    const res = await app.inject(as(owner)({ method: 'GET', url: `/api/v1/infra/nodes/${nodeId}/databases` }))
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json()
    expect(body.support.supported).toBe(false)
    expect(body.support.block.code).toBe('policy')
    expect(body.support.block.missingActions).toEqual(['host-database', 'host-database-control'])
    expect(body.engines.map((e: { id: string }) => e.id)).toEqual(['postgres', 'mysql', 'mariadb', 'mongodb', 'redis', 'elasticsearch', 'clickhouse'])

    const old = await enroll(`db-old-${run}`, HOST, '2.14.0-go')
    expect((await app.inject(as(owner)({ method: 'GET', url: `/api/v1/infra/nodes/${old.id}/databases` }))).json().support.block.code).toBe('agent_too_old')
    const noFlag = await enroll(`db-noflag-${run}`, { ...HOST, capabilities: [] })
    expect((await app.inject(as(owner)({ method: 'GET', url: `/api/v1/infra/nodes/${noFlag.id}/databases` }))).json().support.block.code).toBe('not_enabled')
    const noDocker = await enroll(`db-nodocker-${run}`, { ...HOST, docker: { ok: false, version: null } })
    expect((await app.inject(as(owner)({ method: 'GET', url: `/api/v1/infra/nodes/${noDocker.id}/databases` }))).json().support.block.code).toBe('docker_missing')
  })

  it('a create is refused until the policy allows it; an admin opens it in one call', async () => {
    const refused = await app.inject(as(owner)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/databases`, payload: { name: 'early', engine: 'postgres' } }))
    expect(refused.statusCode, refused.body).toBe(409)
    expect((await app.inject(as(editor)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/databases/enable` }))).statusCode).toBe(403)
    const enabled = await app.inject(as(owner)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/databases/enable` }))
    expect(enabled.statusCode, enabled.body).toBe(200)
    expect(enabled.json().support.supported).toBe(true)
  })

  it('the generic command route cannot issue either action', async () => {
    const res = await app.inject(
      as(owner)({
        method: 'POST',
        url: `/api/v1/infra/nodes/${nodeId}/commands`,
        payload: { action: 'host-database-control', params: { id: '3f0e7a52-1c7b-4c58-9d0a-5b1d0c8f2a11', name: 'orders', op: 'remove' } },
      }),
    )
    expect(res.statusCode, res.body).toBe(400)
    expect(res.json().error.code).toBe('database_via_databases')
  })
})

describe('create', () => {
  let dbId: string

  it('sends a typed command with no password; only the owning node can fetch it, only while creating', async () => {
    let seen: Cmd | undefined
    let fetched: { username: string; password: string; database: string } | undefined
    let foreign = 0
    const agent = answer('host-database', ok(), async (cmd) => {
      seen = cmd
      const id = cmd.params.id as string
      foreign = (await app.inject({ ...asAgent({}, otherAgentToken), method: 'POST', url: `/api/v1/infra/agent/databases/${id}/credentials`, payload: {} })).statusCode
      const mine = await app.inject({ ...asAgent({}), method: 'POST', url: `/api/v1/infra/agent/databases/${id}/credentials`, payload: {} })
      expect(mine.statusCode, mine.body).toBe(200)
      fetched = mine.json()
    })
    const res = await app.inject(as(editor)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/databases`, payload: { name: 'orders', engine: 'postgres' } }))
    await agent
    expect(res.statusCode, res.body).toBe(201)
    const body = res.json()
    dbId = body.id
    expect(body).toMatchObject({ name: 'orders', engine: 'postgres', version: '17', port: 5432, access: 'local', state: 'running', container: 'ibr-db-orders' })

    expect(seen!.params).toEqual({ id: dbId, name: 'orders', engine: 'postgres', version: '17', port: 5432, access: 'local' })
    expect(foreign).toBe(404)
    expect(fetched).toMatchObject({ username: 'postgres', database: 'orders' })
    expect(fetched!.password).toMatch(/^[A-Za-z0-9]{32}$/)
    // nothing the plane stored about the command carries the password
    const [stored] = await db.select().from(infraCommands).where(eq(infraCommands.id, seen!.id))
    expect(JSON.stringify(stored)).not.toContain(fetched!.password)

    // the create has ended: the agent endpoint no longer answers
    const late = await app.inject({ ...asAgent({}), method: 'POST', url: `/api/v1/infra/agent/databases/${dbId}/credentials`, payload: {} })
    expect(late.statusCode).toBe(404)

    const creds = await app.inject(as(editor)({ method: 'GET', url: `/api/v1/infra/nodes/${nodeId}/databases/${dbId}/credentials` }))
    expect(creds.statusCode, creds.body).toBe(200)
    expect(creds.json().password).toBe(fetched!.password)
    expect(creds.json().connections.map((c: { from: string }) => c.from)).toEqual(['host', 'container'])
    expect(creds.json().connections[0].urls[0].url).toBe(`postgresql://postgres:${fetched!.password}@127.0.0.1:5432/orders`)
  })

  it('a second database of the same engine gets the next free port; a taken name or port is refused', async () => {
    const agent = answer('host-database', ok())
    const res = await app.inject(as(editor)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/databases`, payload: { name: 'billing', engine: 'postgres', version: '16' } }))
    await agent
    expect(res.statusCode, res.body).toBe(201)
    expect(res.json()).toMatchObject({ port: 5433, version: '16' })

    const dupe = await app.inject(as(editor)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/databases`, payload: { name: 'orders', engine: 'mysql' } }))
    expect(dupe.json().error.code).toBe('database_exists')
    const port = await app.inject(as(editor)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/databases`, payload: { name: 'third', engine: 'mysql', port: 5432 } }))
    expect(port.json().error.code).toBe('port_in_use')
    const version = await app.inject(as(editor)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/databases`, payload: { name: 'third', engine: 'postgres', version: '9.6' } }))
    expect(version.json().error.code).toBe('invalid_version')
  })

  it('ClickHouse gets both ports; Elasticsearch a default memory cap and a floor', async () => {
    let seen: Cmd | undefined
    let agent = answer('host-database', ok(), async (c) => void (seen = c))
    const ch = await app.inject(as(editor)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/databases`, payload: { name: 'events', engine: 'clickhouse' } }))
    await agent
    expect(ch.statusCode, ch.body).toBe(201)
    expect(ch.json()).toMatchObject({ port: 8123, secondaryPort: 9000, version: '25.8' })
    expect(seen!.params).toMatchObject({ engine: 'clickhouse', port: 8123, secondaryPort: 9000 })

    const small = await app.inject(as(editor)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/databases`, payload: { name: 'search', engine: 'elasticsearch', memoryMb: 512 } }))
    expect(small.json().error.code).toBe('memory_too_low')
    const huge = await app.inject(as(editor)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/databases`, payload: { name: 'search', engine: 'elasticsearch', memoryMb: 8192 } }))
    expect(huge.json().error.code).toBe('memory_over_host')

    agent = answer('host-database', ok(), async (c) => void (seen = c))
    const es = await app.inject(as(editor)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/databases`, payload: { name: 'search', engine: 'elasticsearch' } }))
    await agent
    expect(es.statusCode, es.body).toBe(201)
    expect(es.json()).toMatchObject({ port: 9200, memoryMb: 2048, username: 'elastic', database: null })
    expect(seen!.params).toMatchObject({ engine: 'elasticsearch', version: '9', memoryMb: 2048 })
  })

  it('public access is an admin’s choice', async () => {
    const refused = await app.inject(as(editor)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/databases`, payload: { name: 'open', engine: 'redis', access: 'public' } }))
    expect(refused.statusCode, refused.body).toBe(403)
    const agent = answer('host-database', ok())
    const res = await app.inject(as(owner)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/databases`, payload: { name: 'open', engine: 'redis', access: 'public' } }))
    await agent
    expect(res.statusCode, res.body).toBe(201)
    const creds = await app.inject(as(owner)({ method: 'GET', url: `/api/v1/infra/nodes/${nodeId}/databases/${res.json().id}/credentials` }))
    expect(creds.json().connections.map((c: { from: string }) => c.from)).toEqual(['host', 'container', 'outside'])
  })

  it('a failed create says why, keeps the row, and can be retried', async () => {
    let agent = answer('host-database', { status: 'rejected', stderr: 'port 6380 is already in use on this host; pick another port' })
    const res = await app.inject(as(editor)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/databases`, payload: { name: 'cache', engine: 'redis', port: 6380 } }))
    await agent
    expect(res.statusCode, res.body).toBe(201)
    expect(res.json()).toMatchObject({ state: 'failed', lastError: 'port 6380 is already in use on this host; pick another port' })
    const id = res.json().id as string
    const stop = await app.inject(as(editor)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/databases/${id}/control`, payload: { op: 'stop' } }))
    expect(stop.json().error.code).toBe('create_failed')

    agent = answer('host-database', ok())
    const retry = await app.inject(as(editor)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/databases/${id}/retry` }))
    await agent
    expect(retry.statusCode, retry.body).toBe(200)
    expect(retry.json()).toMatchObject({ state: 'running', lastError: null })
  })

  it('a create still running when the request ends is settled by a later read', async () => {
    const id = '0198c3a0-0000-7000-8000-0000000000aa'
    const [first] = await db.select().from(hostDatabases).where(eq(hostDatabases.id, dbId))
    // a row left `creating` with a command nobody answered yet
    const pending = await app.inject(
      as(owner)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/commands`, payload: { action: 'collect', params: { collectors: ['uptime'] } } }),
    )
    const commandId = pending.json().id ?? pending.json().command?.id
    await db.insert(hostDatabases).values({ ...first!, id, name: 'slow', port: 15999, status: 'creating', commandId })
    await vault.put(owner.workspaceId, 'host_database', id, 'password', generatePassword())

    const list = async () =>
      ((await app.inject(as(owner)({ method: 'GET', url: `/api/v1/infra/nodes/${nodeId}/databases` }))).json().items as Array<{ id: string; state: string }>).find((d) => d.id === id)!
    expect((await list()).state).toBe('creating')
    await app.inject({ ...asAgent({}), method: 'POST', url: `/api/v1/infra/agent/commands/${commandId}/result`, payload: ok() })
    expect((await list()).state).toBe('running')
  })
})

describe('control and delete', () => {
  const find = async (name: string) =>
    ((await app.inject(as(owner)({ method: 'GET', url: `/api/v1/infra/nodes/${nodeId}/databases` }))).json().items as Array<{ id: string; name: string; state: string }>).find((d) => d.name === name)!

  it('stop keeps the row; the heartbeat decides what is running now', async () => {
    const orders = await find('orders')
    const agent = answer('host-database-control', ok({ state: 'exited' }))
    const res = await app.inject(as(editor)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/databases/${orders.id}/control`, payload: { op: 'stop' } }))
    const cmd = await agent
    expect(res.statusCode, res.body).toBe(200)
    expect(cmd.params).toEqual({ id: orders.id, name: 'orders', op: 'stop' })
    expect(res.json().state).toBe('stopped')

    await app.inject({
      ...asAgent({}),
      method: 'POST',
      url: '/api/v1/infra/agent/ingest',
      payload: {
        status: 'online',
        agentVersion: '2.15.0-go',
        metrics: { cpu: 1 },
        host: HOST,
        containers: [
          { name: 'ibr-db-orders', image: 'postgres:17', status: 'running', health: 'unhealthy' },
          { name: 'ibr-db-billing', image: 'postgres:16', status: 'exited' },
        ],
      },
    })
    expect((await find('orders')).state).toBe('unhealthy')
    expect((await find('billing')).state).toBe('stopped')
  })

  it('logs come back as lines', async () => {
    const orders = await find('orders')
    const agent = answer('host-database-control', ok({ log: ['database system is ready to accept connections'] }))
    const res = await app.inject(as(editor)({ method: 'GET', url: `/api/v1/infra/nodes/${nodeId}/databases/${orders.id}/logs?tail=50` }))
    const cmd = await agent
    expect(res.statusCode, res.body).toBe(200)
    expect(cmd.params).toMatchObject({ op: 'logs', tail: 50 })
    expect(res.json().lines).toEqual(['database system is ready to accept connections'])
  })

  it('delete is an admin’s, needs the name typed back, and removes the row and the secret', async () => {
    const orders = await find('orders')
    const url = `/api/v1/infra/nodes/${nodeId}/databases/${orders.id}/delete`
    expect((await app.inject(as(editor)({ method: 'POST', url, payload: { confirm: 'orders' } }))).statusCode).toBe(403)
    expect((await app.inject(as(owner)({ method: 'POST', url, payload: { confirm: 'order' } }))).json().error.code).toBe('confirm_mismatch')

    const agent = answer('host-database-control', ok({ state: 'removed', detail: ['removed container ibr-db-orders', 'removed volume ibr-db-orders-data'] }))
    const res = await app.inject(as(owner)({ method: 'POST', url, payload: { confirm: 'orders' } }))
    const cmd = await agent
    expect(res.statusCode, res.body).toBe(200)
    expect(cmd.params).toMatchObject({ op: 'remove', name: 'orders' })
    expect(res.json()).toMatchObject({ deleted: true, removedOnHost: true })
    expect(await find('orders')).toBeUndefined()
    expect(await vault.get('host_database', orders.id, 'password')).toBeNull()
  })

  it('a host that refuses the delete keeps the row', async () => {
    const billing = await find('billing')
    const agent = answer('host-database-control', { status: 'rejected', stderr: 'the container named ibr-db-billing on this host is not this database' })
    const res = await app.inject(as(owner)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/databases/${billing.id}/delete`, payload: { confirm: 'billing' } }))
    await agent
    expect(res.statusCode, res.body).toBe(409)
    expect(await find('billing')).toBeDefined()
    // forgetting drops only our record
    const forgot = await app.inject(as(owner)({ method: 'POST', url: `/api/v1/infra/nodes/${nodeId}/databases/${billing.id}/delete`, payload: { confirm: 'billing', forget: true } }))
    expect(forgot.json()).toMatchObject({ deleted: true, removedOnHost: false })
  })
})
