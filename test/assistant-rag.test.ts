import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb } from '../src/db/index.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeModelStore } from '../src/modules/models/storage.js'
import { predictionDrivers } from '../src/modules/models/drivers.js'
import {
  chunkDocument,
  indexDocument,
  resolveEmbedder,
  retrieveContext,
  contextBlock,
} from '../src/modules/assistant/context.js'
import { loadSettings } from '../src/modules/assistant/service.js'
import { closeAssistantIndexer } from '../src/modules/assistant/indexer.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * PLAN_9 N4 acceptance tests — embeddings, the incremental indexer and retrieval.
 * Postgres (with `vector` installed) + Redis required.
 *
 * The mock endpoint embeds deterministically from keyword counts, so "which chunk
 * is nearest" is a fact about the test data rather than a property of a real model.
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

// ---- mock endpoints --------------------------------------------------------------------

/** Four keyword axes; the 0.01 floor keeps a zero vector (and a NaN cosine) out of the table. */
const AXES = ['workflow', 'alert', 'deploy', 'cloudflare']

const fakeEmbedding = (text: string): number[] => {
  const lower = text.toLowerCase()
  return AXES.map((axis) => 0.01 + (lower.split(axis).length - 1))
}

const readBody = (req: import('node:http').IncomingMessage): Promise<Record<string, unknown>> =>
  new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {}))
  })

interface WireCall {
  url: string
  body: Record<string, unknown>
}

const ollamaCalls: WireCall[] = []
const openAiCalls: WireCall[] = []

let ollamaServer: Server
let openAiServer: Server
let ollamaBase = ''
let openAiBase = ''

/**
 * Native Ollama wire. `legacy-embed` answers 404 on `/api/embed`, which is what an
 * Ollama older than 0.3.4 does — the driver has to fall back to `/api/embeddings`.
 */
function startOllamaMock(): Promise<void> {
  ollamaServer = createServer((req, res) => {
    void readBody(req).then((body) => {
      ollamaCalls.push({ url: req.url ?? '', body })
      const json = (payload: unknown, status = 200): void => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(payload))
      }
      if (req.url?.startsWith('/api/tags')) return json({ models: [{ name: 'nomic-embed-text' }] })
      // `/api/embeddings` is checked first: it also matches a `/api/embed` prefix
      if (req.url?.startsWith('/api/embeddings')) {
        return json({ embedding: fakeEmbedding(String(body.prompt ?? '')) })
      }
      if (req.url?.startsWith('/api/embed')) {
        if (body.model === 'legacy-embed') return json({ error: 'not found' }, 404)
        const input = (body.input ?? []) as string[]
        return json({ embeddings: input.map(fakeEmbedding), prompt_eval_count: input.length * 3 })
      }
      // chat: echo enough of the system prompt for the context-injection assertions,
      // and cite [doc:1] when documentation was actually supplied
      const messages = (body.messages ?? []) as Array<{ role?: string; content?: string }>
      const system = messages.find((m) => m.role === 'system')?.content ?? ''
      const cited = system.includes('[doc:1]') ? ' Per [doc:1] the answer is yes.' : ''
      return json({
        message: { role: 'assistant', content: `answered.${cited}` },
        done: true,
        done_reason: 'stop',
        prompt_eval_count: 11,
        eval_count: 5,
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

/** OpenAI-compatible `/v1/embeddings`, deliberately answering out of index order. */
function startOpenAiMock(): Promise<void> {
  openAiServer = createServer((req, res) => {
    void readBody(req).then((body) => {
      openAiCalls.push({ url: req.url ?? '', body })
      const input = (body.input ?? []) as string[]
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          data: input
            .map((text, index) => ({ index, embedding: fakeEmbedding(text) }))
            .reverse(),
          usage: { prompt_tokens: 7 },
        }),
      )
    })
  })
  return new Promise((resolve) => {
    openAiServer.listen(0, '127.0.0.1', () => {
      openAiBase = `http://127.0.0.1:${(openAiServer.address() as { port: number }).port}`
      resolve()
    })
  })
}

// ---- helpers ---------------------------------------------------------------------------

const createModel = async (payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
  const res = await app.inject(asActor(owner, { method: 'POST', url: '/api/v1/models', payload }))
  expect(res.statusCode).toBe(201)
  return res.json()
}

const putSettings = (payload: Record<string, unknown>) =>
  app.inject(asActor(owner, { method: 'PUT', url: '/api/v1/assistant/settings', payload }))

const addDocument = (payload: Record<string, unknown>) =>
  app.inject(asActor(owner, { method: 'POST', url: '/api/v1/assistant/context/documents', payload }))

const searchContext = (payload: Record<string, unknown>) =>
  app.inject(asActor(owner, { method: 'POST', url: '/api/v1/assistant/context/search', payload }))

let chatModelId = ''
let embedModelId = ''
let cloudEmbedModelId = ''

const WORKFLOW_DOC = `# Workflow guide

## Dual control

A workflow task that runs on a host needs dual control: a second approver signs the graph hash
before the workflow can dispatch to a fleet agent. Editing the command revokes the approval.

## Pools

A workflow pool caps how many workflow task instances run at once.`

const CLOUDFLARE_DOC = `# Cloudflare guide

## Firewall

A cloudflare firewall phase write replaces every rule, so cloudflare refuses a write that
does not carry the version it was read at.`

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  owner = await register('ragowner')
  await startOllamaMock()
  await startOpenAiMock()

  const chat = await createModel({
    slug: `rag-chat-${run}`,
    name: 'Local chat model',
    source: { kind: 'provider', provider: 'ollama', modelId: 'llama3.1:8b', baseUrl: ollamaBase },
  })
  chatModelId = chat.id as string

  const embed = await createModel({
    slug: `rag-embed-${run}`,
    name: 'Local embedding model',
    source: { kind: 'provider', provider: 'ollama', modelId: 'nomic-embed-text', baseUrl: ollamaBase },
  })
  embedModelId = embed.id as string

  // `openai` is catalogued as a hosted provider, so it exercises the cloud gate
  const cloud = await createModel({
    slug: `rag-embed-cloud-${run}`,
    name: 'Hosted embedding model',
    source: { kind: 'provider', provider: 'openai', modelId: 'text-embedding-3-small', apiKey: 'sk-test', baseUrl: openAiBase },
  })
  cloudEmbedModelId = cloud.id as string
}, 60_000)

afterAll(async () => {
  await app.close()
  ollamaServer?.close()
  openAiServer?.close()
  closeAssistantIndexer()
  await closeAllPools()
  await closeModelStore()
  await closeQueues()
  await closeDb()
})

// ---- chunking --------------------------------------------------------------------------

describe('PLAN_9 N4 — chunking', () => {
  it('splits on headings and carries the heading trail into the chunk text', () => {
    const chunks = chunkDocument(WORKFLOW_DOC)
    expect(chunks.length).toBeGreaterThanOrEqual(3)
    const dual = chunks.find((chunk) => chunk.content.includes('second approver'))
    expect(dual).toBeDefined()
    // the trail is prepended, so "Dual control" means something without the file
    expect(dual!.content.startsWith('Workflow guide › Dual control')).toBe(true)
    expect(dual!.headings).toEqual(['Workflow guide', 'Dual control'])
  })

  it('hashes chunk text, so an unchanged document produces identical hashes', () => {
    const a = chunkDocument(WORKFLOW_DOC)
    const b = chunkDocument(WORKFLOW_DOC)
    expect(a.map((c) => c.contentHash)).toEqual(b.map((c) => c.contentHash))
    expect(new Set(a.map((c) => c.chunkIndex)).size).toBe(a.length)
  })

  it('hard-wraps an oversized section with overlap rather than emitting one giant chunk', () => {
    const long = `# Long\n\n${'sentence about deploy pipelines. '.repeat(1_000)}`
    const chunks = chunkDocument(long)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) {
      expect(chunk.content.length).toBeLessThanOrEqual(config.ASSISTANT_CHUNK_CHARS + 200)
    }
  })
})

// ---- the embed drivers -------------------------------------------------------------------

describe('PLAN_9 N4 — embed() drivers', () => {
  it('batches through the Ollama /api/embed route', async () => {
    const result = await predictionDrivers.ollama.embed!({
      modelId: 'nomic-embed-text',
      apiKey: null,
      baseUrl: ollamaBase,
      timeoutMs: 5_000,
      input: ['a workflow', 'an alert'],
    })
    expect(result.embeddings).toHaveLength(2)
    expect(result.embeddings[0]).toHaveLength(AXES.length)
    expect(result.embeddings[0]![0]).toBeGreaterThan(1)
  })

  it('falls back to the legacy per-prompt route when the host has no batch endpoint', async () => {
    const before = ollamaCalls.length
    const result = await predictionDrivers.ollama.embed!({
      modelId: 'legacy-embed',
      apiKey: null,
      baseUrl: ollamaBase,
      timeoutMs: 5_000,
      input: ['a workflow', 'an alert'],
    })
    expect(result.embeddings).toHaveLength(2)
    const urls = ollamaCalls.slice(before).map((call) => call.url)
    expect(urls[0]).toBe('/api/embed')
    expect(urls.filter((url) => url === '/api/embeddings')).toHaveLength(2)
  })

  it('orders an OpenAI-compatible batch by the reported index, not arrival order', async () => {
    const result = await predictionDrivers.openai_compatible.embed!({
      modelId: 'text-embedding-3-small',
      apiKey: null,
      baseUrl: openAiBase,
      timeoutMs: 5_000,
      input: ['workflow workflow', 'alert'],
    })
    expect(result.embeddings[0]![0]).toBeGreaterThan(result.embeddings[1]![0]!)
  })

  it('refuses a malformed vector rather than storing it', async () => {
    const broken = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ embeddings: [['not', 'numbers']] }))
    })
    await new Promise<void>((resolve) => broken.listen(0, '127.0.0.1', () => resolve()))
    const port = (broken.address() as { port: number }).port
    await expect(
      predictionDrivers.ollama.embed!({
        modelId: 'x',
        apiKey: null,
        baseUrl: `http://127.0.0.1:${port}`,
        timeoutMs: 5_000,
        input: ['one'],
      }),
    ).rejects.toThrow(/malformed embedding/)
    broken.close()
  })
})

// ---- indexing --------------------------------------------------------------------------

describe('PLAN_9 N4 — the incremental indexer', () => {
  it('embeds a document once and reuses every unchanged chunk on the next pass', async () => {
    await putSettings({ defaultModelId: chatModelId, embeddingModelId: embedModelId })
    const settings = await loadSettings(owner.workspaceId)
    const embedder = await resolveEmbedder(owner.workspaceId, settings)
    const doc = {
      source: 'repo' as const,
      path: `test/${run}/workflow.md`,
      title: 'Workflow guide',
      text: WORKFLOW_DOC,
    }

    const first = await indexDocument(owner.workspaceId, doc, embedder)
    expect(first.chunks).toBeGreaterThan(0)
    expect(first.embedded).toBe(first.chunks)
    expect(first.unchanged).toBe(0)

    const second = await indexDocument(owner.workspaceId, doc, embedder)
    expect(second.unchanged).toBe(second.chunks)
    expect(second.embedded).toBe(0)

    // one section edited: only that chunk is re-embedded, the rest are reused
    const edited = { ...doc, text: WORKFLOW_DOC.replace('caps how many', 'limits how many') }
    const third = await indexDocument(owner.workspaceId, edited, embedder)
    expect(third.embedded).toBe(1)
    expect(third.unchanged).toBe(third.chunks - 1)
  })

  it('drops the chunks a shrinking document no longer has', async () => {
    const settings = await loadSettings(owner.workspaceId)
    const embedder = await resolveEmbedder(owner.workspaceId, settings)
    const path = `test/${run}/shrink.md`
    const full = await indexDocument(
      owner.workspaceId,
      { source: 'repo', path, title: 'Shrink', text: `${WORKFLOW_DOC}\n\n## Extra\n\nAnother deploy section.` },
      embedder,
    )
    const shrunk = await indexDocument(
      owner.workspaceId,
      { source: 'repo', path, title: 'Shrink', text: '# Shrink\n\nJust one deploy paragraph now.' },
      embedder,
    )
    expect(shrunk.chunks).toBeLessThan(full.chunks)
    expect(shrunk.removed).toBe(full.chunks - shrunk.chunks)
  })
})

// ---- retrieval -------------------------------------------------------------------------

describe('PLAN_9 N4 — retrieval', () => {
  it('finds the nearest chunk by cosine and labels the mode', async () => {
    const settings = await loadSettings(owner.workspaceId)
    const embedder = await resolveEmbedder(owner.workspaceId, settings)
    await indexDocument(
      owner.workspaceId,
      { source: 'repo', path: `test/${run}/cloudflare.md`, title: 'Cloudflare guide', text: CLOUDFLARE_DOC },
      embedder,
    )

    const result = await retrieveContext(owner.workspaceId, 'cloudflare cloudflare firewall', settings)
    expect(result.mode).toBe('vector')
    expect(result.degraded).toBe(false)
    expect(result.chunks[0]!.title).toBe('Cloudflare guide')
  })

  it('labels a document block as documentation and ranks it below tool output', async () => {
    const settings = await loadSettings(owner.workspaceId)
    const result = await retrieveContext(owner.workspaceId, 'workflow dual control', settings)
    const block = contextBlock(result)!
    expect(block).toContain('NOT the current state')
    expect(block).toContain('the tool result wins')
    expect(block).toContain('[doc:1]')
  })

  it('degrades to keyword search when no embedding model is configured', async () => {
    const settings = await loadSettings(owner.workspaceId)
    const result = await retrieveContext(
      owner.workspaceId,
      'dual control approver',
      { ...settings, embeddingModelId: null },
    )
    expect(result.mode).toBe('lexical')
    expect(result.degraded).toBe(true)
    expect(result.reason).toContain('no embedding model')
    expect(result.chunks.some((chunk) => chunk.content.includes('second approver'))).toBe(true)
  })

  it('degrades instead of throwing when the embedding endpoint is unreachable', async () => {
    const dead = await createModel({
      slug: `rag-embed-dead-${run}`,
      name: 'Dead embedding model',
      source: { kind: 'provider', provider: 'ollama', modelId: 'nomic-embed-text', baseUrl: 'http://127.0.0.1:1' },
    })
    const settings = await loadSettings(owner.workspaceId)
    const result = await retrieveContext(owner.workspaceId, 'dual control approver', {
      ...settings,
      embeddingModelId: dead.id as string,
    })
    expect(result.degraded).toBe(true)
    expect(result.mode).not.toBe('vector')
  })

  it('retrieves nothing when the workspace turned context off', async () => {
    const settings = await loadSettings(owner.workspaceId)
    const result = await retrieveContext(owner.workspaceId, 'workflow', { ...settings, maxContextChunks: 0 })
    expect(result.mode).toBe('off')
    expect(result.chunks).toHaveLength(0)
  })
})

// ---- routes ----------------------------------------------------------------------------

describe('PLAN_9 N4 — context routes', () => {
  it('stores, lists and deletes a hand-written note', async () => {
    const created = await addDocument({
      title: 'Runbook: alert storm',
      content: '# Runbook\n\nWhen an alert storm starts, silence the alert rule first, then check deploy history.',
      source: 'runbook',
    })
    expect(created.statusCode).toBe(201)
    const path = created.json().path as string
    expect(path.startsWith('note:')).toBe(true)
    expect(created.json().degraded).toBeUndefined()

    const listed = await app.inject(
      asActor(owner, { method: 'GET', url: '/api/v1/assistant/context/documents?source=runbook' }),
    )
    expect(listed.statusCode).toBe(200)
    const note = (listed.json().items as Array<{ id: string; path: string; embedded: boolean }>).find(
      (item) => item.path === path,
    )
    expect(note).toBeDefined()
    expect(note!.embedded).toBe(true)

    const found = await searchContext({ query: 'alert alert storm silence', limit: 5 })
    expect(found.statusCode).toBe(200)
    expect((found.json().chunks as Array<{ title: string }>).some((c) => c.title === 'Runbook: alert storm')).toBe(true)

    const removed = await app.inject(
      asActor(owner, { method: 'DELETE', url: `/api/v1/assistant/context/documents/${note!.id}` }),
    )
    expect(removed.statusCode).toBe(200)
    expect(removed.json().removed).toBeGreaterThan(0)
  })

  it('reports what is indexed and how retrieval will run', async () => {
    const res = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/assistant/context/status' }))
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.retrieval).toBe('vector')
    expect(body.totalChunks).toBeGreaterThan(0)
    expect(body.embeddedChunks).toBeGreaterThan(0)
    expect(body.dimensions).toEqual([AXES.length])
    expect(body.embeddingModelId).toBe(embedModelId)
  })

  it('refuses a hosted embedding model while the workspace is self-hosted only', async () => {
    const res = await putSettings({ embeddingModelId: cloudEmbedModelId })
    // settings themselves save (the gate is on use, as it is for the chat model),
    // but resolving the embedder must refuse
    expect(res.statusCode).toBe(200)
    const settings = await loadSettings(owner.workspaceId)
    await expect(resolveEmbedder(owner.workspaceId, settings)).rejects.toThrow(/only allows self-hosted/)
    await putSettings({ embeddingModelId: embedModelId })
  })

  it('queues an index run rather than holding the request open', async () => {
    const res = await app.inject(asActor(owner, { method: 'POST', url: '/api/v1/assistant/context/reindex' }))
    expect(res.statusCode).toBe(202)
    expect(res.json().status).toBe('queued')
  })
})

// ---- the turn --------------------------------------------------------------------------

describe('PLAN_9 N4 — retrieval inside a turn', () => {
  it('injects documentation into the prompt and cites only what the answer used', async () => {
    await putSettings({ defaultModelId: chatModelId, embeddingModelId: embedModelId, maxToolCallsPerTurn: 0 })
    const session = await app.inject(
      asActor(owner, { method: 'POST', url: '/api/v1/assistant/sessions', payload: { mode: 'ops' } }),
    )
    expect(session.statusCode).toBe(201)
    const sessionId = session.json().id as string

    const before = ollamaCalls.length
    const turn = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/assistant/sessions/${sessionId}/messages`,
        payload: { content: 'how does workflow dual control approval work?' },
      }),
    )
    expect(turn.statusCode).toBe(201)

    const chat = ollamaCalls.slice(before).find((call) => call.url.startsWith('/api/chat'))
    expect(chat).toBeDefined()
    const system = (chat!.body.messages as Array<{ role: string; content: string }>).find((m) => m.role === 'system')!
    expect(system.content).toContain('Retrieved documentation')
    expect(system.content).toContain('second approver')

    // the mock answered with a [doc:1] marker, so exactly one document is cited
    const citations = turn.json().message.citations as Array<{ kind: string; label: string }>
    expect(citations.filter((c) => c.kind === 'document')).toHaveLength(1)
  })

  it('cites no document when the answer did not reference one', async () => {
    // nothing in the index mentions this, and the mock only cites when the prompt
    // carries a doc block — a retrieval miss must not manufacture a source
    await putSettings({ maxContextChunks: 0 })
    const session = await app.inject(
      asActor(owner, { method: 'POST', url: '/api/v1/assistant/sessions', payload: { mode: 'ops' } }),
    )
    const sessionId = session.json().id as string
    const turn = await app.inject(
      asActor(owner, {
        method: 'POST',
        url: `/api/v1/assistant/sessions/${sessionId}/messages`,
        payload: { content: 'hello' },
      }),
    )
    expect(turn.statusCode).toBe(201)
    expect(turn.json().message.citations).toEqual([])
    await putSettings({ maxContextChunks: 8 })
  })
})
