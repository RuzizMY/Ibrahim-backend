import { extractJsonValue } from '../../assistant/oneshot.js'
import { loadSettings, resolveAssistantModel } from '../../assistant/service.js'
import { predictionDrivers, type ChatMessage, type ChatResult } from '../../models/drivers.js'
import { recordWorkflowModelCall } from '../../models/service.js'
import { renderTemplate, type TemplateContext } from '../templates.js'
import type { TaskContext, TaskResult } from './index.js'

/**
 * The general model task — a registry model asked one question, in any graph.
 *
 * This is the tier under `support_ai`. That action analyses a support case and
 * stamps the answer onto it; its five ops are case-shaped and always will be.
 * Here the answer IS the task's output, so it flows to every downstream task
 * through the ordinary data channel:
 *
 *     tasks.classify.category        in a `when` guard
 *     {{tasks.classify.category}}    in an action template
 *     ctx.tasks.classify             inside a script task
 *
 * which is why "classify → branch → notify" needs no new branching primitive
 * and no support-specific plumbing: the model task is upstream of the actions
 * that already exist.
 *
 * Governance is borrowed, not re-invented. The model is resolved through the
 * assistant's own resolver, so the workspace kill switch, the self-hosted-only
 * policy, the chat-capability check and the vaulted credential apply exactly as
 * they do to a chat turn. A workflow must not be a cheaper way to call a model
 * than the assistant is.
 */

const JSON_INSTRUCTION =
  'Reply with ONLY one JSON value — no prose, no explanation, no code fences. Every field you were asked for must be present.'

const RETRY_NUDGE =
  'That was not valid JSON. Reply again with ONLY the JSON value — no prose, no code fences.'

/** Enough of the answer to debug the run from its log, not enough to fill it. */
const LOG_PREVIEW_CHARS = 4000

export async function runModelTask(ctx: TaskContext): Promise<TaskResult> {
  const spec = ctx.spec.run
  if (spec.kind !== 'model') throw new Error('runModelTask called with a non-model task')

  const tpl: TemplateContext = {
    run: { id: ctx.runId, trigger: ctx.trigger, startedAt: ctx.runStartedAt },
    workflow: { id: ctx.workflow.id, name: ctx.workflow.name, slug: ctx.workflow.slug },
    rows: ctx.rows,
    output: ctx.input,
    ctx: ctx.payload,
    tasks: ctx.inputs,
  }

  const prompt = renderTemplate(spec.prompt, tpl).trim()
  if (!prompt) {
    throw new Error(`model task "${ctx.spec.id}" rendered an empty prompt — check the variables it references`)
  }
  const input = Object.fromEntries(
    Object.entries(spec.input).map(([key, template]) => [key, renderTemplate(template, tpl)]),
  )
  // The mapped item, when this task is fanned out, is data too — a mapped model
  // task that could not see its own item would be N identical calls.
  const item = ctx.mapIndex === null ? {} : { _item: ctx.item, _index: ctx.mapIndex }
  const payload = { ...input, ...item }
  const user =
    Object.keys(payload).length > 0 ? `${prompt}\n\nInput:\n${JSON.stringify(payload, null, 2)}` : prompt

  const systemParts = [renderTemplate(spec.system, tpl).trim(), spec.responseFormat === 'json' ? JSON_INSTRUCTION : '']
  const system = systemParts.filter(Boolean).join('\n\n')

  const preview: Record<string, unknown> = {
    modelId: spec.modelId,
    responseFormat: spec.responseFormat,
    promptChars: user.length,
    inputKeys: Object.keys(payload),
  }

  // A model call costs money and is not idempotent from the provider's side, so
  // it is a side effect: a dry run renders the prompt and stops, exactly like an
  // action does (§8.3). The task passes its input through so the branch below
  // still has something to guard on.
  if (ctx.dryRun) {
    ctx.log('system', `dry-run: model task skipped (${user.length}-char prompt stored)`)
    return {
      output: ctx.input,
      preview: { ...preview, prompt: user, system },
      rowCount: ctx.rows.length,
      dryRunSkipped: true,
    }
  }

  const settings = await loadSettings(ctx.workspaceId)
  if (!settings.enabled) {
    throw new Error(
      'model calls are switched off for this workspace — the assistant kill switch also stops workflow model tasks',
    )
  }
  const resolved = await resolveAssistantModel(ctx.workspaceId, spec.modelId, settings)
  const driver = predictionDrivers[resolved.source.provider]
  const chatArgs = {
    modelId: resolved.source.modelId,
    apiKey: resolved.apiKey,
    baseUrl: resolved.source.baseUrl ?? null,
    // one clock: the executor races this same budget, so the driver gives up first
    timeoutMs: ctx.timeoutMs,
    temperature: spec.temperature,
    maxTokens: spec.maxTokens,
    signal: ctx.signal,
  }
  const messages: ChatMessage[] = [
    ...(system ? [{ role: 'system' as const, content: system }] : []),
    { role: 'user' as const, content: user },
  ]

  const started = Date.now()
  const record = (status: number, result: ChatResult | null, error?: string): void =>
    recordWorkflowModelCall({
      workspaceId: ctx.workspaceId,
      modelId: resolved.model.id,
      status,
      durationMs: Date.now() - started,
      workflowId: ctx.workflow.id,
      runId: ctx.runId,
      taskId: ctx.spec.id,
      tokensIn: result?.usage?.inputTokens ?? null,
      tokensOut: result?.usage?.outputTokens ?? null,
      error: error ?? null,
    })

  let result: ChatResult
  try {
    result = await driver.chat!({ ...chatArgs, messages })
  } catch (err) {
    record(502, null, err instanceof Error ? err.message : String(err))
    throw err
  }

  let retried = false
  let output: unknown = result.content
  if (spec.responseFormat === 'json') {
    try {
      output = extractJsonValue(result.content)
    } catch {
      // One corrective retry — the same contract `runOneShotJson` uses, and for
      // the same reason: none of these drivers has a native JSON mode, so a
      // chatty first reply is normal rather than a failure.
      retried = true
      ctx.log('stderr', 'reply was not JSON — asking once more for JSON only')
      let second: ChatResult
      try {
        second = await driver.chat!({
          ...chatArgs,
          messages: [...messages, { role: 'assistant', content: result.content }, { role: 'user', content: RETRY_NUDGE }],
        })
      } catch (err) {
        record(502, result, err instanceof Error ? err.message : String(err))
        throw err
      }
      result = second
      try {
        output = extractJsonValue(second.content)
      } catch {
        record(422, second, 'invalid_json')
        throw new Error(
          `model task "${ctx.spec.id}" asked for JSON and got prose twice — loosen the prompt, or set the response format to text. Reply began: ${second.content.slice(0, 200)}`,
        )
      }
    }
  }

  if (spec.outputKey) output = { [spec.outputKey]: output }

  record(200, result)
  ctx.log('stdout', result.content.slice(0, LOG_PREVIEW_CHARS))
  const tokens = result.usage ? ` (${result.usage.inputTokens}→${result.usage.outputTokens} tokens)` : ''
  ctx.log('system', `model ${resolved.model.name}: ${result.content.length} chars${tokens}${retried ? ', after one JSON retry' : ''}`)

  return {
    output,
    preview: {
      ...preview,
      model: resolved.model.name,
      modelId: resolved.model.id,
      provider: resolved.source.provider,
      retried,
      finishReason: result.finishReason ?? null,
      tokensIn: result.usage?.inputTokens ?? null,
      tokensOut: result.usage?.outputTokens ?? null,
    },
    rowCount: ctx.rows.length,
  }
}
