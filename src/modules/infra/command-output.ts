import type { Redis } from 'ioredis'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
// eslint-disable-next-line no-restricted-imports -- the output door knows only an authenticated node; the command row is matched on (id, node id) exactly like the result POST
import { db } from '../../db/index.js'
import { infraCommands } from '../../db/schema/infra.js'
import { errors } from '../../lib/errors.js'
import { awaitCommandResult, type AwaitedResult } from './command-service.js'

/**
 * docs/PLAN.md §5.3 — the live half of `run-script`.
 *
 * An agent asked to `stream` posts batches of output while the script runs. They
 * land in one Redis list per command, and whoever issued the command drains that
 * list while it waits for the result. A list rather than pub/sub on purpose: the
 * deploy runner and the API process that receives the batch are often different
 * processes, and a line published before anyone subscribed would be a line lost.
 *
 * The final result is still the record (`infra_command_results`); the list is a
 * transport that expires on its own. Losing it costs live output, nothing else.
 */

export const OUTPUT_KEY = (commandId: string) => `infra:cmd-out:${commandId}`
const BOUND_KEY = (commandId: string) => `infra:cmd-out-node:${commandId}`
const COUNT_KEY = (commandId: string) => `infra:cmd-out-n:${commandId}`

/** an hour: longer than any rollout budget, short enough that nobody cleans up after us */
const OUTPUT_TTL_SECONDS = 3600
/** the agent stops at 20k lines; the plane refuses past this whatever the agent does */
const OUTPUT_MAX_LINES = 25_000

export const commandOutputSchema = z.object({
  lines: z
    .array(z.object({ stream: z.enum(['stdout', 'stderr']), line: z.string().max(8192) }))
    .max(500),
})
export type CommandOutputLine = z.infer<typeof commandOutputSchema>['lines'][number]

/**
 * Agent → plane. The batch is accepted only for a command issued TO this node,
 * still in flight, and of an action that streams — an agent must not be able to
 * write lines into some other host's deploy log by guessing an id.
 */
export async function appendCommandOutput(
  redis: Redis,
  nodeId: string,
  commandId: string,
  lines: CommandOutputLine[],
): Promise<{ accepted: number }> {
  if (lines.length === 0) return { accepted: 0 }
  const bound = await redis.get(BOUND_KEY(commandId))
  if (bound !== nodeId) {
    if (bound) throw errors.notFound('command', commandId)
    const [row] = await db
      .select({ status: infraCommands.status, action: infraCommands.action })
      .from(infraCommands)
      .where(and(eq(infraCommands.id, commandId), eq(infraCommands.nodeId, nodeId)))
      .limit(1)
    if (!row || row.action !== 'run-script') throw errors.notFound('command', commandId)
    if (row.status !== 'pending' && row.status !== 'dispatched') return { accepted: 0 }
    await redis.set(BOUND_KEY(commandId), nodeId, 'EX', OUTPUT_TTL_SECONDS)
  }
  const count = await redis.incrby(COUNT_KEY(commandId), lines.length)
  if (count === lines.length) await redis.expire(COUNT_KEY(commandId), OUTPUT_TTL_SECONDS)
  if (count - lines.length >= OUTPUT_MAX_LINES) return { accepted: 0 }
  const keep = lines.slice(0, Math.max(0, OUTPUT_MAX_LINES - (count - lines.length)))
  const key = OUTPUT_KEY(commandId)
  await redis
    .multi()
    .rpush(key, ...keep.map((l) => JSON.stringify(l)))
    .expire(key, OUTPUT_TTL_SECONDS)
    .exec()
  return { accepted: keep.length }
}

/** Take whatever has arrived, oldest first. */
export async function drainCommandOutput(redis: Redis, commandId: string, max = 1000): Promise<CommandOutputLine[]> {
  const raw = (await redis.lpop(OUTPUT_KEY(commandId), max)) as string[] | null
  if (!raw) return []
  const out: CommandOutputLine[] = []
  for (const item of raw) {
    try {
      const parsed = JSON.parse(item) as CommandOutputLine
      if (typeof parsed.line === 'string') out.push({ stream: parsed.stream === 'stderr' ? 'stderr' : 'stdout', line: parsed.line })
    } catch {
      // a malformed entry is skipped — it cannot have come from appendCommandOutput
    }
  }
  return out
}

export interface StreamedResult extends AwaitedResult {
  /** lines delivered live; when >0 the caller already has the output and must not print the result's copy */
  streamed: number
}

/**
 * Wait for a command's result, handing each streamed line to `onLine` as it
 * arrives. The waiting is the shipped `awaitCommandResult` (the DB row is still
 * the one thing every process agrees on); this only drains the list beside it.
 */
export async function awaitCommandStreaming(
  redis: Redis,
  commandId: string,
  waitForSeconds: number,
  onLine: (line: CommandOutputLine) => void,
): Promise<StreamedResult> {
  let streamed = 0
  let done = false
  const pump = (async () => {
    while (!done) {
      const lines = await drainCommandOutput(redis, commandId).catch(() => [])
      for (const line of lines) onLine(line)
      streamed += lines.length
      if (lines.length === 0) await new Promise((resolve) => setTimeout(resolve, 500))
    }
  })()
  let result: AwaitedResult
  try {
    result = await awaitCommandResult(commandId, waitForSeconds)
    // the agent sends its last batch before the result, but the two travel apart
    await new Promise((resolve) => setTimeout(resolve, 300))
  } finally {
    done = true
    await pump
    for (;;) {
      const rest = await drainCommandOutput(redis, commandId).catch(() => [])
      if (rest.length === 0) break
      for (const line of rest) onLine(line)
      streamed += rest.length
    }
  }
  return { ...result, streamed }
}
