import { bigint, boolean, index, integer, jsonb, pgSchema, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require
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
 * docs/BARE_HOST.md BK — where backups go: the CUSTOMER's own S3-compatible bucket
 * (S3 · R2 · Wasabi · MinIO). The access key and secret live in the vault under
 * (ownerType `backup_destination`, id), never here and never on a host.
 */
export const backupDestinations = dbSchema.table(
  'backup_destinations',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    /** s3 · r2 · wasabi · minio — only changes the hints; every one speaks S3 */
    provider: text('provider').notNull().default('s3'),
    /** https endpoint; null = AWS S3 for `region` */
    endpoint: text('endpoint'),
    bucket: text('bucket').notNull(),
    prefix: text('prefix').notNull().default(''),
    region: text('region').notNull().default('us-east-1'),
    forcePathStyle: boolean('force_path_style').notNull().default(false),
    /** the last Test: { at, ok, steps: [{ step, ok, detail }] } */
    lastTest: jsonb('last_test'),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('backup_destinations_ws_name_idx').on(t.workspaceId, t.name)],
)

/** What to back up on one node, when, and how many to keep. */
export const backupPolicies = dbSchema.table(
  'backup_policies',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    nodeId: uuid('node_id').notNull(),
    destinationId: uuid('destination_id').notNull(),
    name: text('name').notNull(),
    /** mysql · postgres · files */
    kind: text('kind').notNull(),
    /** { database } or { paths: [] } */
    target: jsonb('target').notNull(),
    /** 5-field cron, UTC */
    cron: text('cron').notNull(),
    /** keep the newest N successful runs … */
    keepLast: integer('keep_last'),
    /** … and/or runs younger than D days */
    keepDays: integer('keep_days'),
    /** an age PUBLIC key; the private one is the operator's and never ours */
    encryptTo: text('encrypt_to'),
    enabled: boolean('enabled').notNull().default(true),
    nextRunAt: timestamp('next_run_at', { withTimezone: true, mode: 'string' }),
    lastSuccessAt: timestamp('last_success_at', { withTimezone: true, mode: 'string' }),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('backup_policies_node_name_idx').on(t.nodeId, t.name),
    index('backup_policies_due_idx').on(t.enabled, t.nextRunAt),
  ],
)

/**
 * One backup. The object key is fixed at creation and lives under the policy's own prefix,
 * which is what retention matches against: it deletes only keys a run row of THIS policy
 * wrote, never "everything under the prefix".
 *
 * status: running → succeeded | failed · deleted (retention removed the object)
 */
export const backupRuns = dbSchema.table(
  'backup_runs',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    policyId: uuid('policy_id').notNull(),
    nodeId: uuid('node_id').notNull(),
    destinationId: uuid('destination_id').notNull(),
    kind: text('kind').notNull(),
    target: jsonb('target').notNull(),
    /** schedule · manual */
    trigger: text('trigger').notNull().default('schedule'),
    status: text('status').notNull().default('running'),
    objectKey: text('object_key').notNull(),
    uploadId: text('upload_id'),
    commandId: uuid('command_id'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }),
    sha256: text('sha256'),
    encrypted: boolean('encrypted').notNull().default(false),
    format: text('format'),
    error: text('error'),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true, mode: 'string' }),
    durationMs: integer('duration_ms'),
    requestedBy: uuid('requested_by'),
    createdAt: createdAt(),
  },
  (t) => [index('backup_runs_policy_idx').on(t.policyId, t.startedAt), index('backup_runs_status_idx').on(t.status)],
)

/**
 * A restore of one run. A database restore is DUAL CONTROL (a second admin approves it,
 * having typed the database name back); a file restore goes beside the live files and is
 * swapped in by a separate, confirmed step.
 *
 * status: pending_approval → running → restored | failed; restored → swapping → swapped (files)
 */
export const backupRestores = dbSchema.table(
  'backup_restores',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    runId: uuid('run_id').notNull(),
    nodeId: uuid('node_id').notNull(),
    kind: text('kind').notNull(),
    status: text('status').notNull(),
    requestedBy: uuid('requested_by').notNull(),
    approvedBy: uuid('approved_by'),
    commandId: uuid('command_id'),
    swapCommandId: uuid('swap_command_id'),
    /** where the agent put it: side directories or the database name */
    into: jsonb('into'),
    error: text('error'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('backup_restores_run_idx').on(t.runId)],
)
