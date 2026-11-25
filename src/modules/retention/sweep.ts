import { sql, type SQL } from 'drizzle-orm'
import pino from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { appDeployEvents } from '../../db/schema/applications.js'
import { auditLogs } from '../../db/schema/auth.js'
import { infraCommandResults } from '../../db/schema/infra.js'
import { pentestExchanges } from '../../db/schema/pentest.js'
import { analyticsEvents, pipelineRuns, releases, scanRuns, testRuns } from '../../db/schema/pipelines.js'
import { sheddingEvents } from '../../db/schema/shedding.js'
import { workflowRuns, workflowTaskRuns } from '../../db/schema/workflows.js'
import { dropExpiredPartitions, ensureMonthlyPartitions, PARTITIONED, type PartitionedTable } from './partitions.js'

/**
 * P1 — platform Postgres retention.
 *
 * Append-only platform tables (audit trail, beacon pageviews, agent command
 * output, pentest traffic, shedding decisions, deploy timelines) and the run
 * history of workflows and pipelines grew without bound. One fleet-wide sweep
 * deletes rows older than a per-table window, in bounded batches:
 *
 *  - each batch is its own short transaction with a generous `SET LOCAL
 *    statement_timeout`, so a big backlog never becomes one hour-long lock;
 *  - every swept table has an index LEADING with its time column
 *    (migration 0088), so finding the oldest rows is an index range scan;
 *  - a sweep stops after RETENTION_MAX_BATCHES per table and resumes on the
 *    next tick — a first run against years of history drains over a few days
 *    instead of saturating the database once.
 *
 * Runs are only swept in a terminal state, the newest RETENTION_RUNS_KEEP_LATEST
 * of every workflow / project always survive, and a pipeline run a release still
 * points at is never deleted (rollback reads it).
 *
 * analytics_events, audit_logs and pentest_exchanges are monthly-partitioned
 * (migration 0104, partitions.ts): each sweep first makes sure the next
 * PARTITIONS_AHEAD months exist, then DROPs every month partition wholly older
 * than the window, and only then runs the batched DELETE — which is left with the
 * partly-expired month and the DEFAULT partition. Partition drops are fleet-wide,
 * so a workspace-scoped sweep never drops one.
 */

const log = pino({ name: 'platform-retention', level: config.LOG_LEVEL })

export type RetentionTable =
  | 'audit_logs'
  | 'analytics_events'
  | 'infra_command_results'
  | 'pentest_exchanges'
  | 'shedding_events'
  | 'app_deploy_events'
  | 'workflow_runs'
  | 'pipeline_runs'

export interface PlatformRetentionReport {
  /** rows deleted per table; a table whose window is 0 (keep forever) is absent */
  deleted: Partial<Record<RetentionTable, number>>
  /** month partitions dropped whole (partitioned tables only) */
  droppedPartitions: Partial<Record<RetentionTable, string[]>>
  /** month partitions created ahead of time */
  createdPartitions: Partial<Record<RetentionTable, string[]>>
  /** tables that hit RETENTION_MAX_BATCHES — more remains for the next sweep */
  incomplete: RetentionTable[]
  errors: Partial<Record<RetentionTable, string>>
}

export interface RetentionOptions {
  /** override the env windows (tests) */
  days?: Partial<Record<RetentionTable, number>>
  batchSize?: number
  maxBatches?: number
  keepLatestRuns?: number
  now?: Date
  /**
   * Restrict the sweep to one workspace (tests, a manual purge). Tables with no
   * workspace column (infra_command_results) are skipped in this mode.
   */
  workspaceId?: string
  /** restrict the sweep to these tables (tests, a manual purge) */
  only?: RetentionTable[]
}

/** Append-only tables: (table, time column). The column is a constant, never input. */
const SIMPLE: Array<{ name: RetentionTable; table: SQL; timeCol: string; days: () => number; noWorkspace?: true }> = [
  { name: 'audit_logs', table: sql`${auditLogs}`, timeCol: 'created_at', days: () => config.RETENTION_AUDIT_LOGS_DAYS },
  { name: 'analytics_events', table: sql`${analyticsEvents}`, timeCol: 'ts', days: () => config.RETENTION_ANALYTICS_EVENTS_DAYS },
  {
    name: 'infra_command_results',
    table: sql`${infraCommandResults}`,
    timeCol: 'received_at',
    days: () => config.RETENTION_INFRA_COMMAND_RESULTS_DAYS,
    noWorkspace: true,
  },
  {
    name: 'pentest_exchanges',
    table: sql`${pentestExchanges}`,
    timeCol: 'created_at',
    days: () => config.RETENTION_PENTEST_EXCHANGES_DAYS,
  },
  { name: 'shedding_events', table: sql`${sheddingEvents}`, timeCol: 'created_at', days: () => config.RETENTION_SHEDDING_EVENTS_DAYS },
  { name: 'app_deploy_events', table: sql`${appDeployEvents}`, timeCol: 'at', days: () => config.RETENTION_APP_DEPLOY_EVENTS_DAYS },
]

const WORKFLOW_TERMINAL = ['success', 'error', 'skipped', 'canceled']
const PIPELINE_TERMINAL = ['ready', 'error', 'canceled']

const statusList = (values: string[]): SQL =>
  sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  )

/** One batch = one transaction with its own statement timeout. Returns rows deleted. */
async function runBatch(statement: SQL): Promise<number> {
  return db.transaction(async (tx) => {
    // SET LOCAL takes no bind parameters; the value is a validated integer from config
    await tx.execute(sql.raw(`SET LOCAL statement_timeout = ${Math.trunc(config.RETENTION_STATEMENT_TIMEOUT_MS)}`))
    // a batch that would queue behind a long-held lock gives up and retries next tick
    await tx.execute(sql.raw(`SET LOCAL lock_timeout = 10000`))
    const rows = (await tx.execute(statement)) as unknown as Array<{ n: number }>
    return Number(rows[0]?.n ?? 0)
  })
}

/**
 * Batch statement for an append-only table: delete up to `limit` rows older than
 * `cutoff` by physical address. A ctid is only unique WITHIN one relation, so on a
 * partitioned table (0104) the address is (tableoid, ctid) — ctid alone would also
 * delete the row at the same slot of every other partition. The repeated time
 * predicate lets the planner prune partitions that cannot hold a victim.
 */
export function simpleBatch(table: SQL, timeCol: string, cutoff: string, limit: number, workspaceId?: string): SQL {
  const col = sql.raw(`"${timeCol}"`)
  const scope = workspaceId ? sql`and workspace_id = ${workspaceId}` : sql``
  return sql`
    with del as (
      delete from ${table}
      where ${col} < ${cutoff}
        and (tableoid, ctid) in (select tableoid, ctid from ${table} where ${col} < ${cutoff} ${scope} limit ${limit})
      returning 1
    )
    select count(*)::int as n from del`
}

/**
 * Terminal workflow runs older than the cutoff, except each workflow's newest
 * `keep`; their task runs go in the same statement so no orphan is left behind.
 * Partitioned table → no ctid; the (id, created_at) primary key identifies a row.
 */
export function workflowRunsBatch(cutoff: string, limit: number, keep: number, workspaceId?: string): SQL {
  const scope = workspaceId ? sql`and r.workspace_id = ${workspaceId}` : sql``
  const keepClause =
    keep > 0
      ? sql`and r.created_at < (
          select r2.created_at from ${workflowRuns} r2
          where r2.workflow_id = r.workflow_id
          order by r2.created_at desc offset ${keep - 1} limit 1)`
      : sql``
  return sql`
    with victims as (
      select r.id, r.created_at from ${workflowRuns} r
      where r.created_at < ${cutoff}
        and r.status::text in (${statusList(WORKFLOW_TERMINAL)})
        ${scope}
        ${keepClause}
      limit ${limit}
    ),
    tasks as (
      delete from ${workflowTaskRuns} t using victims v where t.run_id = v.id
    ),
    del as (
      delete from ${workflowRuns} r using victims v
      where r.id = v.id and r.created_at = v.created_at
      returning 1
    )
    select count(*)::int as n from del`
}

/** Same shape for pipeline runs; a run a release references is kept for rollback. */
export function pipelineRunsBatch(cutoff: string, limit: number, keep: number, workspaceId?: string): SQL {
  const scope = workspaceId ? sql`and r.workspace_id = ${workspaceId}` : sql``
  const keepClause =
    keep > 0
      ? sql`and r.created_at < (
          select r2.created_at from ${pipelineRuns} r2
          where r2.project_id = r.project_id
          order by r2.created_at desc offset ${keep - 1} limit 1)`
      : sql``
  return sql`
    with victims as (
      select r.id, r.created_at from ${pipelineRuns} r
      where r.created_at < ${cutoff}
        and r.status::text in (${statusList(PIPELINE_TERMINAL)})
        and not exists (select 1 from ${releases} rel where rel.run_id = r.id)
        ${scope}
        ${keepClause}
      limit ${limit}
    ),
    tests as (
      delete from ${testRuns} t using victims v where t.run_id = v.id
    ),
    scans as (
      delete from ${scanRuns} s using victims v where s.run_id = v.id
    ),
    del as (
      delete from ${pipelineRuns} r using victims v
      where r.id = v.id and r.created_at = v.created_at
      returning 1
    )
    select count(*)::int as n from del`
}

async function drain(build: () => SQL, batchSize: number, maxBatches: number): Promise<{ deleted: number; complete: boolean }> {
  let deleted = 0
  for (let i = 0; i < maxBatches; i++) {
    const n = await runBatch(build())
    deleted += n
    if (n < batchSize) return { deleted, complete: true }
  }
  return { deleted, complete: false }
}

const cutoffFor = (days: number, now: Date): string => new Date(now.getTime() - days * 86_400_000).toISOString()

export async function runPlatformRetentionSweep(opts: RetentionOptions = {}): Promise<PlatformRetentionReport> {
  const now = opts.now ?? new Date()
  const batchSize = opts.batchSize ?? config.RETENTION_BATCH_SIZE
  const maxBatches = opts.maxBatches ?? config.RETENTION_MAX_BATCHES
  const keep = opts.keepLatestRuns ?? config.RETENTION_RUNS_KEEP_LATEST
  const report: PlatformRetentionReport = { deleted: {}, droppedPartitions: {}, createdPartitions: {}, incomplete: [], errors: {} }
  const included = (name: RetentionTable) => !opts.only || opts.only.includes(name)

  const jobs: Array<{ name: RetentionTable; days: number; build: (cutoff: string) => SQL }> = [
    ...SIMPLE.filter((t) => !(opts.workspaceId && t.noWorkspace)).map((t) => ({
      name: t.name,
      days: opts.days?.[t.name] ?? t.days(),
      build: (cutoff: string) => simpleBatch(t.table, t.timeCol, cutoff, batchSize, opts.workspaceId),
    })),
    {
      name: 'workflow_runs' as const,
      days: opts.days?.workflow_runs ?? config.RETENTION_RUNS_DAYS,
      build: (cutoff: string) => workflowRunsBatch(cutoff, batchSize, keep, opts.workspaceId),
    },
    {
      name: 'pipeline_runs' as const,
      days: opts.days?.pipeline_runs ?? config.RETENTION_RUNS_DAYS,
      build: (cutoff: string) => pipelineRunsBatch(cutoff, batchSize, keep, opts.workspaceId),
    },
  ]

  // future months first, whatever the window — inserts must have somewhere to land
  for (const table of Object.keys(PARTITIONED) as PartitionedTable[]) {
    if (!included(table)) continue
    try {
      const created = await ensureMonthlyPartitions(table, now)
      if (created.length > 0) report.createdPartitions[table] = created
    } catch (err) {
      report.errors[table] = (err as Error).message
      log.warn({ table, err: (err as Error).message }, 'partition ensure failed')
    }
  }

  for (const job of jobs) {
    if (!included(job.name)) continue
    // 0 = keep forever — the audit trail's compliance escape hatch, and the safe default for anything unset
    if (!(job.days > 0)) continue
    const cutoff = cutoffFor(job.days, now)
    try {
      if (job.name in PARTITIONED && !opts.workspaceId) {
        const dropped = await dropExpiredPartitions(job.name as PartitionedTable, new Date(cutoff))
        if (dropped.length > 0) report.droppedPartitions[job.name] = dropped
      }
      const { deleted, complete } = await drain(() => job.build(cutoff), batchSize, maxBatches)
      report.deleted[job.name] = deleted
      if (!complete) report.incomplete.push(job.name)
    } catch (err) {
      // one table failing (lock timeout, statement timeout) never blocks the others
      report.errors[job.name] = (err as Error).message
      log.warn({ table: job.name, err: (err as Error).message }, 'platform retention batch failed')
    }
  }

  const total = Object.values(report.deleted).reduce((a, b) => a + (b ?? 0), 0)
  if (total > 0 || report.incomplete.length > 0) {
    log.info({ deleted: report.deleted, incomplete: report.incomplete }, 'platform retention sweep')
  }
  if (Object.keys(report.droppedPartitions).length > 0 || Object.keys(report.createdPartitions).length > 0) {
    log.info({ dropped: report.droppedPartitions, created: report.createdPartitions }, 'platform retention partitions')
  }
  return report
}
