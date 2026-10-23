import { bigint, boolean, index, integer, jsonb, pgEnum, pgSchema, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

// §4.5 all app tables isolated in the `ibrahim` Postgres schema (shared Supabase DB)
const dbSchema = pgSchema('ibrahim')

// §8.4 workflow engine tables (plan 06). trigger/source/transform/action/graph/
// concurrency are jsonb — shapes validated by zod at the route layer (§8.1),
// the engine treats `graph` as opaque React Flow layout.

export const workflowStatusEnum = dbSchema.enum('workflow_status', ['active', 'paused'])

export const workflowRunStatusEnum = dbSchema.enum('workflow_run_status', [
  'queued',
  'running',
  'success',
  'error',
  'skipped',
  'canceled',
])

export const workflowRunTriggerEnum = dbSchema.enum('workflow_run_trigger', [
  'schedule',
  'interval',
  'webhook',
  'alert',
  'manual',
  'dry_run',
  /** W6 — expanded from a backfill window, not from the schedule firing */
  'backfill',
  /** W6 — an upstream workflow's run settled (cross-workflow dependency) */
  'workflow',
  /** W6 — called by a parent run's `subworkflow` task */
  'subworkflow',
  /** PLAN_10 Phase 5 — a support domain event (case/message/SLA/diagnostic) */
  'support',
])

export const workflows = dbSchema.table(
  'workflows',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    status: workflowStatusEnum('status').notNull().default('active'),
    /** §8.1 trigger union; webhook trigger keeps the plaintext token here for display */
    trigger: jsonb('trigger').notNull(),
    /** sha256 of the webhook token — constant-time ingress lookup (§22.8) */
    webhookTokenHash: text('webhook_token_hash'),
    source: jsonb('source').notNull(),
    transform: jsonb('transform'),
    /**
     * Legacy single action. Nullable since W1: a workflow authored as a DAG puts
     * its actions in `tasks` instead. Rows written before W1 always have one.
     */
    action: jsonb('action'),
    /**
     * WORKFLOW_DAG W1 — the program. `TaskSpec[]`, validated by zod at the route
     * layer. NULL means "legacy": `compile.ts` synthesizes the 3-task DAG from
     * source/transform/action at load time, so no row needs migrating.
     */
    tasks: jsonb('tasks'),
    /** W1 — how many ready tasks the topological scheduler runs at once */
    maxParallelTasks: integer('max_parallel_tasks').notNull().default(4),
    /**
     * W4 — runs of this workflow in flight at once. Replaces the frozen
     * `concurrency.max: 1`; `concurrency.policy` still decides what happens when
     * the capacity is full (allow / skip / queue).
     */
    maxActiveRuns: integer('max_active_runs').notNull().default(1),
    /**
     * W5 dual control. A task that runs on a Fleet Agents host issues `run-script`,
     * which is an RCE-grade action — so a second admin approves the GRAPH once, at
     * enable time, and the decision is pinned to a hash of the tasks. Editing a
     * script invalidates it; running the workflow a thousand times does not.
     * `{ approvedBy, approvedAt, tasksHash }` or null.
     */
    executorApproval: jsonb('executor_approval'),
    /**
     * Who last wrote `tasks`. Dual control needs a second pair of eyes, and
     * "second" is only meaningful against a first — without this the author could
     * approve their own graph.
     */
    tasksUpdatedBy: uuid('tasks_updated_by'),
    /** React Flow builder layout — opaque to the engine */
    graph: jsonb('graph'),
    concurrency: jsonb('concurrency').notNull().default({ policy: 'allow', max: 1 }),
    retries: integer('retries').notNull().default(0),
    backoffSeconds: integer('backoff_seconds').notNull().default(60),
    dryRunDefault: boolean('dry_run_default').notNull().default(false),
    /**
     * W6 — catchup. A schedule that was paused (or created with history behind it)
     * either forgets the intervals it missed or runs them. Off by default: turning
     * a schedule back on must not stampede a month of runs by surprise.
     */
    catchup: boolean('catchup').notNull().default(false),
    /**
     * W6 SLA — how long a run of this workflow is expected to take. A run past it
     * is marked `sla_breached`, which the `workflow` alert condition counts, so a
     * breach reaches notifications and Auto-Fix through the shipped alert path.
     */
    expectedDurationMs: integer('expected_duration_ms'),
    /**
     * W7 — definition version. Bumped whenever the program (tasks/trigger/limits)
     * changes; `workflow_versions` holds the history and a run pins the number it
     * executed, so "what did this run actually run" survives the next edit.
     */
    version: integer('version').notNull().default(1),
    /**
     * W7 git sync — `{ connectionId, repo, ref, path, syncedSha?, syncedAt? }`.
     * The definition is reviewed in a PR like an Airflow DAG file; Ibrahim pulls
     * it. Deliberately one-way: the repo is the source of truth when it is set.
     */
    gitSource: jsonb('git_source'),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow()
      .$onUpdateFn(() => new Date().toISOString()),
  },
  (t) => [
    index('workflows_ws_created_idx').on(t.workspaceId, t.createdAt),
    index('workflows_webhook_token_idx').on(t.webhookTokenHash),
  ],
)

// Partitioned by month on created_at (§8.4) — the partition clause + default
// partition live in the hand-edited migration; postgres requires the partition
// key in the primary key, hence the composite PK.
export const workflowRuns = dbSchema.table(
  'workflow_runs',
  {
    id: uuid('id').notNull().$defaultFn(newId),
    workflowId: uuid('workflow_id').notNull(),
    workspaceId: uuid('workspace_id').notNull(),
    status: workflowRunStatusEnum('status').notNull().default('queued'),
    trigger: workflowRunTriggerEnum('trigger').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'string' }),
    finishedAt: timestamp('finished_at', { withTimezone: true, mode: 'string' }),
    durationMs: integer('duration_ms'),
    /** [{ name: source|transform|action, status, startedAt, finishedAt, inputSummary?, error?, preview? }] */
    steps: jsonb('steps').notNull().default([]),
    /** transform output, truncated to 256KB (§8.1) */
    output: jsonb('output'),
    /** ES event-store doc pointer (index/_id) */
    outputRef: text('output_ref'),
    error: text('error'),
    /**
     * W6 logical interval — the WINDOW OF DATA this run is responsible for, not
     * the wall clock it happened to start at. A re-run of yesterday's 08:00 tick
     * carries yesterday's interval, which is what makes a re-run deterministic
     * and a backfill meaningful. Null on triggers that have no schedule to
     * derive one from (webhook/alert/manual) — see `intervals.ts`.
     */
    logicalIntervalStart: timestamp('logical_interval_start', { withTimezone: true, mode: 'string' }),
    logicalIntervalEnd: timestamp('logical_interval_end', { withTimezone: true, mode: 'string' }),
    /** W6 subworkflow lineage — which run/task called this one */
    parentRunId: uuid('parent_run_id'),
    parentTaskId: text('parent_task_id'),
    /** W6 — the backfill that produced this run, if any */
    backfillId: uuid('backfill_id'),
    /** W6 SLA — the run took longer than the workflow's expectedDurationMs */
    slaBreached: boolean('sla_breached').notNull().default(false),
    /** W7 — the definition version this run executed */
    workflowVersion: integer('workflow_version'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.id, t.createdAt] }),
    index('workflow_runs_wf_created_idx').on(t.workflowId, t.createdAt),
    index('workflow_runs_interval_idx').on(t.workflowId, t.logicalIntervalStart),
    index('workflow_runs_backfill_idx').on(t.backfillId),
    index('workflow_runs_created_idx').on(t.createdAt),
  ],
)

// WORKFLOW_DAG §3.2 — one row per task ATTEMPT. Fan-out (W4) makes the count per
// run unbounded, so this is a table and not another jsonb column on the run.
// Same composite PK as workflow_runs so the monthly partitioning story is
// identical when it is turned on.
export const workflowTaskStatusEnum = dbSchema.enum('workflow_task_status', [
  'pending',
  'scheduled',
  'running',
  'success',
  'error',
  'skipped',
  'upstream_failed',
  'canceled',
])

export const workflowTaskRuns = dbSchema.table(
  'workflow_task_runs',
  {
    id: uuid('id').notNull().$defaultFn(newId),
    runId: uuid('run_id').notNull(),
    workflowId: uuid('workflow_id').notNull(),
    workspaceId: uuid('workspace_id').notNull(),
    /** TaskSpec.id — stable across runs, referenced by needs[] */
    taskId: text('task_id').notNull(),
    /** W4 fan-out index; null unless the task is mapped */
    mapIndex: integer('map_index'),
    attempt: integer('attempt').notNull().default(1),
    status: workflowTaskStatusEnum('status').notNull().default('pending'),
    /** resolved ExecutorRef — which executor actually ran it (W5 widens this) */
    executor: jsonb('executor'),
    /** W3 — DataRef[] consumed */
    inputRefs: jsonb('input_refs'),
    /** inline payload, capped at WORKFLOW_MAX_OUTPUT_BYTES */
    output: jsonb('output'),
    /** W3 — DataRef when the payload went to S3 */
    outputRef: jsonb('output_ref'),
    /** W2/W3 — S3/ES pointer for the task's own log slice */
    logsRef: text('logs_ref'),
    /** set when this attempt reused a prior run's successful output (retry) */
    reusedFromRunId: uuid('reused_from_run_id'),
    error: text('error'),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'string' }),
    finishedAt: timestamp('finished_at', { withTimezone: true, mode: 'string' }),
    durationMs: integer('duration_ms'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.id, t.createdAt] }),
    index('workflow_task_runs_run_task_idx').on(t.runId, t.taskId, t.mapIndex),
    index('workflow_task_runs_ws_created_idx').on(t.workspaceId, t.createdAt),
  ],
)

/**
 * WORKFLOW_DAG §3.2 W4 — named concurrency slots, workspace-wide.
 *
 * The throttle in front of a shared thing (a connector's connection limit, a
 * rate-limited API, the box with four GPUs). Workspace-wide on purpose: two
 * workflows hammering one database have to contend with each other, which a
 * per-workflow limit cannot express.
 */
export const workflowPools = dbSchema.table(
  'workflow_pools',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    slots: integer('slots').notNull().default(4),
    description: text('description').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('workflow_pools_ws_name_uq').on(t.workspaceId, t.name)],
)

/**
 * WORKFLOW_DAG §3.2 W3 — registry of materialized outputs. A DataRef points at
 * object storage; this row is what makes it addressable AFTER its run (preview,
 * signed download, retention sweep) instead of being an opaque URI inside a
 * task-run column.
 *
 * Deviation from the plan sketch: `workflow_id` and `attempt` are carried too.
 * Deleting a workflow has to be able to find its artifacts, and a retried task
 * writes a second dataset for the same (run, task) pair.
 */
export const workflowDatasets = dbSchema.table(
  'workflow_datasets',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    workflowId: uuid('workflow_id'),
    runId: uuid('run_id'),
    taskId: text('task_id'),
    attempt: integer('attempt'),
    /** s3://bucket/key — the key layout is owned by dataref.ts */
    uri: text('uri').notNull(),
    /** ndjson | csv (parquet/arrow reserved — see WORKFLOW_DAG W3 as-built) */
    format: text('format').notNull(),
    rows: bigint('rows', { mode: 'number' }),
    bytes: bigint('bytes', { mode: 'number' }),
    partitions: integer('partitions'),
    /** [{ name, type }] inferred from the first rows written */
    schema: jsonb('schema'),
    /** retention: the sweep deletes the object and this row past it */
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [
    index('workflow_datasets_ws_created_idx').on(t.workspaceId, t.createdAt),
    index('workflow_datasets_run_idx').on(t.runId, t.taskId),
    index('workflow_datasets_expires_idx').on(t.expiresAt),
  ],
)

/**
 * WORKFLOW_DAG W6 — a backfill is a first-class object, not a loop in a script.
 *
 * "Re-run last month" expands to one run per logical interval, dispatched a few
 * at a time. The row is what makes that answerable while it runs ("41/300 done,
 * 2 failed") and cancellable without hunting for queued jobs — which is exactly
 * what a for-loop over the run endpoint cannot give you.
 */
export const workflowBackfillStatusEnum = dbSchema.enum('workflow_backfill_status', [
  'running',
  'done',
  'canceled',
])

export const workflowBackfills = dbSchema.table(
  'workflow_backfills',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    workflowId: uuid('workflow_id').notNull(),
    status: workflowBackfillStatusEnum('status').notNull().default('running'),
    /** the requested window, inclusive of intervals that START inside it */
    fromTs: timestamp('from_ts', { withTimezone: true, mode: 'string' }).notNull(),
    toTs: timestamp('to_ts', { withTimezone: true, mode: 'string' }).notNull(),
    /** runs of this backfill in flight at once — its own throttle, not the workflow's */
    maxParallel: integer('max_parallel').notNull().default(1),
    /** how many intervals the window expanded to */
    totalRuns: integer('total_runs').notNull().default(0),
    /**
     * How many of those have been handed to the queue. In-flight is
     * `dispatched − settled`, which is what the throttle reads: "queued" alone
     * cannot tell a run waiting for a worker from one this backfill has not
     * released yet.
     */
    dispatchedRuns: integer('dispatched_runs').notNull().default(0),
    /**
     * The interval of the last run released. The cursor is the INTERVAL, not the
     * count: a run that has already left `queued` drops out of the "not released
     * yet" filter, so an offset by count would skip the runs behind it and strand
     * them forever. Interval order is a strict total order over a backfill's runs,
     * so a watermark cannot skip or repeat one.
     */
    dispatchedThrough: timestamp('dispatched_through', { withTimezone: true, mode: 'string' }),
    /** newest interval first, so the most recent data is repaired first */
    newestFirst: boolean('newest_first').notNull().default(false),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true, mode: 'string' }),
  },
  (t) => [index('workflow_backfills_ws_created_idx').on(t.workspaceId, t.createdAt)],
)

/**
 * WORKFLOW_DAG W7 — definition history.
 *
 * One row per saved version of the program. `source` is the YAML the DSL editor
 * round-trips, `definition` the structured form the API validated — keeping both
 * means a diff is a text diff (which is what a reviewer wants) while a rollback
 * is a structured write (which is what the engine needs).
 */
export const workflowVersions = dbSchema.table(
  'workflow_versions',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    workflowId: uuid('workflow_id').notNull(),
    version: integer('version').notNull(),
    /** { name, description, trigger, tasks, maxParallelTasks, ... } */
    definition: jsonb('definition').notNull(),
    /** the same definition rendered as the YAML DSL — the diff surface */
    source: text('source').notNull().default(''),
    /** why: "edited on canvas", "synced from git @abc1234", "rolled back to v3" */
    note: text('note').notNull().default(''),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('workflow_versions_wf_version_uq').on(t.workflowId, t.version),
    index('workflow_versions_ws_created_idx').on(t.workspaceId, t.createdAt),
  ],
)
