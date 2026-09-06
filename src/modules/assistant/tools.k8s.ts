import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { k8sClusters } from '../../db/schema.js'
import { errors } from '../../lib/errors.js'
import { listResources, namespaceOverview, objectEvents } from '../k8s/reader.js'
import { K8S_KINDS } from '../k8s/schemas.js'
import {
  latestHealthFor,
  listClusters as listClusterRows,
  loadCluster,
  serializeCluster,
  type ClusterRow,
} from '../k8s/service.js'
import type { AssistantTool, ToolContext } from './tools.js'

/**
 * PLAN_9 N7 — the Kubernetes read tools.
 *
 * These are the PLAN_5 K1 read model, nothing more. Every one of them calls the
 * same `reader.ts` function the `/k8s/clusters/:id/...` GET routes call, which
 * matters twice over: secret objects come back masked by `maskSecret` because
 * that is where the masking lives, and an API-server failure comes back as the
 * module's own wrapped error rather than a stack.
 *
 * **On "RBAC-checked" (PLAN_9 §N7).** The `k8s_role_bindings` table gates
 * *operations* — restart, scale, delete — through `assertOperationAllowed`. Reads
 * in the shipped platform are gated by workspace role (`viewer`) plus the
 * `read:k8s` token scope, and are not namespace-scoped. These tools inherit that
 * exactly: they read what the caller can already read in the UI, and the assistant
 * offers no operation at all, so there is nothing here for a binding to gate. If
 * PLAN_5 later narrows reads per namespace, this file changes with it rather than
 * inventing a second, weaker rule now.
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

/** Clusters are named, not slugged — a model will say "prod-eu", not a uuid. */
async function resolveCluster(ctx: ToolContext, ref: string): Promise<ClusterRow> {
  const [byName] = await db
    .select()
    .from(k8sClusters)
    .where(and(eq(k8sClusters.name, ref), eq(k8sClusters.workspaceId, ctx.workspaceId)))
    .limit(1)
  if (byName) return byName
  if (UUID_RE.test(ref)) return loadCluster(ctx.workspaceId, ref)
  throw errors.notFound('cluster', ref)
}

const clusterRef = { type: 'string', description: 'cluster name or id' }

const clusterCitation = (cluster: { id: string; name: string }, path = '') => [
  {
    kind: 'document' as const,
    label: cluster.name,
    href: `/kubernetes/clusters/${cluster.id}${path}`,
    resourceId: cluster.id,
  },
]

// ---- fleet ---------------------------------------------------------------------------------

const listClustersInput = z.object({ limit: limitSchema })

const listClusters: AssistantTool<z.infer<typeof listClustersInput>> = {
  name: 'listClusters',
  description:
    'List the Kubernetes clusters registered in this workspace with their connection status and last health snapshot.',
  risk: 'read',
  input: listClustersInput,
  parameters: objectSchema({ limit: limitField('how many clusters to return (default 20)') }),
  async run(ctx, input) {
    const rows = await listClusterRows(ctx.workspaceId)
    return {
      items: rows.slice(0, clampLimit(input.limit)).map(({ cluster, health }) => ({
        id: cluster.id,
        name: cluster.name,
        provider: cluster.provider,
        distribution: cluster.distribution,
        region: cluster.region,
        version: cluster.version,
        status: cluster.status,
        lastSeenAt: cluster.lastSeenAt,
        lastError: cluster.lastError,
        nodes: health ? `${health.nodeReady}/${health.nodeCount} ready` : null,
        pods: health ? { running: health.podRunning, pending: health.podPending, failed: health.podFailed } : null,
        checkedAt: health?.checkedAt ?? null,
      })),
    }
  },
  cite: (_input, output) =>
    ((output as { items: Array<{ id: string; name: string }> }).items ?? [])
      .slice(0, 5)
      .flatMap((cluster) => clusterCitation(cluster)),
}

// ---- one cluster ----------------------------------------------------------------------------

const getClusterInput = z.object({ cluster: z.string().min(1).max(200), namespaces: z.boolean().optional() })

const getCluster: AssistantTool<z.infer<typeof getClusterInput>> = {
  name: 'getCluster',
  description:
    'One cluster: connection status, version, node and pod counts from the last health probe, and optionally a per-namespace rollup of pods and unhealthy pods.',
  risk: 'read',
  input: getClusterInput,
  parameters: objectSchema(
    {
      cluster: clusterRef,
      namespaces: {
        type: 'boolean',
        description: 'include the per-namespace pod rollup — this talks to the API server, so only ask when needed',
      },
    },
    ['cluster'],
  ),
  async run(ctx, input) {
    const row = await resolveCluster(ctx, input.cluster)
    const health = (await latestHealthFor([row.id])).get(row.id) ?? null
    const cluster = serializeCluster(row, health)
    // the namespace rollup is three live list calls against the API server — it is
    // opt-in so a "which clusters do I have" question does not pay for it
    const namespaces = input.namespaces ? await namespaceOverview(row) : null
    return {
      id: cluster.id,
      name: cluster.name,
      provider: cluster.provider,
      distribution: cluster.distribution,
      region: cluster.region,
      version: cluster.version,
      status: cluster.status,
      connectionMode: cluster.connectionMode,
      lastSeenAt: cluster.lastSeenAt,
      lastError: cluster.lastError,
      health: cluster.health,
      ...(namespaces
        ? {
            namespaces: (namespaces as Array<Record<string, unknown>>).map((ns) => ({
              name: ns.name,
              phase: ns.phase,
              pods: ns.pods,
              unhealthy: ns.unhealthy,
              deployments: ns.deployments,
            })),
          }
        : {}),
    }
  },
  cite: (_input, output) => clusterCitation(output as { id: string; name: string }),
}

// ---- resources -------------------------------------------------------------------------------

const listClusterResourcesInput = z.object({
  cluster: z.string().min(1).max(200),
  kind: z.enum(K8S_KINDS),
  namespace: z.string().max(253).optional(),
  labelSelector: z.string().max(1000).optional(),
  limit: limitSchema,
})

const listClusterResources: AssistantTool<z.infer<typeof listClusterResourcesInput>> = {
  name: 'listClusterResources',
  description:
    'List Kubernetes objects of one kind in a cluster (pods, deployments, events, nodes, …) with their status summary. Use kind "events" to see what the cluster is complaining about.',
  risk: 'read',
  input: listClusterResourcesInput,
  parameters: objectSchema(
    {
      cluster: clusterRef,
      kind: { type: 'string', enum: [...K8S_KINDS], description: 'resource kind, lowercase plural as kubectl spells it' },
      namespace: { type: 'string', description: 'one namespace; omit for all namespaces' },
      labelSelector: { type: 'string', description: 'label selector, e.g. app=checkout' },
      limit: limitField('how many objects to return (default 20)'),
    },
    ['cluster', 'kind'],
  ),
  async run(ctx, input) {
    const row = await resolveCluster(ctx, input.cluster)
    const result = await listResources(row, input.kind, {
      limit: clampLimit(input.limit),
      ...(input.namespace ? { namespace: input.namespace } : {}),
      ...(input.labelSelector ? { labelSelector: input.labelSelector } : {}),
    })
    return {
      cluster: { id: row.id, name: row.name },
      kind: result.kind,
      namespaced: result.namespaced,
      items: result.items,
    }
  },
  cite: (input, output) =>
    clusterCitation((output as { cluster: { id: string; name: string } }).cluster, `?kind=${input.kind}`),
}

// ---- events for one object ----------------------------------------------------------------------

const getResourceEventsInput = z.object({
  cluster: z.string().min(1).max(200),
  name: z.string().min(1).max(253),
  namespace: z.string().max(253).optional(),
  kind: z.string().max(64).optional(),
  limit: limitSchema,
})

const getResourceEvents: AssistantTool<z.infer<typeof getResourceEventsInput>> = {
  name: 'getResourceEvents',
  description:
    'Kubernetes events for one object, the way "kubectl describe" finds them — the fastest way to see why a pod will not start.',
  risk: 'read',
  input: getResourceEventsInput,
  parameters: objectSchema(
    {
      cluster: clusterRef,
      name: { type: 'string', description: 'object name, e.g. the pod name' },
      namespace: { type: 'string', description: 'the object\'s namespace' },
      kind: { type: 'string', description: 'involved object kind in Kubernetes spelling, e.g. Pod or Deployment' },
      limit: limitField('how many events to return (default 20)'),
    },
    ['cluster', 'name'],
  ),
  async run(ctx, input) {
    const row = await resolveCluster(ctx, input.cluster)
    const items = await objectEvents(row, {
      name: input.name,
      ...(input.namespace ? { namespace: input.namespace } : {}),
      ...(input.kind ? { kind: input.kind } : {}),
      limit: clampLimit(input.limit),
    })
    return { cluster: { id: row.id, name: row.name }, object: input.name, items }
  },
  cite: (_input, output) => clusterCitation((output as { cluster: { id: string; name: string } }).cluster),
}

export const ASSISTANT_K8S_TOOLS: AssistantTool<never>[] = [
  listClusters,
  getCluster,
  listClusterResources,
  getResourceEvents,
] as unknown as AssistantTool<never>[]
