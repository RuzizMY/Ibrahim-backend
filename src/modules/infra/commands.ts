import type { Redis } from 'ioredis'
import { config } from '../../config.js'
import type { CommandEnvelope } from './protocol.js'

/**
 * §14.1 / PLAN_2 §3.1 command channel — the plane queues signed v2 envelopes per
 * node; the agent drains them on its next poll and replies via
 * POST /infra/agent/commands/:id/result (log streams still push to
 * POST /infra/agent/logs). Redis lists keep it hub-independent and survive the poll
 * gap; entries self-expire, and the DB row is the durable record, not this queue.
 *
 * Transport stays HTTP-poll here. P1 replaces it with NATS request/reply; the
 * envelope shape does not change, so only pushCommand/drainCommands move.
 */

const CMD_KEY = (nodeId: string) => `infra:cmds:${nodeId}`
const LOGMETA_KEY = (requestId: string) => `infra:logreq:${requestId}`
/** P1 fan-out so whichever process holds the node's socket delivers the command. */
export const PUSH_CHANNEL = (nodeId: string) => `infra:agent-push:${nodeId}`
/** P1 presence marker, refreshed on every inbound frame; TTL'd so a crashed process clears it. */
export const PRESENCE_KEY = (nodeId: string) => `infra:agent-ws:${nodeId}`

/**
 * Push a command to a connected agent (P1). Fire-and-forget: `issueCommand` also
 * queues to the Redis list, so a node that is mid-reconnect still gets the command on
 * its next poll. Duplicate delivery is expected and handled — the agent dedupes by id.
 */
export async function pushCommandToSocket(redis: Redis, nodeId: string, cmd: CommandEnvelope): Promise<void> {
  await redis.publish(PUSH_CHANNEL(nodeId), JSON.stringify(withLegacyShape(cmd)))
}

/** True when some process is holding a live socket for this node. */
export async function isAgentConnected(redis: Redis, nodeId: string): Promise<boolean> {
  return (await redis.exists(PRESENCE_KEY(nodeId))) === 1
}

/**
 * Wire form drained by the agent. v1 agents match on `type === 'logs'` and read
 * `requestId`/`container`/`unit` from the top level, so log envelopes carry both
 * shapes until the v1 prototype is retired — a v2 agent reads `action`/`params`
 * and ignores the legacy fields.
 */
export type WireCommand = CommandEnvelope & {
  type?: 'logs'
  requestId?: string
  container?: string
  unit?: string
}

export interface LogRequestMeta {
  nodeId: string
  workspaceId: string
  userId: string
}

/** Add the v1 top-level log fields alongside the v2 envelope (drop once P2 ships). */
function withLegacyShape(cmd: CommandEnvelope): WireCommand {
  if (cmd.action !== 'logs') return cmd
  const params = cmd.params as { requestId?: string; container?: string; unit?: string }
  return {
    ...cmd,
    type: 'logs',
    requestId: params.requestId,
    ...(params.container ? { container: params.container } : {}),
    ...(params.unit ? { unit: params.unit } : {}),
  }
}

export async function pushCommand(redis: Redis, nodeId: string, cmd: CommandEnvelope): Promise<void> {
  await redis.rpush(CMD_KEY(nodeId), JSON.stringify(withLegacyShape(cmd)))
  await redis.expire(CMD_KEY(nodeId), config.INFRA_COMMAND_TTL_SECONDS)
}

/** Atomically read + clear the pending command list for a node. */
export async function drainCommands(redis: Redis, nodeId: string): Promise<WireCommand[]> {
  const key = CMD_KEY(nodeId)
  const [[, items]] = (await redis.multi().lrange(key, 0, -1).del(key).exec()) as [[Error | null, string[]], ...unknown[]]
  return (items ?? []).flatMap((raw) => {
    try {
      return [JSON.parse(raw) as WireCommand]
    } catch {
      return []
    }
  })
}

/** Drop a still-queued command (cancel / policy revoked) without draining the rest. */
export async function removeQueuedCommand(redis: Redis, nodeId: string, commandId: string): Promise<boolean> {
  const key = CMD_KEY(nodeId)
  const items = await redis.lrange(key, 0, -1)
  for (const raw of items) {
    try {
      if ((JSON.parse(raw) as WireCommand).id === commandId) {
        await redis.lrem(key, 1, raw)
        return true
      }
    } catch {
      /* skip malformed entry */
    }
  }
  return false
}

export async function storeLogRequest(redis: Redis, requestId: string, meta: LogRequestMeta): Promise<void> {
  await redis.set(LOGMETA_KEY(requestId), JSON.stringify(meta), 'EX', config.INFRA_COMMAND_TTL_SECONDS)
}

export async function loadLogRequest(redis: Redis, requestId: string): Promise<LogRequestMeta | null> {
  const raw = await redis.get(LOGMETA_KEY(requestId))
  if (!raw) return null
  try {
    return JSON.parse(raw) as LogRequestMeta
  } catch {
    return null
  }
}
