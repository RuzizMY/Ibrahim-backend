import { sql } from 'drizzle-orm'
import { date, doublePrecision, index, integer, jsonb, pgSchema, primaryKey, real, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

const dbSchema = pgSchema('ibrahim')

const id = () => uuid('id').primaryKey().$defaultFn(newId)
const createdAt = () => timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow()
const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true, mode: 'string' })
    .notNull()
    .defaultNow()
    .$onUpdateFn(() => new Date().toISOString())

/**
 * PLAN_5 K0/K1 — Kubernetes management.
 *
 * The entity this file exists for is `k8s_clusters`. Until now a cluster was only
 * ever implied: something you reached through a `deploy_targets` row that happened
 * to hold a kubeconfig. Fleet views, blueprints, policy and per-namespace cost all
 * need a cluster you can name, so K0 makes it first-class — additively. A cluster
 * may POINT AT a deploy target (`deployTargetId`), and when it does it reads that
 * target's vault kubeconfig rather than copying it; the deploy driver is untouched.
 */

export const k8sClusterStatusEnum = dbSchema.enum('k8s_cluster_status', [
  'unknown',
  'connected',
  /** reachable, but the last probe found not-ready nodes or a failing component */
  'degraded',
  'error',
])

export const k8sClusters = dbSchema.table(
  'k8s_clusters',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    /** aws | gcp | azure | digitalocean | onprem | other — informational, not an auth switch */
    provider: text('provider').notNull().default('other'),
    region: text('region').notNull().default(''),
    /** eks | gke | aks | doks | rke2 | k3s | openshift | vanilla */
    distribution: text('distribution').notNull().default('vanilla'),
    /** server gitVersion from the last successful probe */
    version: text('version'),
    status: k8sClusterStatusEnum('status').notNull().default('unknown'),
    /**
     * How to reach the API server. A discriminated union validated by zod at the
     * route layer — see `ClusterConnection` in modules/k8s/schemas.ts. NEVER holds
     * credential material: kubeconfigs go to the vault under ownerType 'cluster',
     * and the cloud modes derive a token from the cloud account's own secrets.
     */
    connection: jsonb('connection').notNull().default({}),
    /** set when this cluster was adopted from a deploy target — the kubeconfig stays that target's */
    deployTargetId: uuid('deploy_target_id'),
    /** set for the cloud-derived modes — credentials come from this account */
    cloudAccountId: uuid('cloud_account_id'),
    /** provider-side id of the inventory row this was imported from (EKS arn / DOKS uuid) */
    cloudResourceId: text('cloud_resource_id'),
    labels: jsonb('labels').notNull().default({}),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'string' }),
    lastError: text('last_error'),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    // one cluster per name per workspace — the name is what fleet views key on
    uniqueIndex('k8s_clusters_ws_name_idx').on(t.workspaceId, t.name),
    index('k8s_clusters_ws_created_idx').on(t.workspaceId, t.createdAt),
  ],
)

/**
 * Rolling health snapshot, one row per probe. Kept as history rather than a single
 * mutable row so "when did this cluster start losing nodes" is answerable without
 * a metric store; the sweep trims rows past the retention window.
 */
export const k8sClusterHealth = dbSchema.table(
  'k8s_cluster_health',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    clusterId: uuid('cluster_id').notNull(),
    status: k8sClusterStatusEnum('status').notNull().default('unknown'),
    version: text('version'),
    nodeCount: integer('node_count').notNull().default(0),
    nodeReady: integer('node_ready').notNull().default(0),
    nodeNotReady: integer('node_not_ready').notNull().default(0),
    namespaceCount: integer('namespace_count').notNull().default(0),
    podCount: integer('pod_count').notNull().default(0),
    podRunning: integer('pod_running').notNull().default(0),
    podPending: integer('pod_pending').notNull().default(0),
    podFailed: integer('pod_failed').notNull().default(0),
    /** distinct kubelet versions across nodes — more than one entry is a skew */
    nodeVersions: jsonb('node_versions').notNull().default([]),
    /** cpu/memory capacity + allocatable rollup, and anything else cheap to collect */
    capacity: jsonb('capacity').notNull().default({}),
    /** round-trip of the /version call — the cheapest available reachability signal */
    apiLatencyMs: real('api_latency_ms'),
    error: text('error'),
    checkedAt: timestamp('checked_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [index('k8s_cluster_health_cluster_checked_idx').on(t.clusterId, t.checkedAt)],
)

/**
 * Denormalized object index (K1). **Not** the source of truth — the API server is.
 * It exists so a fleet-wide list or search does not fan out N live calls, and so a
 * cluster that is briefly unreachable still renders its last known shape.
 */
export const k8sResourceCache = dbSchema.table(
  'k8s_resource_cache',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    clusterId: uuid('cluster_id').notNull(),
    /** plural lowercase kind as used by the reader registry: pods, deployments, … */
    kind: text('kind').notNull(),
    apiVersion: text('api_version').notNull().default(''),
    /** '' for cluster-scoped objects — nullable would make the unique index useless */
    namespace: text('namespace').notNull().default(''),
    name: text('name').notNull(),
    uid: text('uid').notNull().default(''),
    resourceVersion: text('resource_version').notNull().default(''),
    /** short health word the UI badges on: Running, Ready, Failed, Degraded, … */
    status: text('status').notNull().default(''),
    /** the same summary shape the live reader returns, so cached and live rows render identically */
    summary: jsonb('summary').notNull().default({}),
    labels: jsonb('labels').notNull().default({}),
    seenAt: timestamp('seen_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('k8s_resource_cache_identity_idx').on(t.clusterId, t.kind, t.namespace, t.name),
    index('k8s_resource_cache_ws_kind_idx').on(t.workspaceId, t.kind, t.name),
    index('k8s_resource_cache_cluster_seen_idx').on(t.clusterId, t.seenAt),
  ],
)

/**
 * K2 — every mutating verb, in spirit a sibling of `infra_commands`: who, what,
 * where, with which params, and what came back. It is written whether the verb
 * succeeded or not, because "someone tried to drain node-3 and was refused" is
 * the row an incident review actually wants.
 *
 * This table does not replace `audit_logs` — `writeAudit()` is called alongside
 * it. The audit log answers "what happened in this workspace"; this one answers
 * "what happened to this cluster", with the k8s-shaped columns to filter on.
 */
export const k8sOperationStatusEnum = dbSchema.enum('k8s_operation_status', ['ok', 'failed'])

/** A workflow can actuate a cluster too, and it is not a user — so the actor is typed. */
export const k8sActorTypeEnum = dbSchema.enum('k8s_actor_type', ['user', 'workflow', 'system'])

export const k8sOperations = dbSchema.table(
  'k8s_operations',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    clusterId: uuid('cluster_id').notNull(),
    actorType: k8sActorTypeEnum('actor_type').notNull().default('user'),
    /** null for workflow/system actors — there is no person to point at */
    actorId: uuid('actor_id'),
    verb: text('verb').notNull(),
    kind: text('kind').notNull().default(''),
    namespace: text('namespace').notNull().default(''),
    name: text('name').notNull().default(''),
    params: jsonb('params').notNull().default({}),
    status: k8sOperationStatusEnum('status').notNull().default('ok'),
    /** verb-specific outcome: replicas set, pods evicted, revision rolled back to */
    result: jsonb('result').notNull().default({}),
    error: text('error'),
    durationMs: integer('duration_ms'),
    ip: text('ip'),
    createdAt: createdAt(),
  },
  (t) => [
    index('k8s_operations_cluster_created_idx').on(t.clusterId, t.createdAt),
    index('k8s_operations_ws_created_idx').on(t.workspaceId, t.createdAt),
  ],
)

/**
 * K2 — additive RBAC. A binding **narrows**, it never grants beyond the workspace
 * role: an editor with a binding can act inside it, an editor without one cannot
 * act at all, and a viewer can never be granted write no matter what a binding
 * says. Owners and admins are outside this table by design — a workspace owner
 * who can rotate the cluster credential cannot be meaningfully fenced by a row
 * they are allowed to delete.
 */
export const k8sRoleBindings = dbSchema.table(
  'k8s_role_bindings',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    /** 'team' lands with K6; the column exists now so the K6 migration adds no ALTER */
    subjectType: text('subject_type').notNull().default('user'),
    subjectId: uuid('subject_id').notNull(),
    /** null = every cluster in the workspace */
    clusterId: uuid('cluster_id'),
    /** exact name, or a single-`*` glob: `*`, `team-*`, `*-staging` */
    namespacePattern: text('namespace_pattern').notNull().default('*'),
    /** verb names, or `*` for all of them */
    verbs: text('verbs').array().notNull().default([]),
    description: text('description').notNull().default(''),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('k8s_role_bindings_ws_subject_idx').on(t.workspaceId, t.subjectId)],
)

/**
 * KUBERNETES.md §9 — Helm chart repositories. A workspace-level catalog, not a
 * per-cluster one: the same `bitnami` entry installs onto any cluster. No
 * credential column — a private repository would need one, and until the vault
 * owner for it exists the honest answer is "public repositories only", said at
 * the route rather than stored half-wired here.
 */
export const helmRepositories = dbSchema.table(
  'helm_repositories',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    /** the repository root — `index.yaml` is read from beneath it */
    url: text('url').notNull(),
    lastSyncedAt: timestamp('last_synced_at', { withTimezone: true, mode: 'string' }),
    lastError: text('last_error'),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('helm_repositories_ws_name_idx').on(t.workspaceId, t.name)],
)

/**
 * KUBERNETES.md §11 — cluster blueprints: what every assigned cluster should run.
 *
 * A blueprint is a DECLARATION and nothing else. It holds no state about a
 * cluster: whether an add-on is installed, on which version and with which
 * values is read off the cluster's own Helm release records every time, so
 * there is no "last applied" column to drift from what `helm list` says.
 * `items` is jsonb validated by zod (`blueprintItemSchema`) — a pinned chart
 * version, a release name, a namespace and the values that must hold.
 */
export const k8sBlueprints = dbSchema.table(
  'k8s_blueprints',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    items: jsonb('items').notNull().default([]),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('k8s_blueprints_ws_name_idx').on(t.workspaceId, t.name)],
)

/**
 * Which clusters a blueprint applies to, and what differs there. `overrides` is
 * keyed by item id: `{ values?: yaml, skip?: boolean }` — values are merged OVER
 * the blueprint's, so a cluster states only its difference.
 */
export const k8sBlueprintClusters = dbSchema.table(
  'k8s_blueprint_clusters',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    blueprintId: uuid('blueprint_id').notNull(),
    clusterId: uuid('cluster_id').notNull(),
    overrides: jsonb('overrides').notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('k8s_blueprint_clusters_identity_idx').on(t.blueprintId, t.clusterId),
    index('k8s_blueprint_clusters_cluster_idx').on(t.clusterId),
  ],
)

// ---- docs/KUBE.md data enhancements (migration 0095) --------------------------------------

/**
 * Who owns a workload, and who to escalate to. A row names one workload
 * (`kind` + `name`) or, with both null, a whole namespace — the default for
 * everything in it. `clusterId` null applies the rule to that namespace on
 * every cluster. The most specific row wins; a workload with no row falls back
 * to its own `team`/`owner` labels, and says that is where the answer came from.
 */
export const k8sWorkloadOwners = dbSchema.table(
  'k8s_workload_owners',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    clusterId: uuid('cluster_id'),
    namespace: text('namespace').notNull(),
    kind: text('kind'),
    name: text('name'),
    team: text('team').notNull().default(''),
    /** a workspace member — validated at write time, never trusted from the body */
    ownerUserId: uuid('owner_user_id'),
    /** free text: an email, a Slack channel, a phone number */
    contact: text('contact').notNull().default(''),
    /** ordered steps `{ afterMinutes, channel, contact }` — who to try next, and when */
    escalation: jsonb('escalation').notNull().default([]),
    runbookUrl: text('runbook_url'),
    notes: text('notes').notNull().default(''),
    createdBy: uuid('created_by'),
    updatedBy: uuid('updated_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('k8s_workload_owners_scope_idx').on(
      t.workspaceId,
      sql`COALESCE(${t.clusterId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
      t.namespace,
      sql`COALESCE(${t.kind}, '')`,
      sql`COALESCE(${t.name}, '')`,
    ),
  ],
)

/**
 * One row per cluster · machine pool · UTC day, upserted by every health probe
 * with the day's PEAK requests (what the scheduler had to fit) and the latest
 * allocatable. The capacity forecast reads these; `k8s_cluster_health` keeps
 * only 72 hours, which is too short to see a trend in.
 */
export const k8sCapacityDaily = dbSchema.table(
  'k8s_capacity_daily',
  {
    workspaceId: uuid('workspace_id').notNull(),
    clusterId: uuid('cluster_id').notNull(),
    day: date('day', { mode: 'string' }).notNull(),
    pool: text('pool').notNull(),
    nodes: integer('nodes').notNull().default(0),
    cpuAllocatable: doublePrecision('cpu_allocatable').notNull().default(0),
    memoryAllocatable: doublePrecision('memory_allocatable').notNull().default(0),
    cpuRequestedPeak: doublePrecision('cpu_requested_peak').notNull().default(0),
    memoryRequestedPeak: doublePrecision('memory_requested_peak').notNull().default(0),
    podsPendingPeak: integer('pods_pending_peak').notNull().default(0),
    samples: integer('samples').notNull().default(0),
    updatedAt: updatedAt(),
  },
  (t) => [
    primaryKey({ name: 'k8s_capacity_daily_pk', columns: [t.clusterId, t.day, t.pool] }),
    index('k8s_capacity_daily_ws_idx').on(t.workspaceId, t.day),
  ],
)

/**
 * An operator's own price for a cluster's capacity. When set it prices EVERY
 * node of the cluster (one currency, one basis); when absent the public
 * catalogue prices what it can and the rest is reported unpriced, never zero.
 */
export const k8sCostRates = dbSchema.table('k8s_cost_rates', {
  clusterId: uuid('cluster_id').primaryKey(),
  workspaceId: uuid('workspace_id').notNull(),
  costPerCoreHour: doublePrecision('cost_per_core_hour').notNull(),
  costPerGibHour: doublePrecision('cost_per_gib_hour').notNull(),
  currency: text('currency').notNull().default('USD'),
  updatedBy: uuid('updated_by'),
  updatedAt: updatedAt(),
})
