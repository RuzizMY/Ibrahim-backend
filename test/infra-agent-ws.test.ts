import { createPrivateKey, generateKeyPairSync, sign as edSign } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { WebSocket } from 'ws'
import { buildApp } from '../src/app.js'
import { closeDb, db } from '../src/db/index.js'
import { auditLogs } from '../src/db/schema/auth.js'
import { infraNodeCredentials } from '../src/db/schema/infra.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * PLAN_2 P1 acceptance — WSS agent channel. Postgres + Redis required.
 *
 * Criteria under test:
 *   - handshake: token alone is refused, only a valid nonce signature opens the channel
 *   - a node presenting an expired or revoked credential is refused AND audited
 *   - command dispatch over the socket is sub-second
 *   - results sent over the socket settle the command and are acked
 */

const run = Date.now()

let app: FastifyInstance
let port = 0
let owner: { cookie: string; userId: string; workspaceId: string }
let nodeId: string
let agentToken: string
let privateKey: string

const asOwner = (opts: InjectOptions): InjectOptions => ({
  ...opts,
  headers: { cookie: owner.cookie, 'x-workspace-id': owner.workspaceId, ...(opts.headers ?? {}) },
})

/** Every socket a test opened — a failing test must not leave one live for app.close(). */
const opened: WebSocket[] = []

function keypair() {
  const pair = generateKeyPairSync('ed25519')
  return {
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  }
}

const sign = (nonce: string, pem: string): string =>
  edSign(null, Buffer.from(nonce, 'utf8'), createPrivateKey(pem)).toString('base64url')

interface Session {
  ws: WebSocket
  /** resolves with the next frame of the given type */
  next: (type: string, timeoutMs?: number) => Promise<Record<string, unknown>>
  closed: Promise<{ code: number; reason: string }>
}

/** Open a socket and drive the challenge/auth handshake with the given key. */
function open(token: string, keyPem: string | null): Session {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/agent`, { headers: { authorization: `Bearer ${token}` } })
  opened.push(ws)
  const frames: Record<string, unknown>[] = []
  const waiters = new Map<string, (f: Record<string, unknown>) => void>()

  const deliver = (frame: Record<string, unknown>): void => {
    const waiter = waiters.get(String(frame.type))
    if (waiter) {
      waiters.delete(String(frame.type))
      waiter(frame)
    } else {
      frames.push(frame)
    }
  }

  ws.on('message', (data: Buffer) => {
    let frame: Record<string, unknown>
    try {
      frame = JSON.parse(data.toString('utf8')) as Record<string, unknown>
    } catch {
      return
    }
    // auto-answer the challenge so tests only assert on what comes after
    if (frame.type === 'challenge' && keyPem) {
      ws.send(JSON.stringify({ type: 'auth', signature: sign(String(frame.nonce), keyPem) }))
    }
    // command envelopes arrive raw (they carry `action`/`signature`, not `type`) —
    // label them so the same waiter machinery works
    if (!frame.type && frame.action && frame.signature) frame.type = 'command'
    deliver(frame)
  })

  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.on('close', (code: number, reason: Buffer) => resolve({ code, reason: reason.toString() }))
  })

  const next = (type: string, timeoutMs = 5000): Promise<Record<string, unknown>> => {
    const buffered = frames.findIndex((f) => f.type === type)
    if (buffered >= 0) return Promise.resolve(frames.splice(buffered, 1)[0]!)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(type)
        reject(new Error(`timed out waiting for frame "${type}"`))
      }, timeoutMs)
      waiters.set(type, (f) => {
        clearTimeout(timer)
        resolve(f)
      })
    })
  }

  return { ws, next, closed }
}

async function register(who: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: `w${run}-${who}@example.com`, password: 'correct-horse-battery', name: who },
  })
  expect(res.statusCode, res.body).toBe(201)
  const cookie = res.headers['set-cookie'] as string
  const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { cookie } })
  const body = me.json()
  return { cookie, userId: body.user.id, workspaceId: body.workspaces[0].id }
}

async function auditReasons(): Promise<string[]> {
  const rows = await db
    .select({ metadata: auditLogs.metadata })
    .from(auditLogs)
    .where(and(eq(auditLogs.resourceId, nodeId), eq(auditLogs.action, 'node.agent_auth_refused')))
  return rows.map((r) => String((r.metadata as { reason?: string } | null)?.reason ?? ''))
}

/** Enrol a fresh node and return its agent token + private key. */
async function enrol(name: string) {
  const node = await app.inject(asOwner({ method: 'POST', url: '/api/v1/infra/nodes', payload: { name } }))
  expect(node.statusCode, node.body).toBe(201)
  const keys = keypair()
  const reg = await app.inject({
    method: 'POST',
    url: '/api/v1/infra/agent/register',
    payload: { joinToken: node.json().joinToken, agentVersion: '2.0.0', publicKey: keys.publicKey },
  })
  expect(reg.statusCode, reg.body).toBe(201)
  expect(reg.json().credential).not.toBeNull()
  expect(reg.json().wsUrl).toContain('/ws/agent')
  return { nodeId: node.json().id as string, agentToken: reg.json().agentToken as string, privateKey: keys.privateKey }
}

beforeAll(async () => {
  app = await buildApp()
  await app.listen({ port: 0, host: '127.0.0.1' })
  port = (app.server.address() as { port: number }).port
  owner = await register('wsowner')
  const enrolled = await enrol(`ws-node-${run}`)
  nodeId = enrolled.nodeId
  agentToken = enrolled.agentToken
  privateKey = enrolled.privateKey

  // allow the action used for the dispatch test
  await app.inject(
    asOwner({
      method: 'PUT',
      url: `/api/v1/infra/nodes/${nodeId}/policy`,
      payload: { allowedActions: ['restart-service'], allowedServices: ['nginx'] },
    }),
  )
})

afterAll(async () => {
  for (const ws of opened) ws.terminate()
  await app?.close()
  await closeQueues()
  await closeDb()
})

describe('agent WSS handshake', () => {
  it('refuses an invalid agent token before issuing a challenge', async () => {
    const session = open('ibragent_not-a-real-token', null)
    expect((await session.closed).code).toBe(4401)
  })

  it('opens the channel only on a valid nonce signature', async () => {
    const session = open(agentToken, privateKey)
    const challenge = await session.next('challenge')
    expect(typeof challenge.nonce).toBe('string')
    const ready = await session.next('ready')
    expect(ready.nodeId).toBe(nodeId)
    session.ws.close()
    await session.closed
  })

  it('refuses a wrong key and audits the refusal', async () => {
    const session = open(agentToken, keypair().privateKey)
    const closed = await session.closed
    expect(closed.code).toBe(4403)
    expect(closed.reason).toBe('bad_signature')
    expect(await auditReasons()).toContain('bad_signature')
  })

  it('refuses an expired credential and audits it', async () => {
    const victim = await enrol(`ws-expired-${run}`)
    await db
      .update(infraNodeCredentials)
      .set({ expiresAt: new Date(Date.now() - 60_000).toISOString() })
      .where(eq(infraNodeCredentials.nodeId, victim.nodeId))

    const session = open(victim.agentToken, victim.privateKey)
    const closed = await session.closed
    expect(closed.code).toBe(4403)
    expect(closed.reason).toBe('credential_expired')

    const rows = await db
      .select({ metadata: auditLogs.metadata })
      .from(auditLogs)
      .where(and(eq(auditLogs.resourceId, victim.nodeId), eq(auditLogs.action, 'node.agent_auth_refused')))
    expect(rows.map((r) => (r.metadata as { reason?: string } | null)?.reason)).toContain('credential_expired')
  })

  it('rotate-cert revokes the credential and locks the socket out', async () => {
    const victim = await enrol(`ws-revoked-${run}`)
    const res = await app.inject(asOwner({ method: 'POST', url: `/api/v1/infra/nodes/${victim.nodeId}/rotate-cert` }))
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().revoked).toBe(1)
    expect(res.json().joinToken).toMatch(/^ibrjoin_/)

    // the agent token was cleared too, so the socket does not even reach the challenge
    const session = open(victim.agentToken, victim.privateKey)
    expect((await session.closed).code).toBe(4401)
  })

  it('rotates a credential in place without re-enrolment', async () => {
    const fresh = keypair()
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/infra/agent/credential',
      headers: { authorization: `Bearer ${agentToken}` },
      payload: { publicKey: fresh.publicKey },
    })
    expect(res.statusCode, res.body).toBe(200)
    // RFC 3339, not Postgres text: the Go agent parses this to decide when to rotate next
    expect(res.json().expiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/)

    // the old key stops working immediately...
    const stale = open(agentToken, privateKey)
    expect((await stale.closed).reason).toBe('bad_signature')

    // ...and the new one works
    const session = open(agentToken, fresh.privateKey)
    await session.next('ready')
    session.ws.close()
    await session.closed
    privateKey = fresh.privateKey
  })

  it('rejects a non-Ed25519 public key at registration', async () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/infra/agent/credential',
      headers: { authorization: `Bearer ${agentToken}` },
      payload: { publicKey: rsa.publicKey.export({ type: 'spki', format: 'pem' }).toString() },
    })
    expect(res.statusCode).toBe(400)
    expect(res.json().error.code).toBe('invalid_public_key')
  })
})

describe('agent WSS dispatch', () => {
  it('delivers a command over the socket in under a second and settles the result', async () => {
    const session = open(agentToken, privateKey)
    await session.next('ready')
    // heartbeat over the socket so the node reads `online` for the issue precondition.
    // The ingest frame writes metrics to ES before the Postgres heartbeat, so poll for
    // the status rather than guessing a sleep.
    session.ws.send(JSON.stringify({ type: 'ingest', payload: { status: 'online', metrics: { cpu: 1 } } }))
    for (let i = 0; i < 40; i++) {
      const node = await app.inject(asOwner({ method: 'GET', url: `/api/v1/infra/nodes/${nodeId}` }))
      if (node.json().status === 'online') break
      await new Promise((r) => setTimeout(r, 100))
    }

    const started = Date.now()
    const issued = await app.inject(
      asOwner({
        method: 'POST',
        url: `/api/v1/infra/nodes/${nodeId}/commands`,
        payload: { action: 'restart-service', params: { service: 'nginx' } },
      }),
    )
    expect(issued.statusCode, issued.body).toBe(201)
    const commandId = issued.json().id

    const pushed = await session.next('command', 3000)
    expect(pushed.id).toBe(commandId)
    // P1 acceptance: dispatch p95 < 1 s — the poll path would be up to 15 s
    expect(Date.now() - started).toBeLessThan(1000)

    session.ws.send(
      JSON.stringify({ type: 'result', commandId, result: { status: 'ok', exitCode: 0, stdout: 'restarted' } }),
    )
    const ack = await session.next('result-ack')
    expect(ack.commandId).toBe(commandId)
    expect(ack.duplicate).toBe(false)

    const settled = await app.inject(asOwner({ method: 'GET', url: `/api/v1/infra/commands/${commandId}` }))
    expect(settled.json().status).toBe('ok')
    expect(settled.json().result.stdout).toBe('restarted')

    session.ws.close()
    await session.closed
  })
})
