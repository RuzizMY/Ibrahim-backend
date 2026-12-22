import { generateKeyPairSync } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { Server as SshServer } from 'ssh2'
import { WebSocket } from 'ws'
import { CreateBucketCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb, db } from '../src/db/index.js'
import { auditLogs } from '../src/db/schema/auth.js'
import { infraNodes } from '../src/db/schema/infra.js'
import { bootstrapEventStore } from '../src/events/index.js'
import { sweepStaleNodes } from '../src/modules/infra/service.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * Plan 16 acceptance tests. Postgres + Redis required; metric/ES assertions
 * self-skip when elasticsearch is down. The SSH terminal is exercised end to end
 * against an in-process ssh2 server fixture (echo shell) — no external host.
 */

const run = Date.now()

let app: FastifyInstance
let basePort = 0
let esUp = false

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}
let owner: Actor
let editor: Actor
let viewer: Actor

const asActor = (actor: Actor, opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: actor.cookie, 'x-workspace-id': actor.workspaceId, ...(opts.headers ?? {}) },
})
const asOwner = (opts: InjectOptions): InjectOptions => asActor(owner, opts)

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

async function addMember(who: string, role: string): Promise<void> {
  const res = await app.inject(
    asOwner({
      method: 'POST',
      url: `/api/v1/workspaces/${owner.workspaceId}/members`,
      payload: { email: `t${run}-${who}@example.com`, role },
    }),
  )
  expect(res.statusCode).toBe(201)
}

// ---- ssh fixture --------------------------------------------------------------------

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
})
let sshServer: SshServer
let sshPort = 0

function startSsh(): Promise<void> {
  return new Promise((resolve) => {
    sshServer = new SshServer({ hostKeys: [privateKey] }, (client) => {
      client.on('authentication', (ctx) => ctx.accept())
      client.on('ready', () => {
        client.on('session', (accept) => {
          const session = accept()
          session.on('pty', (a) => a && a())
          session.on('shell', (acceptShell) => {
            const stream = acceptShell()
            stream.write('welcome\r\n')
            stream.on('data', (d: Buffer) => stream.write(d)) // echo stdin back
          })
        })
      })
    })
    sshServer.listen(0, '127.0.0.1', () => {
      sshPort = (sshServer.address() as { port: number }).port
      resolve()
    })
  })
}

// ---- lifecycle ----------------------------------------------------------------------

beforeAll(async () => {
  app = await buildApp()
  await app.listen({ port: 0, host: '127.0.0.1' })
  basePort = (app.server.address() as { port: number }).port
  owner = await register('infraowner')
  editor = await register('infraeditor')
  viewer = await register('infraviewer')
  await addMember('infraeditor', 'editor')
  await addMember('infraviewer', 'viewer')
  editor.workspaceId = owner.workspaceId
  viewer.workspaceId = owner.workspaceId

  esUp = await fetch(`${config.ES_URL}/_cluster/health`)
    .then((r) => r.ok)
    .catch(() => false)
  if (esUp) {
    await bootstrapEventStore()
    // a datastream created before the index template keeps its dynamic (text)
    // mapping; roll it over so keyword serviceId/metric mappings apply to our writes
    await fetch(`${config.ES_URL}/ibrahim-metrics/_rollover`, { method: 'POST' }).catch(() => {})
  }

  await startSsh()
})

afterAll(async () => {
  sshServer?.close()
  await app?.close()
  await closeQueues()
  await closeDb()
})

// ---- node CRUD + agent ingest (§14.1 task 1) ----------------------------------------

async function createNode(payload: Record<string, unknown>): Promise<Record<string, any>> {
  const res = await app.inject(asOwner({ method: 'POST', url: '/api/v1/infra/nodes', payload }))
  expect(res.statusCode, res.body).toBe(201)
  return res.json()
}

describe('nodes & agent ingest', () => {
  it('enrolls an agent, ingests metrics, lists containers', async () => {
    const node = await createNode({ name: `node-${run}`, roleTags: ['web'], cloud: { provider: 'aws', hourlyCostUsd: 0.05 } })
    expect(node.joinToken).toMatch(/^ibrjoin_/)
    expect(node.status).toBe('offline')
    expect(node.enrolled).toBe(false)

    const reg = await app.inject({
      method: 'POST',
      url: '/api/v1/infra/agent/register',
      payload: { joinToken: node.joinToken, agentVersion: '1.0.0' },
    })
    expect(reg.statusCode, reg.body).toBe(201)
    const { agentToken, nodeId } = reg.json()
    expect(nodeId).toBe(node.id)
    expect(agentToken).toMatch(/^ibragent_/)

    // join token is single-use
    const reg2 = await app.inject({
      method: 'POST',
      url: '/api/v1/infra/agent/register',
      payload: { joinToken: node.joinToken, agentVersion: '1.0.0' },
    })
    expect(reg2.statusCode).toBe(401)

    const ingest = await app.inject({
      method: 'POST',
      url: '/api/v1/infra/agent/ingest',
      headers: { authorization: `Bearer ${agentToken}` },
      payload: {
        status: 'online',
        metrics: { cpu: 42, memory: 60, disk: 30, network: 100 },
        containers: [
          { id: 'abc123', name: 'web', image: 'nginx', status: 'running', cpuPct: 5, memMb: 128, memLimitMb: 512, health: 'healthy', restarts: 2 },
          { id: 'def456', name: 'old-job', image: 'busybox', status: 'exited', cpuPct: 0, memMb: 0, restarts: 0 },
        ],
        host: { cpuCores: 4, memTotalMb: 8192, diskTotalGb: 100, loadAvg: [0.5, 0.4, 0.3] },
        processes: [{ pid: 900, name: 'postgres', cpuPct: 12.5, memPct: 6, memMb: 500 }],
      },
    })
    expect(ingest.statusCode, ingest.body).toBe(200)

    const got = await app.inject(asOwner({ method: 'GET', url: `/api/v1/infra/nodes/${node.id}` }))
    expect(got.json().status).toBe('online')
    expect(got.json().enrolled).toBe(true)
    // the list counts every container the agent reported; the headline counts the ones
    // actually running, which is the number a capacity question is asked about
    expect(got.json().containerCount).toBe(2)
    expect(got.json().runningContainerCount).toBe(1)
    expect(got.json().host).toMatchObject({ cpuCores: 4, memTotalMb: 8192 })

    const containers = await app.inject(asOwner({ method: 'GET', url: `/api/v1/infra/nodes/${node.id}/containers` }))
    expect(containers.json().items).toHaveLength(2)
    expect(containers.json().items[0]).toMatchObject({ name: 'web', cpuPct: 5, memMb: 128, memLimitMb: 512, health: 'healthy', restarts: 2 })
    expect(containers.json().host).toMatchObject({ cpuCores: 4, loadAvg: [0.5, 0.4, 0.3] })
    expect(containers.json().stale).toBe(false)
    // a host with no docker still has to answer "what is running here"
    expect(containers.json().processes).toMatchObject([{ name: 'postgres', cpuPct: 12.5 }])

    // an agent that predates capacity reporting keeps its last host report rather than
    // blanking it — absent means "not reported", never "the host has none"
    const legacy = await app.inject({
      method: 'POST',
      url: '/api/v1/infra/agent/ingest',
      headers: { authorization: `Bearer ${agentToken}` },
      payload: { status: 'online', metrics: { cpu: 10 }, containers: [] },
    })
    expect(legacy.statusCode, legacy.body).toBe(200)
    const afterLegacy = await app.inject(asOwner({ method: 'GET', url: `/api/v1/infra/nodes/${node.id}` }))
    expect(afterLegacy.json().host).toMatchObject({ cpuCores: 4 })

    if (esUp) {
      const metrics = await app.inject(
        asOwner({ method: 'GET', url: `/api/v1/infra/nodes/${node.id}/metrics?metric=cpu&range=1h` }),
      )
      expect(metrics.statusCode).toBe(200)
      expect(metrics.json().points.some((p: { value: number }) => p.value > 0)).toBe(true)
    }
  })

  it('bad agent token is rejected', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/infra/agent/ingest',
      headers: { authorization: 'Bearer ibragent_nope' },
      payload: { metrics: {}, containers: [] },
    })
    expect(res.statusCode).toBe(401)
  })

  it('sweeps a stale node to offline (heartbeat timeout)', async () => {
    const node = await createNode({ name: `stale-${run}` })
    const reg = await app.inject({
      method: 'POST',
      url: '/api/v1/infra/agent/register',
      payload: { joinToken: node.joinToken },
    })
    const { agentToken } = reg.json()
    await app.inject({
      method: 'POST',
      url: '/api/v1/infra/agent/ingest',
      headers: { authorization: `Bearer ${agentToken}` },
      payload: { status: 'online', metrics: {}, containers: [] },
    })
    // backdate the heartbeat past the timeout, then run the sweep
    const stale = new Date(Date.now() - config.INFRA_HEARTBEAT_TIMEOUT_MS - 60_000).toISOString()
    await db.update(infraNodes).set({ lastSeenAt: stale }).where(eq(infraNodes.id, node.id))
    const offlined = await sweepStaleNodes()
    expect(offlined).toBeGreaterThanOrEqual(1)
    const got = await app.inject(asOwner({ method: 'GET', url: `/api/v1/infra/nodes/${node.id}` }))
    expect(got.json().status).toBe('offline')
  })
})

// ---- RBAC ----------------------------------------------------------------------------

describe('rbac', () => {
  it('viewer cannot create a node', async () => {
    const res = await app.inject(
      asActor(viewer, { method: 'POST', url: '/api/v1/infra/nodes', payload: { name: 'nope' } }),
    )
    expect(res.statusCode).toBe(403)
  })

  it('editor is forbidden from opening a terminal (Admin+ only)', async () => {
    const node = await createNode({ name: `term-rbac-${run}`, ssh: { host: '127.0.0.1', port: 22, user: 'x' }, sshPrivateKey: privateKey })
    const res = await app.inject(
      asActor(editor, { method: 'POST', url: `/api/v1/infra/nodes/${node.id}/terminal`, payload: {} }),
    )
    expect(res.statusCode).toBe(403)
  })
})

// ---- SSH terminal end to end (§14.1 task 2) -----------------------------------------

function wsRoundtrip(wsUrl: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: string[] = []
    const ws = new WebSocket(wsUrl)
    const timer = setTimeout(() => {
      ws.close()
      resolve(chunks.join(''))
    }, 2500)
    ws.on('message', (data: Buffer) => {
      chunks.push(data.toString('utf8'))
      if (chunks.join('').includes('echo-me')) {
        clearTimeout(timer)
        setTimeout(() => ws.close(), 200)
      }
    })
    ws.on('open', () => {
      setTimeout(() => ws.send(JSON.stringify({ type: 'stdin', data: 'echo-me\n' })), 300)
    })
    ws.on('close', () => resolve(chunks.join('')))
    ws.on('error', reject)
  })
}

async function auditActions(nodeId: string): Promise<string[]> {
  const rows = await db
    .select({ action: auditLogs.action })
    .from(auditLogs)
    .where(and(eq(auditLogs.resourceId, nodeId), eq(auditLogs.resourceType, 'node')))
  return rows.map((r) => r.action)
}

describe('ssh terminal', () => {
  it('admin opens a WS session, commands execute, start/stop audited', async () => {
    const node = await createNode({
      name: `term-${run}`,
      ssh: { host: '127.0.0.1', port: sshPort, user: 'tester' },
      sshPrivateKey: privateKey,
    })
    const res = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/infra/nodes/${node.id}/terminal`, payload: { record: false } }),
    )
    expect(res.statusCode, res.body).toBe(201)
    const { sessionId, sessionToken } = res.json()
    expect(sessionId).toBeTruthy()

    // rebuild the URL against the real listen port (PUBLIC_URL is a fixed default)
    const wsUrl = `ws://127.0.0.1:${basePort}/ws/node-terminal?session=${sessionId}&token=${encodeURIComponent(sessionToken)}`
    const output = await wsRoundtrip(wsUrl)
    expect(output).toContain('welcome')
    expect(output).toContain('echo-me') // shell echoed our stdin back

    // start/stop audit rows land asynchronously after the WS closes
    let actions: string[] = []
    for (let i = 0; i < 20; i++) {
      actions = await auditActions(node.id)
      if (actions.includes('node.terminal_start') && actions.includes('node.terminal_stop')) break
      await new Promise((r) => setTimeout(r, 100))
    }
    expect(actions).toContain('node.terminal_open')
    expect(actions).toContain('node.terminal_start')
    expect(actions).toContain('node.terminal_stop')
  })

  it('stores a transcript when the recording flag is set', async () => {
    const s3Up = await fetch(`${config.S3_ENDPOINT}/minio/health/live`)
      .then((r) => r.ok)
      .catch(() => false)
    if (!s3Up) return // minio down — recording archival self-skips (NFR 7.3)
    const s3 = new S3Client({
      endpoint: config.S3_ENDPOINT,
      region: 'us-east-1',
      forcePathStyle: true,
      credentials: { accessKeyId: config.S3_ACCESS_KEY!, secretAccessKey: config.S3_SECRET_KEY! },
    })
    await s3.send(new CreateBucketCommand({ Bucket: config.S3_BUCKET })).catch(() => {})

    const node = await createNode({
      name: `term-rec-${run}`,
      ssh: { host: '127.0.0.1', port: sshPort, user: 'tester' },
      sshPrivateKey: privateKey,
    })
    const res = await app.inject(
      asOwner({ method: 'POST', url: `/api/v1/infra/nodes/${node.id}/terminal`, payload: { record: true } }),
    )
    expect(res.statusCode).toBe(201)
    const { sessionId, sessionToken } = res.json()
    const wsUrl = `ws://127.0.0.1:${basePort}/ws/node-terminal?session=${sessionId}&token=${encodeURIComponent(sessionToken)}`
    await wsRoundtrip(wsUrl)

    const key = `terminal-recordings/${owner.workspaceId}/${sessionId}.log`
    let found = false
    for (let i = 0; i < 20; i++) {
      try {
        await s3.send(new HeadObjectCommand({ Bucket: config.S3_BUCKET, Key: key }))
        found = true
        break
      } catch {
        await new Promise((r) => setTimeout(r, 150))
      }
    }
    expect(found).toBe(true)
  })

  it('rejects a WS connection with a bad ticket', async () => {
    const node = await createNode({
      name: `term-bad-${run}`,
      ssh: { host: '127.0.0.1', port: sshPort, user: 'tester' },
      sshPrivateKey: privateKey,
    })
    const wsUrl = `ws://127.0.0.1:${basePort}/ws/node-terminal?session=nope&token=bad.sig`
    const closed = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(wsUrl)
      ws.on('close', () => resolve(true))
      ws.on('error', () => resolve(true))
      setTimeout(() => resolve(false), 2000)
    })
    expect(closed).toBe(true)
    void node
  })
})

// ---- logs command channel (§14.1 task 1) --------------------------------------------

describe('log streaming', () => {
  it('queues a log command to the agent and relays pushed lines', async () => {
    const node = await createNode({ name: `logs-${run}` })
    const reg = await app.inject({ method: 'POST', url: '/api/v1/infra/agent/register', payload: { joinToken: node.joinToken } })
    const { agentToken } = reg.json()
    await app.inject({
      method: 'POST',
      url: '/api/v1/infra/agent/ingest',
      headers: { authorization: `Bearer ${agentToken}` },
      payload: { status: 'online', metrics: {}, containers: [] },
    })

    // open the SSE stream in the background; it queues a command + subscribes
    const streamPromise = fetch(
      `http://127.0.0.1:${basePort}/api/v1/infra/nodes/${node.id}/logs?container=web`,
      { headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId } },
    )
    await new Promise((r) => setTimeout(r, 300))

    // agent drains the queued command
    const cmds = await app.inject({
      method: 'GET',
      url: '/api/v1/infra/agent/commands',
      headers: { authorization: `Bearer ${agentToken}` },
    })
    const commands = cmds.json().commands
    expect(commands).toHaveLength(1)
    expect(commands[0].type).toBe('logs')
    expect(commands[0].container).toBe('web')
    const requestId = commands[0].requestId

    // agent pushes a log line back → relayed onto the SSE channel
    const push = await app.inject({
      method: 'POST',
      url: '/api/v1/infra/agent/logs',
      headers: { authorization: `Bearer ${agentToken}` },
      payload: { requestId, lines: ['hello from container'], eof: true },
    })
    expect(push.statusCode).toBe(200)

    const res = await streamPromise
    const reader = res.body!.getReader()
    let buf = ''
    for (let i = 0; i < 5; i++) {
      const { value, done } = await reader.read()
      if (value) buf += Buffer.from(value).toString('utf8')
      if (buf.includes('hello from container') || done) break
    }
    await reader.cancel().catch(() => {})
    expect(buf).toContain('hello from container')
  })
})

// ---- cost (§14.1 task 4) ------------------------------------------------------------

describe('cost', () => {
  it('sums hourly costs and flags nodes without cloud info', async () => {
    const withCost = await createNode({ name: `cost-${run}`, cloud: { provider: 'aws', hourlyCostUsd: 1 } })
    const reg = await app.inject({ method: 'POST', url: '/api/v1/infra/agent/register', payload: { joinToken: withCost.joinToken } })
    const { agentToken } = reg.json()
    await app.inject({
      method: 'POST',
      url: '/api/v1/infra/agent/ingest',
      headers: { authorization: `Bearer ${agentToken}` },
      payload: { status: 'online', metrics: { cpu: 10 }, containers: [] },
    })
    await createNode({ name: `nocost-${run}` }) // excluded, flagged

    const res = await app.inject(asOwner({ method: 'GET', url: '/api/v1/infra/cost?range=24h' }))
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.excluded.some((e: { name: string }) => e.name === `nocost-${run}`)).toBe(true)
    expect(body.nodes.some((n: { name: string }) => n.name === `cost-${run}`)).toBe(true)
    expect(typeof body.totalUsd).toBe('number')
  })
})

// ---- k8s views (§14.1 task 3) -------------------------------------------------------

describe('k8s views', () => {
  it('rejects a non-kubernetes deploy target', async () => {
    const target = await app.inject(
      asOwner({
        method: 'POST',
        url: '/api/v1/deploy-targets',
        payload: { name: `sshbox-${run}`, type: 'ssh', config: { host: '127.0.0.1', port: 22, user: 'x' }, secrets: { sshPassword: 'x' } },
      }),
    )
    expect(target.statusCode).toBe(201)
    const targetId = target.json().id
    const res = await app.inject(asOwner({ method: 'GET', url: `/api/v1/infra/k8s/${targetId}/namespaces` }))
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('k8s_error')
  })
})
