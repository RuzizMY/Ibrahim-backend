import { and, desc, eq } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { infraNodes } from '../../db/schema.js'
import { errors } from '../../lib/errors.js'
import { NODE_METRIC_KEYS, type NodeMetricKey } from '../infra/schemas.js'
import { effectiveStatus, getNodeMetricSeries, latestNodeMetric, loadNode, type InfraNodeRow } from '../infra/service.js'
import { RANGES, type RangeKey } from '../observe/schemas.js'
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
          getNodeMetricSeries(row.id, metric, range).catch(() => ({ points: [], step: 0 })),
          latestNodeMetric(row.id, metric).catch(() => null),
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
    'The containers the agent last reported on one host: name, image, state, CPU, memory, memory limit, health and restart count, alongside the host capacity (cores, total memory) they are competing for. ' +
    'A climbing restart count is a crash loop; a container the host is missing is one that is not running there at all.',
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
      ...(all.length > limit ? { truncated: true } : {}),
    }
  },
  cite: (_input, output) => nodeCitation((output as { node: { id: string; name: string } }).node),
}

export const ASSISTANT_INFRA_TOOLS: AssistantTool<never>[] = [
  listNodes,
  getNodeMetrics,
  listContainers,
] as unknown as AssistantTool<never>[]
