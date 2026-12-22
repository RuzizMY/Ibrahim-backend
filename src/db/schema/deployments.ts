import { boolean, index, jsonb, pgEnum, pgSchema, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

// §4.5 all app tables isolated in the `ibrahim` Postgres schema (shared Supabase DB)
const dbSchema = pgSchema('ibrahim')

// §13.1 deployment manager tables (plan 10). target config / canary /
// healthCheck / deployConfig / triggeredBy are jsonb — shapes validated by zod
// at the route layer. Secret material (kubeconfig, ssh keys, secret env var
// values, secret-group keys) lives in the vault, never in these tables.

const id = () => uuid('id').primaryKey().$defaultFn(newId)
const createdAt = () => timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow()
const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true, mode: 'string' })
    .notNull()
    .defaultNow()
    .$onUpdateFn(() => new Date().toISOString())

export const deployTargetTypeEnum = dbSchema.enum('deploy_target_type', [
  'kubernetes',
  'docker_swarm',
  'ssh',
  'vercel',
  'railway',
  // a host that already runs a Fleet Agent: the deploy script goes down the
  // signed command channel PLAN_2 built, so there is no inbound sshd, no second
  // key, and the node's own allowlist decides whether it may run scripts at all
  'agent',
])

export const deployStrategyEnum = dbSchema.enum('deploy_strategy', ['rolling', 'blue_green', 'canary'])

export const deployEnvironmentEnum = dbSchema.enum('deploy_environment', ['dev', 'staging', 'production'])

export const deploymentStatusEnum = dbSchema.enum('deployment_status', [
  'pending',
  'in_progress',
  'healthy',
  'unhealthy',
  'rolled_back',
  'failed',
])

export const secretGroupScopeEnum = dbSchema.enum('secret_group_scope', ['workspace', 'project', 'service'])

export const deployTargets = dbSchema.table(
  'deploy_targets',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    type: deployTargetTypeEnum('type').notNull(),
    /** non-secret fields ONLY (k8s namespace/context, ssh host/port/user, provider project) */
    config: jsonb('config').notNull().default({}),
    /**
     * Where this workspace deploys when nobody said. A self-hosted platform owns
     * no machines, so the host has to be named once — but once per WORKSPACE, not
     * once per application, which is what asking on every wizard amounted to.
     * At most one per workspace; the first target created becomes it.
     */
    isDefault: boolean('is_default').notNull().default(false),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('deploy_targets_ws_created_idx').on(t.workspaceId, t.createdAt),
    uniqueIndex('deploy_targets_ws_default_idx')
      .on(t.workspaceId)
      .where(sql`${t.isDefault}`),
  ],
)

export const servicesDeploy = dbSchema.table(
  'services_deploy',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    /** optional link to a CI project (§13.1) — pipeline deploy steps resolve through it */
    projectId: uuid('project_id'),
    targetId: uuid('target_id').notNull(),
    strategy: deployStrategyEnum('strategy').notNull().default('rolling'),
    /** { steps: [{ weightPct, holdMinutes }] } — canary strategy only */
    canary: jsonb('canary'),
    /** { type: "http", path, port, ... } | { type: "tcp", port, ... } | null */
    healthCheck: jsonb('health_check'),
    /**
     * PLAN_11 R3 §29 — { gracePeriodSeconds, preStopSleepSeconds } | null.
     * Rendered into the workload's `terminationGracePeriodSeconds` and a preStop
     * hook, so in-flight requests finish instead of being cut off mid-response.
     */
    drain: jsonb('drain'),
    /** driver-specific deploy shape (k8s deployment/container/image template, ssh scripts) */
    deployConfig: jsonb('deploy_config').notNull().default({}),
    /** §13.3 auto-rollback when health checks fail past threshold */
    autoRollback: boolean('auto_rollback').notNull().default(false),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('services_deploy_ws_created_idx').on(t.workspaceId, t.createdAt),
    uniqueIndex('services_deploy_ws_slug_idx').on(t.workspaceId, t.slug),
    index('services_deploy_project_idx').on(t.projectId),
  ],
)

export const deployments = dbSchema.table(
  'deployments',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    serviceId: uuid('service_id').notNull(),
    environment: deployEnvironmentEnum('environment').notNull(),
    /**
     * PLAN_11 §22: the immutable release being deployed. Nullable because
     * deployments predate releases and a manual "deploy this version string"
     * still has no release behind it — but a pipeline deploy always sets it,
     * and promotion between environments deploys the SAME id.
     */
    releaseId: uuid('release_id'),
    version: text('version').notNull(),
    commitSha: text('commit_sha').notNull().default(''),
    status: deploymentStatusEnum('status').notNull().default('pending'),
    strategy: deployStrategyEnum('strategy').notNull(),
    /** { kind: "pipeline", runId } | { kind: "manual", userId } | { kind: "rollback", fromDeploymentId } */
    triggeredBy: jsonb('triggered_by').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'string' }),
    finishedAt: timestamp('finished_at', { withTimezone: true, mode: 'string' }),
    /** ES event-store doc pointer for the archived log */
    logRef: text('log_ref'),
    error: text('error'),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
  },
  (t) => [
    index('deployments_service_created_idx').on(t.serviceId, t.createdAt),
    index('deployments_release_idx').on(t.releaseId),
    index('deployments_ws_created_idx').on(t.workspaceId, t.createdAt),
  ],
)

export const envVars = dbSchema.table(
  'env_vars',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    serviceId: uuid('service_id').notNull(),
    environment: deployEnvironmentEnum('environment').notNull(),
    key: text('key').notNull(),
    /** plaintext for non-secret vars; NULL when isSecret (value lives in the vault) */
    value: text('value'),
    isSecret: boolean('is_secret').notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('env_vars_service_env_key_idx').on(t.serviceId, t.environment, t.key)],
)

export const secretGroups = dbSchema.table(
  'secret_groups',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    scope: secretGroupScopeEnum('scope').notNull(),
    /** scope=project → CI project id */
    projectId: uuid('project_id'),
    /** scope=service → services_deploy id */
    serviceId: uuid('service_id'),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('secret_groups_ws_created_idx').on(t.workspaceId, t.createdAt)],
)
