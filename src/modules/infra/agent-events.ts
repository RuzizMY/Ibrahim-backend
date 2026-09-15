import type { Redis } from 'ioredis'
import { pino } from 'pino'
import { config } from '../../config.js'
import { emitEvent } from '../../events/index.js'
import { createRedis } from '../../redis.js'
import type { ContainerStat, HostReport } from './schemas.js'

/**
 * DATADOG_IMPLT_2 O7 — agent-derived events, written to `ibrahim-events` with
 * `resourceType: 'node'` so a reboot or a lost agent is a point on the node's charts and a
 * row on `/events`, not something reconstructed from a gap in a metric series.
 *
 *   node.agent_connected / node.agent_disconnected   the plane's link to the agent
 *   node.host_reboot                                   the host's boot time moved
 *   node.container_started / node.container_stopped   the running set changed between heartbeats
 *   node.collector_config_applied / _failed           written by telemetry/collectors.ts
 *
 * Kinds carry the `node.` domain prefix like every other event kind (`alert.*`, `audit.*`,
 * `telemetry.*`), so one `kind:node.*` search finds all of them.
 *
 * The link is a TRANSITION, kept as one Redis value per node (`up` / `down`): a socket
 * opening or a heartbeat arriving marks it up, the last socket closing or the heartbeat
 * sweep marks it down, and an event is written only when the value actually changes. That
 * is what keeps a node that heartbeats every 15 seconds from writing a "connected" event
 * every 15 seconds, and a socket close followed by the sweep from writing "disconnected"
 * twice. Everything here is best-effort: a heartbeat must never fail because an event
 * could not be written.
 */

const log = pino({ name: 'agent-events', level: config.LOG_LEVEL })

export const NODE_EVENT = {
  connected: 'node.agent_connected',
  disconnected: 'node.agent_disconnected',
  reboot: 'node.host_reboot',
  containerStarted: 'node.container_started',
  containerStopped: 'node.container_stopped',
  collectorApplied: 'node.collector_config_applied',
  collectorFailed: 'node.collector_config_failed',
} as const

/** The kinds a node chart draws — container churn is left to /events, it would bury the rest. */
export const NODE_MARKER_KINDS = [
  NODE_EVENT.connected,
  NODE_EVENT.disconnected,
  NODE_EVENT.reboot,
  NODE_EVENT.collectorApplied,
  NODE_EVENT.collectorFailed,
] as const

/** A boot time that moved by less than this is clock jitter between agent and plane, not a reboot. */
export const REBOOT_TOLERANCE_MS = 120_000
/** one heartbeat can report a whole host's containers; a restart of all of them is a few events, not hundreds */
const MAX_CONTAINER_EVENTS = 25
const LINK_TTL_SECONDS = 7 * 86_400

let redisConn: Redis | null = null
const redis = (): Redis => (redisConn ??= createRedis('agent-events'))

export function closeAgentEvents(): void {
  redisConn?.disconnect()
  redisConn = null
}

interface NodeRef {
  id: string
  workspaceId: string
}

const LINK_KEY = (nodeId: string) => `infra:agent-link:${nodeId}`

export type LinkVia = 'socket' | 'heartbeat' | 'heartbeat_timeout'

/**
 * Record the link state and emit an event if it changed. A node with no stored state that
 * comes up is a connect (first enrollment, or state lost with Redis); one with no stored
 * state going down is not a disconnect we can vouch for, so it writes nothing.
 */
export async function markAgentLink(
  node: NodeRef,
  state: 'up' | 'down',
  via: LinkVia,
  payload: Record<string, unknown> = {},
): Promise<boolean> {
  try {
    const res = await redis().multi().getset(LINK_KEY(node.id), state).expire(LINK_KEY(node.id), LINK_TTL_SECONDS).exec()
    const previous = (res?.[0]?.[1] as string | null) ?? null
    const changed = state === 'up' ? previous !== 'up' : previous === 'up'
    if (!changed) return false
    emitEvent({
      workspaceId: node.workspaceId,
      kind: state === 'up' ? NODE_EVENT.connected : NODE_EVENT.disconnected,
      resourceType: 'node',
      resourceId: node.id,
      payload: { via, ...(previous === null && state === 'up' ? { firstSeen: true } : {}), ...payload },
    })
    return true
  } catch (err) {
    log.debug({ err: (err as Error).message, nodeId: node.id }, 'agent link state not recorded')
    return false
  }
}

// ---- heartbeat diffs (pure) ---------------------------------------------------------------------

export interface HeartbeatSnapshot {
  lastSeenAt: string | null
  host: HostReport | null
  containers: ContainerStat[] | null
}

/**
 * Boot time is derived, not reported: `seen − uptime` on both heartbeats. A later boot time
 * than last time — by more than the tolerance — is a reboot. Needs uptime on both sides; an
 * agent that does not report it never produces a reboot rather than a guessed one.
 */
export function detectReboot(
  prev: HeartbeatSnapshot,
  nextHost: HostReport | null | undefined,
  now: number,
): { bootedAt: string; previousBootAt: string; uptimeSeconds: number } | null {
  const prevUptime = prev.host?.uptimeSeconds
  const nextUptime = nextHost?.uptimeSeconds
  if (typeof prevUptime !== 'number' || typeof nextUptime !== 'number' || !prev.lastSeenAt) return null
  const prevSeen = Date.parse(prev.lastSeenAt)
  if (!Number.isFinite(prevSeen)) return null
  const previousBoot = prevSeen - prevUptime * 1000
  const boot = now - nextUptime * 1000
  if (boot - previousBoot <= REBOOT_TOLERANCE_MS) return null
  return {
    bootedAt: new Date(boot).toISOString(),
    previousBootAt: new Date(previousBoot).toISOString(),
    uptimeSeconds: nextUptime,
  }
}

const isRunning = (c: ContainerStat): boolean => String(c.status ?? '').toLowerCase().startsWith('running')

/**
 * Running-set difference by container id. Null — no events at all — when either side is
 * empty: the agent lists stopped containers too (`?all=1`), so an empty list means "Docker
 * could not be read", not "every container stopped", and a first report is not a start.
 */
export function diffContainers(
  prev: ContainerStat[] | null,
  next: ContainerStat[] | null | undefined,
): { started: ContainerStat[]; stopped: ContainerStat[] } | null {
  if (!prev?.length || !next?.length) return null
  const wasRunning = new Map(prev.filter(isRunning).map((c) => [c.id, c]))
  const nowRunning = new Map(next.filter(isRunning).map((c) => [c.id, c]))
  return {
    started: [...nowRunning.values()].filter((c) => !wasRunning.has(c.id)),
    stopped: [...wasRunning.values()].filter((c) => !nowRunning.has(c.id)),
  }
}

/** Called after every heartbeat is stored, with the row as it was before the write. */
export function noteHeartbeat(node: NodeRef, prev: HeartbeatSnapshot | null, next: { host?: HostReport; containers: ContainerStat[] }): void {
  void markAgentLink(node, 'up', 'heartbeat')
  if (!prev) return
  const now = Date.now()

  const reboot = detectReboot(prev, next.host, now)
  if (reboot) {
    emitEvent({ workspaceId: node.workspaceId, kind: NODE_EVENT.reboot, resourceType: 'node', resourceId: node.id, payload: reboot })
  }

  const diff = diffContainers(prev.containers, next.containers)
  if (!diff) return
  const emitContainer = (kind: string, list: ContainerStat[]) => {
    list.slice(0, MAX_CONTAINER_EVENTS).forEach((c, i) =>
      emitEvent({
        workspaceId: node.workspaceId,
        kind,
        resourceType: 'node',
        resourceId: node.id,
        payload: {
          containerId: c.id,
          name: c.name,
          image: c.image,
          status: c.status,
          // the last event says how many were left out, rather than dropping them silently
          ...(i === MAX_CONTAINER_EVENTS - 1 && list.length > MAX_CONTAINER_EVENTS ? { omitted: list.length - MAX_CONTAINER_EVENTS } : {}),
        },
      }),
    )
  }
  emitContainer(NODE_EVENT.containerStarted, diff.started)
  emitContainer(NODE_EVENT.containerStopped, diff.stopped)
}
