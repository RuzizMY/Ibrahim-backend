import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { and, desc, eq } from 'drizzle-orm'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb, db } from '../src/db/index.js'
import { assistantMessages, assistantSessions, assistantToolCalls, auditLogs } from '../src/db/schema.js'
import { bootstrapEventStore } from '../src/events/index.js'
import { esClient } from '../src/telemetry-store/es/client.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeModelStore } from '../src/modules/models/storage.js'
import { purgeWorkspace, runRetentionSweep } from '../src/modules/assistant/retention.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * PLAN_9 N5 acceptance tests — observability, audit, kill switch, retention.
 * Postgres + Elasticsearch required (the metric documents are read back for real).
 */

let app: FastifyInstance
const run = Date.now()

interface Actor {
  cookie: string
  userId: string
  workspaceId: string
}

let owner: Actor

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

// ---- mock model ------------------------------------------------------------------------

let ollamaServer: Server
let ollamaBase = ''

const readBody = (req: import('node:http').IncomingMessage): Promise<Record<string, unknown>> =>
  new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {}))
  })

/** Calls `listModels` once when told to, then answers — one turn with one tool call. */
function startOllamaMock(): Promise<void> {
  ollamaServer = createServer((req, res) => {
    void readBody(req).then((body) => {
      const json = (payload: unknown): void => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(payload))
      }
      if (req.url?.startsWith('/api/tags')) return json({ models: [{ name: 'llama3.1:8b' }] })
      const messages = (body.messages ?? []) as Array<{ role?: string; content?: string }>
      const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content ?? ''
      const sawToolResult = messages.some((m) => m.role === 'tool')
      const toolsOffered = Array.isArray(body.tools) && body.tools.length > 0
      if (toolsOffered && !sawToolResult && lastUser.includes('USE TOOL')) {
        return json({
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{ function: { name: 'listModels', arguments: { limit: 3 } } }],
          },
          done: true,
          done_reason: 'tool_calls',
        })
      }
      return json({
        message: { role: 'assistant', content: 'answered.' },
        done: true,
        done_reason: 'stop',
        prompt_eval_count: 13,
        eval_count: 4,
      })
    })
  })
  return new Promise((resolve) => {
    ollamaServer.listen(0, '127.0.0.1', () => {
      ollamaBase = `http://127.0.0.1:${(ollamaServer.address() as { port: number }).port}`
      ;(config as { OLLAMA_API_BASE: string }).OLLAMA_API_BASE = ollamaBase
      resolve()
    })
  })
}

// ---- helpers ---------------------------------------------------------------------------

const putSettings = (payload: Record<string, unknown>) =>
  app.inject(asActor(owner, { method: 'PUT', url: '/api/v1/assistant/settings', payload }))

const sendMessage = (sessionId: string, content: string) =>
  app.inject(
    asActor(owner, { method: 'POST', url: `/api/v1/assistant/sessions/${sessionId}/messages`, payload: { content } }),
  )

const auditRows = (action: string) =>
  db
    .select()
    .from(auditLogs)
    .where(and(eq(auditLogs.workspaceId, owner.workspaceId), eq(auditLogs.action, action)))
    .orderBy(desc(auditLogs.createdAt))

/**
 * The metric write is fire-and-forget, so the assertion has to wait for it rather
 * than assume it landed — the same race a real dashboard has on a fresh workspace.
 */
async function statsWhen(predicate: (body: Record<string, number>) => boolean): Promise<Record<string, number>> {
  for (let attempt = 0; attempt < 25; attempt++) {
    await esClient.indices.refresh({ index: 'ibrahim-metrics*' }).catch(() => {})
    const res = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/assistant/stats?range=24h' }))
    expect(res.statusCode).toBe(200)
    const body = res.json()
    if (predicate(body)) return body
    await new Promise((r) => setTimeout(r, 200))
  }
  throw new Error('assistant metrics never arrived in the event store')
}

let sessionId = ''

beforeAll(async () => {
  await bootstrapEventStore()
  app = await buildApp()
  await app.ready()
  owner = await register('n5owner')
  await startOllamaMock()

  const model = await app.inject(
    asActor(owner, {
      method: 'POST',
      url: '/api/v1/models',
      payload: {
        slug: `n5-chat-${run}`,
        name: 'Local chat model',
        source: { kind: 'provider', provider: 'ollama', modelId: 'llama3.1:8b', baseUrl: ollamaBase },
      },
    }),
  )
  expect(model.statusCode).toBe(201)
  await putSettings({ defaultModelId: model.json().id, maxContextChunks: 0 })

  const session = await app.inject(
    asActor(owner, { method: 'POST', url: '/api/v1/assistant/sessions', payload: { mode: 'ops' } }),
  )
  sessionId = session.json().id as string
}, 60_000)

afterAll(async () => {
  await app.close()
  ollamaServer?.close()
  await closeAllPools()
  await closeModelStore()
  await closeQueues()
  await closeDb()
})

// ---- metrics ---------------------------------------------------------------------------

describe('PLAN_9 N5 — assistant metrics (§15)', () => {
  it('records a turn and its tool calls, and aggregates them into stats', async () => {
    const turn = await sendMessage(sessionId, 'USE TOOL: what models are registered?')
    expect(turn.statusCode).toBe(201)

    const stats = await statsWhen((body) => body.turns > 0 && body.toolCalls > 0)
    expect(stats.turns).toBeGreaterThan(0)
    expect(stats.toolCalls).toBeGreaterThan(0)
    expect(stats.errorRate).toBe(0)
    expect(stats.p95LatencyMs).toBeGreaterThanOrEqual(0)
    expect(stats.tokensIn).toBeGreaterThan(0)

    const body = stats as unknown as {
      available: boolean
      series: Array<{ ts: string; turns: number }>
      topTools: Array<{ name: string; calls: number; failures: number }>
      retrieval: Array<{ mode: string }>
    }
    expect(body.available).toBe(true)
    expect(body.series.length).toBeGreaterThan(0)
    // the tool timeline is aggregated per tool, which is what "most used tools" needs
    const listModels = body.topTools.find((tool) => tool.name === 'listModels')
    expect(listModels).toBeDefined()
    expect(listModels!.failures).toBe(0)
    // retrieval was switched off for this workspace, and the metric says so
    expect(body.retrieval.some((entry) => entry.mode === 'off')).toBe(true)
  }, 30_000)

  it('serves stats over a clamped set of ranges', async () => {
    const ok = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/assistant/stats?range=7d' }))
    expect(ok.statusCode).toBe(200)
    expect(ok.json().interval).toBe('6h')

    const bad = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/assistant/stats?range=99y' }))
    expect(bad.statusCode).toBe(400)
  })
})

// ---- audit -----------------------------------------------------------------------------

describe('PLAN_9 N5 — audit (§17)', () => {
  it('writes one audit row per message and one per tool call', async () => {
    const messages = await auditRows('assistant.message')
    expect(messages.length).toBeGreaterThan(0)
    expect((messages[0]!.metadata as { modelId?: string }).modelId).toBeTruthy()

    const calls = await auditRows('assistant.tool_call')
    expect(calls.length).toBeGreaterThan(0)
    const entry = calls[0]!.metadata as { name?: string; status?: string; durationMs?: number }
    expect(entry.name).toBe('listModels')
    expect(entry.status).toBe('succeeded')
    expect(typeof entry.durationMs).toBe('number')
    // the actor is the caller, never a service account (§17)
    expect(calls[0]!.actorId).toBe(owner.userId)
  })
})

// ---- kill switch -----------------------------------------------------------------------

describe('PLAN_9 N5 — the workspace kill switch (G13)', () => {
  it('closes every model path but leaves settings and stats readable', async () => {
    expect((await putSettings({ enabled: false })).statusCode).toBe(200)

    const sessions = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/assistant/sessions' }))
    expect(sessions.statusCode).toBe(409)
    expect(sessions.json().error.code).toBe('assistant_disabled')

    const turn = await sendMessage(sessionId, 'still there?')
    expect(turn.statusCode).toBe(409)

    // an admin who just turned it off must still be able to see why
    const stats = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/assistant/stats' }))
    expect(stats.statusCode).toBe(200)
    const settings = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/assistant/settings' }))
    expect(settings.statusCode).toBe(200)

    expect((await putSettings({ enabled: true })).statusCode).toBe(200)
    expect((await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/assistant/sessions' }))).statusCode).toBe(200)
  })
})

// ---- retention -------------------------------------------------------------------------

describe('PLAN_9 N5 — retention (§17)', () => {
  const old = new Date(Date.now() - 40 * 24 * 3600 * 1000).toISOString()

  const seedOldSession = async (): Promise<string> => {
    const [session] = await db
      .insert(assistantSessions)
      .values({
        workspaceId: owner.workspaceId,
        title: 'ancient',
        mode: 'ops',
        modelId: owner.userId, // any uuid — retention never resolves the model
        createdAt: old,
        updatedAt: old,
      })
      .returning()
    await db.insert(assistantMessages).values({
      workspaceId: owner.workspaceId,
      sessionId: session!.id,
      role: 'user',
      content: 'old question',
      createdAt: old,
    })
    await db.insert(assistantToolCalls).values({
      workspaceId: owner.workspaceId,
      sessionId: session!.id,
      name: 'listAlerts',
      status: 'succeeded',
      startedAt: old,
    })
    return session!.id
  }

  it('keeps everything while no window is set', async () => {
    const id = await seedOldSession()
    const report = await purgeWorkspace(owner.workspaceId, 0)
    expect(report).toEqual({ workspaces: 0, messages: 0, toolCalls: 0, sessions: 0, actionRequests: 0 })
    const survivors = await db.select().from(assistantMessages).where(eq(assistantMessages.sessionId, id))
    expect(survivors).toHaveLength(1)
  })

  it('purges past the window, drops the emptied session, and leaves recent turns alone', async () => {
    const id = await seedOldSession()
    const report = await purgeWorkspace(owner.workspaceId, 30)
    expect(report.messages).toBeGreaterThan(0)
    expect(report.toolCalls).toBeGreaterThan(0)
    expect(report.sessions).toBeGreaterThan(0)

    expect(await db.select().from(assistantSessions).where(eq(assistantSessions.id, id))).toHaveLength(0)
    // today's conversation is untouched
    const recent = await db.select().from(assistantMessages).where(eq(assistantMessages.sessionId, sessionId))
    expect(recent.length).toBeGreaterThan(0)
  })

  it('the fleet sweep only visits workspaces that opted in, and audits what it removed', async () => {
    await seedOldSession()
    // no window on this workspace yet → the sweep must not touch it
    await putSettings({ retentionDays: 0 })
    const untouched = await runRetentionSweep()
    expect(untouched.messages).toBe(0)

    await putSettings({ retentionDays: 30 })
    const swept = await runRetentionSweep()
    expect(swept.workspaces).toBeGreaterThan(0)
    expect(swept.messages).toBeGreaterThan(0)

    const audited = await auditRows('assistant.retention.purge')
    expect(audited.length).toBeGreaterThan(0)
    expect((audited[0]!.metadata as { retentionDays?: number }).retentionDays).toBe(30)
    await putSettings({ retentionDays: 0 })
  })
})
