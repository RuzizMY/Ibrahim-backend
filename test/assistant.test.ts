import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb } from '../src/db/index.js'
import { closeAllPools } from '../src/modules/data-sources/pools.js'
import { closeModelStore } from '../src/modules/models/storage.js'
import { predictionDrivers, type ChatDelta, type ChatMessage } from '../src/modules/models/drivers.js'
import { deploymentToolLimits, parsePromptedToolCall, redactAndClamp } from '../src/modules/assistant/executor.js'
import { toolLimitsFor } from '../src/modules/assistant/service.js'
import { providerMeta } from '../src/modules/models/providers.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * PLAN_9 N0 + N1 acceptance tests. Postgres + Redis required.
 *
 * Two in-process mock endpoints stand in for a local Ollama and an
 * OpenAI-compatible gateway, so the chat drivers, the streaming path and the
 * assistant turn are exercised end to end without any egress.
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

// ---- mock endpoints ------------------------------------------------------------------

interface WireCall {
  url: string
  body: {
    model?: string
    stream?: boolean
    messages?: Array<{ role?: string; content?: string }>
    tools?: unknown[]
  }
}

const ollamaCalls: WireCall[] = []
const openAiCalls: WireCall[] = []

let ollamaServer: Server
let openAiServer: Server
let ollamaBase = ''
let openAiBase = ''

const readBody = (req: import('node:http').IncomingMessage): Promise<Record<string, unknown>> =>
  new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {}))
  })

/** Native Ollama wire: JSON for a buffered call, NDJSON for a streamed one. */
function startOllamaMock(): Promise<void> {
  ollamaServer = createServer((req, res) => {
    void readBody(req).then((body) => {
      ollamaCalls.push({ url: req.url ?? '', body })
      if (req.url?.startsWith('/api/tags')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ models: [{ name: 'llama3.1:8b' }] }))
        return
      }
      const messages = (body.messages ?? []) as Array<{ role?: string; content?: string }>
      const last = messages.at(-1)?.content ?? ''
      const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content ?? ''
      const sawToolResult = messages.some((m) => m.role === 'tool')
      const toolsOffered = Array.isArray(body.tools) && body.tools.length > 0

      // markers drive the mock's tool behaviour: a real model decides, this one is told
      const wantsTool =
        toolsOffered &&
        (lastUser.includes('LOOP TOOL') ||
          (!sawToolResult &&
            (lastUser.includes('USE TOOL') || lastUser.includes('BAD TOOL') || lastUser.includes('PLACEHOLDER TOOL'))))
      const toolCall = {
        function: lastUser.includes('PLACEHOLDER TOOL')
          ? { name: 'getModelStats', arguments: { model: 'your_model_name' } }
          : {
              name: lastUser.includes('BAD TOOL') ? 'noSuchTool' : 'listModels',
              arguments: { limit: 5 },
            },
      }
      /** the failure mode this exists to reproduce: a tool-capable endpoint whose
       *  model writes the call as text instead of using the tool channel */
      const writesToolCallAsText = toolsOffered && !sawToolResult && lastUser.includes('TEXT TOOL')
      const answer = sawToolResult
        ? `OLLAMA(${String(body.model)}): ${lastUser} | tool said ${last.slice(0, 60)}`
        : `OLLAMA(${String(body.model)}): ${last}`

      if (body.model === 'boom') {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'model exploded' }))
        return
      }
      if (body.stream === true && wantsTool) {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' })
        res.write(`${JSON.stringify({ message: { role: 'assistant', content: 'checking… ' }, done: false })}\n`)
        res.end(
          `${JSON.stringify({
            message: { role: 'assistant', content: '', tool_calls: [toolCall] },
            done: true,
            done_reason: 'tool_calls',
            prompt_eval_count: 5,
            eval_count: 1,
          })}\n`,
        )
        return
      }
      if (writesToolCallAsText) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            model: body.model,
            message: {
              role: 'assistant',
              content: '{"type":"function","name":"listModels","parameters":{"limit":2}}',
            },
            done: true,
            done_reason: 'stop',
            prompt_eval_count: 5,
            eval_count: 1,
          }),
        )
        return
      }
      if (wantsTool) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            model: body.model,
            message: { role: 'assistant', content: '', tool_calls: [toolCall] },
            done: true,
            done_reason: 'tool_calls',
            prompt_eval_count: 5,
            eval_count: 1,
          }),
        )
        return
      }
      if (body.stream === true) {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' })
        res.write(`${JSON.stringify({ message: { role: 'assistant', content: 'Hel' }, done: false })}\n`)
        const tail = (): void => {
          res.write(`${JSON.stringify({ message: { content: 'lo' }, done: false })}\n`)
          res.end(
            `${JSON.stringify({
              message: { content: '' },
              done: true,
              done_reason: 'stop',
              prompt_eval_count: 11,
              eval_count: 2,
            })}\n`,
          )
        }
        // "SLOWSTREAM" holds the rest of the answer back long enough for a test
        // to hang up mid-answer, which is the case N2 has to survive
        if (last.includes('SLOWSTREAM')) setTimeout(tail, 400)
        else tail()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          model: body.model,
          message: { role: 'assistant', content: answer },
          done: true,
          done_reason: 'stop',
          prompt_eval_count: 11,
          eval_count: 7,
        }),
      )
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

/** OpenAI-compatible gateway: buffered JSON, SSE when streaming, tool calls when asked. */
function startOpenAiMock(): Promise<void> {
  openAiServer = createServer((req, res) => {
    void readBody(req).then((body) => {
      openAiCalls.push({ url: req.url ?? '', body })
      const wantsTools = Array.isArray(body.tools) && body.tools.length > 0
      if (body.stream === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'strea' } }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ming' } }] })}\n\n`)
        if (wantsTools) {
          // split across frames on purpose: the driver must reassemble by index
          res.write(
            `data: ${JSON.stringify({
              choices: [
                { delta: { tool_calls: [{ index: 0, id: 'call_a', function: { name: 'searchLogs', arguments: '{"q":' } }] } },
              ],
            })}\n\n`,
          )
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"error"}' } }] } }],
            })}\n\n`,
          )
        }
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: wantsTools ? 'tool_calls' : 'stop' }],
            usage: { prompt_tokens: 21, completion_tokens: 3 },
          })}\n\n`,
        )
        res.end('data: [DONE]\n\n')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          choices: [
            {
              message: wantsTools
                ? {
                    content: null,
                    tool_calls: [{ id: 'call_1', function: { name: 'listAlerts', arguments: '{"status":"firing"}' } }],
                  }
                : { content: 'buffered reply' },
              finish_reason: wantsTools ? 'tool_calls' : 'stop',
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 4 },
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

let geminiServer: Server
let geminiBase = ''
const geminiCalls: Array<{ url: string; body: Record<string, unknown> }> = []

/**
 * Gemini is catalogued `supportsTools: false`, so a model pointed here exercises the
 * prompted-JSON fallback rather than native tool calling.
 */
function startGeminiMock(): Promise<void> {
  geminiServer = createServer((req, res) => {
    void readBody(req).then((body) => {
      geminiCalls.push({ url: req.url ?? '', body })
      const contents = JSON.stringify(body.contents ?? [])
      const text = contents.includes('Tool result')
        ? 'Two models are registered, per the tool result.'
        : '{"tool": "listModels", "input": {"limit": 3}}'
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4 },
        }),
      )
    })
  })
  return new Promise((resolve) => {
    geminiServer.listen(0, '127.0.0.1', () => {
      geminiBase = `http://127.0.0.1:${(geminiServer.address() as { port: number }).port}`
      ;(config as { GEMINI_API_BASE: string }).GEMINI_API_BASE = geminiBase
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

const createSession = (payload: Record<string, unknown> = {}) =>
  app.inject(asActor(owner, { method: 'POST', url: '/api/v1/assistant/sessions', payload }))

const sendMessage = (sessionId: string, content: string) =>
  app.inject(
    asActor(owner, { method: 'POST', url: `/api/v1/assistant/sessions/${sessionId}/messages`, payload: { content } }),
  )

const collect = async (stream: AsyncIterable<ChatDelta>): Promise<{ text: string; done: ChatDelta | null }> => {
  let text = ''
  let done: ChatDelta | null = null
  for await (const frame of stream) {
    if (frame.type === 'content') text += frame.text
    else done = frame
  }
  return { text, done }
}

let ollamaModelId = ''
let cloudModelId = ''
/** the app also listens for real: SSE needs a socket a client can hang up on */
let base = ''

interface SseTurn {
  status: number
  readonly text: string
  frames: () => Array<{ type: string; data: string }>
  waitFor: (predicate: (text: string) => boolean, timeoutMs?: number) => Promise<boolean>
  abort: () => void
}

/** Streaming client for `POST …/messages?stream=true` — a POST, so not an EventSource. */
async function openTurnStream(sessionId: string, content: string): Promise<SseTurn> {
  const controller = new AbortController()
  const res = await fetch(`${base}/api/v1/assistant/sessions/${sessionId}/messages?stream=true`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: owner.cookie,
      'x-workspace-id': owner.workspaceId,
    },
    body: JSON.stringify({ content }),
    signal: controller.signal,
  })
  let text = ''
  if (res.ok && res.body) {
    const decoder = new TextDecoder()
    const reader = res.body.getReader()
    void (async () => {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        text += decoder.decode(value, { stream: true })
      }
    })().catch(() => {})
  }
  return {
    status: res.status,
    get text() {
      return text
    },
    frames: () =>
      text
        .split('\n\n')
        .filter((block) => block.includes('data: '))
        .map((block) => ({
          type: block.split('\n').find((l) => l.startsWith('event: '))?.slice(7) ?? 'message',
          data: block.split('\n').find((l) => l.startsWith('data: '))?.slice(6) ?? '',
        })),
    waitFor: async (predicate, timeoutMs = 5_000) => {
      const start = Date.now()
      while (Date.now() - start < timeoutMs) {
        if (predicate(text)) return true
        await new Promise((r) => setTimeout(r, 15))
      }
      return predicate(text)
    },
    abort: () => controller.abort(),
  }
}

// ---- setup ------------------------------------------------------------------------------

beforeAll(async () => {
  app = await buildApp()
  await app.ready()
  await app.listen({ port: 0, host: '127.0.0.1' })
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
  owner = await register('assistantowner')
  await startOllamaMock()
  await startOpenAiMock()
  await startGeminiMock()

  const local = await createModel({
    slug: `assistant-local-${run}`,
    name: 'Local assistant model',
    source: { kind: 'provider', provider: 'ollama', modelId: 'llama3.1:8b', baseUrl: ollamaBase },
  })
  ollamaModelId = local.id as string
  // never enabled for the public predict API — the assistant must not need it
  expect(local.apiEnabled).toBe(false)

  // a genuinely hosted provider (openai_compatible is catalogued as self-hosted),
  // pointed at the mock so the cloud-gate test costs nothing
  const cloud = await createModel({
    slug: `assistant-cloud-${run}`,
    name: 'Cloud assistant model',
    source: { kind: 'provider', provider: 'openai', modelId: 'gpt-4o-mini', apiKey: 'sk-test', baseUrl: openAiBase },
  })
  cloudModelId = cloud.id as string
}, 60_000)

afterAll(async () => {
  await new Promise<void>((resolve) => ollamaServer.close(() => resolve()))
  await new Promise<void>((resolve) => openAiServer.close(() => resolve()))
  await new Promise<void>((resolve) => geminiServer.close(() => resolve()))
  await app.close()
  await closeAllPools()
  await closeQueues()
  closeModelStore()
  await closeDb()
})

// ---- N0: chat capability in the model registry --------------------------------------------

describe('PLAN_9 N0 — chat drivers', () => {
  it('answers a multi-turn conversation with a system prompt (ollama)', async () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: 'You are Ibrahim.' },
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'first answer' },
      { role: 'user', content: 'second question' },
    ]
    const result = await predictionDrivers.ollama.chat!({
      modelId: 'llama3.1:8b',
      messages,
      apiKey: null,
      baseUrl: ollamaBase,
      timeoutMs: 5_000,
    })
    expect(result.content).toBe('OLLAMA(llama3.1:8b): second question')
    expect(result.usage).toEqual({ inputTokens: 11, outputTokens: 7 })
    const sent = ollamaCalls.at(-1)!
    expect(sent.url).toBe('/api/chat')
    expect(sent.body.messages).toHaveLength(4)
    expect(sent.body.messages?.[0]).toEqual({ role: 'system', content: 'You are Ibrahim.' })
  })

  it('streams tokens and closes with a usage-bearing done frame (ollama NDJSON)', async () => {
    const { text, done } = await collect(
      predictionDrivers.ollama.chatStream!({
        modelId: 'llama3.1:8b',
        messages: [{ role: 'user', content: 'hi' }],
        apiKey: null,
        baseUrl: ollamaBase,
        timeoutMs: 5_000,
      }),
    )
    expect(text).toBe('Hello')
    expect(done).toEqual({
      type: 'done',
      result: { content: 'Hello', toolCalls: undefined, usage: { inputTokens: 11, outputTokens: 2 }, finishReason: 'stop' },
    })
  })

  it('parses tool calls from an OpenAI-compatible endpoint', async () => {
    const result = await predictionDrivers.openai_compatible.chat!({
      modelId: 'gpt-oss',
      messages: [{ role: 'user', content: 'what is firing?' }],
      tools: [{ name: 'listAlerts', parameters: { type: 'object', properties: { status: { type: 'string' } } } }],
      apiKey: null,
      baseUrl: openAiBase,
      timeoutMs: 5_000,
    })
    expect(result.toolCalls).toEqual([{ id: 'call_1', name: 'listAlerts', arguments: { status: 'firing' } }])
    expect(result.usage).toEqual({ inputTokens: 12, outputTokens: 4 })
    expect(openAiCalls.at(-1)!.url).toBe('/v1/chat/completions')
  })

  it('reassembles tool-call fragments split across SSE frames', async () => {
    const { text, done } = await collect(
      predictionDrivers.openai_compatible.chatStream!({
        modelId: 'gpt-oss',
        messages: [{ role: 'user', content: 'search' }],
        tools: [{ name: 'searchLogs', parameters: { type: 'object', properties: { q: { type: 'string' } } } }],
        apiKey: null,
        baseUrl: openAiBase,
        timeoutMs: 5_000,
      }),
    )
    expect(text).toBe('streaming')
    expect(done).toMatchObject({
      type: 'done',
      result: {
        content: 'streaming',
        toolCalls: [{ id: 'call_a', name: 'searchLogs', arguments: { q: 'error' } }],
        usage: { inputTokens: 21, outputTokens: 3 },
        finishReason: 'tool_calls',
      },
    })
  })

  // G3: the streaming path must not be a hole in the egress guard
  it('refuses a link-local endpoint on both the buffered and the streaming path', async () => {
    const ctx = {
      modelId: 'llama3.1:8b',
      messages: [{ role: 'user' as const, content: 'hi' }],
      apiKey: null,
      baseUrl: 'http://169.254.169.254',
      timeoutMs: 5_000,
    }
    await expect(predictionDrivers.ollama.chat!(ctx)).rejects.toMatchObject({ code: 'ssrf_blocked' })
    await expect(collect(predictionDrivers.ollama.chatStream!(ctx))).rejects.toMatchObject({ code: 'ssrf_blocked' })
  })

  it('publishes capability flags in the provider catalog', async () => {
    expect(providerMeta('ollama')).toMatchObject({ supportsChat: true, supportsTools: true, supportsStreaming: true })
    expect(providerMeta('replicate')).toMatchObject({ supportsChat: false, supportsTools: false })
    const res = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/models/providers' }))
    expect(res.statusCode).toBe(200)
    const ollama = res.json().items.find((p: { kind: string }) => p.kind === 'ollama')
    expect(ollama.supportsChat).toBe(true)
    expect(ollama.supportsEmbeddings).toBe(true)
  })
})

// ---- N1: sessions, messages, one turn -------------------------------------------------------

describe('PLAN_9 N1 — sessions and turns', () => {
  it('starts with defaults and no model picked', async () => {
    const res = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/assistant/settings' }))
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ defaultModelId: null, allowCloudModels: false, enabled: true })
  })

  it('refuses a session before a model is configured', async () => {
    const res = await createSession({ mode: 'ops' })
    expect(res.statusCode).toBe(409)
    expect(res.json().error.code).toBe('no_assistant_model')
  })

  it('rejects a non-provider model and a provider with no chat API', async () => {
    const upload = await createModel({
      slug: `assistant-upload-${run}`,
      name: 'Uploaded',
      source: { kind: 'upload', uploadRef: 'model-uploads/whatever.onnx' },
    })
    const notProvider = await createSession({ modelId: upload.id })
    expect(notProvider.statusCode).toBe(409)
    expect(notProvider.json().error.code).toBe('not_a_provider_model')

    const replicate = await createModel({
      slug: `assistant-replicate-${run}`,
      name: 'Replicate',
      source: { kind: 'provider', provider: 'replicate', modelId: 'v1', apiKey: 'r-test' },
    })
    const noChat = await createSession({ modelId: replicate.id })
    expect(noChat.statusCode).toBe(409)
    expect(noChat.json().error.code).toBe('model_not_chat_capable')
  })

  it('blocks a hosted provider until the workspace opts in', async () => {
    const blocked = await createSession({ modelId: cloudModelId })
    expect(blocked.statusCode).toBe(409)
    expect(blocked.json().error.code).toBe('cloud_model_blocked')

    expect((await putSettings({ allowCloudModels: true })).statusCode).toBe(200)
    const allowed = await createSession({ modelId: cloudModelId })
    expect(allowed.statusCode).toBe(201)
    expect((await putSettings({ allowCloudModels: false })).statusCode).toBe(200)
  })

  it('holds a multi-turn conversation on a local model that survives reload', async () => {
    const saved = await putSettings({ defaultModelId: ollamaModelId })
    expect(saved.statusCode).toBe(200)
    expect(saved.json().defaultModelId).toBe(ollamaModelId)

    const session = await createSession({ mode: 'logs' })
    expect(session.statusCode).toBe(201)
    const sessionId = session.json().id as string
    expect(session.json().modelId).toBe(ollamaModelId)

    const first = await sendMessage(sessionId, 'why is checkout slow?')
    expect(first.statusCode).toBe(201)
    expect(first.json().message.content).toBe('OLLAMA(llama3.1:8b): why is checkout slow?')
    expect(first.json().message.tokensIn).toBe(11)

    const second = await sendMessage(sessionId, 'and the payment service?')
    expect(second.statusCode).toBe(201)

    // the provider saw a system prompt plus the whole prior conversation
    const sent = ollamaCalls.at(-1)!
    expect(sent.body.messages?.[0]?.role).toBe('system')
    expect(sent.body.messages?.[0]?.content).toContain('Ibrahim')
    expect(sent.body.messages?.map((m) => m.content)).toContain('why is checkout slow?')
    // system + turn one (user + assistant) + turn two's user message
    expect(sent.body.messages).toHaveLength(4)

    // reload: history is persisted, oldest first, and the title came from turn one
    const history = await app.inject(
      asActor(owner, { method: 'GET', url: `/api/v1/assistant/sessions/${sessionId}/messages` }),
    )
    expect(history.statusCode).toBe(200)
    const items = history.json().items as Array<{ role: string; content: string }>
    expect(items.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    const reloaded = await app.inject(
      asActor(owner, { method: 'GET', url: `/api/v1/assistant/sessions/${sessionId}` }),
    )
    expect(reloaded.json().title).toBe('why is checkout slow?')
  })

  it('deletes a session and its messages', async () => {
    const session = await createSession({})
    const sessionId = session.json().id as string
    expect((await sendMessage(sessionId, 'hello')).statusCode).toBe(201)
    const del = await app.inject(asActor(owner, { method: 'DELETE', url: `/api/v1/assistant/sessions/${sessionId}` }))
    expect(del.statusCode).toBe(204)
    const gone = await app.inject(asActor(owner, { method: 'GET', url: `/api/v1/assistant/sessions/${sessionId}` }))
    expect(gone.statusCode).toBe(404)
  })

  it('honours the workspace kill switch while leaving settings reachable', async () => {
    expect((await putSettings({ enabled: false })).statusCode).toBe(200)
    const blocked = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/assistant/sessions' }))
    expect(blocked.statusCode).toBe(409)
    expect(blocked.json().error.code).toBe('assistant_disabled')

    const settings = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/assistant/settings' }))
    expect(settings.statusCode).toBe(200)
    expect((await putSettings({ enabled: true })).statusCode).toBe(200)
    expect((await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/assistant/sessions' }))).statusCode).toBe(200)
  })
})

// ---- N2: streaming --------------------------------------------------------------------------

describe('PLAN_9 N2 — streaming turns', () => {
  const messagesOf = async (sessionId: string) => {
    const res = await app.inject(
      asActor(owner, { method: 'GET', url: `/api/v1/assistant/sessions/${sessionId}/messages` }),
    )
    return res.json().items as Array<{ role: string; content: string; finishReason: string | null }>
  }

  it('streams the user message, token deltas, the stored reply and a done frame', async () => {
    const session = await createSession({})
    const sessionId = session.json().id as string
    const stream = await openTurnStream(sessionId, 'stream me')
    expect(stream.status).toBe(200)
    expect(await stream.waitFor((t) => t.includes('event: done'))).toBe(true)

    const frames = stream.frames()
    expect(frames.map((f) => f.type)).toEqual(['message', 'delta', 'delta', 'message', 'done'])
    // frame 1 is the user's own message, already persisted
    expect(JSON.parse(frames[0]!.data).role).toBe('user')
    expect(frames.filter((f) => f.type === 'delta').map((f) => JSON.parse(f.data).text)).toEqual(['Hel', 'lo'])

    const final = JSON.parse(frames[3]!.data)
    expect(final).toMatchObject({ role: 'assistant', content: 'Hello', tokensIn: 11, tokensOut: 2 })
    expect(JSON.parse(frames[4]!.data)).toMatchObject({ aborted: false })

    // and the same turn is there after a reload
    expect((await messagesOf(sessionId)).map((m) => m.content)).toEqual(['stream me', 'Hello'])
  })

  it('keeps the partial answer when the client hangs up mid-stream', async () => {
    const session = await createSession({})
    const sessionId = session.json().id as string
    const stream = await openTurnStream(sessionId, 'SLOWSTREAM please')
    expect(await stream.waitFor((t) => t.includes('event: delta'))).toBe(true)
    stream.abort()

    // the turn finishes server-side after the socket is gone
    let stored: Awaited<ReturnType<typeof messagesOf>> = []
    for (let i = 0; i < 60 && stored.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 50))
      stored = await messagesOf(sessionId)
    }
    expect(stored.map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(stored[1]!.content).toBe('Hel')
    expect(stored[1]!.finishReason).toBe('aborted')
  })

  it('reports a provider failure as an error frame, not a dead socket', async () => {
    const broken = await createModel({
      slug: `assistant-boom-${run}`,
      name: 'Boom',
      source: { kind: 'provider', provider: 'ollama', modelId: 'boom', baseUrl: ollamaBase },
    })
    const session = await createSession({ modelId: broken.id })
    const sessionId = session.json().id as string
    const stream = await openTurnStream(sessionId, 'this will fail')
    expect(await stream.waitFor((t) => t.includes('event: error'))).toBe(true)

    const error = stream.frames().find((f) => f.type === 'error')!
    expect(JSON.parse(error.data).code).toBe('provider_error')
    // the user's message survives, so the turn can be retried
    expect((await messagesOf(sessionId)).map((m) => m.role)).toEqual(['user'])
  })
})

// ---- N3: read-only tool executor -------------------------------------------------------------

describe('PLAN_9 N3 — tools', () => {
  const messagesOf = async (sessionId: string) => {
    const res = await app.inject(
      asActor(owner, { method: 'GET', url: `/api/v1/assistant/sessions/${sessionId}/messages` }),
    )
    return res.json().items as Array<{
      role: string
      content: string
      citations: Array<{ kind: string; label: string; href?: string }>
      toolCalls: Array<{ name: string; status: string; error: string | null; durationMs: number | null }>
    }>
  }

  beforeAll(async () => {
    expect((await putSettings({ defaultModelId: ollamaModelId, maxToolCallsPerTurn: 5 })).statusCode).toBe(200)
  })

  it('publishes the tool catalogue, reads first', async () => {
    const res = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/assistant/tools' }))
    expect(res.statusCode).toBe(200)
    const items = res.json().items as Array<{ name: string; risk: string; parameters: Record<string, unknown> }>
    const reads = [
      'listDataSources',
      'getDataSourceStatus',
      'searchLogs',
      'searchTraces',
      'getTrace',
      'listServices',
      'getServiceMetrics',
      'listAlerts',
      'getAlert',
      'listModels',
      'getModelStats',
      'listDashboards',
      'listWorkflows',
    ]
    expect(items.slice(0, reads.length).map((t) => t.name)).toEqual(reads)
    // every N3 tool is still read-only by construction
    expect(items.slice(0, reads.length).every((t) => t.risk === 'read')).toBe(true)
    expect(items.find((t) => t.name === 'searchLogs')!.parameters).toMatchObject({ type: 'object' })
    // N6 appends drafts (inert, run immediately) and writes (approval required)
    expect(items.find((t) => t.name === 'draftAlertRule')!.risk).toBe('draft')
    expect(items.find((t) => t.name === 'createAlertRule')!.risk).toBe('write')
    expect(items.find((t) => t.name === 'updateModelStage')!.risk).toBe('dangerous')
  })

  it('answers from a recorded tool call and cites what it read', async () => {
    const session = await createSession({})
    const sessionId = session.json().id as string
    const res = await sendMessage(sessionId, 'USE TOOL: what models are registered?')
    expect(res.statusCode).toBe(201)

    // the second round carried the tool result back to the provider
    const second = ollamaCalls.at(-1)!
    const toolMessage = second.body.messages?.find((m) => m.role === 'tool')
    expect(toolMessage).toBeTruthy()
    expect(toolMessage!.content).toContain(`assistant-local-${run}`)
    expect(res.json().message.content).toContain('tool said')

    const stored = await messagesOf(sessionId)
    const reply = stored.at(-1)!
    expect(reply.toolCalls).toHaveLength(1)
    expect(reply.toolCalls[0]).toMatchObject({ name: 'listModels', status: 'succeeded' })
    expect(reply.citations.length).toBeGreaterThan(0)
    expect(reply.citations[0]).toMatchObject({ kind: 'model', href: '/models' })
  })

  it('recovers a tool call the model wrote as text on a tool-capable endpoint', async () => {
    const session = await createSession({})
    const sessionId = session.json().id as string
    // the endpoint advertises tool calling; the model answers with the OpenAI
    // function shape as plain content and no tool_calls — which used to be taken
    // as the final answer, printing protocol JSON at the user
    expect((await sendMessage(sessionId, 'TEXT TOOL: what models are registered?')).statusCode).toBe(201)

    const reply = (await messagesOf(sessionId)).at(-1)!
    expect(reply.toolCalls).toHaveLength(1)
    expect(reply.toolCalls[0]).toMatchObject({ name: 'listModels', status: 'succeeded' })
    // the raw call text never becomes the answer, and is not echoed back either
    expect(reply.content).not.toContain('"type":"function"')
    const second = ollamaCalls.at(-1)!
    expect(second.body.messages?.some((m) => m.role === 'tool')).toBe(true)
    expect(JSON.stringify(second.body.messages)).not.toContain('"type\\":\\"function')
  })

  it('refuses a schema placeholder as an identifier and says to look the real one up', async () => {
    const session = await createSession({})
    const sessionId = session.json().id as string
    expect((await sendMessage(sessionId, 'PLACEHOLDER TOOL: how is the model doing?')).statusCode).toBe(201)

    const reply = (await messagesOf(sessionId)).at(-1)!
    expect(reply.toolCalls[0]).toMatchObject({ name: 'getModelStats', status: 'failed' })
    expect(reply.toolCalls[0]!.error).toContain('placeholder')
    expect(reply.toolCalls[0]!.error).toContain('listModels')
  })

  it('hands an unknown tool back to the model as a failure instead of dying', async () => {
    const session = await createSession({})
    const sessionId = session.json().id as string
    expect((await sendMessage(sessionId, 'BAD TOOL: check something')).statusCode).toBe(201)

    const reply = (await messagesOf(sessionId)).at(-1)!
    expect(reply.toolCalls).toHaveLength(1)
    expect(reply.toolCalls[0]).toMatchObject({ name: 'noSuchTool', status: 'failed' })
    expect(reply.toolCalls[0]!.error).toContain('No tool named')
  })

  it('stops at the workspace tool budget and still answers', async () => {
    expect((await putSettings({ maxToolCallsPerTurn: 2 })).statusCode).toBe(200)
    const session = await createSession({})
    const sessionId = session.json().id as string
    // "LOOP TOOL" makes the mock ask for a tool on every round — the cap is what ends it
    expect((await sendMessage(sessionId, 'LOOP TOOL: keep digging')).statusCode).toBe(201)

    const reply = (await messagesOf(sessionId)).at(-1)!
    expect(reply.toolCalls).toHaveLength(2)
    expect(reply.content.length).toBeGreaterThan(0)
    // the final call was made without tools, after the budget notice
    const last = ollamaCalls.at(-1)!
    expect(last.body.tools).toBeUndefined()
    expect(last.body.messages?.at(-1)?.content).toContain('tool budget')
    expect((await putSettings({ maxToolCallsPerTurn: 5 })).statusCode).toBe(200)
  })

  it('sends no tools at all when the workspace sets the budget to zero', async () => {
    expect((await putSettings({ maxToolCallsPerTurn: 0 })).statusCode).toBe(200)
    const session = await createSession({})
    expect((await sendMessage(session.json().id as string, 'USE TOOL: anything')).statusCode).toBe(201)

    const call = ollamaCalls.at(-1)!
    expect(call.body.tools).toBeUndefined()
    expect(call.body.messages?.[0]?.content).toContain('no platform tools connected')
    expect((await putSettings({ maxToolCallsPerTurn: 5 })).statusCode).toBe(200)
  })

  it('falls back to the prompted-JSON protocol on an endpoint without native tools', async () => {
    expect((await putSettings({ allowCloudModels: true })).statusCode).toBe(200)
    const gemini = await createModel({
      slug: `assistant-gemini-${run}`,
      name: 'Prompted model',
      source: { kind: 'provider', provider: 'gemini', modelId: 'gemini-2.0-flash', apiKey: 'g-test' },
    })
    const session = await createSession({ modelId: gemini.id })
    const sessionId = session.json().id as string
    expect((await sendMessage(sessionId, 'which models exist?')).statusCode).toBe(201)

    // the catalogue was rendered into the prompt, not passed as a `tools` array
    const first = geminiCalls[0]!
    expect(JSON.stringify(first.body.systemInstruction)).toContain('reply with ONE JSON object')
    expect(first.body).not.toHaveProperty('tools')

    const reply = (await messagesOf(sessionId)).at(-1)!
    expect(reply.toolCalls).toHaveLength(1)
    expect(reply.toolCalls[0]).toMatchObject({ name: 'listModels', status: 'succeeded' })
    expect(reply.content).toContain('per the tool result')
    expect((await putSettings({ allowCloudModels: false })).statusCode).toBe(200)
  })

  it('streams the tool timeline before the answer', async () => {
    const session = await createSession({})
    const sessionId = session.json().id as string
    const stream = await openTurnStream(sessionId, 'USE TOOL: stream it')
    expect(await stream.waitFor((t) => t.includes('event: done'))).toBe(true)

    const types = stream.frames().map((f) => f.type)
    expect(types).toContain('tool_call')
    expect(types).toContain('tool_result')
    // evidence first, answer after
    expect(types.indexOf('tool_result')).toBeLessThan(types.lastIndexOf('delta'))

    const call = stream.frames().find((f) => f.type === 'tool_call')!
    expect(JSON.parse(call.data)).toMatchObject({ name: 'listModels' })
    const result = stream.frames().find((f) => f.type === 'tool_result')!
    expect(JSON.parse(result.data)).toMatchObject({ name: 'listModels', status: 'succeeded' })
  })
})

// ---- N7: scoped sessions ------------------------------------------------------------------------

describe('PLAN_9 N7 — scoped sessions', () => {
  const messagesOf = async (sessionId: string) => {
    const res = await app.inject(
      asActor(owner, { method: 'GET', url: `/api/v1/assistant/sessions/${sessionId}/messages` }),
    )
    return res.json().items as Array<{
      role: string
      content: string
      toolCalls: Array<{ name: string; status: string; error: string | null }>
    }>
  }

  beforeAll(async () => {
    expect((await putSettings({ defaultModelId: ollamaModelId, maxToolCallsPerTurn: 5 })).statusCode).toBe(200)
  })

  it('narrows the tool catalogue to the scope', async () => {
    const all = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/assistant/tools' }))
    const scoped = await app.inject(
      asActor(owner, { method: 'GET', url: '/api/v1/assistant/tools?scope=alert' }),
    )
    const names = (res: typeof scoped) => (res.json().items as Array<{ name: string }>).map((t) => t.name)

    expect(names(all)).toContain('listClusters')
    // the alert drawer keeps the alert reads and the cross-cutting core, and drops
    // the Kubernetes fleet it has no business offering
    expect(names(scoped)).toEqual(expect.arrayContaining(['getAlert', 'searchLogs', 'getServiceMetrics']))
    expect(names(scoped)).not.toContain('listClusters')
    expect(names(scoped).length).toBeLessThan(names(all).length)
  })

  it('publishes the scope catalogue with each scope\'s first read', async () => {
    const res = await app.inject(asActor(owner, { method: 'GET', url: '/api/v1/assistant/scopes' }))
    expect(res.statusCode).toBe(200)
    const items = res.json().items as Array<{ kind: string; label: string; brief: string | null; tools: string[] }>
    const application = items.find((s) => s.kind === 'application')!
    expect(application).toMatchObject({ label: 'application', brief: 'getApplication' })
    expect(application.tools).toContain('listAppFailures')
    // an unscoped session narrows nothing
    expect(items.find((s) => s.kind === 'global')!.brief).toBeNull()
  })

  it('reads the subject before the model speaks, and records it as a tool call', async () => {
    const session = await createSession({
      mode: 'model_registry',
      scope: { kind: 'model', id: `assistant-local-${run}`, label: 'Local assistant model' },
    })
    const sessionId = session.json().id as string
    expect((await sendMessage(sessionId, 'is this model healthy?')).statusCode).toBe(201)

    // the brief is in the system prompt of the very first provider round
    const first = ollamaCalls.at(-1)!
    const system = first.body.messages?.[0]?.content ?? ''
    expect(system).toContain('Current state of this registered model')
    expect(system).toContain('scoped to one registered model')

    // and it is evidence like any other: recorded, timelined, auditable
    const reply = (await messagesOf(sessionId)).at(-1)!
    expect(reply.toolCalls.map((c) => c.name)).toContain('getModelStats')
  })

  it('refuses a tool the scope does not offer, and says which it has', async () => {
    const session = await createSession({
      scope: { kind: 'datasource', id: '00000000-0000-4000-8000-000000000000', label: 'a connector' },
    })
    const sessionId = session.json().id as string
    // the mock asks for listModels, which a connector drawer does not offer
    expect((await sendMessage(sessionId, 'USE TOOL: what models are registered?')).statusCode).toBe(201)

    const reply = (await messagesOf(sessionId)).at(-1)!
    const refused = reply.toolCalls.find((c) => c.name === 'listModels')!
    expect(refused.status).toBe('failed')
    expect(refused.error).toContain('not available in this conversation')
    expect(refused.error).toContain('getDataSourceStatus')
  })

  it('finds the conversation about one subject instead of starting another', async () => {
    const scope = { kind: 'alert' as const, id: `alert-${run}`, label: 'Checkout error rate' }
    const created = await createSession({ scope })
    const sessionId = created.json().id as string
    await createSession({ scope: { kind: 'alert' as const, id: `other-${run}` } })

    const res = await app.inject(
      asActor(owner, { method: 'GET', url: `/api/v1/assistant/sessions?scopeKind=alert&scopeId=${scope.id}` }),
    )
    const items = res.json().items as Array<{ id: string; scope: { kind: string; id: string } | null }>
    expect(items.map((s) => s.id)).toEqual([sessionId])
    expect(items[0]!.scope).toMatchObject(scope)
  })

  it('refuses to convert a session into a different kind of scope', async () => {
    const created = await createSession({ scope: { kind: 'alert', id: `alert-${run}-immutable` } })
    const sessionId = created.json().id as string

    const sameKind = await app.inject(
      asActor(owner, {
        method: 'PATCH',
        url: `/api/v1/assistant/sessions/${sessionId}`,
        payload: { scope: { kind: 'alert', id: `alert-${run}-moved` } },
      }),
    )
    expect(sameKind.statusCode).toBe(200)
    expect(sameKind.json().scope).toMatchObject({ id: `alert-${run}-moved` })

    const otherKind = await app.inject(
      asActor(owner, {
        method: 'PATCH',
        url: `/api/v1/assistant/sessions/${sessionId}`,
        payload: { scope: { kind: 'cluster', id: 'prod' } },
      }),
    )
    expect(otherKind.statusCode).toBe(409)
    expect(otherKind.json().error.code).toBe('scope_kind_immutable')
  })
})

// ---- N3: executor guards (unit) ----------------------------------------------------------------

describe('PLAN_9 N3 — result guards', () => {
  it('redacts credential-shaped keys, truncates long strings and caps arrays', () => {
    const clamped = redactAndClamp({
      name: 'ok',
      password: 'hunter2',
      nested: { apiKey: 'sk-live', ciphertext: 'x', note: 'a'.repeat(5_000) },
      rows: Array.from({ length: 250 }, (_, i) => ({ i })),
    }) as {
      name: string
      password: string
      nested: { apiKey: string; ciphertext: string; note: string }
      rows: unknown[]
    }
    expect(clamped.name).toBe('ok')
    expect(clamped.password).toBe('[redacted]')
    expect(clamped.nested.apiKey).toBe('[redacted]')
    expect(clamped.nested.ciphertext).toBe('[redacted]')
    expect(clamped.nested.note).toContain('[truncated]')
    expect(clamped.nested.note.length).toBeLessThan(5_000)
    // capped, plus one line saying how much was dropped — never a silent cut
    expect(clamped.rows).toHaveLength(config.ASSISTANT_MAX_TOOL_RESULTS + 1)
    expect(clamped.rows.at(-1)).toContain('more items omitted')
  })

  it('clamps to the WORKSPACE numbers when it has them, and to the deployment when it does not', () => {
    const settings = {
      toolStringLimit: 10,
      maxToolResultRows: 2,
      maxToolOutputBytes: 5_000,
    } as Parameters<typeof toolLimitsFor>[0]
    const limits = toolLimitsFor(settings)
    expect(limits).toEqual({ stringLimit: 10, maxResults: 2, maxOutputBytes: 5_000 })

    const clamped = redactAndClamp(
      { note: 'a'.repeat(100), rows: [1, 2, 3, 4] },
      limits,
    ) as { note: string; rows: unknown[] }
    expect(clamped.note).toBe('a'.repeat(10) + '…[truncated]')
    expect(clamped.rows).toHaveLength(3) // 2 rows + the line saying 2 were dropped
    expect(clamped.rows.at(-1)).toBe('2 more items omitted')

    // null on every column is what a workspace that never opened the drawer has,
    // and it must land exactly on the deployment's own env values
    const inherited = toolLimitsFor({
      toolStringLimit: null,
      maxToolResultRows: null,
      maxToolOutputBytes: null,
    } as Parameters<typeof toolLimitsFor>[0])
    expect(inherited).toEqual(deploymentToolLimits())
    expect(inherited).toEqual({
      stringLimit: config.ASSISTANT_TOOL_STRING_LIMIT,
      maxResults: config.ASSISTANT_MAX_TOOL_RESULTS,
      maxOutputBytes: config.ASSISTANT_MAX_TOOL_OUTPUT_BYTES,
    })

    // one column set, two inherited — the fallback is per field, not all-or-nothing
    const mixed = toolLimitsFor({
      toolStringLimit: null,
      maxToolResultRows: 7,
      maxToolOutputBytes: null,
    } as Parameters<typeof toolLimitsFor>[0])
    expect(mixed.maxResults).toBe(7)
    expect(mixed.stringLimit).toBe(config.ASSISTANT_TOOL_STRING_LIMIT)
  })

  it('parses only a strict single-object tool call', () => {
    expect(parsePromptedToolCall('{"tool":"listAlerts","input":{"status":"active"}}')).toMatchObject({
      name: 'listAlerts',
      arguments: { status: 'active' },
    })
    expect(parsePromptedToolCall('```json\n{"tool":"listModels"}\n```')).toMatchObject({
      name: 'listModels',
      arguments: {},
    })
    expect(parsePromptedToolCall('Sure! {"tool":"listModels"}')).toBeNull()
    expect(parsePromptedToolCall('{"tool": 12}')).toBeNull()
    expect(parsePromptedToolCall('plain prose answer')).toBeNull()
  })

  it('reads the other shapes a model writes a tool call in', () => {
    // the exact reply that used to be printed at the user as an answer
    expect(
      parsePromptedToolCall('{"type":"function","name":"getAppLogs","parameters":{"app":"checkout"}}'),
    ).toMatchObject({ name: 'getAppLogs', arguments: { app: 'checkout' } })

    // OpenAI wire format: arguments as a JSON *string*
    expect(parsePromptedToolCall('{"name":"searchLogs","arguments":"{\\"q\\":\\"timeout\\"}"}')).toMatchObject({
      name: 'searchLogs',
      arguments: { q: 'timeout' },
    })

    // nested under `function`
    expect(
      parsePromptedToolCall('{"function":{"name":"listServices","arguments":{"env":"production"}}}'),
    ).toMatchObject({ name: 'listServices', arguments: { env: 'production' } })

    // `function` is the wrapper marker, never a tool name
    expect(parsePromptedToolCall('{"type":"function","parameters":{}}')).toBeNull()
    // an object that names nothing is still not a call
    expect(parsePromptedToolCall('{"status":"ok"}')).toBeNull()
  })
})
