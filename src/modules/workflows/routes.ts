import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, asc, desc, eq, gte, lt, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { workflowDatasets, workflows, workflowRuns, workflowTaskRuns } from '../../db/schema/workflows.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, toPage } from '../../lib/pagination.js'
import { getMemberRole } from '../../plugins/auth.js'
import { loadSource } from '../data-sources/service.js'
import { loadNode } from '../infra/service.js'
import { loadCluster } from '../k8s/service.js'
import { rowsOf } from '../pages/service.js'
import { openStream } from '../realtime/routes.js'
import { loadSavedSearch } from '../saved-searches/service.js'
import { compileWorkflow, topoOrder, validateDag } from './compile.js'
import {
  backfillProgress,
  cancelBackfill,
  createBackfill,
  listBackfills,
  loadBackfill,
  planBackfill,
  runsForInterval,
  type BackfillRow,
} from './backfills.js'
import { fromYaml, sourceOf, unifiedDiff } from './dsl.js'
import { createGeneratedWorkflow, generateWorkflow, repairWorkflow, type FailedTaskEvidence } from './generate.js'
import { previewFromGit, resolvePointer } from './git.js'
import { importAirflow, importPrefect, importYaml, type ImportResult } from './importers.js'
import { enumerateIntervals, workflowInterval } from './intervals.js'
import { listVersions, loadVersion, recordVersion, rollbackPatch, type WorkflowVersionRow } from './versions.js'
import { assertDag, assertMaterializePermission, createWorkflow, validateQueryRef, validateRefs } from './create.js'
import { WORKFLOW_TEMPLATES, findTemplate } from './workflow-templates.js'
import {
  datasetDownloadUrl,
  deleteWorkflowDatasets,
  loadDataset,
  readDataset,
  rowToRef,
  toCsv,
  type DatasetRow,
} from './dataref.js'
import { applyManualTaskState, loadRunLogs, loadTaskHistory } from './run-observe.js'
import {
  approvalState,
  describeExecutors,
  nodeExecutorTasks,
  tasksApprovalHash,
} from './executors/index.js'
import {
  createPool,
  deletePool,
  listPools,
  poolUsage,
  unknownPools,
  updatePool,
  type PoolRow,
} from './pools.js'
import {
  backfillSchema,
  createWorkflowSchema,
  generateSchema,
  gitSyncSchema,
  repairSchema,
  importSchema,
  patchWorkflowSchema,
  poolPatchSchema,
  poolSchema,
  putSourceSchema,
  tasksSchema,
  type GitSource,
  type StoredTrigger,
  type TaskSpec,
  type WorkflowAction,
  type WorkflowDefinition,
  type WorkflowSource,
} from './schemas.js'
import { cancelKey, enqueueWorkflowRun, removeWorkflowSchedule, syncWorkflowSchedule } from './scheduling.js'
import {
  hashWebhookToken,
  loadRun,
  loadRunByIdOnly,
  loadTaskRuns,
  loadWorkflow,
  resolveStoredTrigger,
  uniqueSlug,
  validateTrigger,
  type WorkflowRow,
  type WorkflowRunRow,
  type WorkflowTaskRunRow,
} from './service.js'

/** Workflow CRUD + runs API (§8.2). Reads Viewer+, writes/run Editor+. */

const listQuerySchema = z.object({
  status: z.enum(['active', 'paused']).optional(),
  sort: z.enum(['created_at', 'name']).default('created_at'),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

const runsQuerySchema = z.object({
  status: z.enum(['queued', 'running', 'success', 'error', 'skipped', 'canceled']).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
  /** W6 — runs whose logical interval starts inside this window */
  intervalFrom: z.string().datetime({ offset: true }).optional(),
  intervalTo: z.string().datetime({ offset: true }).optional(),
  /** W6 — only runs that missed their SLA */
  slaBreached: z.coerce.boolean().optional(),
  backfillId: z.string().uuid().optional(),
})

// W6/W7 — interval coverage, versions, git
const intervalsQuerySchema = z.object({
  from: z.string().datetime({ offset: true }),
  to: z.string().datetime({ offset: true }),
})
const versionsQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) })
const versionQuerySchema = z.object({ diffAgainst: z.coerce.number().int().min(1).optional() })
const backfillsQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) })

const RUN_STATUSES = ['queued', 'running', 'success', 'error', 'skipped', 'canceled'] as const
const RUN_TRIGGERS = [
  'schedule',
  'interval',
  'webhook',
  'alert',
  'manual',
  'dry_run',
  // W6 — three more ways a run comes to exist
  'backfill',
  'workflow',
  'subworkflow',
] as const

/** W0 — the workspace-wide run feed behind the Runs tab. */
const workspaceRunsQuerySchema = z.object({
  status: z.enum(RUN_STATUSES).optional(),
  trigger: z.enum(RUN_TRIGGERS).optional(),
  workflowId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

const runStripQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(50).default(30) })

const runBodySchema = z.object({ dryRun: z.boolean().optional() }).default({})

/** W1 — resume. `fromTaskId` absent means "everything that did not succeed". */
const retryBodySchema = z
  .object({ fromTaskId: z.string().max(64).optional(), dryRun: z.boolean().optional() })
  .default({})

const validateBodySchema = z.object({ tasks: tasksSchema.nullable().optional() }).default({})

// W2 — observability + intervention
const logLinesQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(5000).default(1000) })
const taskHistoryQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(100).default(30) })
const manualStateBodySchema = z.object({ note: z.string().max(500).optional() }).default({})

// W3 — dataset preview/download
const datasetPreviewQuerySchema = z.object({
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(1000).default(100),
})
const datasetDownloadQuerySchema = z.object({
  format: z.enum(['ndjson', 'csv']).optional(),
  /** csv is rendered here, so it is bounded; ndjson redirects to the object itself */
  limit: z.coerce.number().int().min(1).max(100_000).default(10_000),
})
const datasetListQuerySchema = z.object({
  runId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

const serializePool = (row: PoolRow) => ({
  id: row.id,
  name: row.name,
  slots: row.slots,
  description: row.description,
  createdAt: row.createdAt,
})

const serializeDataset = (row: DatasetRow) => ({
  id: row.id,
  workflowId: row.workflowId,
  runId: row.runId,
  taskId: row.taskId,
  attempt: row.attempt,
  uri: row.uri,
  format: row.format,
  rows: row.rows,
  bytes: row.bytes,
  partitions: row.partitions,
  schema: row.schema,
  expiresAt: row.expiresAt,
  createdAt: row.createdAt,
})

const serializeTaskRun = (row: WorkflowTaskRunRow) => ({
  id: row.id,
  runId: row.runId,
  workflowId: row.workflowId,
  taskId: row.taskId,
  mapIndex: row.mapIndex,
  attempt: row.attempt,
  status: row.status,
  executor: row.executor,
  output: row.output,
  outputRef: row.outputRef,
  inputRefs: row.inputRefs,
  error: row.error,
  reusedFromRunId: row.reusedFromRunId,
  startedAt: row.startedAt,
  finishedAt: row.finishedAt,
  durationMs: row.durationMs,
  createdAt: row.createdAt,
})

/** The slice of a request the definition-shaped writers need (W7). */
interface DefinitionWriter {
  workspaceId?: string | null
  auth: { userId: string } | null
}

/**
 * W6 — the windows a schedule SHOULD have produced in a range. Wrapped here
 * because the coverage view wants "no schedule" to read as an empty grid rather
 * than a 400: a workflow can legitimately be webhook-driven.
 */
function enumerateExpected(trigger: StoredTrigger, from: string, to: string): Array<{ start: string; end: string }> {
  return enumerateIntervals(trigger, new Date(from), new Date(to), 2000).intervals
}

/** Serialization must never fail on a hand-edited row — an invalid graph reads as null. */
const safeCompile = (row: WorkflowRow): TaskSpec[] | null => {
  try {
    return compileWorkflow(row)
  } catch {
    return null
  }
}

const serializeWorkflow = (row: WorkflowRow) => {
  const trigger = row.trigger as StoredTrigger
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    slug: row.slug,
    name: row.name,
    description: row.description,
    status: row.status,
    trigger,
    ...(trigger.type === 'webhook' && 'token' in trigger
      ? { webhookUrl: `${config.PUBLIC_URL}/api/v1/hooks/workflows/${trigger.token}` }
      : {}),
    source: row.source,
    transform: row.transform,
    action: row.action,
    // W1: the DAG. Null on rows authored before it — the engine compiles those
    // from source/transform/action, and `compiledTasks` shows the result so the
    // builder can render every workflow as a graph.
    tasks: row.tasks,
    compiledTasks: safeCompile(row),
    maxParallelTasks: row.maxParallelTasks,
    // W4 — capacity, not the frozen literal 1
    maxActiveRuns: row.maxActiveRuns,
    // W5 — dual control: does this graph actuate a host, and is that approved?
    executorApproval: approvalState(safeCompile(row), row.executorApproval),
    graph: row.graph,
    concurrency: row.concurrency,
    retries: row.retries,
    backoffSeconds: row.backoffSeconds,
    dryRunDefault: row.dryRunDefault,
    // W6 — time semantics
    catchup: row.catchup,
    expectedDurationMs: row.expectedDurationMs,
    /** the window the NEXT run would cover; null when the trigger has no schedule */
    nextInterval: workflowInterval(row),
    // W7 — lifecycle
    version: row.version,
    gitSource: row.gitSource ? maskGitSource(row.gitSource as GitSource) : null,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

/** The pointer is safe to show; it names a connection by id, never its token. */
const maskGitSource = (source: GitSource) => ({
  connectionId: source.connectionId,
  repo: source.repo,
  ref: source.ref,
  path: source.path,
  syncedSha: source.syncedSha ?? null,
  syncedAt: source.syncedAt ?? null,
})

const serializeBackfill = (row: BackfillRow) => ({
  id: row.id,
  workflowId: row.workflowId,
  status: row.status,
  from: row.fromTs,
  to: row.toTs,
  maxParallel: row.maxParallel,
  totalRuns: row.totalRuns,
  dispatchedRuns: row.dispatchedRuns,
  newestFirst: row.newestFirst,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  finishedAt: row.finishedAt,
})

const serializeVersion = (row: WorkflowVersionRow) => ({
  id: row.id,
  workflowId: row.workflowId,
  version: row.version,
  definition: row.definition,
  source: row.source,
  note: row.note,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
})

const serializeImport = (result: ImportResult) => ({
  definition: result.definition,
  warnings: result.warnings,
  stats: result.stats,
})

const serializeRun = (row: WorkflowRunRow) => {
  const steps = (row.steps ?? []) as Array<{ name: string; preview?: Record<string, unknown> }>
  // legacy workflows compile to a task literally named `action`; a DAG may have
  // several, so fall back to the last step that rendered something
  const actionStep = steps.find((s) => s.name === 'action') ?? [...steps].reverse().find((s) => s.preview)
  return {
    id: row.id,
    workflowId: row.workflowId,
    status: row.status,
    trigger: row.trigger,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    durationMs: row.durationMs,
    steps: row.steps,
    output: row.output,
    outputRef: row.outputRef,
    error: row.error,
    actionPreview: actionStep?.preview ?? null,
    // W6 — the window of data this run covered, its lineage and whether it was late
    interval:
      row.logicalIntervalStart && row.logicalIntervalEnd
        ? { start: row.logicalIntervalStart, end: row.logicalIntervalEnd }
        : null,
    parentRunId: row.parentRunId,
    parentTaskId: row.parentTaskId,
    backfillId: row.backfillId,
    slaBreached: row.slaBreached,
    // W7 — the definition version this run executed
    workflowVersion: row.workflowVersion,
    createdAt: row.createdAt,
  }
}

/** Referential validation (§8.2): every sourceId/savedSearchId must exist in the workspace. */
export async function workflowRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:workflows')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:workflows')]

  // §20: run log/status channel — any workspace member may subscribe
  app.realtime.registerAuthorizer('workflow-run', async (channel, ctx) => {
    const runId = channel.slice('workflow-run:'.length)
    // malformed ids must deny (403), not crash the uuid cast (500)
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(runId)) return false
    const [run] = await db
      .select({ workspaceId: workflowRuns.workspaceId })
      .from(workflowRuns)
      .where(eq(workflowRuns.id, runId))
      .limit(1)
    if (!run) return false
    return (await getMemberRole(run.workspaceId, ctx.userId)) !== null
  })

  const audit = (req: { workspaceId?: string | null; auth: { userId: string } | null; ip: string }, action: string, id: string, metadata?: Record<string, unknown>) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action,
      resourceType: 'workflow',
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  // ---- W0: workspace-wide run visibility --------------------------------------
  //
  // Registered before `/workflows/:id` for readability only — find-my-way already
  // prefers the static segment, so `/workflows/runs` can never be read as an id.

  app.get('/workflows/runs', { preHandler: read }, async (req) => {
    const query = workspaceRunsQuerySchema.parse(req.query)
    const conds = [eq(workflowRuns.workspaceId, req.workspaceId!)]
    if (query.status) conds.push(eq(workflowRuns.status, query.status))
    if (query.workflowId) conds.push(eq(workflowRuns.workflowId, query.workflowId))
    if (query.trigger) conds.push(eq(workflowRuns.trigger, query.trigger))
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(
          lt(workflowRuns.createdAt, c.createdAt),
          and(eq(workflowRuns.createdAt, c.createdAt), lt(workflowRuns.id, c.id)),
        )!,
      )
    }
    const rows = await db
      .select({ run: workflowRuns, workflowName: workflows.name, workflowSlug: workflows.slug })
      .from(workflowRuns)
      .leftJoin(workflows, eq(workflows.id, workflowRuns.workflowId))
      .where(and(...conds))
      .orderBy(desc(workflowRuns.createdAt), desc(workflowRuns.id))
      .limit(query.limit + 1)
    // paginate on the run rows, then re-attach the joined names
    const page = toPage(
      rows.map((r) => ({ ...r.run, workflowName: r.workflowName, workflowSlug: r.workflowSlug })),
      query.limit,
    )
    return {
      items: page.items.map((row) => ({
        ...serializeRun(row),
        workflowName: row.workflowName ?? null,
        workflowSlug: row.workflowSlug ?? null,
      })),
      nextCursor: page.nextCursor,
    }
  })

  /** Workspace rollup — the numbers the Workflows page used to hardcode. */
  app.get('/workflows/metrics', { preHandler: read }, async (req) => {
    const [runRow] = await db
      .select({
        runs24h: sql<number>`count(*)::int`,
        successCount: sql<number>`(count(*) filter (where ${workflowRuns.status} = 'success'))::int`,
        errorCount: sql<number>`(count(*) filter (where ${workflowRuns.status} = 'error'))::int`,
        runningCount: sql<number>`(count(*) filter (where ${workflowRuns.status} in ('running','queued')))::int`,
        avgDurationMs: sql<number>`coalesce(avg(${workflowRuns.durationMs}), 0)::float`,
      })
      .from(workflowRuns)
      .where(
        and(
          eq(workflowRuns.workspaceId, req.workspaceId!),
          gte(workflowRuns.createdAt, sql`now() - interval '24 hours'`),
        ),
      )
    const [wfRow] = await db
      .select({
        total: sql<number>`count(*)::int`,
        active: sql<number>`(count(*) filter (where ${workflows.status} = 'active'))::int`,
      })
      .from(workflows)
      .where(eq(workflows.workspaceId, req.workspaceId!))
    const terminal = (runRow?.successCount ?? 0) + (runRow?.errorCount ?? 0)
    return {
      workflows: wfRow?.total ?? 0,
      activeWorkflows: wfRow?.active ?? 0,
      runs24h: runRow?.runs24h ?? 0,
      // no terminal run in the window is "nothing has failed", not "0% success"
      successRate: terminal > 0 ? (runRow!.successCount ?? 0) / terminal : 1,
      errorCount: runRow?.errorCount ?? 0,
      runningCount: runRow?.runningCount ?? 0,
      avgDurationMs: Math.round(runRow?.avgDurationMs ?? 0),
    }
  })

  /**
   * Last N runs per workflow, for the sparkline strip on the list page. One
   * window-function query beats N round trips, and the payload is deliberately
   * four columns wide — this feeds squares, not a table.
   */
  app.get('/workflows/run-strips', { preHandler: read }, async (req) => {
    const { limit } = runStripQuerySchema.parse(req.query)
    const result = await db.execute<{
      workflow_id: string
      id: string
      status: string
      created_at: string
      duration_ms: number | null
    }>(sql`
      SELECT workflow_id, id, status, created_at, duration_ms FROM (
        SELECT workflow_id, id, status, created_at, duration_ms,
               row_number() OVER (PARTITION BY workflow_id ORDER BY created_at DESC, id DESC) AS rn
        FROM ibrahim.workflow_runs
        WHERE workspace_id = ${req.workspaceId!}
      ) t
      WHERE rn <= ${limit}
      ORDER BY workflow_id, created_at DESC
    `)
    const byWorkflow: Record<string, Array<{ id: string; status: string; createdAt: string; durationMs: number | null }>> =
      {}
    for (const row of rowsOf<{
      workflow_id: string
      id: string
      status: string
      created_at: string
      duration_ms: number | null
    }>(result)) {
      ;(byWorkflow[row.workflow_id] ??= []).push({
        id: row.id,
        status: row.status,
        createdAt: row.created_at,
        durationMs: row.duration_ms,
      })
    }
    return { items: byWorkflow }
  })

  /**
   * Run detail by run id alone. The per-workflow route already exists; the run
   * page is reached from the workspace run list, where the workflow id is not in
   * the URL, and requiring it would mean a lookup round trip before every load.
   */
  app.get('/workflows/runs/:runId', { preHandler: read }, async (req) => {
    const { runId } = req.params as { runId: string }
    const run = await loadRunByIdOnly(req.workspaceId!, runId)
    const workflow = await loadWorkflow(req.workspaceId!, run.workflowId)
    return {
      ...serializeRun(run),
      workflowName: workflow.name,
      workflowSlug: workflow.slug,
      tasks: safeCompile(workflow),
      taskRuns: (await loadTaskRuns(req.workspaceId!, runId)).map(serializeTaskRun),
    }
  })

  // ---- W4: concurrency pools ----------------------------------------------------
  //
  // Workspace-wide named slots. Registered before `/workflows/:id` so the static
  // segment wins; find-my-way already prefers it, this is for the reader.

  app.get('/workflows/pools', { preHandler: read }, async (req) => {
    const rows = await listPools(req.workspaceId!)
    // live occupancy alongside the capacity — a pool nobody is waiting on and a
    // pool that is saturated look identical without it
    const items = await Promise.all(
      rows.map(async (row) => ({ ...serializePool(row), used: await poolUsage(app.redis, req.workspaceId!, row.name) })),
    )
    return { items }
  })

  app.post('/workflows/pools', { preHandler: write }, async (req, reply) => {
    const body = poolSchema.parse(req.body)
    const row = await createPool(req.workspaceId!, body)
    await audit(req, 'workflow.pool_create', row.id, { name: row.name, slots: row.slots })
    return reply.status(201).send(serializePool(row))
  })

  app.patch('/workflows/pools/:poolId', { preHandler: write }, async (req) => {
    const { poolId } = req.params as { poolId: string }
    const body = poolPatchSchema.parse(req.body)
    const row = await updatePool(app.redis, req.workspaceId!, poolId, body)
    await audit(req, 'workflow.pool_update', row.id, { fields: Object.keys(body) })
    return serializePool(row)
  })

  app.delete('/workflows/pools/:poolId', { preHandler: write }, async (req, reply) => {
    const { poolId } = req.params as { poolId: string }
    const row = await deletePool(app.redis, req.workspaceId!, poolId)
    await audit(req, 'workflow.pool_delete', row.id, { name: row.name })
    return reply.status(204).send()
  })

  // ---- W5: executor discovery ----------------------------------------------------

  /**
   * What this workspace can actually target. The builder reads it so an operator
   * picks a real host, role tag or cluster instead of typing an id and finding
   * out at 3am that nothing carries the tag.
   */
  app.get('/workflows/executors', { preHandler: read }, async (req) => {
    return { items: await describeExecutors(req.workspaceId!) }
  })

  // ---- W7: templates + import ----------------------------------------------------
  //
  // Both are STATIC-segment routes and both must be registered before
  // `/workflows/:id`. find-my-way already prefers the static segment; the order
  // here is for the reader.

  /**
   * Starting points. Not a convenience: fan-out over a spilled dataset, a sensor
   * gating a branch and an interval-keyed incremental load are all things you
   * have to know exist before you can look for them, and this is where you find
   * out they do.
   */
  app.get('/workflows/templates', { preHandler: read }, async () => ({ items: WORKFLOW_TEMPLATES }))

  app.get('/workflows/templates/:templateId', { preHandler: read }, async (req) => {
    const { templateId } = req.params as { templateId: string }
    const template = findTemplate(templateId)
    if (!template) throw errors.notFound('workflow template', templateId)
    return template
  })

  /**
   * Import an Airflow DAG, a Prefect flow or a definition in our own YAML.
   *
   * Text parsing, never execution: importing someone's DAG file must not mean
   * running their Python here. `create: false` (the default) returns the draft
   * and its warnings without writing, because an import that silently created a
   * workflow would also silently hide the operators it could not translate.
   */
  app.post('/workflows/import', { preHandler: write }, async (req, reply) => {
    const body = importSchema.parse(req.body)
    const result =
      body.format === 'airflow'
        ? importAirflow(body.source, body.name)
        : body.format === 'prefect'
          ? importPrefect(body.source, body.name)
          : importYaml(body.source, body.name)

    if (!body.create) return serializeImport(result)

    const created = await createFromDefinition(req, result.definition, 'imported')
    await audit(req, 'workflow.import', created.id, { format: body.format, warnings: result.warnings.length })
    return reply.status(201).send({ ...serializeImport(result), workflow: serializeWorkflow(created) })
  })

  /**
   * W9 Level 1 — natural language → workflow. The model writes W7 YAML against a
   * catalog of this workspace; the parser, DAG validator, generation policy and
   * reference checks reject anything invalid and the rejection goes back to the
   * model (≤ 3 attempts). `create: true` saves PAUSED — activation stays a human
   * step, after a dry run.
   */
  app.post(
    '/workflows/generate',
    {
      // a copy: @fastify/rate-limit pushes its hook onto the route's preHandler
      // array, and `write` is shared by every write route in this module
      preHandler: [...write],
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    },
    async (req, reply) => {
      const body = generateSchema.parse(req.body)
      const result = await generateWorkflow(req.workspaceId!, body)
      const draft = {
        yaml: result.yaml,
        definition: result.definition,
        warnings: result.warnings,
        attempts: result.attempts,
        model: result.model,
      }
      if (!body.create) return draft

      const created = await createGeneratedWorkflow(
        { workspaceId: req.workspaceId!, userId: req.auth!.userId, ip: req.ip },
        result.definition,
      )
      // `workflow.create` is already written; this says the definition was model-authored
      await audit(req, 'workflow.generate', created.id, {
        modelId: result.model.id,
        attempts: result.attempts,
        revision: Boolean(body.baseYaml),
      })
      return reply.status(201).send({ ...draft, workflow: serializeWorkflow(created) })
    },
  )

  /**
   * Preview a definition sitting in a repo without pointing any workflow at it —
   * the "what would this PR do" call the new-workflow page makes.
   */
  app.post('/workflows/git-preview', { preHandler: write }, async (req) => {
    const body = gitSyncSchema.parse(req.body ?? {})
    const pointer = resolvePointer(null, body)
    const preview = await previewFromGit(req.workspaceId!, pointer)
    return {
      definition: preview.definition,
      warnings: preview.warnings,
      source: preview.content,
      sha: preview.sha,
      repo: preview.repo,
      ref: preview.ref,
      path: preview.path,
    }
  })

  // ---- W3: datasets (spilled task outputs) --------------------------------------
  //
  // Registered before `/workflows/:id` for readability; find-my-way prefers the
  // static segment, so `/workflows/datasets` can never be read as a workflow id.

  /** Datasets this workspace still holds — newest first, optionally one run's. */
  app.get('/workflows/datasets', { preHandler: read }, async (req) => {
    const query = datasetListQuerySchema.parse(req.query)
    const conds = [eq(workflowDatasets.workspaceId, req.workspaceId!)]
    if (query.runId) conds.push(eq(workflowDatasets.runId, query.runId))
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(
          lt(workflowDatasets.createdAt, c.createdAt),
          and(eq(workflowDatasets.createdAt, c.createdAt), lt(workflowDatasets.id, c.id)),
        )!,
      )
    }
    const rows = await db
      .select()
      .from(workflowDatasets)
      .where(and(...conds))
      .orderBy(desc(workflowDatasets.createdAt), desc(workflowDatasets.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { items: page.items.map(serializeDataset), nextCursor: page.nextCursor }
  })

  app.get('/workflows/datasets/:datasetId', { preHandler: read }, async (req) => {
    const { datasetId } = req.params as { datasetId: string }
    return serializeDataset(await loadDataset(req.workspaceId!, datasetId))
  })

  /**
   * First N rows plus the inferred schema. This is the whole reason a spilled
   * output is not a dead end in the UI: 100 rows of a 20 GB dataset cost one
   * bounded read, not a download.
   */
  app.get('/workflows/datasets/:datasetId/preview', { preHandler: read }, async (req) => {
    const { datasetId } = req.params as { datasetId: string }
    const { offset, limit } = datasetPreviewQuerySchema.parse(req.query)
    const row = await loadDataset(req.workspaceId!, datasetId)
    const res = await readDataset(rowToRef(row), { offset, limit })
    return {
      dataset: serializeDataset(row),
      rows: res.rows,
      schema: res.schema,
      offset,
      /** more rows exist past this page */
      hasMore: row.rows !== null ? offset + res.rows.length < row.rows : res.truncated,
    }
  })

  /**
   * Download. NDJSON hands back a signed URL so the bytes never transit the API;
   * CSV is rendered here (and therefore bounded), because the object is NDJSON.
   */
  app.get('/workflows/datasets/:datasetId/download', { preHandler: read }, async (req, reply) => {
    const { datasetId } = req.params as { datasetId: string }
    const query = datasetDownloadQuerySchema.parse(req.query)
    const row = await loadDataset(req.workspaceId!, datasetId)
    const ref = rowToRef(row)
    const name = `${row.taskId ?? 'dataset'}-${row.id.slice(0, 8)}`

    if (query.format === 'csv') {
      const res = await readDataset(ref, { limit: query.limit })
      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="${name}.csv"`)
        .send(toCsv(res.rows))
    }
    return { url: await datasetDownloadUrl(ref, `${name}.ndjson`), expiresInSeconds: 15 * 60 }
  })

  // ---- CRUD -----------------------------------------------------------------

  app.get('/workflows', { preHandler: read }, async (req) => {
    const query = listQuerySchema.parse(req.query)
    const conds = [eq(workflows.workspaceId, req.workspaceId!)]
    if (query.status) conds.push(eq(workflows.status, query.status))
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(lt(workflows.createdAt, c.createdAt), and(eq(workflows.createdAt, c.createdAt), lt(workflows.id, c.id)))!,
      )
    }
    const rows = await db
      .select()
      .from(workflows)
      .where(and(...conds))
      .orderBy(desc(workflows.createdAt), desc(workflows.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { items: page.items.map(serializeWorkflow), nextCursor: page.nextCursor }
  })

  app.post('/workflows', { preHandler: write }, async (req, reply) => {
    const body = createWorkflowSchema.parse(req.body)
    // creation lives in ./create.ts so the assistant's approved action (PLAN_9 N6)
    // runs exactly this code path, guards included
    const row = await createWorkflow({ workspaceId: req.workspaceId!, userId: req.auth!.userId, ip: req.ip }, body)
    return reply.status(201).send(serializeWorkflow(row))
  })

  app.get('/workflows/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return serializeWorkflow(await loadWorkflow(req.workspaceId!, id))
  })

  app.patch('/workflows/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchWorkflowSchema.parse(req.body)
    const existing = await loadWorkflow(req.workspaceId!, id)

    if (body.trigger) validateTrigger(body.trigger)
    // the either/or invariant is checked against the MERGED row: a PATCH may drop
    // `action` precisely because it is adding `tasks`, and vice versa
    const mergedAction = (body.action !== undefined ? body.action : existing.action) as WorkflowAction | null
    const mergedTasks = (body.tasks !== undefined ? body.tasks : (existing.tasks as TaskSpec[] | null)) ?? null
    if (!mergedAction && (!mergedTasks || mergedTasks.length === 0)) {
      throw errors.badRequest(
        'empty_workflow',
        'a workflow needs either an action (legacy shape) or a non-empty tasks array (DAG)',
      )
    }
    if (body.tasks) assertDag(body.tasks, id)
    await assertMaterializePermission(req, body.tasks ?? null)
    await validateRefs(
      req.workspaceId!,
      (body.source ?? existing.source) as WorkflowSource,
      mergedAction,
      body.tasks ?? null,
      body.trigger,
    )

    const patch: Partial<typeof workflows.$inferInsert> = { ...body }
    // W5: editing the graph revokes an approval by changing the hash; recording
    // the editor is what stops that same person from re-approving it
    if (body.tasks !== undefined) patch.tasksUpdatedBy = req.auth!.userId
    if (body.trigger) {
      const resolved = resolveStoredTrigger(body.trigger, existing.trigger as StoredTrigger)
      patch.trigger = resolved.trigger
      patch.webhookTokenHash = resolved.webhookTokenHash
    }
    if (body.name && body.name !== existing.name) {
      patch.slug = await uniqueSlug(req.workspaceId!, body.name, existing.id)
    }
    if (Object.keys(patch).length === 0) return serializeWorkflow(existing)

    const [row] = await db
      .update(workflows)
      .set(patch)
      .where(and(eq(workflows.id, id), eq(workflows.workspaceId, req.workspaceId!)))
      .returning()
    const updated = row ?? existing
    await syncWorkflowSchedule(updated).catch(() => {})
    // W7 — a version is cut only when the PROGRAM changed; moving boxes on the
    // canvas re-saves `graph` and produces no history entry
    const recorded = await recordVersion({ workflow: updated, note: 'edited', actorId: req.auth!.userId }).catch(
      () => null,
    )
    await audit(req, 'workflow.update', id, { fields: Object.keys(body) })
    return serializeWorkflow(recorded ? { ...updated, version: recorded.version } : updated)
  })

  app.delete('/workflows/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await loadWorkflow(req.workspaceId!, id)
    await removeWorkflowSchedule(id).catch(() => {})
    // W3: the artifacts go with the workflow — otherwise the bytes outlive every
    // pointer to them and only the TTL sweep would ever find them
    await deleteWorkflowDatasets(req.workspaceId!, id).catch(() => {})
    await db.delete(workflowTaskRuns).where(eq(workflowTaskRuns.workflowId, id))
    await db.delete(workflowRuns).where(eq(workflowRuns.workflowId, id))
    await db.delete(workflows).where(and(eq(workflows.id, id), eq(workflows.workspaceId, req.workspaceId!)))
    await audit(req, 'workflow.delete', id)
    return reply.status(204).send()
  })

  // ---- enable / disable -------------------------------------------------------

  for (const [verb, status] of [
    ['enable', 'active'],
    ['disable', 'paused'],
  ] as const) {
    app.post(`/workflows/:id/${verb}`, { preHandler: write }, async (req) => {
      const { id } = req.params as { id: string }
      await loadWorkflow(req.workspaceId!, id)
      const [row] = await db
        .update(workflows)
        .set({ status })
        .where(and(eq(workflows.id, id), eq(workflows.workspaceId, req.workspaceId!)))
        .returning()
      if (!row) throw errors.internal('workflow update failed')
      await syncWorkflowSchedule(row).catch(() => {})
      await audit(req, `workflow.${verb}`, id)
      return serializeWorkflow(row)
    })
  }

  // ---- runs ---------------------------------------------------------------------

  app.post('/workflows/:id/run', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = runBodySchema.parse(req.body ?? {})
    const workflow = await loadWorkflow(req.workspaceId!, id)
    const dryRun = body.dryRun ?? workflow.dryRunDefault
    const { runId, status } = await enqueueWorkflowRun(app.redis, workflow, { trigger: 'manual', dryRun })
    return reply.status(202).send({ runId, status })
  })

  app.get('/workflows/:id/runs', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    await loadWorkflow(req.workspaceId!, id)
    const query = runsQuerySchema.parse(req.query)
    const conds = [eq(workflowRuns.workflowId, id), eq(workflowRuns.workspaceId, req.workspaceId!)]
    if (query.status) conds.push(eq(workflowRuns.status, query.status))
    // W6 — address runs by the WINDOW they covered, not the clock they started at
    if (query.intervalFrom) conds.push(gte(workflowRuns.logicalIntervalStart, query.intervalFrom))
    if (query.intervalTo) conds.push(lt(workflowRuns.logicalIntervalStart, query.intervalTo))
    if (query.slaBreached !== undefined) conds.push(eq(workflowRuns.slaBreached, query.slaBreached))
    if (query.backfillId) conds.push(eq(workflowRuns.backfillId, query.backfillId))
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(
        or(
          lt(workflowRuns.createdAt, c.createdAt),
          and(eq(workflowRuns.createdAt, c.createdAt), lt(workflowRuns.id, c.id)),
        )!,
      )
    }
    const rows = await db
      .select()
      .from(workflowRuns)
      .where(and(...conds))
      .orderBy(desc(workflowRuns.createdAt), desc(workflowRuns.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { items: page.items.map(serializeRun), nextCursor: page.nextCursor }
  })

  app.get('/workflows/:id/runs/:runId', { preHandler: read }, async (req) => {
    const { id, runId } = req.params as { id: string; runId: string }
    return serializeRun(await loadRun(req.workspaceId!, id, runId))
  })

  // SSE live log stream (§8.2) — replays the run's whole buffered log by default
  app.get('/workflows/:id/runs/:runId/logs', { preHandler: read }, async (req, reply) => {
    const { id, runId } = req.params as { id: string; runId: string }
    await loadRun(req.workspaceId!, id, runId)
    const query = (req.query ?? {}) as Record<string, unknown>
    if (query.lastEventId === undefined) query.lastEventId = '0-0'
    await openStream(app, req, reply, `workflow-run:${runId}`)
  })

  app.post('/workflows/:id/runs/:runId/cancel', { preHandler: write }, async (req, reply) => {
    const { id, runId } = req.params as { id: string; runId: string }
    const run = await loadRun(req.workspaceId!, id, runId)
    if (run.status !== 'queued' && run.status !== 'running') {
      throw errors.conflict('run_finished', `Run is already ${run.status}`)
    }
    // cooperative flag — the runner checks between steps and aborts the sandbox
    await app.redis.set(cancelKey(runId), '1', 'EX', 3600)
    if (run.status === 'queued') {
      await db
        .update(workflowRuns)
        .set({ status: 'canceled', error: 'canceled while queued', finishedAt: new Date().toISOString() })
        .where(and(eq(workflowRuns.id, runId), eq(workflowRuns.status, 'queued')))
    }
    return reply.status(202).send({ runId, canceling: true })
  })

  // ---- W1: DAG validation + resume ---------------------------------------------

  /**
   * Dry structural check of a graph before it is saved. Returns EVERY issue plus
   * the topological levels, so the builder can say both "this is broken here" and
   * "these three tasks will run together".
   */
  app.post('/workflows/:id/validate', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const workflow = await loadWorkflow(req.workspaceId!, id)
    const body = validateBodySchema.parse(req.body ?? {})
    let tasks: TaskSpec[]
    if (body.tasks && body.tasks.length > 0) tasks = body.tasks
    else {
      try {
        tasks = compileWorkflow(workflow)
      } catch (err) {
        return { valid: false, issues: [{ message: (err as Error).message }], levels: [], compiled: true }
      }
    }
    const issues = validateDag(tasks)
    return {
      valid: issues.length === 0,
      issues,
      levels: issues.length === 0 ? topoOrder(tasks) : [],
      compiled: !body.tasks,
      taskCount: tasks.length,
    }
  })

  /** Every task attempt of a run — the DAG view and the Gantt both read this. */
  app.get('/workflows/:id/runs/:runId/tasks', { preHandler: read }, async (req) => {
    const { id, runId } = req.params as { id: string; runId: string }
    await loadRun(req.workspaceId!, id, runId)
    const workflow = await loadWorkflow(req.workspaceId!, id)
    return {
      tasks: safeCompile(workflow),
      items: (await loadTaskRuns(req.workspaceId!, runId)).map(serializeTaskRun),
    }
  })

  /**
   * W4 — every instance of ONE mapped task: `187/200 ✓ · 3 ✗ · 10 running` needs
   * per-index rows, and a 200-instance task should not force the whole run's
   * task list to carry them.
   */
  app.get('/workflows/:id/runs/:runId/tasks/:taskId/instances', { preHandler: read }, async (req) => {
    const { id, runId, taskId } = req.params as { id: string; runId: string; taskId: string }
    await loadRun(req.workspaceId!, id, runId)
    const rows = await db
      .select()
      .from(workflowTaskRuns)
      .where(
        and(
          eq(workflowTaskRuns.runId, runId),
          eq(workflowTaskRuns.workspaceId, req.workspaceId!),
          eq(workflowTaskRuns.taskId, taskId),
        ),
      )
      .orderBy(asc(workflowTaskRuns.mapIndex), asc(workflowTaskRuns.attempt))
    const items = rows.map(serializeTaskRun)
    // the summary is computed on the LATEST attempt per index: a task that failed
    // twice and then succeeded is one success, not two failures and a success
    const latest = new Map<number, (typeof items)[number]>()
    for (const item of items) {
      const key = item.mapIndex ?? -1
      const prior = latest.get(key)
      if (!prior || item.attempt >= prior.attempt) latest.set(key, item)
    }
    const settled = [...latest.values()]
    return {
      items,
      summary: {
        total: settled.length,
        success: settled.filter((i) => i.status === 'success').length,
        failed: settled.filter((i) => i.status === 'error' || i.status === 'upstream_failed').length,
        running: settled.filter((i) => i.status === 'running' || i.status === 'scheduled').length,
        skipped: settled.filter((i) => i.status === 'skipped').length,
        canceled: settled.filter((i) => i.status === 'canceled').length,
      },
    }
  })

  /**
   * W5 dual control. A workflow whose tasks run on a Fleet Agents host issues
   * `run-script` unattended, so a SECOND admin approves the graph once — not
   * every run, which would defeat automation, and not never, which would make a
   * workflow a way around the per-command approval the API already enforces.
   *
   * The decision is pinned to a hash of the node-executor tasks: editing a script
   * or repointing it at another role tag revokes it, and the next run fails closed.
   */
  app.post('/workflows/:id/approve-executors', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const workflow = await loadWorkflow(req.workspaceId!, id)
    const role = await getMemberRole(req.workspaceId!, req.auth!.userId)
    if (role !== 'admin' && role !== 'owner') {
      throw errors.forbidden('Approving a workflow that runs on a host requires the admin role')
    }
    const tasks = safeCompile(workflow)
    if (nodeExecutorTasks(tasks).length === 0) {
      throw errors.badRequest('nothing_to_approve', 'this workflow has no task that runs on a Fleet Agents host')
    }
    if (workflow.tasksUpdatedBy && workflow.tasksUpdatedBy === req.auth!.userId) {
      throw errors.conflict(
        'approval_self',
        'the approver must be a different admin than the person who last edited these tasks',
      )
    }
    const approval = {
      approvedBy: req.auth!.userId,
      approvedAt: new Date().toISOString(),
      tasksHash: tasksApprovalHash(tasks),
    }
    const [row] = await db
      .update(workflows)
      .set({ executorApproval: approval })
      .where(and(eq(workflows.id, id), eq(workflows.workspaceId, req.workspaceId!)))
      .returning()
    await audit(req, 'workflow.approve_executors', id, { tasksHash: approval.tasksHash })
    return serializeWorkflow(row ?? workflow)
  })

  // ---- W2: run observability + manual intervention ------------------------------

  /**
   * The run's log as data (the sibling `/logs` route is the live SSE stream).
   * A finished run reads from the archived document, so the log survives the
   * Redis resume stream being trimmed; a live one reads the stream.
   */
  app.get('/workflows/:id/runs/:runId/log-lines', { preHandler: read }, async (req) => {
    const { id, runId } = req.params as { id: string; runId: string }
    const run = await loadRun(req.workspaceId!, id, runId)
    const { limit } = logLinesQuerySchema.parse(req.query)
    return loadRunLogs(run, (channel, last) => app.realtime.replay(channel, last), { limit })
  })

  /** The same log, sliced to one task — every line the runner emits carries its taskId. */
  app.get('/workflows/:id/runs/:runId/tasks/:taskId/logs', { preHandler: read }, async (req) => {
    const { id, runId, taskId } = req.params as { id: string; runId: string; taskId: string }
    const run = await loadRun(req.workspaceId!, id, runId)
    const { limit } = logLinesQuerySchema.parse(req.query)
    return loadRunLogs(run, (channel, last) => app.realtime.replay(channel, last), { taskId, limit })
  })

  /**
   * Duration history of one task across runs — the sparkline that turns "this
   * failed" into "this took 9 minutes when it usually takes 40 seconds".
   */
  app.get('/workflows/:id/tasks/:taskId/history', { preHandler: read }, async (req) => {
    const { id, taskId } = req.params as { id: string; taskId: string }
    await loadWorkflow(req.workspaceId!, id)
    const { limit } = taskHistoryQuerySchema.parse(req.query)
    return { items: await loadTaskHistory(req.workspaceId!, id, taskId, limit) }
  })

  /** Retry one task and everything downstream of it — a run-level retry, scoped. */
  app.post('/workflows/:id/runs/:runId/tasks/:taskId/retry', { preHandler: write }, async (req, reply) => {
    const { id, runId, taskId } = req.params as { id: string; runId: string; taskId: string }
    const workflow = await loadWorkflow(req.workspaceId!, id)
    const prior = await loadRun(req.workspaceId!, id, runId)
    if (prior.status === 'queued' || prior.status === 'running') {
      throw errors.conflict('run_active', 'Run is still active — cancel it before retrying')
    }
    const tasks = compileWorkflow(workflow)
    if (!tasks.some((t) => t.id === taskId)) {
      throw errors.badRequest('unknown_task', `workflow has no task "${taskId}"`)
    }
    const { runId: newRunId, status } = await enqueueWorkflowRun(app.redis, workflow, {
      trigger: 'manual',
      retryOfRunId: runId,
      fromTaskId: taskId,
    })
    await audit(req, 'workflow.task_retry', id, { runId, newRunId, taskId })
    return reply.status(202).send({ runId: newRunId, status, retryOfRunId: runId, fromTaskId: taskId })
  })

  /**
   * Set a task's state by hand (Airflow's `set_state`). Records a new attempt
   * attributed to the operator, recomputes the run rollup, and — crucially —
   * makes the next retry reuse the override instead of re-running the task.
   */
  for (const [verb, state] of [
    ['skip', 'skipped'],
    ['mark-success', 'success'],
  ] as const) {
    app.post(`/workflows/:id/runs/:runId/tasks/:taskId/${verb}`, { preHandler: write }, async (req) => {
      const { id, runId, taskId } = req.params as { id: string; runId: string; taskId: string }
      const workflow = await loadWorkflow(req.workspaceId!, id)
      const run = await loadRun(req.workspaceId!, id, runId)
      const body = manualStateBodySchema.parse(req.body ?? {})
      const result = await applyManualTaskState({
        redis: app.redis,
        run,
        tasks: compileWorkflow(workflow),
        taskId,
        state,
        actorId: req.auth!.userId,
        note: body.note,
      })
      await audit(req, `workflow.task_${state}`, id, { runId, taskId, note: body.note ?? null })
      return { taskRun: serializeTaskRun(result.taskRun), runStatus: result.runStatus }
    })
  }

  /**
   * Resume. A new run reuses the prior run's successful task outputs and re-runs
   * only `fromTaskId` (or every task that did not succeed) and its descendants —
   * this is the single feature that separates "retry" from "run it all again".
   */
  app.post('/workflows/:id/runs/:runId/retry', { preHandler: write }, async (req, reply) => {
    const { id, runId } = req.params as { id: string; runId: string }
    const body = retryBodySchema.parse(req.body ?? {})
    const workflow = await loadWorkflow(req.workspaceId!, id)
    const prior = await loadRun(req.workspaceId!, id, runId)
    if (prior.status === 'queued' || prior.status === 'running') {
      throw errors.conflict('run_active', 'Run is still active — cancel it before retrying')
    }
    const tasks = compileWorkflow(workflow)
    if (body.fromTaskId && !tasks.some((t) => t.id === body.fromTaskId)) {
      throw errors.badRequest('unknown_task', `workflow has no task "${body.fromTaskId}"`)
    }
    const { runId: newRunId, status } = await enqueueWorkflowRun(app.redis, workflow, {
      trigger: 'manual',
      dryRun: body.dryRun ?? false,
      retryOfRunId: runId,
      fromTaskId: body.fromTaskId,
    })
    await audit(req, 'workflow.run_retry', id, { runId, newRunId, fromTaskId: body.fromTaskId ?? null })
    return reply.status(202).send({ runId: newRunId, status, retryOfRunId: runId })
  })

  app.get('/workflows/:id/metrics', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    await loadWorkflow(req.workspaceId!, id)
    const [row] = await db
      .select({
        runs24h: sql<number>`count(*)::int`,
        successCount: sql<number>`(count(*) filter (where ${workflowRuns.status} = 'success'))::int`,
        errorCount: sql<number>`(count(*) filter (where ${workflowRuns.status} = 'error'))::int`,
        avgDurationMs: sql<number>`coalesce(avg(${workflowRuns.durationMs}), 0)::float`,
      })
      .from(workflowRuns)
      .where(
        and(
          eq(workflowRuns.workflowId, id),
          eq(workflowRuns.workspaceId, req.workspaceId!),
          gte(workflowRuns.createdAt, sql`now() - interval '24 hours'`),
        ),
      )
    const terminal = (row?.successCount ?? 0) + (row?.errorCount ?? 0)
    return {
      runs24h: row?.runs24h ?? 0,
      successRate: terminal > 0 ? (row!.successCount ?? 0) / terminal : 1,
      errorCount: row?.errorCount ?? 0,
      avgDurationMs: Math.round(row?.avgDurationMs ?? 0),
    }
  })

  // ---- W6: backfill + logical time ----------------------------------------------

  /**
   * "Re-run last month" as a date range. The window expands to one run per
   * logical interval, each carrying the window it is responsible for, released
   * `maxParallel` at a time.
   *
   * `dryRun: true` returns the plan — how many runs, which intervals, how many
   * are already covered — WITHOUT creating anything. Committing to 312 runs is a
   * decision, and a decision needs the number in front of it first.
   */
  app.post('/workflows/:id/backfill', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = backfillSchema.parse(req.body)
    const workflow = await loadWorkflow(req.workspaceId!, id)

    if (body.dryRun) {
      const plan = await planBackfill(workflow, body)
      return {
        dryRun: true,
        totalRuns: plan.intervals.length,
        alreadyCovered: plan.skipped,
        truncated: plan.truncated,
        // a 300-interval preview is a scrollbar, not information — the shape of
        // the window is legible from its ends
        intervals: plan.intervals.slice(0, 50),
      }
    }

    const { backfill, plan } = await createBackfill(app.redis, workflow, body, req.auth!.userId)
    await audit(req, 'workflow.backfill', id, {
      backfillId: backfill.id,
      runs: plan.intervals.length,
      from: body.from,
      to: body.to,
    })
    return reply.status(202).send({
      ...serializeBackfill(backfill),
      alreadyCovered: plan.skipped,
      truncated: plan.truncated,
    })
  })

  app.get('/workflows/:id/backfills', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    await loadWorkflow(req.workspaceId!, id)
    const { limit } = backfillsQuerySchema.parse(req.query)
    const rows = await listBackfills(req.workspaceId!, id, limit)
    return {
      items: await Promise.all(
        rows.map(async (row) => ({ ...serializeBackfill(row), progress: await backfillProgress(row.id) })),
      ),
    }
  })

  app.get('/workflows/:id/backfills/:backfillId', { preHandler: read }, async (req) => {
    const { id, backfillId } = req.params as { id: string; backfillId: string }
    await loadWorkflow(req.workspaceId!, id)
    const row = await loadBackfill(req.workspaceId!, backfillId)
    return { ...serializeBackfill(row), progress: await backfillProgress(row.id) }
  })

  app.post('/workflows/:id/backfills/:backfillId/cancel', { preHandler: write }, async (req) => {
    const { id, backfillId } = req.params as { id: string; backfillId: string }
    await loadWorkflow(req.workspaceId!, id)
    const row = await cancelBackfill(app.redis, req.workspaceId!, backfillId)
    await audit(req, 'workflow.backfill_cancel', id, { backfillId })
    return { ...serializeBackfill(row), progress: await backfillProgress(row.id) }
  })

  /**
   * Interval coverage: which windows in a range have a run, and how it went.
   * This is the view that answers "did last week actually load", which a list of
   * runs ordered by start time cannot — a re-run and the original sit next to
   * each other there, and a missing day looks like nothing at all.
   */
  app.get('/workflows/:id/intervals', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const workflow = await loadWorkflow(req.workspaceId!, id)
    const { from, to } = intervalsQuerySchema.parse(req.query)
    const trigger = workflow.trigger as StoredTrigger
    const runs = await runsForInterval(req.workspaceId!, id, from, to)

    const byEnd = new Map<string, (typeof runs)[number]>()
    for (const run of runs) {
      if (!run.end) continue
      const prior = byEnd.get(run.end)
      // the LATEST attempt at a window is what that window's state is: a retry
      // that succeeded after a failure means the interval is covered
      if (!prior || (run.status === 'success' && prior.status !== 'success')) byEnd.set(run.end, run)
    }

    let expected: Array<{ start: string; end: string }> = []
    try {
      expected = enumerateExpected(trigger, from, to)
    } catch {
      // a workflow with no schedule has no expected windows — only the runs it has
      expected = []
    }

    const cells = expected.map((interval) => {
      const run = byEnd.get(interval.end)
      return {
        ...interval,
        status: run?.status ?? 'missing',
        runId: run?.id ?? null,
        durationMs: run?.durationMs ?? null,
      }
    })
    return { items: cells, missing: cells.filter((c) => c.status === 'missing').length }
  })

  // ---- W7: DSL source, versions, git ---------------------------------------------

  /**
   * The workflow as YAML. Same object as the canvas, different editor: a graph
   * authored by dragging boxes reads here as a definition an engineer can diff,
   * and one saved here appears on the canvas without a conversion step.
   */
  /**
   * W9 Level 1 follow-up — AI repair. The failed tasks' errors and log tails go to
   * the generator as evidence, with the current YAML as the base; what comes back
   * is a DIFF, never a save. Applying it is `PUT /workflows/:id/source`, which
   * cuts a version (so it can be rolled back) and re-runs every write check.
   * A cause outside the definition comes back as `generation_unsatisfiable` with
   * the model's diagnosis rather than a speculative edit.
   */
  app.post(
    '/workflows/:id/runs/:runId/repair',
    {
      preHandler: [...write],
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    },
    async (req) => {
      const { id, runId } = req.params as { id: string; runId: string }
      const body = repairSchema.parse(req.body ?? {})
      const workflow = await loadWorkflow(req.workspaceId!, id)
      const run = await loadRun(req.workspaceId!, id, runId)
      const tasks = safeCompile(workflow)
      if (!tasks) throw errors.badRequest('invalid_tasks', 'this workflow does not compile to a graph')

      // `error` is a cause; `upstream_failed` is only a consequence of one. The
      // newest attempt per task speaks for it — a mapped task's instances are
      // one task to the definition.
      const byTask = new Map<string, WorkflowTaskRunRow>()
      for (const row of await loadTaskRuns(req.workspaceId!, runId)) {
        if (row.status !== 'error') continue
        const seen = byTask.get(row.taskId)
        if (!seen || row.attempt >= seen.attempt) byTask.set(row.taskId, row)
      }
      if (byTask.size === 0 && run.status !== 'error') {
        throw errors.conflict('nothing_to_repair', 'this run has no failed task to repair')
      }

      const evidence: FailedTaskEvidence[] = []
      for (const row of [...byTask.values()].slice(0, 5)) {
        const logs = await loadRunLogs(run, (channel, last) => app.realtime.replay(channel, last), {
          taskId: row.taskId,
          limit: 40,
        })
        evidence.push({ taskId: row.taskId, status: row.status, error: row.error, logs: logs.items.map((l) => l.line) })
      }

      const currentYaml = sourceOf(workflow, tasks)
      const result = await repairWorkflow(req.workspaceId!, {
        currentYaml,
        evidence: { runId, runError: run.error, tasks: evidence },
        modelId: body.modelId,
      })
      return {
        yaml: result.yaml,
        diff: result.diff,
        unchanged: result.unchanged,
        definition: result.definition,
        warnings: result.warnings,
        attempts: result.attempts,
        model: result.model,
        failedTasks: evidence.map((e) => e.taskId),
        /** the version the diff is against — the editor refuses to apply over a newer one */
        baseVersion: workflow.version,
        readOnly: workflow.gitSource !== null,
      }
    },
  )

  app.get('/workflows/:id/source', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const workflow = await loadWorkflow(req.workspaceId!, id)
    const tasks = safeCompile(workflow)
    if (!tasks) throw errors.badRequest('invalid_tasks', 'this workflow does not compile to a graph')
    return {
      source: sourceOf(workflow, tasks),
      version: workflow.version,
      format: 'yaml',
      /** a git-backed definition is READ from the repo — editing it here is not the way in */
      readOnly: workflow.gitSource !== null,
      gitSource: workflow.gitSource ? maskGitSource(workflow.gitSource as GitSource) : null,
    }
  })

  app.put('/workflows/:id/source', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = putSourceSchema.parse(req.body)
    const existing = await loadWorkflow(req.workspaceId!, id)
    if (existing.gitSource) {
      throw errors.conflict(
        'git_backed',
        'this workflow is defined in a repository — change the file there and sync, or clear its git source first',
      )
    }
    const { definition, warnings } = fromYaml(body.source)
    const updated = await applyDefinition(req, existing, definition, body.note || 'edited as code')
    await audit(req, 'workflow.source_update', id, { version: updated.version })
    return { workflow: serializeWorkflow(updated), warnings, source: sourceOf(updated, definition.tasks) }
  })

  /** Definition history — what changed, when, and by whom. */
  app.get('/workflows/:id/versions', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    await loadWorkflow(req.workspaceId!, id)
    const { limit } = versionsQuerySchema.parse(req.query)
    const rows = await listVersions(req.workspaceId!, id, limit)
    // the list is a picker: full definitions would make it megabytes for no gain
    return {
      items: rows.map((row) => ({
        version: row.version,
        note: row.note,
        createdBy: row.createdBy,
        createdAt: row.createdAt,
        taskCount: ((row.definition as WorkflowDefinition).tasks ?? []).length,
      })),
    }
  })

  app.get('/workflows/:id/versions/:version', { preHandler: read }, async (req) => {
    const { id, version } = req.params as { id: string; version: string }
    await loadWorkflow(req.workspaceId!, id)
    const { diffAgainst } = versionQuerySchema.parse(req.query)
    const row = await loadVersion(req.workspaceId!, id, Number(version))
    if (diffAgainst === undefined) return serializeVersion(row)
    const other = await loadVersion(req.workspaceId!, id, diffAgainst)
    return {
      ...serializeVersion(row),
      diff: {
        from: other.version,
        to: row.version,
        // a text diff of the YAML is what a reviewer wants; a structural diff of
        // two task arrays reads as "everything changed" the moment ordering moves
        patch: unifiedDiff(other.source, row.source),
      },
    }
  })

  /**
   * Roll back to a version. Deliberately routed through the same validation,
   * permission and version-recording path as any other save: an old definition
   * that referenced a since-deleted connector must fail here, not at 3am.
   */
  app.post('/workflows/:id/versions/:version/rollback', { preHandler: write }, async (req) => {
    const { id, version } = req.params as { id: string; version: string }
    const existing = await loadWorkflow(req.workspaceId!, id)
    const target = await loadVersion(req.workspaceId!, id, Number(version))
    const definition = target.definition as WorkflowDefinition
    const updated = await applyDefinition(req, existing, definition, `rolled back to v${target.version}`)
    await audit(req, 'workflow.rollback', id, { from: existing.version, to: target.version })
    return serializeWorkflow(updated)
  })

  /**
   * Pull the definition from the repo. One-way by design (see git.ts): the repo
   * is the source of truth when a workflow has one, so this route is the only way
   * a git-backed definition changes.
   */
  app.post('/workflows/:id/git-sync', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = gitSyncSchema.parse(req.body ?? {})
    const existing = await loadWorkflow(req.workspaceId!, id)
    const pointer = resolvePointer(existing.gitSource as GitSource | null, body)
    const preview = await previewFromGit(req.workspaceId!, pointer)

    if (body.dryRun) {
      const tasks = safeCompile(existing)
      return {
        dryRun: true,
        definition: preview.definition,
        warnings: preview.warnings,
        sha: preview.sha,
        diff: tasks ? unifiedDiff(sourceOf(existing, tasks), preview.content) : null,
      }
    }

    const stored = existing.gitSource as GitSource | null
    const alreadySynced = preview.sha !== null && stored?.syncedSha === preview.sha
    const updated = await applyDefinition(
      req,
      existing,
      preview.definition,
      `synced from ${pointer.repo}@${(preview.sha ?? pointer.ref).slice(0, 7)}`,
      {
        ...pointer,
        syncedSha: preview.sha,
        syncedAt: new Date().toISOString(),
      },
    )
    await audit(req, 'workflow.git_sync', id, { repo: pointer.repo, ref: pointer.ref, sha: preview.sha })
    return {
      workflow: serializeWorkflow(updated),
      warnings: preview.warnings,
      sha: preview.sha,
      /** the pull ran, but the file was already the one applied last time */
      unchanged: alreadySynced,
    }
  })

  // ---- shared write paths for the definition-shaped routes -----------------------

  /**
   * One place where a whole definition becomes a workflow row. Every W7 entry
   * point (DSL save, rollback, git sync) funnels through it so none of them can
   * skip a check the ordinary PATCH performs — which is exactly how "import" and
   * "rollback" turn into privilege-escalation paths in systems that let each
   * route write the row itself.
   */
  async function applyDefinition(
    request: DefinitionWriter,
    existing: WorkflowRow,
    definition: WorkflowDefinition,
    note: string,
    gitSource?: GitSource,
  ): Promise<WorkflowRow> {
    assertDag(definition.tasks, existing.id)
    await assertMaterializePermission(request, definition.tasks)
    await validateRefs(request.workspaceId!, existing.source as WorkflowSource, null, definition.tasks, definition.trigger)
    validateTrigger(definition.trigger)

    const resolved = resolveStoredTrigger(definition.trigger, existing.trigger as StoredTrigger)
    const [row] = await db
      .update(workflows)
      .set({
        name: definition.name,
        description: definition.description,
        trigger: resolved.trigger,
        webhookTokenHash: resolved.webhookTokenHash,
        tasks: definition.tasks,
        // the DAG owns every step: a lingering legacy action would run twice
        action: null,
        tasksUpdatedBy: request.auth!.userId,
        maxParallelTasks: definition.maxParallelTasks,
        maxActiveRuns: definition.maxActiveRuns,
        retries: definition.retries,
        backoffSeconds: definition.backoffSeconds,
        concurrency: definition.concurrency,
        catchup: definition.catchup,
        expectedDurationMs: definition.expectedDurationMs,
        dryRunDefault: definition.dryRunDefault,
        ...(definition.name !== existing.name
          ? { slug: await uniqueSlug(request.workspaceId!, definition.name, existing.id) }
          : {}),
        ...(gitSource ? { gitSource } : {}),
      })
      .where(and(eq(workflows.id, existing.id), eq(workflows.workspaceId, request.workspaceId!)))
      .returning()
    const updated = row ?? existing
    await syncWorkflowSchedule(updated).catch(() => {})
    // the version pointer moves inside recordVersion, so the row read back from
    // the UPDATE above is one behind — reflect it rather than returning a stale
    // number the caller would then show
    const recorded = await recordVersion({ workflow: updated, note, actorId: request.auth!.userId }).catch(() => null)
    return recorded ? { ...updated, version: recorded.version } : updated
  }

  /** Create a workflow from a definition — the `create: true` half of import. */
  async function createFromDefinition(
    request: DefinitionWriter,
    definition: WorkflowDefinition,
    note: string,
  ): Promise<WorkflowRow> {
    assertDag(definition.tasks)
    await assertMaterializePermission(request, definition.tasks)
    validateTrigger(definition.trigger)
    const { trigger, webhookTokenHash } = resolveStoredTrigger(definition.trigger)
    const [row] = await db
      .insert(workflows)
      .values({
        workspaceId: request.workspaceId!,
        slug: await uniqueSlug(request.workspaceId!, definition.name),
        name: definition.name,
        description: definition.description,
        // an imported graph starts PAUSED: a best-effort translation of someone
        // else's DAG must not begin actuating on a schedule the moment it lands
        status: 'paused',
        trigger,
        webhookTokenHash,
        source: { type: 'none' },
        transform: null,
        action: null,
        tasks: definition.tasks,
        tasksUpdatedBy: request.auth!.userId,
        maxParallelTasks: definition.maxParallelTasks,
        maxActiveRuns: definition.maxActiveRuns,
        retries: definition.retries,
        backoffSeconds: definition.backoffSeconds,
        concurrency: definition.concurrency,
        catchup: definition.catchup,
        expectedDurationMs: definition.expectedDurationMs,
        dryRunDefault: definition.dryRunDefault,
        createdBy: request.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('workflow insert failed')
    await recordVersion({ workflow: row, note, actorId: request.auth!.userId }).catch(() => null)
    return row
  }

  // ---- webhook ingress (§8.2) — no session, token auth, rate-limited (§22.8) ----

  app.post(
    '/hooks/workflows/:webhookToken',
    {
      config: {
        rateLimit: {
          max: 120,
          timeWindow: '1 minute',
          keyGenerator: (req: { params?: unknown }) =>
            `whk:${(req.params as { webhookToken?: string })?.webhookToken ?? 'none'}`,
        },
      },
    },
    async (req, reply) => {
      const { webhookToken } = req.params as { webhookToken: string }
      // constant-time in effect: lookup is by sha256 digest, never by raw token
      const [workflow] = await db
        .select()
        .from(workflows)
        .where(eq(workflows.webhookTokenHash, hashWebhookToken(webhookToken)))
        .limit(1)
      const trigger = workflow?.trigger as StoredTrigger | undefined
      if (!workflow || trigger?.type !== 'webhook') throw errors.notFound('webhook')
      if (workflow.status !== 'active') throw errors.conflict('workflow_paused', 'Workflow is paused')
      const { runId, status } = await enqueueWorkflowRun(app.redis, workflow, {
        trigger: 'webhook',
        ctx: req.body ?? null,
      })
      return reply.status(202).send({ runId, status })
    },
  )
}
