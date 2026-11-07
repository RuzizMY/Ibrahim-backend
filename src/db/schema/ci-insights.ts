import { boolean, doublePrecision, index, integer, pgSchema, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

const dbSchema = pgSchema('ibrahim')

/**
 * docs/CI.md — CI health. Everything CI Insights SHOWS is computed on read from
 * `pipeline_runs` + `test_runs`, so there is no history table here that could
 * drift from the runs. What is stored is only what a person DECIDED: the rate a
 * runner minute costs, and which jobs may be retried without asking.
 */
export const ciSettings = dbSchema.table('ci_settings', {
  workspaceId: uuid('workspace_id').primaryKey(),
  /** 0 = not configured; cost is then reported as null, never as free */
  costPerMinute: doublePrecision('cost_per_minute').notNull().default(0),
  currency: text('currency').notNull().default('USD'),
  /** the workspace switch — a per-job approval does nothing while this is off */
  autoRetryEnabled: boolean('auto_retry_enabled').notNull().default(false),
  updatedBy: uuid('updated_by'),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
})

/**
 * A job someone approved for automatic retry. Keyed by the job's id inside its
 * pipeline, so renaming the job in the definition ends the approval — the
 * evidence was about the old job.
 */
export const ciJobPolicies = dbSchema.table(
  'ci_job_policies',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    projectId: uuid('project_id').notNull(),
    jobId: text('job_id').notNull(),
    autoRetry: boolean('auto_retry').notNull().default(false),
    /** retries per commit — a cap, so a broken job cannot loop */
    maxRetries: integer('max_retries').notNull().default(1),
    note: text('note').notNull().default(''),
    approvedBy: uuid('approved_by'),
    approvedAt: timestamp('approved_at', { withTimezone: true, mode: 'string' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow()
      .$onUpdateFn(() => new Date().toISOString()),
  },
  (t) => [
    uniqueIndex('ci_job_policies_project_job_idx').on(t.projectId, t.jobId),
    index('ci_job_policies_ws_idx').on(t.workspaceId),
  ],
)

/** One row per automatic retry: what was retried, as which run, and the sentence that justified it. */
export const ciAutoRetries = dbSchema.table(
  'ci_auto_retries',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    projectId: uuid('project_id').notNull(),
    fromRunId: uuid('from_run_id').notNull(),
    toRunId: uuid('to_run_id').notNull(),
    commitSha: text('commit_sha').notNull(),
    jobIds: text('job_ids').array().notNull().default([]),
    reason: text('reason').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [
    index('ci_auto_retries_project_sha_idx').on(t.projectId, t.commitSha),
    index('ci_auto_retries_from_idx').on(t.fromRunId),
    index('ci_auto_retries_to_idx').on(t.toRunId),
    index('ci_auto_retries_ws_created_idx').on(t.workspaceId, t.createdAt),
  ],
)
