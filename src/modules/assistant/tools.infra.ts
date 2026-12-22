import { and, desc, eq } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { infraNodes } from '../../db/schema.js'
import { errors } from '../../lib/errors.js'
import { commandsPendingCount, getNodePolicy, listNodeCommands } from '../infra/command-service.js'
import { listNodeRollouts } from '../infra/rollouts.js'
import { NODE_METRIC_KEYS, type NodeMetricKey } from '../infra/schemas.js'
import {
  effectiveStatus,
  estimateCost,
  getNodeMetricSeries,
  latestNodeMetric,
  loadNode,
  type InfraNodeRow,
} from '../infra/service.js'
import { RANGES, type RangeKey } from '../observe/schemas.js'
import { loadCollectorRow, serializeCollector } from '../telemetry/collectors.js'
import type { AssistantTool, ToolContext } from './tools.js'

/**
 * PLAN_2 × PLAN_9 — the Fleet Agent read tools
 * (`docs/AI_ASSISTANT_TOOLS.md` Tier 1).
 *
 * The assistant could read a service's SLO and was blind to the host under it,
 * so "is the box out of disk?" — the first question of half the incidents there
 * are — had no answer. These three give it one: what hosts exist and whether the
 * agent is still reporting (`listNodes`), the four axes the agent pushes
 * (`getNodeMetrics`), and what is actually running there (`listContainers`).
 *
 * Reads only, and that boundary is a decision rather than an omission: the agent
 * command channel (`run-script`, the terminal, the file browser) exists behind
 * dual control precisely because it is RCE-grade, and a model proposing host
 * execution is the one thing not to wire even behind an approval
 * (`AI_ASSISTANT_TOOLS.md` §8). Nothing in this file opens a channel to a node.
 *
 * `getNodeMetrics` returns a SUMMARY per axis, not the series. A 24h window at
 * the default step is hundreds of points per metric, which would spend the whole
 * turn's byte budget to say what latest/avg/max already say — and "the disk is at
 * 96% and peaked at 97%" is the answer, not the shape of the curve.
 */

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
})

const clampLimit = (value: number | undefined, fallback = 20): number =>
  Math.min(value ?? fallback, config.ASSISTANT_MAX_TOOL_RESULTS)

const limitField = (description: string) => ({
  type: 'integer',
  minimum: 1,
  maximum: config.ASSISTANT_MAX_TOOL_RESULTS,
  description,
})

const limitSchema = z.coerce.number().int().min(1).transform((n) => Math.min(n, 1_000)).optional()

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const RANGE_KEYS = Object.keys(RANGES) as RangeKey[]

/** Nodes are named, not slugged — a model will say "web-01", not a uuid. */
async function resolveNode(ctx: ToolContext, ref: string): Promise<InfraNodeRow> {
  const [byName] = await db
    .select()
    .from(infraNodes)
    .where(and(eq(infraNodes.name, ref), eq(infraNodes.workspaceId, ctx.workspaceId)))
    .limit(1)
  if (byName) return byName
  if (UUID_RE.test(ref)) return loadNode(ctx.workspaceId, ref)
  throw errors.notFound('node', ref)
}

const nodeRef = { type: 'string', description: 'node name or id' }

const nodeCitation = (node: { id: string; name: string }) => [
  { kind: 'metric' as const, label: node.name, href: `/infrastructure?node=${node.id}`, resourceId: node.id },
]

interface ContainerReport {
  id?: string
  name?: string
  image?: string
  status?: string
  cpuPct?: number
  memMb?: number
  memLimitMb?: number
  health?: string
  restarts?: number
}

const containersOf = (row: InfraNodeRow): ContainerReport[] => ((row.containers as ContainerReport[]) ?? [])

/**
 * Capacity, so a model can answer "can this host take another service". A percentage
 * alone cannot: 80% of two cores and 80% of sixty-four are the same number and a
 * different decision, and `loadAvg` only means anything divided by `cpuCores`.
 */
interface HostCapacity {
  cpuCores?: number
  memTotalMb?: number
  diskTotalGb?: number
  loadAvg?: number[]
}
const hostOf = (row: InfraNodeRow): HostCapacity | null => (row.host as HostCapacity | null) ?? null

/**
 * The busiest processes the agent last saw (migration `0061`), already on the row
 * `listContainers` loads and until Wave 1 not projected off it. It is the other half of
 * "what ate this machine": containers explain a host running containers, and nothing
 * explained a host whose load came from a package build, a runaway cron or a database
 * installed on the box. The agent reads `/proc` and collects `comm` only — never the argv,
 * because a command line is where a credential passed as a flag lives.
 */
interface ProcessReport {
  pid?: number
  name?: string
  user?: string
  cpuPct?: number
  memPct?: number
  memMb?: number
}
const processesOf = (row: InfraNodeRow): ProcessReport[] => ((row.processes as ProcessReport[] | null) ?? [])

// ---- fleet ------------------------------------------------------------------------------------

const listNodesInput = z.object({
  status: z.enum(['online', 'offline', 'degraded', 'upgrading']).optional(),
  limit: limitSchema,
})

const listNodes: AssistantTool<z.infer<typeof listNodesInput>> = {
  name: 'listNodes',
  description:
    'List the Fleet Agent hosts (servers, VMs) registered in this workspace, with whether the agent is still reporting, how long ago it was seen, its role tags and how many containers it is running. ' +
    'Use this to find the exact node name to pass to getNodeMetrics and listContainers.',
  risk: 'read',
  input: listNodesInput,
  parameters: objectSchema({
    status: { type: 'string', enum: ['online', 'offline', 'degraded', 'upgrading'], description: 'only nodes in this state' },
    limit: limitField('how many nodes to return (default 20)'),
  }),
  async run(ctx, input) {
    const rows = await db
      .select()
      .from(infraNodes)
      .where(eq(infraNodes.workspaceId, ctx.workspaceId))
      .orderBy(desc(infraNodes.createdAt))
      .limit(clampLimit(input.limit))
    const cloud = (row: InfraNodeRow) => (row.cloud as { provider?: string; region?: string; instanceType?: string } | null) ?? null
    const items = rows
      // the stored column goes stale between heartbeats; `effectiveStatus` is what
      // the /infrastructure page shows and the only status worth reporting
      .map((row) => ({ row, status: effectiveStatus(row) }))
      .filter((entry) => !input.status || entry.status === input.status)
      .map(({ row, status }) => ({
        id: row.id,
        name: row.name,
        status,
        roleTags: row.roleTags,
        lastSeenAt: row.lastSeenAt,
        agentVersion: row.agentVersion,
        containers: containersOf(row).length,
        cpuCores: hostOf(row)?.cpuCores ?? null,
        memTotalMb: hostOf(row)?.memTotalMb ?? null,
        provider: cloud(row)?.provider ?? null,
        region: cloud(row)?.region ?? null,
        instanceType: cloud(row)?.instanceType ?? null,
      }))
    return { items }
  },
  cite: (_input, output) =>
    ((output as { items: Array<{ id: string; name: string }> }).items ?? []).slice(0, 5).flatMap(nodeCitation),
}

// ---- metrics ------------------------------------------------------------------------------------

const getNodeMetricsInput = z.object({
  node: z.string().min(1).max(200),
  metric: z.enum(NODE_METRIC_KEYS).optional(),
  range: z.enum(RANGE_KEYS as [RangeKey, ...RangeKey[]]).optional(),
})

const getNodeMetrics: AssistantTool<z.infer<typeof getNodeMetricsInput>> = {
  name: 'getNodeMetrics',
  description:
    'Resource usage of one Fleet Agent host: CPU, memory and disk as percentages and network in kbps, each with its latest value plus the average and peak over the window. ' +
    'This is what answers "is the box out of disk" or "did the host run out of memory". Name one metric to read only that axis.',
  risk: 'read',
  input: getNodeMetricsInput,
  parameters: objectSchema(
    {
      node: nodeRef,
      metric: { type: 'string', enum: [...NODE_METRIC_KEYS], description: 'one axis only; omit for all four' },
      range: { type: 'string', enum: [...RANGE_KEYS], description: 'window to summarize (default 1h)' },
    },
    ['node'],
  ),
  async run(ctx, input) {
    const row = await resolveNode(ctx, input.node)
    const range = (input.range ?? '1h') as RangeKey
    const wanted: NodeMetricKey[] = input.metric ? [input.metric] : [...NODE_METRIC_KEYS]

    const metrics = await Promise.all(
      wanted.map(async (metric) => {
        const [series, latest] = await Promise.all([
          getNodeMetricSeries(ctx.workspaceId, row.id, metric, range).catch(() => ({ points: [], step: 0 })),
          latestNodeMetric(ctx.workspaceId, row.id, metric).catch(() => null),
        ])
        // The histogram fills gaps with 0 (`min_doc_count: 0`), so a bucket the
        // agent never reported into is indistinguishable from a bucket at zero.
        // Averaging the raw buckets would therefore report a host that was down
        // for half the window as running at half its real load — so the average
        // is taken over the buckets that carry a reading, and how many that was
        // is returned beside it. `latest` comes from `latestNodeMetric`, which
        // answers null rather than zero when nothing landed recently.
        const values = series.points.map((point) => point.value)
        const observed = values.filter((value) => value > 0)
        if (observed.length === 0 && !latest) return [metric, null] as const
        const sum = observed.reduce((acc, value) => acc + value, 0)
        return [
          metric,
          {
            latest: latest?.value ?? null,
            latestAt: latest?.time ?? null,
            avg: observed.length > 0 ? Math.round((sum / observed.length) * 10) / 10 : null,
            peak: observed.length > 0 ? Math.max(...observed) : null,
            samples: observed.length,
            buckets: values.length,
          },
        ] as const
      }),
    )

    const reported = metrics.filter(([, value]) => value !== null)
    return {
      node: { id: row.id, name: row.name },
      status: effectiveStatus(row),
      lastSeenAt: row.lastSeenAt,
      range,
      // cpu/memory/disk are percentages, network is throughput — labelling them
      // all "percent" would have the model report 4200% network
      units: { cpu: 'percent', memory: 'percent', disk: 'percent', network: 'kbps' },
      metrics: Object.fromEntries(metrics),
      ...(reported.length === 0
        ? { note: 'No metrics have landed for this node in the window — the agent may not be reporting. This is not the same as zero usage.' }
        : {}),
    }
  },
  cite: (_input, output) => nodeCitation((output as { node: { id: string; name: string } }).node),
}

// ---- containers ---------------------------------------------------------------------------------

const listContainersInput = z.object({ node: z.string().min(1).max(200), limit: limitSchema })

const listContainers: AssistantTool<z.infer<typeof listContainersInput>> = {
  name: 'listContainers',
  description:
    'What is running on one host: the containers the agent last reported (name, image, state, CPU, memory, memory limit, health, restart count) ' +
    'AND the busiest host processes beside them, alongside the host capacity (cores, total memory) they are all competing for. ' +
    'A climbing restart count is a crash loop; a container the host is missing is one that is not running there at all; ' +
    'a host that is busy with no busy container is busy with something that is not a container, which the process list names.',
  risk: 'read',
  input: listContainersInput,
  parameters: objectSchema(
    { node: nodeRef, limit: limitField('how many containers to return (default 20)') },
    ['node'],
  ),
  async run(ctx, input) {
    const row = await resolveNode(ctx, input.node)
    const all = containersOf(row)
    const limit = clampLimit(input.limit)
    return {
      node: { id: row.id, name: row.name },
      // the report is a snapshot pushed by the agent, so its age is part of it
      reportedAt: row.lastSeenAt,
      total: all.length,
      // capacity beside consumption: "this container uses 1.2 GB" is only actionable
      // next to how much the machine has
      host: hostOf(row),
      running: all.filter((c) => String(c.status ?? '').toLowerCase().startsWith('running')).length,
      items: all.slice(0, limit).map((container) => ({
        name: container.name ?? container.id ?? null,
        image: container.image ?? null,
        status: container.status ?? null,
        cpuPct: container.cpuPct ?? null,
        memMb: container.memMb ?? null,
        // absent or 0 = no cgroup limit, so this container is bounded by the host and
        // is the one that can take the machine down
        memLimitMb: container.memLimitMb ?? null,
        health: container.health ?? null,
        restarts: container.restarts ?? null,
      })),
      // the agent truncates to the busiest few, so this list is short by construction —
      // returning it whole costs less than making the model ask a second question
      processes: processesOf(row).slice(0, limit).map((proc) => ({
        pid: proc.pid ?? null,
        name: proc.name ?? null,
        user: proc.user ?? null,
        cpuPct: proc.cpuPct ?? null,
        memPct: proc.memPct ?? null,
        memMb: proc.memMb ?? null,
      })),
      ...(processesOf(row).length === 0
        ? { processNote: 'This agent did not report processes — agents below 2.4.0 do not collect them. Absent is not "nothing is running".' }
        : {}),
      ...(all.length > limit ? { truncated: true } : {}),
    }
  },
  cite: (_input, output) => nodeCitation((output as { node: { id: string; name: string } }).node),
}

// ---- Wave 2: the rest of the host story ---------------------------------------------------------

/**
 * `docs/AI_ASSISTANT_TOOLS.md` §10.3 Wave 2 — the four serializers already written for the
 * `/infrastructure` node drawer, now readable by the model in the `node` scope Wave 1 added.
 *
 * Wave 1 made a silent host explicable (`searchEvents`). These four answer the states that
 * leave no event at all, because nothing HAPPENED — which is exactly why they are hard to
 * diagnose from a page:
 *
 *   getNodeCommands    commands queued and never drained looks, from our side, identical to
 *                      an unreachable agent — and a `run-script` that ran and failed is a
 *                      different incident from one that was never picked up
 *   getNodePolicy      "`agent-upgrade` is not in this node's allowlist" is a real stuck
 *                      state that reports itself as nothing at all
 *   getCollectorStatus desired-vs-applied config hash is how "logs stopped arriving" is told
 *                      apart from "the host is down"
 *   getAgentRollout    `listNodes` can return `status: upgrading`, a state the model was
 *                      given and had no way to explain
 *
 * All four are reads, and the boundary §8 draws does not move because a drawer is convenient:
 * nothing here issues, approves, cancels or retries a command. `getNodeCommands` is the one
 * that had to be shaped rather than forwarded — see its own note.
 */

const commandStatuses = ['pending', 'dispatched', 'ok', 'failed', 'rejected', 'timeout', 'cancelled'] as const

const getNodeCommandsInput = z.object({
  node: z.string().min(1).max(200),
  status: z.enum(commandStatuses).optional(),
  limit: limitSchema,
})

/** the tail is where a failure says what it was; the head is usually the script echoing itself */
const errorTail = (text: string | null | undefined, max = 600): string | null => {
  if (!text) return null
  const trimmed = text.trim()
  if (!trimmed) return null
  return trimmed.length > max ? `…${trimmed.slice(-max)}` : trimmed
}

const getNodeCommands: AssistantTool<z.infer<typeof getNodeCommandsInput>> = {
  name: 'getNodeCommands',
  description:
    'The commands the platform sent to one host, newest first: what action, who asked for it, whether the agent ever drained it, ' +
    'and how it ended (ok, failed with an exit code, rejected by the agent, or timed out). ' +
    'Commands sitting in "pending" are the tell that an agent is not collecting its queue — from our side that looks exactly like a host that is down. ' +
    'You can read this history; you cannot issue, approve, retry or cancel anything.',
  risk: 'read',
  input: getNodeCommandsInput,
  parameters: objectSchema(
    {
      node: nodeRef,
      status: { type: 'string', enum: [...commandStatuses], description: 'only commands in this state' },
      limit: limitField('how many commands to return (default 20)'),
    },
    ['node'],
  ),
  async run(ctx, input) {
    const row = await resolveNode(ctx, input.node)
    const limit = clampLimit(input.limit)
    // over-read so a status filter still fills the page it was asked for
    const [all, pending] = await Promise.all([
      listNodeCommands(ctx.workspaceId, row.id, Math.min(limit * 4, 200)),
      commandsPendingCount(row.id),
    ])
    const filtered = input.status ? all.filter((cmd) => cmd.status === input.status) : all
    return {
      node: { id: row.id, name: row.name },
      status: effectiveStatus(row),
      // the number that matters on its own: a queue that is not being drained
      pending,
      total: filtered.length,
      items: filtered.slice(0, limit).map((cmd) => ({
        id: cmd.id,
        action: cmd.action,
        status: cmd.status,
        actor: cmd.actor,
        approvedBy: cmd.approvedBy,
        issuedAt: cmd.issuedAt,
        dispatchedAt: cmd.dispatchedAt,
        settledAt: cmd.settledAt,
        /**
         * The parameters' KEYS, never their values. A `run-script` command's params ARE the
         * script, and a `file-write` carries its content — handing either to a prompt would
         * put whatever an operator passed on that host (credentials included) into a model
         * context, for a question the key names already answer ("it was a run-script").
         */
        paramKeys: Object.keys((cmd.params as Record<string, unknown> | null) ?? {}),
        exitCode: cmd.result?.exitCode ?? null,
        durationMs: cmd.result?.durationMs ?? null,
        /**
         * Output only for a command that did NOT succeed, and only its tail. Standard output
         * of a successful command is the operator's, not the model's — a `logs` or `file-read`
         * result is arbitrary host content, and the failure is what explains the host.
         */
        error:
          cmd.result && cmd.result.status !== 'ok'
            ? errorTail(cmd.result.stderr ?? cmd.result.stdout)
            : null,
      })),
      ...(filtered.length === 0
        ? { note: 'No commands matched. An agent that has never been sent one is normal — this is not evidence of a problem by itself.' }
        : {}),
      ...(pending > 0 && effectiveStatus(row) !== 'online'
        ? { hint: 'Commands are queued for a host whose agent is not reporting: they will run when it reconnects, or expire.' }
        : {}),
    }
  },
  cite: (_input, output) => nodeCitation((output as { node: { id: string; name: string } }).node),
}

const getNodePolicyInput = z.object({ node: z.string().min(1).max(200) })

const getNodePolicyTool: AssistantTool<z.infer<typeof getNodePolicyInput>> = {
  name: 'getNodePolicy',
  description:
    'What this host is allowed to be asked to do: the permitted command actions, the file paths and services they may touch, ' +
    'and which actions need a second admin to approve (dual control). ' +
    'An operation that "does nothing" is often an action this policy does not allow — an agent deploy target without run-script, ' +
    'or an agent upgrade the node never accepts because agent-upgrade is not in its list.',
  risk: 'read',
  input: getNodePolicyInput,
  parameters: objectSchema({ node: nodeRef }, ['node']),
  async run(ctx, input) {
    const row = await resolveNode(ctx, input.node)
    const policy = await getNodePolicy(ctx.workspaceId, row.id)
    return {
      node: { id: row.id, name: row.name },
      allowedActions: policy.allowedActions,
      allowedPaths: policy.allowedPaths,
      allowedServices: policy.allowedServices,
      requiresApproval: policy.requiresApproval,
      // `explicit: false` is the default policy, not an empty one — read-only actions are
      // always allowed, and saying "no policy" would read as "nothing is permitted"
      explicit: policy.explicit,
      note: policy.explicit
        ? 'An operator saved this policy for this node.'
        : 'No policy has been saved for this node, so it runs on the read-only defaults: an action missing here was never granted rather than removed.',
    }
  },
  cite: (_input, output) => nodeCitation((output as { node: { id: string; name: string } }).node),
}

const getCollectorStatusInput = z.object({ node: z.string().min(1).max(200) })

const getCollectorStatus: AssistantTool<z.infer<typeof getCollectorStatusInput>> = {
  name: 'getCollectorStatus',
  description:
    'The telemetry data plane on one host: which log sources it is configured to tail, whether OTLP receive is on, ' +
    'and whether the agent has actually applied the configuration the platform wants (desired version and hash against applied), ' +
    'plus each collector process with its restarts, records shipped and dropped, and its last error. ' +
    'This is what tells "logs stopped arriving" apart from "the host is down" — a healthy host with a failed collector config sends nothing and looks fine.',
  risk: 'read',
  input: getCollectorStatusInput,
  parameters: objectSchema({ node: nodeRef }, ['node']),
  async run(ctx, input) {
    const row = await resolveNode(ctx, input.node)
    const collectorRow = await loadCollectorRow(ctx.workspaceId, row.id)
    const view = serializeCollector(row.id, collectorRow) as {
      platform: string
      sources: Array<Record<string, unknown>>
      otlp: Record<string, unknown> | null
      version: number
      appliedVersion: number | null
      appliedAt: string | null
      status: string
      lastError: string | null
      collectors: Array<Record<string, unknown>>
      reportedAt: string | null
    }
    const otlp = (view.otlp ?? {}) as { enabled?: boolean; grpcPort?: number; httpPort?: number }
    return {
      node: { id: row.id, name: row.name },
      nodeStatus: effectiveStatus(row),
      platform: view.platform,
      status: view.status,
      desiredVersion: view.version,
      appliedVersion: view.appliedVersion,
      // the one comparison the whole tool exists for
      configInSync: view.version === 0 ? null : view.appliedVersion === view.version,
      appliedAt: view.appliedAt,
      lastError: view.lastError,
      reportedAt: view.reportedAt,
      otlp: { enabled: Boolean(otlp.enabled), grpcPort: otlp.grpcPort ?? null, httpPort: otlp.httpPort ?? null },
      // the source SHAPE, not its full definition: what is being tailed and as what
      sources: view.sources.map((src) => ({
        id: src.id ?? null,
        kind: src.kind ?? null,
        path: src.path ?? src.unit ?? null,
        format: src.format ?? null,
        service: src.serviceName ?? null,
        environment: src.environment ?? null,
      })),
      collectors: view.collectors.map((proc) => ({
        name: proc.name ?? null,
        status: proc.status ?? null,
        restarts: proc.restarts ?? null,
        recordsShipped: proc.recordsShipped ?? null,
        recordsDropped: proc.recordsDropped ?? null,
        bufferBytes: proc.bufferBytes ?? null,
        lastError: proc.lastError ?? null,
      })),
      ...(view.version === 0
        ? { note: 'No telemetry data plane has ever been configured on this host, so it ships no logs by design — this is not a failure.' }
        : {}),
    }
  },
  cite: (_input, output) => nodeCitation((output as { node: { id: string; name: string } }).node),
}

const getAgentRolloutInput = z.object({ node: z.string().min(1).max(200), limit: limitSchema })

const getAgentRollout: AssistantTool<z.infer<typeof getAgentRolloutInput>> = {
  name: 'getAgentRollout',
  description:
    'The staged agent upgrades one host took part in: which version it was moved to, which stage it was in, whether it applied, failed, ' +
    'was rolled back (with the reason the host recorded) or was skipped, alongside how the rollout as a whole was doing. ' +
    'This is what explains a node reporting status "upgrading", and why a host is still on an old agent version.',
  risk: 'read',
  input: getAgentRolloutInput,
  parameters: objectSchema(
    { node: nodeRef, limit: limitField('how many past rollouts to return (default 5)') },
    ['node'],
  ),
  async run(ctx, input) {
    const row = await resolveNode(ctx, input.node)
    const rollouts = await listNodeRollouts(ctx.workspaceId, row.id, Math.min(input.limit ?? 5, 20))
    return {
      node: { id: row.id, name: row.name },
      nodeStatus: effectiveStatus(row),
      agentVersion: row.agentVersion,
      items: rollouts.map((rollout) => ({
        id: rollout.id,
        targetVersion: rollout.targetVersion,
        rolloutStatus: rollout.status,
        rolloutReason: rollout.statusReason,
        createdAt: rollout.createdAt,
        completedAt: rollout.completedAt,
        // the fleet-wide counts, so one host failing and the rollout failing stay distinct
        fleet: rollout.counts,
        thisNode: {
          status: rollout.node.status,
          stage: rollout.node.stage,
          fromVersion: rollout.node.fromVersion,
          // the engine records `rolled_back: <why>` when the new binary failed its selftest
          // and the host restored the previous one — that string is the whole answer
          error: rollout.node.error,
          commandId: rollout.node.commandId,
          startedAt: rollout.node.startedAt,
          appliedAt: rollout.node.appliedAt,
        },
      })),
      ...(rollouts.length === 0
        ? {
            note:
              'This host has never been part of a staged agent upgrade. A node can be left out because its platform manages the agent ' +
              '(docker, kubernetes), because its agent predates rollouts, or because agent-upgrade is not in its command policy — getNodePolicy says which.',
          }
        : {}),
    }
  },
  cite: (_input, output) => nodeCitation((output as { node: { id: string; name: string } }).node),
}

// ---- server spend -------------------------------------------------------------------------------

const getServerCostEstimateInput = z.object({ range: z.enum(RANGE_KEYS as [RangeKey, ...RangeKey[]]).optional() })

const getServerCostEstimate: AssistantTool<z.infer<typeof getServerCostEstimateInput>> = {
  name: 'getServerCostEstimate',
  description:
    'What the Fleet Agent hosts cost over a window: each host\'s hourly rate multiplied by the hours its agent was actually reporting, and the total. ' +
    'This is the Servers half of the Cost screen. It is an ESTIMATE from a declared hourly rate, not a bill — for what a cloud provider charged, ' +
    'use getCloudCost. Hosts with no hourly rate set are listed as excluded rather than counted as free.',
  risk: 'read',
  input: getServerCostEstimateInput,
  parameters: objectSchema({ range: { type: 'string', enum: RANGE_KEYS, description: 'time window (default 24h)' } }),
  async run(ctx, input) {
    const range = input.range ?? '24h'
    const report = await estimateCost(ctx.workspaceId, range)
    const limit = Math.min(20, config.ASSISTANT_MAX_TOOL_RESULTS)
    const nodes = report.nodes.slice().sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd)
    const windowHours = RANGES[range] / 3_600_000
    return {
      range,
      windowHours,
      totalUsd: report.totalUsd,
      pricedHosts: nodes.length,
      nodes: nodes.slice(0, limit).map((node) => ({
        ...node,
        // hours the agent reported, out of the window: a host that was down for half of it
        // cost half, by this estimate — which may not be what the provider billed
        uptimeShare: windowHours > 0 ? Number((node.uptimeHours / windowHours).toFixed(3)) : null,
      })),
      ...(nodes.length > limit ? { truncated: true } : {}),
      excludedHosts: report.excluded.length,
      excluded: report.excluded.slice(0, limit).map((node) => ({ nodeId: node.nodeId, name: node.name, reason: node.reason })),
      note:
        nodes.length === 0
          ? report.excluded.length > 0
            ? 'No host has an hourly rate set, so there is nothing to estimate. This is "not priced", not "costs nothing" — a rate is set on the node (cloud.hourlyCostUsd).'
            : 'There are no Fleet Agent hosts in this workspace.'
          : 'An estimate: declared hourly rate × hours the agent was reporting. A host that is powered on with a stopped agent is under-counted, ' +
            `and ${report.excluded.length} host${report.excluded.length === 1 ? ' has' : 's have'} no rate and ${report.excluded.length === 1 ? 'is' : 'are'} left out of the total.`,
    }
  },
  cite: () => [{ kind: 'metric', label: 'Server cost', href: '/cost' }],
}

export const ASSISTANT_INFRA_TOOLS: AssistantTool<never>[] = [
  listNodes,
  getNodeMetrics,
  listContainers,
  getNodeCommands,
  getNodePolicyTool,
  getCollectorStatus,
  getAgentRollout,
  getServerCostEstimate,
] as unknown as AssistantTool<never>[]
