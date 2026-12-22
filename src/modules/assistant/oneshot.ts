import type { z } from 'zod'
import { config } from '../../config.js'
import { errors } from '../../lib/errors.js'
import { predictionDrivers, type ChatMessage } from '../models/drivers.js'
import { loadSettings, resolveAssistantModel } from './service.js'

/**
 * PLAN_10 Phase 4 — one structured, session-free LLM call for other modules.
 *
 * This is the only sanctioned way for a feature module to ask the workspace's
 * assistant model a question: it re-applies the assistant's own rules (kill
 * switch, provider-backed chat-capable model, cloud-model opt-in, vaulted key)
 * so callers never learn them separately, and it owns the ugly reality that no
 * provider driver has a JSON mode — structured output is prompt-and-parse with
 * one corrective retry, exactly like the executor's prompted-tool protocol.
 */

const stripFences = (text: string): string => {
  const trimmed = text.trim()
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed)
  return fence ? fence[1]!.trim() : trimmed
}

/** Pull the outermost JSON object out of a chatty reply. Throws on none. */
export function extractJsonObject(text: string): unknown {
  const cleaned = stripFences(text)
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start === -1 || end <= start) throw new Error('no JSON object in reply')
  return JSON.parse(cleaned.slice(start, end + 1))
}

/**
 * The same, but an ARRAY counts too — "classify each of these" is a list answer,
 * and a caller with no fixed schema (the workflow `model` task) must not be told
 * a perfectly good JSON array is not JSON. Whichever bracket opens first wins.
 */
export function extractJsonValue(text: string): unknown {
  const cleaned = stripFences(text)
  const obj = cleaned.indexOf('{')
  const arr = cleaned.indexOf('[')
  const useArray = arr !== -1 && (obj === -1 || arr < obj)
  const [open, close] = useArray ? ['[', ']'] : ['{', '}']
  const start = cleaned.indexOf(open)
  const end = cleaned.lastIndexOf(close)
  if (start === -1 || end <= start) throw new Error('no JSON value in reply')
  return JSON.parse(cleaned.slice(start, end + 1))
}

export interface OneShotResult<T> {
  data: T
  modelId: string
  modelName: string
  /** true when the first reply failed to parse and the corrective retry saved it */
  retried: boolean
}

export interface AssistantChat {
  /** one exchange; the caller owns the conversation */
  send(messages: ChatMessage[], opts?: { temperature?: number }): Promise<string>
  modelId: string
  modelName: string
}

/**
 * The workspace assistant model as a bare multi-turn chat, with the assistant's
 * rules applied once up front (kill switch, provider-backed chat-capable model,
 * cloud-model opt-in, vaulted key). For callers that run their own
 * validate-and-retry loop — the workflow generator feeds parser errors back —
 * rather than the single JSON retry `runOneShotJson` does.
 */
export async function openAssistantChat(workspaceId: string, modelId?: string | null): Promise<AssistantChat> {
  const settings = await loadSettings(workspaceId)
  if (!settings.enabled) {
    throw errors.conflict('assistant_disabled', 'The assistant is disabled for this workspace')
  }
  const resolved = await resolveAssistantModel(workspaceId, modelId ?? null, settings)
  const driver = predictionDrivers[resolved.source.provider]
  const chatArgs = {
    modelId: resolved.source.modelId,
    apiKey: resolved.apiKey,
    baseUrl: resolved.source.baseUrl ?? null,
    timeoutMs: config.ASSISTANT_CHAT_TIMEOUT_MS,
  }
  return {
    modelId: resolved.model.id,
    modelName: resolved.model.name,
    send: async (messages, opts = {}) => (await driver.chat!({ ...chatArgs, ...opts, messages })).content,
  }
}

/**
 * One system+user exchange, parsed against `schema`. Retries once with a
 * corrective nudge when the reply is not valid JSON for the schema; a second
 * failure is the caller's 400, never a mystery 500.
 */
export async function runOneShotJson<T>(opts: {
  workspaceId: string
  /** override the workspace assistant default (support settings pick their own) */
  modelId?: string | null
  system: string
  user: string
  /** the *parsed* type is what matters — coerce/catch/default loosen the input type */
  schema: z.ZodType<T, z.ZodTypeDef, any>
}): Promise<OneShotResult<T>> {
  const chat = await openAssistantChat(opts.workspaceId, opts.modelId)
  const messages: ChatMessage[] = [
    { role: 'system', content: opts.system },
    { role: 'user', content: opts.user },
  ]

  const attempt = (raw: string): T => opts.schema.parse(extractJsonObject(raw))

  const first = await chat.send(messages)
  try {
    return {
      data: attempt(first),
      modelId: chat.modelId,
      modelName: chat.modelName,
      retried: false,
    }
  } catch (firstErr) {
    const second = await chat.send([
      ...messages,
      { role: 'assistant', content: first },
      {
        role: 'user',
        content:
          'That was not valid JSON for the required shape. Reply again with ONLY the JSON object — no prose, no code fences, every required field present.',
      },
    ])
    try {
      return {
        data: attempt(second),
        modelId: chat.modelId,
        modelName: chat.modelName,
        retried: true,
      }
    } catch {
      throw errors.badRequest(
        'ai_output_invalid',
        'The model did not produce a usable structured answer — try again, or pick a stronger assistant model',
        { firstError: firstErr instanceof Error ? firstErr.message : String(firstErr) },
      )
    }
  }
}
