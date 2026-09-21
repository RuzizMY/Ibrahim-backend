import { and, desc, eq } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { infraNodes } from '../../db/schema/infra.js'
import { machineInstances, stateMachines } from '../../db/schema/state-machines.js'
import { errors } from '../../lib/errors.js'
import { createRedis } from '../../redis.js'
import {
  getSheddingSettings,
  getSheddingState,
  listPriorities,
  listSheddingEvents,
} from '../shedding/service.js'
import { getTopologyGraph } from '../topology/service.js'
import type { AssistantTool, ToolContext } from './tools.js'

/**
 * `docs/AI_ASSISTANT_TOOLS.md` §10.3 Wave 5 — the zero-coverage modules that are not
 * Cloudflare: the dependency graph, load shedding, and state machines.
 *
 * Each one is a wrapper over a shipped serializer, and each closes a specific "the platform
 * did this on purpose and could not say so":
 *
 *   getDependencyGraph    "what breaks if this connector goes away" — the registry every
 *                         module already writes its DELETE guard into
 *   getServicePriorities  "the platform stopped this service to save the host" reads as an
 *                         outage to everyone who cannot see the shed stack
 *   listStateMachines /   an instance stuck in a state is a business process halted, and
 *   listMachineInstances  nothing in the model's hands could see one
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

/**
 * `getTopologyGraph` caches in Redis for 60s and a tool has no Fastify instance to reach
 * `app.redis` through — the same reason `replayRealtimeChannel` is standalone. One lazy
 * connection, closed with the process, rather than eight table scans per question: the
 * /topology page warms the very same key.
 */
let toolRedis: Redis | null = null
const redis = (): Redis => (toolRedis ??= createRedis('assistant-tools'))
export function closeAssistantToolRedis(): void {
  toolRedis?.disconnect()
  toolRedis = null
}

// ---- dependency graph ----------------------------------------------------------------------

const getDependencyGraphInput = z.object({
  of: z.string().max(200).optional(),
  type: z.string().max(40).optional(),
  limit: limitSchema,
})

const getDependencyGraph: AssistantTool<z.infer<typeof getDependencyGraphInput>> = {
  name: 'getDependencyGraph',
  description:
    'What in this workspace depends on what: data sources, datasets, visualizations, dashboards, alert rules, workflows and saved searches, ' +
    'with an edge wherever one uses another. ' +
    'This is the blast-radius read — "if this connector breaks, what stops working" — and the reason a delete is refused. ' +
    'Name a thing in "of" to get only its neighbourhood. Note this is the DEPENDENCY graph, not the service call graph: for runtime service-to-service ' +
    'traffic use getServiceGraph or the trace tools.',
  risk: 'read',
  input: getDependencyGraphInput,
  parameters: objectSchema({
    of: { type: 'string', description: 'a node name or id — returns only what it touches, one hop each way' },
    type: {
      type: 'string',
      description: 'only nodes of this type: data_source, dataset, visualization, dashboard, alert_rule, workflow, saved_search',
    },
    limit: limitField('how many nodes to return (default 20)'),
  }),
  async run(ctx: ToolContext, input) {
    const graph = await getTopologyGraph(redis(), ctx.workspaceId)
    const limit = clampLimit(input.limit)

    let nodes = graph.nodes
    let edges = graph.edges
    if (input.of) {
      const needle = input.of.trim().toLowerCase()
      const focus = graph.nodes.find((n) => n.id === input.of) ?? graph.nodes.find((n) => n.label.toLowerCase() === needle)
      if (!focus) throw errors.notFound('graph node', input.of)
      // one hop in each direction: the neighbourhood is the answer to "what breaks",
      // and the whole graph would spend the byte budget on things nobody asked about
      edges = graph.edges.filter((e) => e.source === focus.id || e.target === focus.id)
      const touched = new Set([focus.id, ...edges.flatMap((e) => [e.source, e.target])])
      nodes = graph.nodes.filter((n) => touched.has(n.id))
    }
    if (input.type) nodes = nodes.filter((n) => n.type === input.type)

    const byId = new Map(nodes.map((n) => [n.id, n]))
    return {
      totals: { nodes: graph.nodes.length, edges: graph.edges.length },
      focus: input.of ?? null,
      nodes: nodes.slice(0, limit).map((n) => ({ id: n.id, type: n.type, label: n.label })),
      // edges as labels, not ids: a model comparing two uuids learns nothing
      edges: edges
        .filter((e) => byId.has(e.source) || byId.has(e.target))
        .slice(0, limit * 2)
        .map((e) => ({
          from: byId.get(e.source)?.label ?? e.source,
          fromType: byId.get(e.source)?.type ?? null,
          to: byId.get(e.target)?.label ?? e.target,
          toType: byId.get(e.target)?.type ?? null,
          kind: e.kind,
        })),
      ...(nodes.length > limit ? { truncated: true } : {}),
    }
  },
  cite: () => [{ kind: 'dashboard', label: 'dependency graph', href: '/topology' }],
}

// ---- load shedding --------------------------------------------------------------------------

const getServicePrioritiesInput = z.object({ node: z.string().min(1).max(200), limit: limitSchema })

async function resolveNodeRow(ctx: ToolContext, ref: string) {
  const [byName] = await db
    .select()
    .from(infraNodes)
    .where(and(eq(infraNodes.name, ref), eq(infraNodes.workspaceId, ctx.workspaceId)))
    .limit(1)
  if (byName) return byName
  if (UUID_RE.test(ref)) {
    const [byId] = await db
      .select()
      .from(infraNodes)
      .where(and(eq(infraNodes.id, ref), eq(infraNodes.workspaceId, ctx.workspaceId)))
      .limit(1)
    if (byId) return byId
  }
  throw errors.notFound('node', ref)
}

const getServicePriorities: AssistantTool<z.infer<typeof getServicePrioritiesInput>> = {
  name: 'getServicePriorities',
  description:
    'Load shedding on one host: which services are declared critical, high, medium or low, what the thresholds are, ' +
    'whether the controller is currently shedding, which services it has stopped and in what order, and the recent shed/restore events. ' +
    'This is the answer to "this service is not running and nobody deployed anything" — the platform may have stopped it deliberately to save the host, ' +
    'and it restores in reverse priority order once the pressure drops.',
  risk: 'read',
  input: getServicePrioritiesInput,
  parameters: objectSchema(
    { node: { type: 'string', description: 'the host, by name or id (from listNodes)' }, limit: limitField('how many recent shed events to return (default 20)') },
    ['node'],
  ),
  async run(ctx, input) {
    const node = await resolveNodeRow(ctx, input.node)
    const [priorities, state, settings, events] = await Promise.all([
      listPriorities(ctx.workspaceId, node.id),
      getSheddingState(ctx.workspaceId, node.id),
      getSheddingSettings(ctx.workspaceId, node.id),
      listSheddingEvents(ctx.workspaceId, node.id, clampLimit(input.limit)),
    ])
    const shedStack = ((state.shed as Array<{ service?: string; tier?: string; at?: string }> | null) ?? []).map(
      (entry) => ({ service: entry.service ?? null, tier: entry.tier ?? null, at: entry.at ?? null }),
    )
    return {
      node: { id: node.id, name: node.name },
      // the one line that decides how to read everything else
      shedding: shedStack.length > 0,
      settings: {
        enabled: settings.enabled,
        // a dry-run controller decides and does not act: the events below are what it
        // WOULD have stopped, and nothing on the host moved
        dryRun: settings.dryRun,
        metric: settings.metric,
        shedThreshold: settings.shedThreshold,
        restoreThreshold: settings.restoreThreshold,
        sustainSeconds: settings.sustainSeconds,
      },
      pressureSince: state.pressureSince,
      lastValue: state.lastValue,
      lastEvaluatedAt: state.lastEvaluatedAt,
      // in shed order, which is the order they will be restored in reverse
      shedStack,
      services: priorities.map((row) => ({
        service: row.service,
        kind: row.kind,
        tier: row.tier,
        // the dependency edges the plan walks: a service is never shed before what depends on it
        dependsOn: row.dependsOn as string[],
      })),
      events: events.map((row) => ({
        at: row.createdAt,
        action: row.action,
        service: row.service,
        tier: row.tier,
        value: row.value,
        reason: row.reason,
        dryRun: row.dryRun,
      })),
      ...(priorities.length === 0
        ? { note: 'No service priorities are declared for this host, so the controller sheds nothing here — a stopped service on it was stopped by something else.' }
        : {}),
    }
  },
  cite: (_input, output) => {
    const node = (output as { node: { id: string; name: string } }).node
    return [{ kind: 'metric', label: `${node.name} — priorities`, href: `/infrastructure?node=${node.id}`, resourceId: node.id }]
  },
}

// ---- state machines ---------------------------------------------------------------------------

const listStateMachinesInput = z.object({ q: z.string().max(200).optional(), limit: limitSchema })

const listStateMachines: AssistantTool<z.infer<typeof listStateMachinesInput>> = {
  name: 'listStateMachines',
  description:
    'The state machines defined in this workspace — the business processes modelled as states and transitions (an order, a claim, an onboarding) — ' +
    'with their status, how many states they declare and how many instances are running in each. ' +
    'Use this to find the machine name to pass to listMachineInstances.',
  risk: 'read',
  input: listStateMachinesInput,
  parameters: objectSchema({
    q: { type: 'string', description: 'match part of the machine name' },
    limit: limitField('how many machines to return (default 20)'),
  }),
  async run(ctx, input) {
    const rows = await db
      .select()
      .from(stateMachines)
      .where(eq(stateMachines.workspaceId, ctx.workspaceId))
      .orderBy(desc(stateMachines.createdAt))
      .limit(clampLimit(input.limit))
    const needle = input.q?.trim().toLowerCase()
    const matched = needle ? rows.filter((row) => row.name.toLowerCase().includes(needle)) : rows
    return {
      total: matched.length,
      items: matched.map((row) => {
        const def = (row.definition as { states?: unknown[]; transitions?: unknown[] } | null) ?? {}
        return {
          id: row.id,
          name: row.name,
          slug: row.slug,
          status: row.status,
          states: (def.states ?? []).length,
          transitions: (def.transitions ?? []).length,
          // an ingress that creates instances is why a machine can gain instances
          // nobody in this workspace started
          autoCreateInstances: row.autoCreateInstances,
          updatedAt: row.updatedAt,
        }
      }),
    }
  },
  cite: (_input, output) =>
    ((output as { items: Array<{ id: string; name: string }> }).items ?? []).slice(0, 5).map((machine) => ({
      kind: 'dashboard' as const,
      label: machine.name,
      href: '/state-machines',
      resourceId: machine.id,
    })),
}

const listMachineInstancesInput = z.object({
  machine: z.string().min(1).max(200),
  state: z.string().max(200).optional(),
  status: z.enum(['running', 'completed', 'failed']).optional(),
  limit: limitSchema,
})

const listMachineInstances: AssistantTool<z.infer<typeof listMachineInstancesInput>> = {
  name: 'listMachineInstances',
  description:
    'The instances of one state machine: their business key, the state each is sitting in, its status, and when it last moved. ' +
    'An instance that has not moved in a long time is a business process that stalled — a transition whose event never arrived, or whose condition never matched. ' +
    'Filter by state to answer "how many orders are stuck in payment_pending".',
  risk: 'read',
  input: listMachineInstancesInput,
  parameters: objectSchema(
    {
      machine: { type: 'string', description: 'the machine, by name, slug or id (from listStateMachines)' },
      state: { type: 'string', description: 'only instances currently in this state' },
      status: {
        type: 'string',
        enum: ['running', 'completed', 'failed'],
        description: 'only instances with this lifecycle status',
      },
      limit: limitField('how many instances to return (default 20)'),
    },
    ['machine'],
  ),
  async run(ctx, input) {
    const needle = input.machine.trim().toLowerCase()
    const machines = await db.select().from(stateMachines).where(eq(stateMachines.workspaceId, ctx.workspaceId))
    const machine =
      machines.find((m) => m.id === input.machine) ??
      machines.find((m) => m.slug.toLowerCase() === needle) ??
      machines.find((m) => m.name.toLowerCase() === needle) ??
      machines.find((m) => m.name.toLowerCase().includes(needle))
    if (!machine) throw errors.notFound('state machine', input.machine)

    const conds = [eq(machineInstances.workspaceId, ctx.workspaceId), eq(machineInstances.machineId, machine.id)]
    if (input.state) conds.push(eq(machineInstances.currentState, input.state))
    if (input.status) conds.push(eq(machineInstances.status, input.status))
    const rows = await db
      .select()
      .from(machineInstances)
      .where(and(...conds))
      .orderBy(desc(machineInstances.updatedAt))
      .limit(clampLimit(input.limit))

    const byState = new Map<string, number>()
    for (const row of rows) byState.set(row.currentState, (byState.get(row.currentState) ?? 0) + 1)
    return {
      machine: { id: machine.id, name: machine.name, status: machine.status },
      total: rows.length,
      // the shape of the answer to "where are they piling up", over what was returned
      byState: Object.fromEntries([...byState.entries()].sort((a, b) => b[1] - a[1])),
      items: rows.map((row) => ({
        id: row.id,
        businessKey: row.businessKey,
        currentState: row.currentState,
        status: row.status,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        /**
         * `context` is deliberately absent. It is whatever the integration put there —
         * customer records, payloads, sometimes tokens — and "where is this instance stuck"
         * is answered by the state, not by the business data inside it.
         */
      })),
      note: 'Counts are over the instances returned, not the whole machine — raise the limit or filter by state for a total.',
    }
  },
  cite: (_input, output) => {
    const machine = (output as { machine: { id: string; name: string } }).machine
    return [{ kind: 'dashboard', label: machine.name, href: '/state-machines', resourceId: machine.id }]
  },
}

export const ASSISTANT_PLATFORM_TOOLS: AssistantTool<never>[] = [
  getDependencyGraph,
  getServicePriorities,
  listStateMachines,
  listMachineInstances,
] as unknown as AssistantTool<never>[]
