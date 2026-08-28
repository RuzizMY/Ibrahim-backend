import { config } from '../../config.js'
import { AppError } from '../../lib/errors.js'
import { assertModelEndpoint } from './egress.js'
import { providerMeta, resolveBaseUrl } from './providers.js'
import type { ProviderKind, SchemaField } from './schemas.js'

/**
 * §16.2 provider prediction drivers: one interface, per-provider request/response
 * mapping. Credentials arrive resolved from the vault by the caller — drivers
 * never touch storage. Upstream failures map to a 502 `provider_error` envelope.
 * The registry is mutable so tests can swap fakes.
 *
 * Every driver resolves its endpoint through `resolveBaseUrl`, so a model can
 * point at a self-hosted Ollama / vLLM / gateway instead of the vendor default.
 */

export interface ProbeContext {
  /** per-model endpoint override; null → the provider default from config */
  baseUrl: string | null
  apiKey: string | null
  timeoutMs: number
}

export interface PredictContext extends ProbeContext {
  /** provider-side model identifier (e.g. gpt-4o-mini, llama3.1:8b, a deployment name) */
  modelId: string
  /** validated inputs per the model's declared SchemaField[] */
  inputs: Record<string, unknown>
  /** declared output schema the raw provider response is mapped onto */
  outputs: SchemaField[]
}

// ---- chat call shape (PLAN_9 N0) --------------------------------------------------
//
// `predict` collapses a call into one user message against a declared input/output
// schema; the assistant needs a conversation, a system prompt, tool calls, token
// counts and streaming. Same driver registry, same vault credential, same egress
// guard — a second call shape, not a second stack (PLAN_9_IMPLT §2).

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool'

export interface ChatToolCall {
  /** provider call id where one exists, otherwise synthesized per turn */
  id: string
  name: string
  arguments: Record<string, unknown>
}

export interface ChatMessage {
  role: ChatRole
  content: string
  /** assistant turn that asked for tools */
  toolCalls?: ChatToolCall[]
  /** role 'tool': the call this result answers */
  toolCallId?: string
  name?: string
}

export interface ChatToolDefinition {
  name: string
  description?: string
  /** JSON Schema for the arguments object */
  parameters: Record<string, unknown>
}

export interface ChatUsage {
  inputTokens: number
  outputTokens: number
}

export interface ChatResult {
  content: string
  toolCalls?: ChatToolCall[]
  usage?: ChatUsage
  finishReason?: string
}

/** Stream frames: text as it arrives, then exactly one terminal `done` carrying the whole turn. */
export type ChatDelta = { type: 'content'; text: string } | { type: 'done'; result: ChatResult }

export interface ChatContext extends ProbeContext {
  modelId: string
  messages: ChatMessage[]
  tools?: ChatToolDefinition[]
  temperature?: number
  maxTokens?: number
  /** caller cancellation (client disconnect, stop button) */
  signal?: AbortSignal
}

// ---- embedding call shape (PLAN_9 N4) ---------------------------------------------
//
// Third call shape on the same driver, for the same reason `chat` is one: the
// registry row, the vault credential, the endpoint override and the egress guard
// are already right — only the wire body differs.

export interface EmbedContext extends ProbeContext {
  modelId: string
  /** one request, many chunks — batching is the whole point of this path */
  input: string[]
}

export interface EmbedResult {
  /** one vector per input, in input order */
  embeddings: number[][]
  usage?: ChatUsage
}

export interface PredictionDriver {
  predict(ctx: PredictContext): Promise<Record<string, unknown>>
  /** Connectivity probe + model picker. Absent when the endpoint cannot enumerate models. */
  listModels?(ctx: ProbeContext): Promise<string[]>
  /** PLAN_9 N0 — multi-turn conversation. Absent → the provider catalog says `supportsChat: false`. */
  chat?(ctx: ChatContext): Promise<ChatResult>
  /** Token streaming. Absent → the caller falls back to `chat()` and emits one frame. */
  chatStream?(ctx: ChatContext): AsyncIterable<ChatDelta>
  /** PLAN_9 N4 — text → vector. Absent → the catalog says `supportsEmbeddings: false`. */
  embed?(ctx: EmbedContext): Promise<EmbedResult>
}

const providerError = (message: string, details?: Record<string, unknown>) =>
  new AppError('provider_error', message, 502, details)

function requireKey(kind: ProviderKind, ctx: ProbeContext): string {
  if (!ctx.apiKey) {
    throw new AppError('missing_credentials', `Provider "${kind}" needs an API key`, 409)
  }
  return ctx.apiKey
}

/** Auth header only when a key exists — self-hosted endpoints usually have none. */
function optionalKey(ctx: ProbeContext, header: (key: string) => Record<string, string>): Record<string, string> {
  return ctx.apiKey ? header(ctx.apiKey) : {}
}

/** Key handling per the catalog: `required` throws without one, the rest pass it through when set. */
function authHeaders(
  kind: ProviderKind,
  ctx: ProbeContext,
  header: (key: string) => Record<string, string>,
): Record<string, string> {
  return providerMeta(kind).auth === 'required' ? header(requireKey(kind, ctx)) : optionalKey(ctx, header)
}

const bearer = (key: string) => ({ authorization: `Bearer ${key}` })

/** Single string input → that value verbatim; anything else → JSON of all inputs. */
export function primaryText(inputs: Record<string, unknown>): string {
  const values = Object.values(inputs)
  if (values.length === 1 && typeof values[0] === 'string') return values[0]
  return JSON.stringify(inputs)
}

/**
 * Provider raw result → declared `outputs` schema: object responses keep the
 * declared keys they carry; scalar/array (or disjoint) responses land under the
 * first declared field; no declared fields passes the payload through.
 */
export function mapOutputs(declared: SchemaField[], raw: unknown): Record<string, unknown> {
  if (declared.length === 0) {
    return typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : { result: raw }
  }
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>
    const out: Record<string, unknown> = {}
    let matched = false
    for (const field of declared) {
      if (field.name in obj) {
        out[field.name] = obj[field.name]
        matched = true
      }
    }
    if (matched) return out
  }
  return { [declared[0]!.name]: raw }
}

const MAX_REDIRECTS = 3

interface ProviderInit {
  method?: string
  headers: Record<string, string>
  body?: string
  /** caller-owned cancellation, combined with the wall-clock cap */
  signal?: AbortSignal
}

/**
 * Every hop — the first one included — passes `assertModelEndpoint`, so neither
 * the configured endpoint nor a redirect from it can reach cloud metadata.
 *
 * Returns the raw `Response` so both the buffered path (`providerFetch`) and the
 * streaming path (`openProviderStream`) share exactly one guard (PLAN_9 G3).
 */
async function providerRequest(url: string, init: ProviderInit, timeoutMs: number): Promise<Response> {
  let target = url
  let res: Response
  for (let hop = 0; ; hop++) {
    const checked = await assertModelEndpoint(target)
    const timeout = AbortSignal.timeout(timeoutMs)
    try {
      res = await fetch(checked, {
        method: init.method ?? 'POST',
        headers: { 'content-type': 'application/json', ...init.headers },
        body: init.body,
        redirect: 'manual',
        signal: init.signal ? AbortSignal.any([timeout, init.signal]) : timeout,
      })
    } catch (err) {
      const timedOut = (err as Error).name === 'TimeoutError' || (err as Error).name === 'AbortError'
      throw providerError(timedOut ? 'Provider request timed out' : 'Provider unreachable', {
        cause: (err as Error).message,
      })
    }
    const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null
    if (!location) return res
    if (hop >= MAX_REDIRECTS) throw providerError(`Provider redirected more than ${MAX_REDIRECTS} times`)
    await res.body?.cancel()
    target = new URL(location, checked).toString()
  }
}

async function providerFetch(url: string, init: ProviderInit, timeoutMs: number): Promise<unknown> {
  const res = await providerRequest(url, init, timeoutMs)
  const text = await res.text()
  if (!res.ok) {
    throw providerError(`Provider returned ${res.status}`, { status: res.status, body: text.slice(0, 2_000) })
  }
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

const providerGet = (url: string, headers: Record<string, string>, timeoutMs: number) =>
  providerFetch(url, { method: 'GET', headers }, timeoutMs)

/**
 * The one streaming entry point (PLAN_9 G3). It goes through `providerRequest`,
 * so the link-local guard and per-hop redirect re-check apply to the stream path
 * exactly as they do to the buffered one — no driver can open a socket without it.
 */
async function openProviderStream(url: string, init: ProviderInit, timeoutMs: number): Promise<Response> {
  const res = await providerRequest(
    url,
    { ...init, headers: { accept: 'text/event-stream', ...init.headers } },
    timeoutMs,
  )
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw providerError(`Provider returned ${res.status}`, { status: res.status, body: body.slice(0, 2_000) })
  }
  if (!res.body) throw providerError('Provider returned an empty stream')
  return res
}

/** Byte stream → complete lines; a chunk boundary mid-line is buffered, not dropped. */
async function* streamLines(res: Response): AsyncGenerator<string> {
  const decoder = new TextDecoder()
  let buffer = ''
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true })
    let nl = buffer.indexOf('\n')
    while (nl >= 0) {
      yield buffer.slice(0, nl).replace(/\r$/, '')
      buffer = buffer.slice(nl + 1)
      nl = buffer.indexOf('\n')
    }
  }
  buffer += decoder.decode()
  if (buffer.trim()) yield buffer
}

/** SSE `data:` payloads as parsed JSON — comments, keepalives and `[DONE]` dropped. */
async function* sseData(res: Response): AsyncGenerator<Record<string, unknown>> {
  for await (const line of streamLines(res)) {
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    try {
      const parsed: unknown = JSON.parse(payload)
      if (parsed && typeof parsed === 'object') yield parsed as Record<string, unknown>
    } catch {
      // a partial frame is not fatal — the next line carries the rest
    }
  }
}

/** NDJSON stream (Ollama): one JSON object per line. */
async function* ndjson(res: Response): AsyncGenerator<Record<string, unknown>> {
  for await (const line of streamLines(res)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object') yield parsed as Record<string, unknown>
    } catch {
      // ignore
    }
  }
}

/** Tool arguments arrive as an object (Ollama) or a JSON string (OpenAI); never trust either. */
function parseToolArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>
  if (typeof raw !== 'string' || raw.trim() === '') return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

const usageOf = (input: unknown, output: unknown): ChatUsage | undefined =>
  typeof input === 'number' || typeof output === 'number'
    ? { inputTokens: typeof input === 'number' ? input : 0, outputTokens: typeof output === 'number' ? output : 0 }
    : undefined

/**
 * A vector that is short, ragged or non-numeric is worse than no vector: it would
 * be stored, indexed and silently ranked against everything else. Every embedding
 * driver funnels through here so the failure is a 502 at the source instead.
 */
function assertVectors(raw: Array<unknown>, expected: number): number[][] {
  if (raw.length !== expected) {
    throw providerError(`Provider returned ${raw.length} embeddings for ${expected} inputs`)
  }
  return raw.map((vector, i) => {
    if (!Array.isArray(vector) || vector.length === 0 || vector.some((n) => typeof n !== 'number' || !isFinite(n))) {
      throw providerError(`Provider returned a malformed embedding for input ${i}`)
    }
    return vector as number[]
  })
}

/** OpenAI `GET /v1/models` shape, shared by every compatible gateway. */
const openAiModelIds = (raw: unknown): string[] =>
  ((raw as { data?: Array<{ id?: string }> }).data ?? [])
    .map((m) => m.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0)

// ---- OpenAI-compatible family ------------------------------------------------------

interface OpenAiToolCallWire {
  id?: string
  index?: number
  function?: { name?: string; arguments?: string }
}

interface OpenAiChatWire {
  choices?: Array<{
    message?: { content?: string | null; tool_calls?: OpenAiToolCallWire[] }
    delta?: { content?: string | null; tool_calls?: OpenAiToolCallWire[] }
    finish_reason?: string | null
  }>
  usage?: { prompt_tokens?: number; completion_tokens?: number }
}

/** Tool results are a distinct role; an assistant turn that asked for tools replays its call ids. */
function openAiMessages(messages: ChatMessage[]): unknown[] {
  return messages.map((m) => {
    if (m.role === 'tool') return { role: 'tool', tool_call_id: m.toolCallId ?? m.name ?? '', content: m.content }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      return {
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.arguments) },
        })),
      }
    }
    return { role: m.role, content: m.content }
  })
}

const openAiChatBody = (ctx: ChatContext, stream: boolean) => ({
  model: ctx.modelId,
  messages: openAiMessages(ctx.messages),
  stream,
  ...(stream ? { stream_options: { include_usage: true } } : {}),
  ...(ctx.temperature !== undefined ? { temperature: ctx.temperature } : {}),
  ...(ctx.maxTokens !== undefined ? { max_tokens: ctx.maxTokens } : {}),
  ...(ctx.tools?.length
    ? {
        tools: ctx.tools.map((t) => ({
          type: 'function',
          function: { name: t.name, description: t.description, parameters: t.parameters },
        })),
      }
    : {}),
})

const openAiToolCalls = (calls: OpenAiToolCallWire[] | undefined): ChatToolCall[] | undefined =>
  calls?.length
    ? calls.map((c, i) => ({
        id: c.id ?? `call_${i}`,
        name: c.function?.name ?? '',
        arguments: parseToolArgs(c.function?.arguments),
      }))
    : undefined

/**
 * `POST {base}/v1/chat/completions` + `GET {base}/v1/models` — OpenAI itself,
 * Groq, Together, OpenRouter, DeepSeek, Mistral, xAI, and any BYO endpoint
 * (vLLM, LM Studio, llama.cpp, LiteLLM, TGI) under `openai_compatible`.
 */
function openAiCompatibleDriver(kind: ProviderKind): PredictionDriver {
  return {
    async predict(ctx) {
      const raw = (await providerFetch(
        `${resolveBaseUrl(kind, ctx.baseUrl)}/v1/chat/completions`,
        {
          headers: authHeaders(kind, ctx, bearer),
          body: JSON.stringify({ model: ctx.modelId, messages: [{ role: 'user', content: primaryText(ctx.inputs) }] }),
        },
        ctx.timeoutMs,
      )) as { choices?: Array<{ message?: { content?: string } }> }
      return mapOutputs(ctx.outputs, raw.choices?.[0]?.message?.content ?? raw)
    },
    async listModels(ctx) {
      return openAiModelIds(
        await providerGet(`${resolveBaseUrl(kind, ctx.baseUrl)}/v1/models`, authHeaders(kind, ctx, bearer), ctx.timeoutMs),
      )
    },
    async chat(ctx) {
      const raw = (await providerFetch(
        `${resolveBaseUrl(kind, ctx.baseUrl)}/v1/chat/completions`,
        {
          headers: authHeaders(kind, ctx, bearer),
          body: JSON.stringify(openAiChatBody(ctx, false)),
          signal: ctx.signal,
        },
        ctx.timeoutMs,
      )) as OpenAiChatWire
      const choice = raw.choices?.[0]
      return {
        content: choice?.message?.content ?? '',
        toolCalls: openAiToolCalls(choice?.message?.tool_calls),
        usage: usageOf(raw.usage?.prompt_tokens, raw.usage?.completion_tokens),
        finishReason: choice?.finish_reason ?? undefined,
      }
    },
    async *chatStream(ctx) {
      const res = await openProviderStream(
        `${resolveBaseUrl(kind, ctx.baseUrl)}/v1/chat/completions`,
        {
          headers: authHeaders(kind, ctx, bearer),
          body: JSON.stringify(openAiChatBody(ctx, true)),
          signal: ctx.signal,
        },
        ctx.timeoutMs,
      )
      let content = ''
      let usage: ChatUsage | undefined
      let finishReason: string | undefined
      // tool-call fragments arrive split across frames, keyed by `index`
      const pending = new Map<number, { id?: string; name: string; args: string }>()
      for await (const frame of sseData(res)) {
        const wire = frame as OpenAiChatWire
        const choice = wire.choices?.[0]
        const text = choice?.delta?.content
        if (text) {
          content += text
          yield { type: 'content', text }
        }
        for (const call of choice?.delta?.tool_calls ?? []) {
          const slot = pending.get(call.index ?? 0) ?? { name: '', args: '' }
          if (call.id) slot.id = call.id
          if (call.function?.name) slot.name = call.function.name
          if (call.function?.arguments) slot.args += call.function.arguments
          pending.set(call.index ?? 0, slot)
        }
        if (choice?.finish_reason) finishReason = choice.finish_reason
        usage = usageOf(wire.usage?.prompt_tokens, wire.usage?.completion_tokens) ?? usage
      }
      const toolCalls = [...pending.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([i, slot]) => ({ id: slot.id ?? `call_${i}`, name: slot.name, arguments: parseToolArgs(slot.args) }))
      yield {
        type: 'done',
        result: { content, toolCalls: toolCalls.length ? toolCalls : undefined, usage, finishReason },
      }
    },
    async embed(ctx) {
      const raw = (await providerFetch(
        `${resolveBaseUrl(kind, ctx.baseUrl)}/v1/embeddings`,
        {
          headers: authHeaders(kind, ctx, bearer),
          body: JSON.stringify({ model: ctx.modelId, input: ctx.input }),
        },
        ctx.timeoutMs,
      )) as {
        data?: Array<{ embedding?: unknown; index?: number }>
        usage?: { prompt_tokens?: number; total_tokens?: number }
      }
      // `index` is authoritative: a gateway is free to return the batch out of order
      const ordered = [...(raw.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      return {
        embeddings: assertVectors(ordered.map((d) => d.embedding), ctx.input.length),
        usage: usageOf(raw.usage?.prompt_tokens, 0),
      }
    },
  }
}

interface AnthropicBlock {
  type?: string
  text?: string
  id?: string
  name?: string
  input?: unknown
}

const anthropicHeaders = (key: string) => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01' })

/**
 * `/v1/messages` takes the system prompt as a top-level field, not a message, and
 * carries tool results as blocks inside a user turn.
 */
function anthropicBody(ctx: ChatContext, stream: boolean): Record<string, unknown> {
  const system = ctx.messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n\n')
  const messages: unknown[] = []
  for (const m of ctx.messages) {
    if (m.role === 'system') continue
    if (m.role === 'tool') {
      messages.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: m.toolCallId ?? '', content: m.content }],
      })
      continue
    }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      messages.push({
        role: 'assistant',
        content: [
          ...(m.content ? [{ type: 'text', text: m.content }] : []),
          ...m.toolCalls.map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: c.arguments })),
        ],
      })
      continue
    }
    messages.push({ role: m.role, content: m.content })
  }
  return {
    model: ctx.modelId,
    max_tokens: ctx.maxTokens ?? 4_096,
    messages,
    ...(stream ? { stream: true } : {}),
    ...(system ? { system } : {}),
    ...(ctx.temperature !== undefined ? { temperature: ctx.temperature } : {}),
    ...(ctx.tools?.length
      ? { tools: ctx.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })) }
      : {}),
  }
}

const anthropicDriver: PredictionDriver = {
  async predict(ctx) {
    const key = requireKey('anthropic', ctx)
    const raw = (await providerFetch(
      `${resolveBaseUrl('anthropic', ctx.baseUrl)}/v1/messages`,
      {
        headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: ctx.modelId,
          max_tokens: 1024,
          messages: [{ role: 'user', content: primaryText(ctx.inputs) }],
        }),
      },
      ctx.timeoutMs,
    )) as { content?: Array<{ text?: string }> }
    return mapOutputs(ctx.outputs, raw.content?.[0]?.text ?? raw)
  },
  async listModels(ctx) {
    const key = requireKey('anthropic', ctx)
    const raw = await providerGet(
      `${resolveBaseUrl('anthropic', ctx.baseUrl)}/v1/models?limit=100`,
      anthropicHeaders(key),
      ctx.timeoutMs,
    )
    return openAiModelIds(raw)
  },
  async chat(ctx) {
    const key = requireKey('anthropic', ctx)
    const raw = (await providerFetch(
      `${resolveBaseUrl('anthropic', ctx.baseUrl)}/v1/messages`,
      { headers: anthropicHeaders(key), body: JSON.stringify(anthropicBody(ctx, false)), signal: ctx.signal },
      ctx.timeoutMs,
    )) as {
      content?: AnthropicBlock[]
      stop_reason?: string
      usage?: { input_tokens?: number; output_tokens?: number }
    }
    const blocks = raw.content ?? []
    const toolCalls = blocks
      .filter((b) => b.type === 'tool_use')
      .map((b, i) => ({ id: b.id ?? `call_${i}`, name: b.name ?? '', arguments: parseToolArgs(b.input) }))
    return {
      content: blocks
        .filter((b) => b.type === 'text')
        .map((b) => b.text ?? '')
        .join(''),
      toolCalls: toolCalls.length ? toolCalls : undefined,
      usage: usageOf(raw.usage?.input_tokens, raw.usage?.output_tokens),
      finishReason: raw.stop_reason,
    }
  },
  async *chatStream(ctx) {
    const key = requireKey('anthropic', ctx)
    const res = await openProviderStream(
      `${resolveBaseUrl('anthropic', ctx.baseUrl)}/v1/messages`,
      { headers: anthropicHeaders(key), body: JSON.stringify(anthropicBody(ctx, true)), signal: ctx.signal },
      ctx.timeoutMs,
    )
    let content = ''
    let inputTokens: number | undefined
    let outputTokens: number | undefined
    let finishReason: string | undefined
    // tool_use blocks stream their input as concatenated JSON fragments, by block index
    const pending = new Map<number, { id: string; name: string; args: string }>()
    for await (const frame of sseData(res)) {
      const event = frame as {
        type?: string
        index?: number
        delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string }
        content_block?: AnthropicBlock
        message?: { usage?: { input_tokens?: number; output_tokens?: number } }
        usage?: { output_tokens?: number }
      }
      switch (event.type) {
        case 'message_start':
          inputTokens = event.message?.usage?.input_tokens ?? inputTokens
          break
        case 'content_block_start':
          if (event.content_block?.type === 'tool_use') {
            pending.set(event.index ?? 0, {
              id: event.content_block.id ?? `call_${event.index ?? 0}`,
              name: event.content_block.name ?? '',
              args: '',
            })
          }
          break
        case 'content_block_delta': {
          if (event.delta?.type === 'text_delta' && event.delta.text) {
            content += event.delta.text
            yield { type: 'content', text: event.delta.text }
          }
          if (event.delta?.type === 'input_json_delta') {
            const slot = pending.get(event.index ?? 0)
            if (slot) slot.args += event.delta.partial_json ?? ''
          }
          break
        }
        case 'message_delta':
          outputTokens = event.usage?.output_tokens ?? outputTokens
          finishReason = event.delta?.stop_reason ?? finishReason
          break
        default:
          break
      }
    }
    const toolCalls = [...pending.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, slot]) => ({ id: slot.id, name: slot.name, arguments: parseToolArgs(slot.args) }))
    yield {
      type: 'done',
      result: {
        content,
        toolCalls: toolCalls.length ? toolCalls : undefined,
        usage: usageOf(inputTokens, outputTokens),
        finishReason,
      },
    }
  },
}

interface OllamaChatWire {
  message?: { content?: string; tool_calls?: Array<{ function?: { name?: string; arguments?: unknown } }> }
  prompt_eval_count?: number
  eval_count?: number
  done?: boolean
  done_reason?: string
}

/** Ollama has no per-call token caps or sampling fields — they live under `options`. */
function ollamaBody(ctx: ChatContext, stream: boolean): Record<string, unknown> {
  const options: Record<string, unknown> = {}
  if (ctx.temperature !== undefined) options.temperature = ctx.temperature
  if (ctx.maxTokens !== undefined) options.num_predict = ctx.maxTokens
  // without this Ollama serves its own tiny default window and front-truncates the
  // prompt, which deletes the system prompt + tool definitions before the model sees them
  options.num_ctx = config.OLLAMA_NUM_CTX
  return {
    model: ctx.modelId,
    messages: ctx.messages.map((m) => {
      if (m.role === 'tool') return { role: 'tool', content: m.content, ...(m.name ? { name: m.name } : {}) }
      if (m.role === 'assistant' && m.toolCalls?.length) {
        return {
          role: 'assistant',
          content: m.content,
          tool_calls: m.toolCalls.map((c) => ({ function: { name: c.name, arguments: c.arguments } })),
        }
      }
      return { role: m.role, content: m.content }
    }),
    stream,
    ...(Object.keys(options).length > 0 ? { options } : {}),
    ...(ctx.tools?.length
      ? {
          tools: ctx.tools.map((t) => ({
            type: 'function',
            function: { name: t.name, description: t.description, parameters: t.parameters },
          })),
        }
      : {}),
  }
}

/** Ollama returns tool calls without ids — synthesize stable ones per turn. */
const ollamaToolCalls = (wire: OllamaChatWire): ChatToolCall[] | undefined =>
  wire.message?.tool_calls?.length
    ? wire.message.tool_calls.map((c, i) => ({
        id: `call_${i}`,
        name: c.function?.name ?? '',
        arguments: parseToolArgs(c.function?.arguments),
      }))
    : undefined

/** Native Ollama API (`/api/chat`, `/api/tags`) — works on every version, unlike its /v1 shim. */
const ollamaDriver: PredictionDriver = {
  async predict(ctx) {
    const raw = (await providerFetch(
      `${resolveBaseUrl('ollama', ctx.baseUrl)}/api/chat`,
      {
        headers: optionalKey(ctx, bearer),
        body: JSON.stringify({
          model: ctx.modelId,
          messages: [{ role: 'user', content: primaryText(ctx.inputs) }],
          stream: false,
        }),
      },
      ctx.timeoutMs,
    )) as { message?: { content?: string }; response?: string }
    return mapOutputs(ctx.outputs, raw.message?.content ?? raw.response ?? raw)
  },
  async listModels(ctx) {
    const raw = (await providerGet(
      `${resolveBaseUrl('ollama', ctx.baseUrl)}/api/tags`,
      optionalKey(ctx, bearer),
      ctx.timeoutMs,
    )) as { models?: Array<{ name?: string; model?: string }> }
    return (raw.models ?? [])
      .map((m) => m.name ?? m.model)
      .filter((n): n is string => typeof n === 'string' && n.length > 0)
  },
  async chat(ctx) {
    const raw = (await providerFetch(
      `${resolveBaseUrl('ollama', ctx.baseUrl)}/api/chat`,
      { headers: optionalKey(ctx, bearer), body: JSON.stringify(ollamaBody(ctx, false)), signal: ctx.signal },
      ctx.timeoutMs,
    )) as OllamaChatWire
    return {
      content: raw.message?.content ?? '',
      toolCalls: ollamaToolCalls(raw),
      usage: usageOf(raw.prompt_eval_count, raw.eval_count),
      finishReason: raw.done_reason,
    }
  },
  async *chatStream(ctx) {
    const res = await openProviderStream(
      `${resolveBaseUrl('ollama', ctx.baseUrl)}/api/chat`,
      { headers: optionalKey(ctx, bearer), body: JSON.stringify(ollamaBody(ctx, true)), signal: ctx.signal },
      ctx.timeoutMs,
    )
    let content = ''
    let toolCalls: ChatToolCall[] | undefined
    let usage: ChatUsage | undefined
    let finishReason: string | undefined
    // NDJSON, not SSE: one JSON object per line, the last one carrying the counts
    for await (const frame of ndjson(res)) {
      const wire = frame as OllamaChatWire
      const text = wire.message?.content
      if (text) {
        content += text
        yield { type: 'content', text }
      }
      toolCalls = ollamaToolCalls(wire) ?? toolCalls
      usage = usageOf(wire.prompt_eval_count, wire.eval_count) ?? usage
      finishReason = wire.done_reason ?? finishReason
    }
    yield { type: 'done', result: { content, toolCalls, usage, finishReason } }
  },
  /**
   * `/api/embed` is the batch route; hosts older than Ollama 0.3.4 only serve
   * `/api/embeddings`, which takes one `prompt` and returns one vector. The
   * fallback runs the batch serially rather than failing the whole index job on
   * an old host — slower, same result.
   */
  async embed(ctx) {
    const base = resolveBaseUrl('ollama', ctx.baseUrl)
    try {
      const raw = (await providerFetch(
        `${base}/api/embed`,
        { headers: optionalKey(ctx, bearer), body: JSON.stringify({ model: ctx.modelId, input: ctx.input }) },
        ctx.timeoutMs,
      )) as { embeddings?: unknown[]; prompt_eval_count?: number }
      return {
        embeddings: assertVectors(raw.embeddings ?? [], ctx.input.length),
        usage: usageOf(raw.prompt_eval_count, 0),
      }
    } catch (err) {
      // only a 404/405 means "this host has no batch route"; a real failure re-throws
      const status = err instanceof AppError ? (err.details as { status?: number } | undefined)?.status : undefined
      if (status !== 404 && status !== 405) throw err
      const vectors: unknown[] = []
      for (const text of ctx.input) {
        const raw = (await providerFetch(
          `${base}/api/embeddings`,
          { headers: optionalKey(ctx, bearer), body: JSON.stringify({ model: ctx.modelId, prompt: text }) },
          ctx.timeoutMs,
        )) as { embedding?: unknown }
        vectors.push(raw.embedding)
      }
      return { embeddings: assertVectors(vectors, ctx.input.length) }
    }
  },
}

const geminiModelPath = (modelId: string) => (modelId.startsWith('models/') ? modelId : `models/${modelId}`)

interface GeminiChatWire {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number }
}

const geminiText = (wire: GeminiChatWire): string =>
  (wire.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? '').join('')

/**
 * Gemini names the assistant role `model`, hoists the system prompt into
 * `systemInstruction`, and is registered without tool support — a tool result is
 * replayed as ordinary user text so a conversation still survives the round trip.
 */
function geminiBody(ctx: ChatContext): Record<string, unknown> {
  const system = ctx.messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n\n')
  const contents = ctx.messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.role === 'tool' ? `Tool result (${m.name ?? 'tool'}): ${m.content}` : m.content }],
    }))
  const generationConfig: Record<string, unknown> = {}
  if (ctx.temperature !== undefined) generationConfig.temperature = ctx.temperature
  if (ctx.maxTokens !== undefined) generationConfig.maxOutputTokens = ctx.maxTokens
  return {
    contents,
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
  }
}

/** Google AI Studio (`generativelanguage`), distinct from the Vertex driver below. */
const geminiDriver: PredictionDriver = {
  async predict(ctx) {
    const key = requireKey('gemini', ctx)
    const model = ctx.modelId.startsWith('models/') ? ctx.modelId : `models/${ctx.modelId}`
    const raw = (await providerFetch(
      `${resolveBaseUrl('gemini', ctx.baseUrl)}/v1beta/${model}:generateContent`,
      {
        headers: { 'x-goog-api-key': key },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: primaryText(ctx.inputs) }] }] }),
      },
      ctx.timeoutMs,
    )) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> }
    return mapOutputs(ctx.outputs, raw.candidates?.[0]?.content?.parts?.[0]?.text ?? raw)
  },
  async listModels(ctx) {
    const key = requireKey('gemini', ctx)
    const raw = (await providerGet(
      `${resolveBaseUrl('gemini', ctx.baseUrl)}/v1beta/models?pageSize=200`,
      { 'x-goog-api-key': key },
      ctx.timeoutMs,
    )) as { models?: Array<{ name?: string }> }
    return (raw.models ?? [])
      .map((m) => m.name?.replace(/^models\//, ''))
      .filter((n): n is string => typeof n === 'string' && n.length > 0)
  },
  async chat(ctx) {
    const key = requireKey('gemini', ctx)
    const raw = (await providerFetch(
      `${resolveBaseUrl('gemini', ctx.baseUrl)}/v1beta/${geminiModelPath(ctx.modelId)}:generateContent`,
      { headers: { 'x-goog-api-key': key }, body: JSON.stringify(geminiBody(ctx)), signal: ctx.signal },
      ctx.timeoutMs,
    )) as GeminiChatWire
    return {
      content: geminiText(raw),
      usage: usageOf(raw.usageMetadata?.promptTokenCount, raw.usageMetadata?.candidatesTokenCount),
      finishReason: raw.candidates?.[0]?.finishReason,
    }
  },
  async *chatStream(ctx) {
    const key = requireKey('gemini', ctx)
    const res = await openProviderStream(
      `${resolveBaseUrl('gemini', ctx.baseUrl)}/v1beta/${geminiModelPath(ctx.modelId)}:streamGenerateContent?alt=sse`,
      { headers: { 'x-goog-api-key': key }, body: JSON.stringify(geminiBody(ctx)), signal: ctx.signal },
      ctx.timeoutMs,
    )
    let content = ''
    let usage: ChatUsage | undefined
    let finishReason: string | undefined
    for await (const frame of sseData(res)) {
      const wire = frame as GeminiChatWire
      const text = geminiText(wire)
      if (text) {
        content += text
        yield { type: 'content', text }
      }
      usage =
        usageOf(wire.usageMetadata?.promptTokenCount, wire.usageMetadata?.candidatesTokenCount) ?? usage
      finishReason = wire.candidates?.[0]?.finishReason ?? finishReason
    }
    yield { type: 'done', result: { content, usage, finishReason } }
  },
  async embed(ctx) {
    const key = requireKey('gemini', ctx)
    const model = geminiModelPath(ctx.modelId)
    const raw = (await providerFetch(
      `${resolveBaseUrl('gemini', ctx.baseUrl)}/v1beta/${model}:batchEmbedContents`,
      {
        headers: { 'x-goog-api-key': key },
        body: JSON.stringify({
          requests: ctx.input.map((text) => ({ model, content: { parts: [{ text }] } })),
        }),
      },
      ctx.timeoutMs,
    )) as { embeddings?: Array<{ values?: unknown }> }
    return { embeddings: assertVectors((raw.embeddings ?? []).map((e) => e.values), ctx.input.length) }
  },
}

const cohereDriver: PredictionDriver = {
  async predict(ctx) {
    const key = requireKey('cohere', ctx)
    const raw = (await providerFetch(
      `${resolveBaseUrl('cohere', ctx.baseUrl)}/v2/chat`,
      {
        headers: bearer(key),
        body: JSON.stringify({ model: ctx.modelId, messages: [{ role: 'user', content: primaryText(ctx.inputs) }] }),
      },
      ctx.timeoutMs,
    )) as { message?: { content?: Array<{ text?: string }> } }
    return mapOutputs(ctx.outputs, raw.message?.content?.[0]?.text ?? raw)
  },
  async listModels(ctx) {
    const key = requireKey('cohere', ctx)
    const raw = (await providerGet(
      `${resolveBaseUrl('cohere', ctx.baseUrl)}/v1/models?page_size=100`,
      bearer(key),
      ctx.timeoutMs,
    )) as { models?: Array<{ name?: string }> }
    return (raw.models ?? []).map((m) => m.name).filter((n): n is string => typeof n === 'string' && n.length > 0)
  },
}

/** Azure: modelId is the *deployment* name and auth is the `api-key` header. */
const azureOpenAiDriver: PredictionDriver = {
  async predict(ctx) {
    const key = requireKey('azure_openai', ctx)
    const base = resolveBaseUrl('azure_openai', ctx.baseUrl)
    const raw = (await providerFetch(
      `${base}/openai/deployments/${encodeURIComponent(ctx.modelId)}/chat/completions?api-version=${config.AZURE_OPENAI_API_VERSION}`,
      {
        headers: { 'api-key': key },
        body: JSON.stringify({ messages: [{ role: 'user', content: primaryText(ctx.inputs) }] }),
      },
      ctx.timeoutMs,
    )) as { choices?: Array<{ message?: { content?: string } }> }
    return mapOutputs(ctx.outputs, raw.choices?.[0]?.message?.content ?? raw)
  },
  async listModels(ctx) {
    const key = requireKey('azure_openai', ctx)
    const base = resolveBaseUrl('azure_openai', ctx.baseUrl)
    const raw = await providerGet(
      `${base}/openai/deployments?api-version=${config.AZURE_OPENAI_API_VERSION}`,
      { 'api-key': key },
      ctx.timeoutMs,
    )
    return openAiModelIds(raw)
  },
}

const hfDriver: PredictionDriver = {
  async predict(ctx) {
    const key = requireKey('hf', ctx)
    const values = Object.values(ctx.inputs)
    const raw = await providerFetch(
      `${resolveBaseUrl('hf', ctx.baseUrl)}/models/${ctx.modelId}`,
      {
        headers: bearer(key),
        body: JSON.stringify({ inputs: values.length === 1 ? values[0] : ctx.inputs }),
      },
      ctx.timeoutMs,
    )
    return mapOutputs(ctx.outputs, Array.isArray(raw) && raw.length === 1 ? raw[0] : raw)
  },
}

const replicateDriver: PredictionDriver = {
  async predict(ctx) {
    const key = requireKey('replicate', ctx)
    const raw = (await providerFetch(
      `${resolveBaseUrl('replicate', ctx.baseUrl)}/v1/predictions`,
      {
        headers: { authorization: `Token ${key}`, prefer: 'wait' },
        body: JSON.stringify({ version: ctx.modelId, input: ctx.inputs }),
      },
      ctx.timeoutMs,
    )) as { output?: unknown; error?: string | null }
    if (raw.error) throw providerError(`Replicate prediction failed: ${raw.error}`)
    return mapOutputs(ctx.outputs, raw.output ?? raw)
  },
}

/** Bedrock API-key bearer auth (SigV4-signed credentials are phase-5 serving work). */
const bedrockDriver: PredictionDriver = {
  async predict(ctx) {
    const key = requireKey('bedrock', ctx)
    const raw = await providerFetch(
      `${resolveBaseUrl('bedrock', ctx.baseUrl)}/model/${encodeURIComponent(ctx.modelId)}/invoke`,
      { headers: bearer(key), body: JSON.stringify(ctx.inputs) },
      ctx.timeoutMs,
    )
    return mapOutputs(ctx.outputs, raw)
  },
}

const vertexDriver: PredictionDriver = {
  async predict(ctx) {
    const key = requireKey('vertex', ctx)
    const raw = (await providerFetch(
      `${resolveBaseUrl('vertex', ctx.baseUrl)}/v1/${ctx.modelId}:predict`,
      { headers: bearer(key), body: JSON.stringify({ instances: [ctx.inputs] }) },
      ctx.timeoutMs,
    )) as { predictions?: unknown[] }
    return mapOutputs(ctx.outputs, raw.predictions?.[0] ?? raw)
  },
}

export const predictionDrivers: Record<ProviderKind, PredictionDriver> = {
  openai: openAiCompatibleDriver('openai'),
  anthropic: anthropicDriver,
  hf: hfDriver,
  replicate: replicateDriver,
  bedrock: bedrockDriver,
  vertex: vertexDriver,
  ollama: ollamaDriver,
  openai_compatible: openAiCompatibleDriver('openai_compatible'),
  gemini: geminiDriver,
  groq: openAiCompatibleDriver('groq'),
  together: openAiCompatibleDriver('together'),
  openrouter: openAiCompatibleDriver('openrouter'),
  deepseek: openAiCompatibleDriver('deepseek'),
  mistral: openAiCompatibleDriver('mistral'),
  xai: openAiCompatibleDriver('xai'),
  cohere: cohereDriver,
  azure_openai: azureOpenAiDriver,
}
