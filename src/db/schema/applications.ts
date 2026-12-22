import {
  boolean,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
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
 * PLAN_6 A0 — the Application entity.
 *
 * Everything PLAN_6 draws (overview, timeline, env tabs, domains, metrics) assumes
 * ONE object that owns source + build + environments + deployments. Today that is
 * two rows a user creates by hand: a CI `projects` row (repo binding) and a
 * `services_deploy` row (deploy target), joined by a nullable project_id.
 *
 * This file adds the owner. It does NOT fork the engines: `applications` POINTS AT
 * the shipped rows (`projectId`, `serviceId`), both nullable, and no shipped table
 * is ALTERed. An existing pipeline+service pair is adopted, never migrated.
 *
 * `app_environments` replaces the bare `deploy_environment` enum with rows, while
 * keeping the enum value in `slot` as the storage key — so `env_vars` and
 * `deployments` keep writing exactly what they write today.
 */

/** What the app is, which decides the provisioning template A2 generates. */
export const appKindEnum = dbSchema.enum('app_kind', ['web', 'api', 'static', 'docker', 'worker', 'k8s'])

/** Rollup over deployments + pipeline runs — derived, never authoritative. */
export const appStatusEnum = dbSchema.enum('app_status', ['never_deployed', 'deploying', 'healthy', 'failed'])

/** Maps 1:1 onto the shipped `deploy_environment` enum (dev | staging | production). */
export const appEnvSlotEnum = dbSchema.enum('app_env_slot', ['dev', 'staging', 'production'])

export const applications = dbSchema.table(
  'applications',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    kind: appKindEnum('kind').notNull().default('web'),
    /** → CI `projects`. Null for docker-image-only apps that never build from source. */
    projectId: uuid('project_id'),
    /** → `services_deploy`. Null until the first deploy provisions one (A2). */
    serviceId: uuid('service_id'),
    /**
     * A1 detection output, stored verbatim so the wizard can show what was found
     * and how sure it was: { stack[], packageManager, port, confidence, ... }.
     */
    detected: jsonb('detected').notNull().default({}),
    /**
     * The reviewed, user-owned config A2 provisions from:
     * { buildCommand, startCommand, port, rootDir, dockerfilePath, nodeVersion }.
     */
    config: jsonb('config').notNull().default({}),
    status: appStatusEnum('status').notNull().default('never_deployed'),
    /** last deployment row this app rolled up from — the "current version" pointer */
    currentDeploymentId: uuid('current_deployment_id'),
    /** free-form grouping (PLAN_6's deferred "Project" layer — see PLAN_6_IMPLT §8 call 3) */
    labels: text('labels').array().notNull().default([]),
    archivedAt: timestamp('archived_at', { withTimezone: true, mode: 'string' }),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('applications_ws_created_idx').on(t.workspaceId, t.createdAt),
    uniqueIndex('applications_ws_slug_idx').on(t.workspaceId, t.slug),
    index('applications_project_idx').on(t.projectId),
    index('applications_service_idx').on(t.serviceId),
  ],
)

export const appEnvironments = dbSchema.table(
  'app_environments',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    appId: uuid('app_id').notNull(),
    /** display name — "Production", "PR previews". Unique per app. */
    name: text('name').notNull(),
    /** storage key into the shipped enum: env_vars / deployments write this value */
    slot: appEnvSlotEnum('slot').notNull(),
    /** glob matched against the pushed ref — "main", "release/*" */
    branchPattern: text('branch_pattern').notNull().default('main'),
    autoDeploy: boolean('auto_deploy').notNull().default(false),
    /** → `deploy_targets`. Null means "inherit the app's service target". */
    targetId: uuid('target_id'),
    /**
     * Kubernetes only: the namespace this environment deploys into. Null = the
     * service's namespace, as `<slug>-<slot>` (the shipped shape). Set = its own
     * namespace under the bare slug (env-workload.ts → `scopeDeployConfig`).
     */
    namespace: text('namespace'),
    /** how user traffic moves between releases; targetId still says where it runs */
    trafficRouter: jsonb('traffic_router'),
    /** the A4 gate the A7 "Safe" template consumes */
    requiresApproval: boolean('requires_approval').notNull().default(false),
    /** render order in the UI — low first */
    order: integer('order').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('app_environments_app_order_idx').on(t.appId, t.order),
    uniqueIndex('app_environments_app_name_idx').on(t.appId, t.name),
  ],
)

/**
 * A2 §13/§30/§33 — the deployment timeline.
 *
 * The 8-phase state machine PLAN_6 §33 asks for is a PROJECTION over this stream,
 * not a column: `deployments.status` (6 values) stays the durable status the
 * shipped runner writes, and no enum is migrated. That keeps the deploy path
 * exactly as risky as it is today — which is to say, unchanged.
 *
 * Append-only. Composite PK (id, at) mirrors `pipeline_runs`, so a future
 * range partition on `at` needs no table rewrite.
 */
export const appEventPhaseEnum = dbSchema.enum('app_event_phase', [
  'pending',
  'queued',
  'building',
  'testing',
  'packaging',
  'deploying',
  'health_check',
  'success',
  'failed',
  'canceled',
  'rolled_back',
])

export const appEventStatusEnum = dbSchema.enum('app_event_status', ['info', 'running', 'success', 'failed', 'skipped'])

/**
 * A3 §14 — the failure explanation.
 *
 * One row per terminal failure, written by `explain.ts` from the rule catalog
 * below. IMMUTABLE: the row keeps saying what went wrong even after the fix
 * landed, because "why did production break last Tuesday" is a question the
 * platform has to answer, and a mutated row cannot.
 *
 * `fix` is a BOUNDED action, never a shell command: the autofix route executes
 * the stored `{ action, target, params }` and nothing the caller sends.
 */
export const appFailureSourceEnum = dbSchema.enum('app_failure_source', ['pipeline', 'deployment', 'k8s', 'unknown'])

export const appFailures = dbSchema.table(
  'app_failures',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    appId: uuid('app_id').notNull(),
    deploymentId: uuid('deployment_id'),
    runId: uuid('run_id'),
    environmentId: uuid('environment_id'),
    /** which rule fired — `missing_env_var`, `oom_killed`, … or `unknown` */
    cause: text('cause').notNull(),
    /** null when the classifier degraded honestly instead of inventing a cause */
    ruleId: uuid('rule_id'),
    source: appFailureSourceEnum('source').notNull().default('unknown'),
    /** the §33 phase the failure landed in — Build, Deploy, Health check */
    phase: appEventPhaseEnum('phase').notNull().default('failed'),
    /** §14's three answers, already in plain language */
    what: text('what').notNull(),
    why: text('why').notNull().default(''),
    /** `{ action, target, params, label, hint }` — null when nothing is automatable */
    fix: jsonb('fix'),
    /** 0..1 — an unmatched failure is 0 and says so in the UI */
    confidence: integer('confidence').notNull().default(0),
    /** the evidence the classifier matched on, kept for "View technical logs" */
    logTail: jsonb('log_tail').notNull().default([]),
    /** `{ action, userId, at, result }` once someone pressed Fix Automatically */
    resolvedBy: jsonb('resolved_by'),
    resolvedAt: timestamp('resolved_at', { withTimezone: true, mode: 'string' }),
    createdAt: createdAt(),
  },
  (t) => [
    index('app_failures_app_created_idx').on(t.appId, t.createdAt),
    index('app_failures_deployment_idx').on(t.deploymentId),
    index('app_failures_run_idx').on(t.runId),
    // NOT a unique index: `deployment_id`/`run_id` are nullable and Postgres
    // treats NULLs as distinct, so uniqueness would silently not hold. One
    // explanation per attempt is enforced in `explain.ts` instead.
  ],
)

/**
 * A3 — the seeded cause catalog. Data, not code: a new cause ships as a row,
 * and a workspace can add its own without a deploy. `workspaceId` null is a
 * builtin; a workspace row with the same `cause` overrides it.
 */
export const appFailureRules = dbSchema.table(
  'app_failure_rules',
  {
    id: id(),
    /** null = builtin, shared by every workspace */
    workspaceId: uuid('workspace_id'),
    cause: text('cause').notNull(),
    /** `{ pattern, flags, phases[], sources[], exitCodes[] }` — zod-validated at the route */
    matcher: jsonb('matcher').notNull().default({}),
    /** `{ what, why, fixText }` with `$1`/`$key` placeholders filled from the match */
    copy: jsonb('copy').notNull().default({}),
    /** `{ action, target, params }` or null when the user must decide */
    autofix: jsonb('autofix'),
    /** higher wins; the first match at the highest priority is the cause */
    priority: integer('priority').notNull().default(0),
    enabled: boolean('enabled').notNull().default(true),
    builtin: boolean('builtin').notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('app_failure_rules_ws_idx').on(t.workspaceId, t.priority),
    uniqueIndex('app_failure_rules_scope_cause_idx').on(t.workspaceId, t.cause),
    // the index above cannot hold for builtins: `workspace_id` is NULL there and
    // Postgres counts NULLs as distinct, so two API instances seeding at once
    // would both insert. Partial index makes the second one lose.
    uniqueIndex('app_failure_rules_builtin_cause_idx')
      .on(t.cause)
      .where(sql`${t.workspaceId} IS NULL`),
  ],
)

/**
 * A5 §17 — domains.
 *
 * The `domains` table already exists (workspace, project, domain, status,
 * sslStatus, verificationRecord) and nothing consumed it. This table adds what
 * PLAN_6 needs ON TOP of it rather than widening it: which application and
 * environment the hostname serves, who publishes the DNS record, and where the
 * certificate is in its ACME lifecycle.
 *
 * One row per `domains` row — the extension is 1:1, enforced by the unique
 * index, so a domain can never be claimed by two applications.
 */
export const appAcmeStateEnum = dbSchema.enum('app_acme_state', [
  /** nothing asked for a certificate yet */
  'none',
  'pending',
  'issued',
  'failed',
  /** the target cannot issue for us (no cert-manager, non-k8s target) */
  'unsupported',
])

/** Who writes the DNS record: the user by hand, or us through their provider. */
export const appDomainProviderEnum = dbSchema.enum('app_domain_provider', ['manual', 'cloudflare'])

export const appDomainsExt = dbSchema.table(
  'app_domains_ext',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    /** → the shipped `domains` row this extends */
    domainId: uuid('domain_id').notNull(),
    appId: uuid('app_id').notNull(),
    environmentId: uuid('environment_id'),
    provider: appDomainProviderEnum('provider').notNull().default('manual'),
    /** → `cloud_accounts` when the record is published for the user (cloudflare) */
    cloudAccountId: uuid('cloud_account_id'),
    /** provider ids, kept so removal cleans up what we created and nothing else */
    zoneId: text('zone_id'),
    recordId: text('record_id'),
    /** what the record must point at — the ingress hostname or load-balancer IP */
    target: text('target').notNull().default(''),
    /** `{ kind: "ingress" | "manual", namespace, name, service, port }` */
    routing: jsonb('routing').notNull().default({}),
    /** only read when the domain has a path prefix: the app is sent `/users`, not `/service-a/users` */
    stripPrefix: boolean('strip_prefix').notNull().default(false),
    acmeState: appAcmeStateEnum('acme_state').notNull().default('none'),
    certExpiresAt: timestamp('cert_expires_at', { withTimezone: true, mode: 'string' }),
    lastCheckAt: timestamp('last_check_at', { withTimezone: true, mode: 'string' }),
    lastError: text('last_error'),
    /** consecutive failed DNS checks — drives the backoff in `scheduling.ts` */
    attempts: integer('attempts').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('app_domains_ext_domain_idx').on(t.domainId),
    index('app_domains_ext_app_idx').on(t.appId),
    index('app_domains_ext_ws_check_idx').on(t.workspaceId, t.lastCheckAt),
  ],
)

/**
 * A5 §18 — scaling intent.
 *
 * ONE row, TWO renderings (§3): the simple UI moves `instances` and toggles
 * `autoscale`; Advanced edits the same row's CPU/memory targets. `scaling.ts`
 * renders it to an HPA or a replica patch — the row is the intent, the cluster
 * is the fact, and they are allowed to disagree until `appliedAt` catches up.
 */
export const appScaling = dbSchema.table(
  'app_scaling',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    appId: uuid('app_id').notNull(),
    environmentId: uuid('environment_id').notNull(),
    instances: integer('instances').notNull().default(1),
    autoscale: boolean('autoscale').notNull().default(false),
    minInstances: integer('min_instances').notNull().default(1),
    maxInstances: integer('max_instances').notNull().default(3),
    cpuTargetPct: integer('cpu_target_pct').notNull().default(70),
    /** null = no memory-based target on the HPA, which is the common case */
    memoryTargetPct: integer('memory_target_pct'),
    /**
     * What one instance asks the scheduler for — `{ cpuMillis, memoryMb, memoryLimitMb }`.
     * null = never set here, and whatever the Deployment already carries is left alone.
     */
    resources: jsonb('resources'),
    appliedAt: timestamp('applied_at', { withTimezone: true, mode: 'string' }),
    lastError: text('last_error'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('app_scaling_app_env_idx').on(t.appId, t.environmentId)],
)

/**
 * docs/APP_STORAGE.md — a persistent disk for one environment of an application.
 *
 * The row is the INTENT; the PersistentVolumeClaim the deploy driver creates is
 * the fact, read back live and never stored here. Deleting the row DETACHES the
 * disk on the next deploy and keeps the claim — data is only ever deleted by its
 * own explicit action, never as a side effect of removing a setting.
 */
export const appVolumes = dbSchema.table(
  'app_volumes',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    appId: uuid('app_id').notNull(),
    environmentId: uuid('environment_id').notNull(),
    /** [a-z0-9-], ≤ 20 — part of the claim name */
    name: text('name').notNull(),
    mountPath: text('mount_path').notNull(),
    sizeGb: integer('size_gb').notNull(),
    /** null = the cluster's default StorageClass */
    storageClass: text('storage_class'),
    /** 'ReadWriteOnce' | 'ReadWriteMany' */
    accessMode: text('access_mode').notNull().default('ReadWriteOnce'),
    /** pod securityContext.fsGroup; null = not set */
    fsGroup: integer('fs_group'),
    appliedAt: timestamp('applied_at', { withTimezone: true, mode: 'string' }),
    lastError: text('last_error'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('app_volumes_env_name_idx').on(t.appId, t.environmentId, t.name),
    uniqueIndex('app_volumes_env_mount_idx').on(t.appId, t.environmentId, t.mountPath),
  ],
)

/**
 * A7 §11 — the approval gate the **Safe** and **Enterprise** templates need.
 *
 * The gate itself is `app_environments.requiresApproval` (A4). This table is the
 * REQUEST: one row per blocked deploy attempt, so "who approved production on
 * Tuesday" is answerable and an approval cannot be replayed for a later commit —
 * it is bound to the sha it was granted for and consumed when it deploys.
 */
export const appApprovalStatusEnum = dbSchema.enum('app_approval_status', [
  'pending',
  'approved',
  'rejected',
  'consumed',
  'expired',
])

export const appDeployApprovals = dbSchema.table(
  'app_deploy_approvals',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    appId: uuid('app_id').notNull(),
    environmentId: uuid('environment_id').notNull(),
    /** the pipeline run that hit the gate — null for a manual deploy request */
    runId: uuid('run_id'),
    /** set once the approval actually produced a deployment */
    deploymentId: uuid('deployment_id'),
    /** what is being approved: an approval for one commit must not release another */
    commitSha: text('commit_sha').notNull().default(''),
    branch: text('branch').notNull().default(''),
    status: appApprovalStatusEnum('status').notNull().default('pending'),
    reason: text('reason').notNull().default(''),
    requestedBy: uuid('requested_by'),
    decidedBy: uuid('decided_by'),
    decidedAt: timestamp('decided_at', { withTimezone: true, mode: 'string' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('app_deploy_approvals_app_created_idx').on(t.appId, t.createdAt),
    index('app_deploy_approvals_env_status_idx').on(t.environmentId, t.status),
    index('app_deploy_approvals_run_idx').on(t.runId),
  ],
)

export const appDeployEvents = dbSchema.table(
  'app_deploy_events',
  {
    id: uuid('id').notNull().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    appId: uuid('app_id').notNull(),
    /** → `deployments` — null for build-phase events that precede a deployment */
    deploymentId: uuid('deployment_id'),
    /** → `pipeline_runs` — null for deploys that never built (rollback, manual image) */
    runId: uuid('run_id'),
    environmentId: uuid('environment_id'),
    /** `PipelineStarted`, `BuildCompleted`, `HealthCheckFailed`, … — free text by design */
    type: text('type').notNull(),
    phase: appEventPhaseEnum('phase').notNull(),
    status: appEventStatusEnum('status').notNull().default('info'),
    message: text('message').notNull().default(''),
    durationMs: integer('duration_ms'),
    data: jsonb('data').notNull().default({}),
    at: timestamp('at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.id, t.at] }),
    index('app_deploy_events_app_at_idx').on(t.appId, t.at),
    index('app_deploy_events_deployment_idx').on(t.deploymentId),
    index('app_deploy_events_run_idx').on(t.runId),
    index('app_deploy_events_at_idx').on(t.at),
  ],
)

/**
 * docs/APPS.md "application identity contract" — a relationship an operator
 * stated or overrode by hand. Most relationships are DERIVED on read from rows
 * other modules already own (the environment's deploy target, the cluster that
 * holds its credential, a domain's Cloudflare binding, a security target made
 * from the environment, a load test watching the app …), so they can never drift
 * from those rows. This table only holds what no row says:
 *   state `confirmed` — a relationship somebody added (manual source)
 *   state `rejected`  — a derived relationship somebody said is wrong; `derivedKey`
 *                       names it, and the derivation is hidden rather than deleted
 */
export const appRelations = dbSchema.table(
  'app_relations',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    appId: uuid('app_id').notNull(),
    /** null = every environment */
    environmentId: uuid('environment_id'),
    /** runs_on · routes_through · depends_on · tests · scans · observed_as · built_by */
    kind: text('kind').notNull(),
    /** what the other end is — see applications/relations.ts ENTITY_TYPES */
    entityType: text('entity_type').notNull(),
    /** the other end's stable id (a row id, a zone id, a `service.name`) */
    entityId: text('entity_id').notNull(),
    entityName: text('entity_name').notNull().default(''),
    /** extra coordinates the deep link needs (cluster + namespace, region, hostname) */
    ref: jsonb('ref').notNull().default({}),
    /** confirmed · rejected */
    state: text('state').notNull().default('confirmed'),
    /** for `rejected`: the derived relationship's key */
    derivedKey: text('derived_key'),
    evidence: text('evidence').notNull().default(''),
    validFrom: timestamp('valid_from', { withTimezone: true, mode: 'string' }),
    validTo: timestamp('valid_to', { withTimezone: true, mode: 'string' }),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
  },
  (t) => [
    index('app_relations_app_idx').on(t.workspaceId, t.appId),
    uniqueIndex('app_relations_derived_idx')
      .on(t.appId, t.derivedKey)
      .where(sql`${t.derivedKey} IS NOT NULL`),
  ],
)

/**
 * docs/CI_GAPS.md B6 — one preview environment per open pull request.
 *
 * Not an `app_environments` row: those name a SLOT in the shipped
 * dev/staging/production enum that `deployments` and `env_vars` key on, and a
 * preview is none of them — it lives for as long as a pull request does. Not a
 * `deployments` row either, for the same reason. This table records what we
 * created on the target (`workload`), so tearing it down acts on exactly that
 * and nothing we only think is ours.
 */
export const appPreviews = dbSchema.table(
  'app_previews',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    appId: uuid('app_id').notNull(),
    projectId: uuid('project_id').notNull(),
    prNumber: integer('pr_number').notNull(),
    prUrl: text('pr_url'),
    branch: text('branch'),
    sha: text('sha'),
    /** the green PR build that produced what is (or will be) running */
    runId: uuid('run_id'),
    runNumber: integer('run_number'),
    releaseId: uuid('release_id'),
    targetId: uuid('target_id'),
    targetType: text('target_type'),
    /** deploying · live · failed · removing · removed · refused */
    status: text('status').notNull().default('deploying'),
    url: text('url'),
    /** what we created: { namespace, name, host } on kubernetes, { deploymentId } on vercel */
    workload: jsonb('workload').notNull().default({}),
    error: text('error'),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }),
    removedAt: timestamp('removed_at', { withTimezone: true, mode: 'string' }),
    /** closed · merged · expired · by hand — why it was removed */
    removedReason: text('removed_reason'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('app_previews_app_pr_idx').on(t.appId, t.prNumber),
    index('app_previews_project_pr_idx').on(t.projectId, t.prNumber),
    index('app_previews_status_expires_idx').on(t.status, t.expiresAt),
  ],
)
