import { pino } from 'pino'
import type { AssistantActionTool } from './actions.js'
import { config } from '../../config.js'
import { ZodError } from 'zod'
import { AppError } from '../../lib/errors.js'
import type { ChatMessage, ChatResult, ChatToolCall, PredictionDriver } from '../models/drivers.js'
import { getAccess } from '../teams/access.js'
import { filterToolsByAccess, toolAllowed } from './tool-modules.js'
import { ALL_TOOLS, toolByName, toolsFor, type AssistantTool, type ToolCitation, type ToolContext, type ToolRisk } from './tools.js'

/**
 * PLAN_9 N3 — the tool loop and everything that stands between a tool result and
 * the prompt.
 *
 * The executor is the part that has to be paranoid: a tool result is data the
 * model will treat as fact, it can be enormous, and it can carry a field nobody
 * meant to show. So every result is redacted, clamped and byte-budgeted before it
 * is allowed into a message, and the number of calls in a turn is capped by the
 * workspace's own setting.
 */

const log = pino({ name: 'assistant-tools', level: config.LOG_LEVEL })

export interface ToolRunRecord {
  name: string
  input: Record<string, unknown>
  output: unknown
  /** `requires_approval` — a write the model asked for that is now an action request (N6) */
  status: 'succeeded' | 'failed' | 'requires_approval'
  risk: ToolRisk
  error?: string
  startedAt: string
  finishedAt: string
  durationMs: number
}

export interface ToolLoopResult {
  /** the conversation as the answer call should see it, tool results included */
  messages: ChatMessage[]
  toolCalls: ToolRunRecord[]
  citations: ToolCitation[]
  /** set when the model answered inside the loop instead of asking for a tool */
  answer: ChatResult | null
  /** the model asked for tools in a shape we could not parse, twice (G8) */
  degraded: boolean
  /** the per-turn call budget ran out before the model was done */
  budgetExhausted: boolean
  /** the answer's tokens already went out through `onDelta` — do not send them twice */
  answerStreamed: boolean
}

// ---- redaction + clamping -------------------------------------------------------------

const SECRET_KEY = /pass(word|phrase)?|secret|token|api[_-]?key|credential|authorization|cookie|private[_-]?key|ciphertext/i

const TRUNCATED = '…[truncated]'

/**
 * How much of a tool result may reach the prompt.
 *
 * These are per-TURN values now, not module constants: the deployment sets the
 * default in env, and a workspace whose model has a bigger context may raise it
 * (or a workspace on a small local model may lower it) without every other
 * deployment on the same binary changing with it. Nothing sets them by default,
 * so a workspace that never opens the settings drawer keeps exactly the numbers
 * the operator configured.
 */
export interface ToolOutputLimits {
  /** any single string in a result is cut to this, with a marker */
  stringLimit: number
  /** hard ceiling on rows any one tool may return, whatever it was asked for */
  maxResults: number
  /** total tool-output bytes allowed into one turn's prompt */
  maxOutputBytes: number
}

/** The deployment's own numbers — what a workspace that has set nothing gets. */
export const deploymentToolLimits = (): ToolOutputLimits => ({
  stringLimit: config.ASSISTANT_TOOL_STRING_LIMIT,
  maxResults: config.ASSISTANT_MAX_TOOL_RESULTS,
  maxOutputBytes: config.ASSISTANT_MAX_TOOL_OUTPUT_BYTES,
})

/**
 * Defence in depth (§17): tools already return serializer output, so nothing here
 * should ever have a secret in it — but "should" is not a control. Any key that
 * looks credential-shaped is replaced, long strings are cut with a marker the model
 * can see, and arrays are capped so one wide result cannot crowd out the rest.
 */
export function redactAndClamp(
  value: unknown,
  limits: ToolOutputLimits = deploymentToolLimits(),
  depth = 0,
): unknown {
  if (typeof value === 'string') {
    return value.length > limits.stringLimit ? value.slice(0, limits.stringLimit) + TRUNCATED : value
  }
  if (value === null || typeof value !== 'object') return value
  if (depth > 8) return TRUNCATED
  if (Array.isArray(value)) {
    const capped = value.slice(0, limits.maxResults)
    const items = capped.map((item) => redactAndClamp(item, limits, depth + 1))
    return capped.length < value.length ? [...items, `${value.length - capped.length} more items omitted`] : items
  }
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = SECRET_KEY.test(key) ? '[redacted]' : redactAndClamp(item, limits, depth + 1)
  }
  return out
}

/** Serialize a result for the prompt, cutting it to whatever byte budget is left. */
function encodeResult(value: unknown, budgetBytes: number): { text: string; truncated: boolean } {
  const text = JSON.stringify(value ?? null) ?? 'null'
  if (Buffer.byteLength(text) <= budgetBytes) return { text, truncated: false }
  // cut on bytes, not characters, and say so: a silently halved result reads as a
  // complete one and the model will happily conclude from it
  return {
    text: `${Buffer.from(text).subarray(0, Math.max(0, budgetBytes)).toString('utf8')}\n${TRUNCATED} — result too large for this turn; narrow the query`,
    truncated: true,
  }
}

// ---- prompted-JSON fallback (G8) ---------------------------------------------------------

const FENCE = /^```(?:json)?\s*([\s\S]*?)\s*```$/i

/** An arguments object, however the model spelled it — including as a JSON string. */
function readArguments(raw: unknown): Record<string, unknown> {
  if (typeof raw === 'string') {
    // the OpenAI wire format carries arguments as a JSON *string*, and models that
    // learned that shape reproduce it even when writing the call as plain text
    try {
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {}
    } catch {
      return {}
    }
  }
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
}

/**
 * Read a tool call out of a model's plain text.
 *
 * The protocol we *ask* for is `{"tool": ..., "input": ...}`, but that is not the
 * only shape that arrives, and refusing the others is not strictness — it is a
 * dropped call that the user sees as "answered without reading any live data",
 * with the raw JSON printed as the answer. Instruction-tuned models reproduce the
 * OpenAI function shape they were trained on, whatever the prompt says:
 *
 *   {"tool": "getAppLogs", "input": {...}}                     ← ours
 *   {"name": "getAppLogs", "parameters": {...}}                ← Gemini / generic
 *   {"type": "function", "name": "getAppLogs", "parameters": …} ← OpenAI-ish
 *   {"name": "getAppLogs", "arguments": "{\"app\":\"x\"}"}      ← OpenAI wire format
 *   {"function": {"name": "getAppLogs", "arguments": {...}}}    ← nested variant
 *
 * All five mean one thing. The reader accepts the union; the caller decides whether
 * the named tool actually exists, which is the check that keeps this honest.
 */
export function parsePromptedToolCall(content: string): ChatToolCall | null {
  const trimmed = content.trim()
  const body = FENCE.exec(trimmed)?.[1] ?? trimmed
  if (!body.startsWith('{')) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null

  const obj = parsed as Record<string, unknown>
  // unwrap `{"function": {...}}` before reading the name off it
  const inner =
    obj.function && typeof obj.function === 'object' && !Array.isArray(obj.function)
      ? (obj.function as Record<string, unknown>)
      : obj

  const name = [inner.tool, inner.name].find((v): v is string => typeof v === 'string' && v.length > 0)
  if (!name) return null
  // `type: "function"` is a wrapper marker, never the tool's own name
  if (name === 'function') return null

  const args = readArguments(inner.input ?? inner.parameters ?? inner.arguments ?? inner.args)
  return { id: `call_${name}`, name, arguments: args }
}

/**
 * Argument values that are the schema's own example rather than a real subject —
 * `{"app": "your_app_name"}`. A small model that does not know which application
 * the user means fills the slot from the description, the read returns not-found,
 * and the answer becomes "I could not find it" about a thing that exists.
 *
 * The list is exact matches plus the two unambiguous templating forms, because the
 * cost of guessing wrong runs the other way too: a real service can be called
 * `my-api`, and refusing to read it would be worse than the problem being solved.
 */
const PLACEHOLDER_VALUES = new Set([
  'your_app_name', 'your_app', 'your_service_name', 'your_service', 'your_model_name', 'your_model',
  'your_cluster_name', 'your_cluster', 'your_name', 'your_id',
  'my_app', 'my_service', 'my_model', 'my_cluster',
  'app_name', 'service_name', 'model_name', 'cluster_name',
  'example', 'example_app', 'example_service', 'placeholder', 'string', 'todo', 'xxx',
  'name', 'id', 'uuid', 'app', 'service_id',
])

const isPlaceholder = (value: string): boolean => {
  const v = value.trim()
  if (/^<.+>$/.test(v) || /^\{\{.+\}\}$/.test(v)) return true
  return PLACEHOLDER_VALUES.has(v.toLowerCase().replace(/[\s-]+/g, '_'))
}

/** The first argument that is a placeholder, if any. */
function placeholderArgument(args: Record<string, unknown>): { key: string; value: string } | null {
  for (const [key, value] of Object.entries(args ?? {})) {
    if (typeof value === 'string' && isPlaceholder(value)) return { key, value }
  }
  return null
}

/** Did the model *try* to emit a tool call and fail? Worth one corrective retry. */
const looksLikeToolAttempt = (content: string): boolean => {
  const trimmed = content.trim()
  return trimmed.startsWith('{') || trimmed.startsWith('```') || /"(tool|name|function)"\s*:/.test(trimmed)
}

/** The tool catalogue, rendered for an endpoint that cannot be handed `tools`. */
export function promptedToolInstructions(tools: AssistantTool<never>[] = ALL_TOOLS): string {
  const list = tools.map(
    (tool) => `- ${tool.name}: ${tool.description}\n  input schema: ${JSON.stringify(tool.parameters)}`,
  ).join('\n')
  return `You can read live platform data by calling a tool.

To call one, reply with ONE JSON object and nothing else:
{"tool": "<name>", "input": { ... }}

Do not wrap it in prose. Do not call more than one tool per reply. When you have enough
information, reply with your answer as normal text instead.

Available tools:
${list}`
}

// ---- the loop -----------------------------------------------------------------------------

/**
 * What executing one tool call needs, independent of the loop that asked for it.
 * `runToolLoop` supplies a superset; N7's scope brief supplies just this.
 */
export interface ToolRunDeps {
  ctx: ToolContext
  /**
   * The tools this turn offers. PLAN_9 N7: a scoped session narrows it, and the
   * narrowing is enforced here as well as in the prompt — a model that names a
   * tool outside its scope is told which tools it has rather than being quietly
   * given one the session was not supposed to hand it.
   */
  tools?: AssistantTool<never>[]
  propose?: (call: { tool: AssistantTool<never>; input: Record<string, unknown> }) => Promise<{
    id: string
    title: string
  }>
  onToolStart?: (call: { name: string; input: Record<string, unknown> }) => void
  onToolEnd?: (record: ToolRunRecord) => void
  /** the workspace's own clamps; absent = the deployment's env values */
  limits?: ToolOutputLimits
}

export interface ToolLoopOptions extends ToolRunDeps {
  driver: PredictionDriver
  /** everything `driver.chat` needs except `messages` */
  chatArgs: { modelId: string; apiKey: string | null; baseUrl: string | null; timeoutMs: number; signal?: AbortSignal }
  messages: ChatMessage[]
  /** the provider can take a `tools` array natively */
  nativeTools: boolean
  maxToolCalls: number
  /** stream each round's text through `onDelta` instead of buffering it */
  stream?: boolean
  onDelta?: (text: string) => void
}

/**
 * One provider round. Native tool calling streams — a model that is about to call
 * a tool sends little or no text first, and any preamble it does send ("let me
 * check the logs") is worth showing. The prompted-JSON fallback cannot stream:
 * whether a reply is an answer or a tool call is only knowable once it is whole,
 * and streaming raw protocol JSON at the user would be worse than waiting.
 *
 * The same caution now applies mid-stream on the native path. A local model that
 * writes its tool call as text instead of using the tool channel starts that text
 * with `{` or a fence, and forwarding those tokens prints protocol JSON in the
 * chat. So the first non-whitespace character decides: anything else streams
 * immediately as before, while a reply that opens like a tool call is held until
 * the round is whole and flushed only if it turns out to be prose after all.
 */
async function chatOnce(
  opts: ToolLoopOptions,
  messages: ChatMessage[],
  definitions: Array<{ name: string; description: string; parameters: Record<string, unknown> }> | undefined,
): Promise<{ result: ChatResult; streamed: boolean }> {
  const canStream = opts.stream === true && opts.nativeTools && typeof opts.driver.chatStream === 'function'
  if (!canStream) {
    return { result: await opts.driver.chat!({ ...opts.chatArgs, messages, tools: definitions }), streamed: false }
  }
  let result: ChatResult = { content: '' }
  let text = ''
  /** null until the first non-whitespace token settles it */
  let forwarding: boolean | null = null

  for await (const frame of opts.driver.chatStream!({ ...opts.chatArgs, messages, tools: definitions })) {
    if (frame.type === 'content') {
      text += frame.text
      if (forwarding === null) {
        const seen = text.trimStart()
        if (seen.length > 0) forwarding = !(seen.startsWith('{') || seen.startsWith('```'))
      }
      if (forwarding === true) opts.onDelta?.(frame.text)
    } else {
      result = frame.result
    }
  }
  if (!result.content && text) result = { ...result, content: text }

  // held back and not a tool call after all → it was the answer, send it now
  const streamed = forwarding === true
  if (forwarding === false && !parsePromptedToolCall(result.content) && result.content) {
    opts.onDelta?.(result.content)
    return { result, streamed: true }
  }
  return { result, streamed }
}

/**
 * Run tool rounds until the model answers, the call budget runs out, or the
 * endpoint proves it cannot follow the protocol. The answer itself is produced by
 * the caller (buffered or streamed) from the messages this returns — so the tool
 * phase never streams half-thoughts at the user.
 */
export async function runToolLoop(opts: ToolLoopOptions): Promise<ToolLoopResult> {
  const messages = [...opts.messages]
  const toolCalls: ToolRunRecord[] = []
  const citations: ToolCitation[] = []
  const limits = opts.limits ?? deploymentToolLimits()
  let budgetBytes = limits.maxOutputBytes
  let degraded = false
  let retried = false

  // N7: the scope's subset when the session has one, the role's full set otherwise —
  // then narrowed to the modules this caller may use (docs/TEAMS.md §6.3)
  const access = await getAccess(opts.ctx.workspaceId, opts.ctx.userId)
  const offered = filterToolsByAccess(opts.tools ?? toolsFor(opts.ctx.role), access)
  const definitions = opts.nativeTools
    ? offered.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters }))
    : undefined

  let answerStreamed = false
  while (toolCalls.length < opts.maxToolCalls) {
    const round = await chatOnce(opts, messages, definitions)
    const result = round.result

    const textCall = (): ChatToolCall[] => {
      const parsed = parsePromptedToolCall(result.content)
      return parsed ? [parsed] : []
    }

    /**
     * `supportsTools` is a property of the *endpoint*, not of the model behind it.
     * A local model served over a tool-capable API frequently writes the call as
     * text anyway — it has no tool template, or it reproduces the OpenAI function
     * shape it was trained on. Treating that as the final answer is what produces
     * "answered without reading any live data", with the protocol JSON printed
     * verbatim as the reply. So when the tool channel comes back empty, the text is
     * read for a call as well, and it counts only if it names a tool this turn
     * actually offers — an ordinary answer that happens to contain JSON is still an
     * answer.
     */
    const channelCalls = opts.nativeTools ? (result.toolCalls ?? []) : []
    const recovered =
      channelCalls.length === 0
        ? textCall().filter((call) => !opts.nativeTools || offered.some((tool) => tool.name === call.name))
        : []
    const requested = channelCalls.length > 0 ? channelCalls : recovered
    /** the call came out of the reply text, so that text is protocol, not prose */
    const fromText = requested.length > 0 && channelCalls.length === 0

    if (requested.length === 0) {
      // a reply that tried to be a tool call and failed gets exactly one nudge —
      // on the native path too, where the failure is usually a misremembered tool
      // name and the alternative is printing raw JSON at the user as the answer
      if (!retried && looksLikeToolAttempt(result.content)) {
        retried = true
        messages.push({ role: 'assistant', content: result.content })
        messages.push({
          role: 'user',
          content: opts.nativeTools
            ? `That was not a usable tool call. Use the tool interface, and only these tools: ${offered
                .map((tool) => tool.name)
                .join(', ')}. If you already have what you need, answer in plain text with no JSON.`
            : 'That was not valid JSON. Either reply with exactly one JSON object of the form {"tool": "...", "input": {...}}, or answer in plain text without JSON.',
        })
        continue
      }
      if (looksLikeToolAttempt(result.content)) degraded = true
      answerStreamed = round.streamed
      return { messages, toolCalls, citations, answer: result, degraded, budgetExhausted: false, answerStreamed }
    }

    messages.push(
      opts.nativeTools
        ? // a recovered call's text is the call itself; echoing it back teaches the
          // model that writing calls as prose is accepted, so it is dropped
          { role: 'assistant', content: fromText ? '' : result.content, toolCalls: requested }
        : { role: 'assistant', content: result.content },
    )

    for (const call of requested) {
      if (toolCalls.length >= opts.maxToolCalls) break
      const record = await runTool({ ...opts, tools: offered }, call, budgetBytes)
      budgetBytes = Math.max(0, budgetBytes - Buffer.byteLength(record.encoded))
      toolCalls.push(record.run)
      citations.push(...record.citations)
      messages.push({
        role: 'tool',
        name: call.name,
        toolCallId: call.id,
        content: record.encoded,
      })
    }
  }

  // out of budget: say so in the transcript rather than letting the model keep asking
  messages.push({
    role: 'user',
    content:
      'You have used the tool budget for this turn. Answer now with the evidence you already have, and say plainly what you could not check.',
  })
  return { messages, toolCalls, citations, answer: null, degraded, budgetExhausted: true, answerStreamed }
}

export interface ExecutedTool {
  run: ToolRunRecord
  /** the result exactly as the prompt will carry it — redacted, clamped, byte-cut */
  encoded: string
  citations: ToolCitation[]
}

/**
 * Small local models routinely send `""` or `null` for a field they mean to leave
 * unset. Dropped before validation: an optional field falls back to its default
 * instead of failing the whole call, and a required one still fails — as missing
 * rather than as a type error. The recorded input keeps what the model actually sent.
 */
const normalizeToolArguments = (args: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(args ?? {}).filter(([, value]) => value !== '' && value !== null))

/**
 * Run one tool call end to end: resolve it inside what this turn offers, validate,
 * gate a write into an approval request (N6), execute, redact, clamp, record.
 *
 * Exported because N7's scope brief runs a tool outside the loop — the subject's
 * own read, before the model's first round — and it must land in the transcript,
 * the timeline and the audit trail through exactly this path rather than a second
 * one with its own idea of what a tool result is.
 */
export async function runTool(
  opts: ToolRunDeps,
  call: ChatToolCall,
  budgetBytes: number,
): Promise<ExecutedTool> {
  const startedAt = new Date().toISOString()
  const started = Date.now()
  const offered = opts.tools ?? toolsFor(opts.ctx.role)
  const found = offered.find((candidate) => candidate.name === call.name)
  // re-checked here, not only when offering: the model can name a tool it was never shown
  const tool = found && toolAllowed(found, await getAccess(opts.ctx.workspaceId, opts.ctx.userId)) ? found : undefined

  const fail = (message: string, risk: ToolRisk = 'read'): ExecutedTool => ({
    run: {
      name: call.name,
      input: call.arguments,
      output: null,
      status: 'failed',
      risk,
      error: message,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - started,
    },
    // the model sees the failure and can correct itself — this is not a dead end
    encoded: JSON.stringify({ error: message }),
    citations: [],
  })

  if (!tool) {
    // naming what *is* available is what makes this correctable: in a scoped
    // session the tool may well exist and simply not belong to this drawer
    const known = toolByName(call.name)
    return fail(
      known
        ? `${call.name} is not available in this conversation. Tools you can use here: ${offered.map((t) => t.name).join(', ')}.`
        : `No tool named "${call.name}" exists. Use one of: ${offered.map((t) => t.name).join(', ')}.`,
    )
  }
  opts.onToolStart?.({ name: tool.name, input: call.arguments })

  const parsed = tool.input.safeParse(normalizeToolArguments(call.arguments))
  if (!parsed.success) {
    const record = fail(`Invalid input for ${tool.name}: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`, tool.risk)
    opts.onToolEnd?.(record.run)
    return record
  }

  const placeholder = placeholderArgument(call.arguments)
  if (placeholder) {
    const lists = offered.filter((t) => t.name.startsWith('list')).map((t) => t.name)
    const record = fail(
      `"${placeholder.value}" is a placeholder from the schema, not a real ${placeholder.key}. ` +
        `You have to find the real one first${lists.length > 0 ? ` — use ${lists.join(' or ')}` : ''}, then call ${tool.name} with it. ` +
        'Never invent an identifier.',
      tool.risk,
    )
    opts.onToolEnd?.(record.run)
    return record
  }

  /**
   * PLAN_9 N6 — the gate. A `write` or `dangerous` tool is never executed here,
   * whatever the model asked for and however confident it sounded: the call becomes
   * a proposal a human decides on. The model is told exactly that, so it can say so
   * in its answer instead of reporting a change that has not happened.
   */
  if (tool.risk === 'write' || tool.risk === 'dangerous') {
    if (!opts.propose) {
      return fail(`${tool.name} changes state and this session cannot request changes.`, tool.risk)
    }
    try {
      // a proposal that could only fail is refused here, to the model, rather than
      // handed to a human to approve (createDataset's SQL check lives in `prepare`)
      const prepare = (tool as AssistantActionTool<never>).prepare
      const input = prepare ? await prepare(opts.ctx, parsed.data as never) : parsed.data
      const request = await opts.propose({ tool, input: input as Record<string, unknown> })
      const run: ToolRunRecord = {
        name: tool.name,
        input: call.arguments,
        output: { status: 'requires_approval', actionRequestId: request.id, title: request.title },
        status: 'requires_approval',
        risk: tool.risk,
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - started,
      }
      opts.onToolEnd?.(run)
      return {
        run,
        encoded: JSON.stringify({
          status: 'requires_approval',
          actionRequestId: request.id,
          message: `Nothing was changed. "${request.title}" is now waiting for a human to approve or reject it. Tell the user what you proposed and that it needs their approval — do not claim it was done.`,
        }),
        citations: [],
      }
    } catch (err) {
      const record = fail(err instanceof AppError ? err.message : 'Could not create the approval request', tool.risk)
      opts.onToolEnd?.(record.run)
      return record
    }
  }

  try {
    const raw = await tool.run(opts.ctx, parsed.data as never)
    const output = redactAndClamp(raw, opts.limits ?? deploymentToolLimits())
    const { text } = encodeResult(output, budgetBytes)
    const run: ToolRunRecord = {
      name: tool.name,
      input: call.arguments,
      output,
      status: 'succeeded',
      risk: tool.risk,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - started,
    }
    opts.onToolEnd?.(run)
    return { run, encoded: text, citations: tool.cite?.(parsed.data as never, raw) ?? [] }
  } catch (err) {
    // a tool failure is the caller's own error surfacing (not found, no permission,
    // datastore down) — hand the model the message, never the stack. A validation
    // failure inside the tool is worth spelling out: it is the one kind of failure
    // the model can actually correct on the next round.
    //
    // Anything else is a bug in the tool, and it used to leave no trace anywhere:
    // the user saw "The tool failed", the transcript recorded "The tool failed",
    // and the reason existed only in a stack nobody caught. It is logged here —
    // with the tool, the input and the real message — so the next one is findable.
    const message =
      err instanceof AppError
        ? err.message
        : err instanceof ZodError
          ? `Invalid input: ${err.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`
          : `${tool.name} failed unexpectedly: ${(err as Error)?.message ?? 'unknown error'}. This is a fault in the tool, not in how you called it — do not retry the same call; say what you could not read and continue with the evidence you have.`
    if (!(err instanceof AppError) && !(err instanceof ZodError)) {
      log.error({ err, tool: tool.name, input: call.arguments, workspaceId: opts.ctx.workspaceId }, 'assistant tool threw')
    }
    const record = fail(message, tool.risk)
    opts.onToolEnd?.(record.run)
    return record
  }
}
