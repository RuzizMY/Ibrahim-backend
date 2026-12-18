import { bigint, boolean, index, integer, jsonb, pgEnum, pgSchema, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

// §4.5 all app tables isolated in the `ibrahim` Postgres schema (shared Supabase DB)
const dbSchema = pgSchema('ibrahim')

// §12.4 CI/CD pipeline tables (plan 09). pipeline_source/branch_rules/commit/
// jobs are jsonb — shapes validated by zod at the route layer (§12.1).

export const gitProviderEnum = dbSchema.enum('git_provider', ['github', 'gitlab', 'bitbucket'])
export const gitAuthTypeEnum = dbSchema.enum('git_auth_type', ['oauth', 'pat', 'app'])

export const pipelineRunStatusEnum = dbSchema.enum('pipeline_run_status', [
  'queued',
  'building',
  'ready',
  'error',
  'canceled',
])

export const pipelineRunTriggerEnum = dbSchema.enum('pipeline_run_trigger', ['push', 'pr', 'tag', 'manual', 'schedule'])

export const domainStatusEnum = dbSchema.enum('domain_status', ['active', 'pending', 'error'])
export const sslStatusEnum = dbSchema.enum('ssl_status', ['issued', 'pending', 'failed'])

export const releaseStatusEnum = dbSchema.enum('release_status', ['available', 'revoked'])

// PLAN_11 R2 §12 — what a `scan` step looked at, and the bar it held it to.
// `none` is a real value: a scan that only reports is a legitimate configuration.
export const scanKindEnum = dbSchema.enum('scan_kind', ['container', 'filesystem', 'secrets', 'dependencies'])
export const scanSeverityEnum = dbSchema.enum('scan_severity', ['critical', 'high', 'medium', 'low', 'none'])

export const firewallMatchEnum = dbSchema.enum('firewall_match_type', ['ip', 'country', 'path', 'ua'])
export const firewallActionEnum = dbSchema.enum('firewall_action', ['block', 'allow', 'challenge'])

export const gitConnections = dbSchema.table(
  'git_connections',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    provider: gitProviderEnum('provider').notNull(),
    authType: gitAuthTypeEnum('auth_type').notNull(),
    /** provider account login (org/user) — token itself lives in the vault */
    accountLogin: text('account_login').notNull(),
    scopes: text('scopes').array().notNull().default([]),
    /** self-hosted gitlab/github-enterprise API base — null uses the provider default */
    baseUrl: text('base_url'),
    /**
     * docs/CONNECT_APPS.md §3 — set only for `authType: 'app'`: the GitHub App
     * installation this connection mints its tokens for. Unique across the
     * deployment (partial index), so one installation is one workspace's.
     */
    installationId: bigint('installation_id', { mode: 'number' }),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow()
      .$onUpdateFn(() => new Date().toISOString()),
  },
  (t) => [
    index('git_connections_ws_idx').on(t.workspaceId, t.createdAt),
    uniqueIndex('git_connections_installation_idx').on(t.installationId).where(sql`${t.installationId} IS NOT NULL`),
  ],
)

export const projects = dbSchema.table(
  'projects',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    gitConnectionId: uuid('git_connection_id').notNull(),
    /** "org/name" */
    repo: text('repo').notNull(),
    defaultBranch: text('default_branch').notNull().default('main'),
    /** autodetected: nextjs, node, vite, astro, go, python (§12.1) */
    framework: text('framework'),
    /** { type: "yaml", path } | { type: "visual", definition: PipelineDef } */
    pipelineSource: jsonb('pipeline_source').notNull(),
    /** [{ pattern, environment, autoDeploy }] */
    branchRules: jsonb('branch_rules').notNull().default([]),
    team: text('team'),
    /** webhook path token — doubles as the provider HMAC secret (§22.8) */
    webhookToken: text('webhook_token').notNull(),
    /** provider-side webhook id, kept for delete/reinstall */
    providerWebhookId: text('provider_webhook_id'),
    /** §12.3 per-project concurrency limit */
    concurrencyLimit: integer('concurrency_limit').notNull().default(1),
    /** §12.3 auto-cancel superseded PR runs */
    autoCancelSuperseded: boolean('auto_cancel_superseded').notNull().default(true),
    /** monotonic run numbering — bumped atomically on run creation */
    lastRunNumber: integer('last_run_number').notNull().default(0),
    /** monotonic release numbering — bumped atomically on release creation (PLAN_11 §22) */
    lastReleaseNumber: integer('last_release_number').notNull().default(0),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow()
      .$onUpdateFn(() => new Date().toISOString()),
  },
  (t) => [
    index('projects_ws_created_idx').on(t.workspaceId, t.createdAt),
    uniqueIndex('projects_ws_slug_idx').on(t.workspaceId, t.slug),
    uniqueIndex('projects_webhook_token_idx').on(t.webhookToken),
  ],
)

// Partitioned by month on created_at (§12.4) — partition clause + DEFAULT
// partition live in the hand-edited migration; postgres requires the partition
// key in the primary key, hence the composite PK (same pattern as workflow_runs).
export const pipelineRuns = dbSchema.table(
  'pipeline_runs',
  {
    id: uuid('id').notNull().$defaultFn(newId),
    projectId: uuid('project_id').notNull(),
    workspaceId: uuid('workspace_id').notNull(),
    number: integer('number').notNull(),
    trigger: pipelineRunTriggerEnum('trigger').notNull(),
    /** { sha, shortSha, message, author, authorAvatar, branch } — null until resolved */
    commit: jsonb('commit'),
    /** environment slot a manual deploy named — overrides the deploy step's own; null = definition + branch rules decide */
    environment: text('environment'),
    status: pipelineRunStatusEnum('status').notNull().default('queued'),
    /** [{ id, name, status, startedAt, finishedAt, steps: [{ name, status, exitCode?, ... }] }] */
    jobs: jsonb('jobs').notNull().default([]),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'string' }),
    finishedAt: timestamp('finished_at', { withTimezone: true, mode: 'string' }),
    durationMs: integer('duration_ms'),
    /** S3 object keys — signed URLs minted by GET /runs/:id/artifacts */
    artifactRefs: jsonb('artifact_refs').notNull().default([]),
    /** ES event-store doc pointer for the archived log */
    logRef: text('log_ref'),
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.id, t.createdAt] }),
    index('pipeline_runs_project_created_idx').on(t.projectId, t.createdAt),
    index('pipeline_runs_created_idx').on(t.createdAt),
  ],
)

/**
 * PLAN_11 §21/§22 — a Release is the immutable thing a Deployment deploys.
 *
 * One row per successful run: the run produced it, the row records WHAT it
 * produced (image reference + digest, artifact keys) and the commit it came
 * from. `deployments.release_id` points here, so promoting staging → production
 * re-deploys this exact row instead of rebuilding — the "do not rebuild between
 * environments" rule is a foreign key, not a convention.
 *
 * Immutable by construction: nothing but `status` is ever updated, and the only
 * status transition is available → revoked.
 */
export const releases = dbSchema.table(
  'releases',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    projectId: uuid('project_id').notNull(),
    /** the build that produced it — no run, no release */
    runId: uuid('run_id').notNull(),
    /** per-project monotonic — "Release #421" */
    number: integer('number').notNull(),
    /** deployable version string; the 12-char sha unless a tag trigger named one */
    version: text('version').notNull(),
    commitSha: text('commit_sha').notNull(),
    branch: text('branch'),
    /** "org/name" at the time of the build — the repo may be renamed later */
    repo: text('repo').notNull(),
    /** registry location, e.g. registry.example.com/app:abc123def456 — null for a source-only release */
    imageRef: text('image_ref'),
    /** content address of the image (sha256:...) when the push reported one */
    imageDigest: text('image_digest'),
    /** S3 object keys copied from the run at release time */
    artifactRefs: jsonb('artifact_refs').notNull().default([]),
    /** { total, passed, failed, skipped, durationMs } rolled up from test_runs, or null */
    testSummary: jsonb('test_summary'),
    /** PLAN_11 R2 — { critical, high, medium, low, unknown, scans } rolled up from scan_runs, or null */
    scanSummary: jsonb('scan_summary'),
    /** PLAN_11 R2 §42 — { tool, keyRef, digest, signedAt } when the image was signed; null otherwise */
    signature: jsonb('signature'),
    status: releaseStatusEnum('status').notNull().default('available'),
    notes: text('notes'),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [
    index('releases_project_created_idx').on(t.projectId, t.createdAt),
    index('releases_ws_created_idx').on(t.workspaceId, t.createdAt),
    uniqueIndex('releases_project_number_idx').on(t.projectId, t.number),
    index('releases_run_idx').on(t.runId),
  ],
)

/**
 * PLAN_11 §17 — one row per `test-report` step, holding the counts the UI shows
 * and the failing cases only. Passing cases are not stored: a green suite of
 * 4000 tests is one row of six integers, and nobody has ever needed the name of
 * a test that passed.
 */
export const testRuns = dbSchema.table(
  'test_runs',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    projectId: uuid('project_id').notNull(),
    runId: uuid('run_id').notNull(),
    jobId: text('job_id').notNull(),
    stepName: text('step_name').notNull(),
    /** junit | (future: trx, tap) */
    format: text('format').notNull().default('junit'),
    /** glob the reports were read from — the "where did this come from" answer */
    reportPath: text('report_path').notNull(),
    suites: integer('suites').notNull().default(0),
    total: integer('total').notNull().default(0),
    passed: integer('passed').notNull().default(0),
    failed: integer('failed').notNull().default(0),
    skipped: integer('skipped').notNull().default(0),
    durationMs: integer('duration_ms').notNull().default(0),
    /** [{ suite, name, classname, type, message, durationMs }] — failures/errors only, clamped */
    failures: jsonb('failures').notNull().default([]),
    /** docs/CI_GAPS.md G6 — { "<file or classname>": ms } over every case, clamped; what `test-split` balances by */
    fileTimings: jsonb('file_timings').notNull().default({}),
    /** docs/CI_GAPS.md B3 — [{ name, classname, file? }] for skipped cases, clamped */
    skippedCases: jsonb('skipped_cases').notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [index('test_runs_run_idx').on(t.runId), index('test_runs_project_created_idx').on(t.projectId, t.createdAt)],
)

/**
 * PLAN_11 R2 §12/§42 — one row per `scan` step, the mirror image of `test_runs`.
 *
 * Counts by severity, plus the findings themselves clamped. The same storage
 * rule applies: only what matters is kept. A clean scan is one row of five
 * integers; nobody has ever needed the name of a package that was fine.
 */
export const scanRuns = dbSchema.table(
  'scan_runs',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    projectId: uuid('project_id').notNull(),
    runId: uuid('run_id').notNull(),
    jobId: text('job_id').notNull(),
    stepName: text('step_name').notNull(),
    /** container | filesystem | secrets | dependencies */
    kind: scanKindEnum('kind').notNull(),
    /** the scanner that produced this, e.g. "trivy:0.58.1" */
    scanner: text('scanner').notNull(),
    /** what was scanned — an image reference, or the workspace path */
    target: text('target').notNull(),
    /** the severity at or above which this step failed the job; 'none' = reporting only */
    failOn: scanSeverityEnum('fail_on').notNull().default('none'),
    critical: integer('critical').notNull().default(0),
    high: integer('high').notNull().default(0),
    medium: integer('medium').notNull().default(0),
    low: integer('low').notNull().default(0),
    unknown: integer('unknown').notNull().default(0),
    durationMs: integer('duration_ms').notNull().default(0),
    /** [{ severity, id, package, version, fixedVersion, title, target }] — clamped */
    findings: jsonb('findings').notNull().default([]),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [index('scan_runs_run_idx').on(t.runId), index('scan_runs_project_created_idx').on(t.projectId, t.createdAt)],
)

/**
 * PLAN_11 R2 §21 — one row per uploaded artifact, with its checksum.
 *
 * Until now an artifact was a bare object key on the run and the release, which
 * cannot answer "is this the same bytes we tested". §21 asks for the checksum
 * explicitly, and §42's signing has nothing to sign without it. The object
 * itself still lives in S3; this is the record of what it is.
 */
export const artifacts = dbSchema.table(
  'artifacts',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    projectId: uuid('project_id').notNull(),
    runId: uuid('run_id').notNull(),
    /** set once the run's release exists — an artifact outlives the run that made it */
    releaseId: uuid('release_id'),
    /** the `with.name` of the upload-artifact step */
    name: text('name').notNull(),
    /** S3 object key — the same string that lands in `artifact_refs` */
    storageKey: text('storage_key').notNull(),
    contentType: text('content_type').notNull().default('application/x-tar'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull().default(0),
    /** lowercase hex, computed while the bytes streamed past on the way to S3 */
    sha256: text('sha256').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [
    index('artifacts_run_idx').on(t.runId),
    index('artifacts_release_idx').on(t.releaseId),
    uniqueIndex('artifacts_storage_key_idx').on(t.storageKey),
  ],
)

export const domains = dbSchema.table(
  'domains',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    /**
     * PLAN_6 A5 widened this to nullable: an Application bound to a container
     * image has no CI project, and a hostname for it is still a hostname. No
     * shipped code writes or reads this table, so nothing loses a value.
     */
    projectId: uuid('project_id'),
    domain: text('domain').notNull(),
    /**
     * `''` = the whole hostname. Otherwise `/service-a`: several applications
     * share one hostname and the first path segment(s) decide which one answers.
     * Lives here, not on `app_domains_ext`, because it is half of what is unique.
     */
    pathPrefix: text('path_prefix').notNull().default(''),
    branch: text('branch').notNull().default('main'),
    status: domainStatusEnum('status').notNull().default('pending'),
    sslStatus: sslStatusEnum('ssl_status').notNull().default('pending'),
    /** { type: "TXT", name, value } — DNS record the owner must publish */
    verificationRecord: jsonb('verification_record').notNull(),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow()
      .$onUpdateFn(() => new Date().toISOString()),
  },
  (t) => [uniqueIndex('domains_domain_path_idx').on(t.domain, t.pathPrefix), index('domains_project_idx').on(t.projectId)],
)

export const firewallRules = dbSchema.table(
  'firewall_rules',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    matchType: firewallMatchEnum('match_type').notNull(),
    matchValue: text('match_value').notNull(),
    action: firewallActionEnum('action').notNull(),
    active: boolean('active').notNull().default(true),
    hits: bigint('hits', { mode: 'number' }).notNull().default(0),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow()
      .$onUpdateFn(() => new Date().toISOString()),
  },
  (t) => [index('firewall_rules_ws_idx').on(t.workspaceId, t.createdAt)],
)

// Open Decision #3: Postgres now, revisit ClickHouse/ES past ~5M events/day.
export const analyticsEvents = dbSchema.table(
  'analytics_events',
  {
    // monthly RANGE partitions on ts (migration 0104) → the PK carries the partition key
    id: uuid('id').notNull().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    projectId: uuid('project_id').notNull(),
    ts: timestamp('ts', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    /** opaque visitor hash — sha256(ip|ua|day) when the beacon sends none */
    visitorId: text('visitor_id').notNull(),
    path: text('path').notNull(),
    referrer: text('referrer'),
    device: text('device'),
    browser: text('browser'),
    country: text('country'),
  },
  (t) => [
    primaryKey({ columns: [t.id, t.ts] }),
    index('analytics_events_project_ts_idx').on(t.projectId, t.ts),
    index('analytics_events_ts_idx').on(t.ts),
  ],
)

/**
 * docs/CI_GAPS.md G8 — the workspace step library: private, versioned steps
 * (`uses: ws/lint-node@2`) and job templates. The safe version of orbs — reuse
 * without third-party code: an item is shell + built-ins composed, expanded
 * into the pipeline before it runs, so the runner never sees a reference and
 * the shipping / gating invariants are checked on what actually runs.
 */
export const pipelineLibraryItems = dbSchema.table(
  'pipeline_library_items',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    /** the `ws/<name>` a pipeline writes — immutable once created */
    name: text('name').notNull(),
    /** step | job */
    kind: text('kind').notNull(),
    description: text('description').notNull().default(''),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('pipeline_library_items_ws_name_idx').on(t.workspaceId, t.name)],
)

/** One immutable version of a library item. A pipeline pins `@<version>`; editing means a new row. */
export const pipelineLibraryVersions = dbSchema.table(
  'pipeline_library_versions',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    itemId: uuid('item_id').notNull(),
    workspaceId: uuid('workspace_id').notNull(),
    version: integer('version').notNull(),
    /** [{ name, type: string|number|boolean, required, default?, description? }] */
    inputs: jsonb('inputs').notNull().default([]),
    /** kind step → { steps: [...] }; kind job → { job: { runsOn?, services?, resources?, steps, ... } } */
    definition: jsonb('definition').notNull(),
    changelog: text('changelog').notNull().default(''),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('pipeline_library_versions_item_version_idx').on(t.itemId, t.version)],
)

/**
 * docs/CI_GAPS.md G10 — an admin's approval for a pipeline job to run on a Fleet
 * Agent host. `run-script` is dual-control and a 3am build has nobody to ask, so
 * the approval is taken ahead of time and pinned to a hash of the job as written:
 * editing its steps, image or placement revokes it and the next build fails closed.
 */
export const pipelinePlacementApprovals = dbSchema.table(
  'pipeline_placement_approvals',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    projectId: uuid('project_id').notNull(),
    /** the job id as written (a matrix job's copies share one approval) */
    jobId: text('job_id').notNull(),
    jobHash: text('job_hash').notNull(),
    approvedBy: uuid('approved_by').notNull(),
    approvedAt: timestamp('approved_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('pipeline_placement_approvals_project_job_idx').on(t.projectId, t.jobId)],
)
