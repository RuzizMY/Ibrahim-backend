import { boolean, index, jsonb, pgEnum, pgSchema, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

// §4.5 all app tables isolated in the `ibrahim` Postgres schema (shared Supabase DB)
const dbSchema = pgSchema('ibrahim')

// §17.2 state machine engine tables (plan 13). `definition` (states/transitions/
// conditions/actions) is validated by zod at the route layer; `layout` is the
// opaque React Flow positions blob.

export const machineStatusEnum = dbSchema.enum('machine_status', ['active', 'paused'])

export const machineInstanceStatusEnum = dbSchema.enum('machine_instance_status', ['running', 'completed', 'failed'])

export const machineHistoryKindEnum = dbSchema.enum('machine_history_kind', ['created', 'transitioned', 'ignored'])

export const stateMachines = dbSchema.table(
  'state_machines',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    /** §17.1 { states, transitions } — semantic checks live in POST /:id/validate */
    definition: jsonb('definition').notNull(),
    /** React Flow nodes/edges — opaque to the engine */
    layout: jsonb('layout'),
    status: machineStatusEnum('status').notNull().default('active'),
    /** plaintext token for display (ingress URL) */
    webhookToken: text('webhook_token').notNull(),
    /** sha256 of the token — constant-time ingress lookup (§22.8) */
    webhookTokenHash: text('webhook_token_hash').notNull(),
    /** ingress may create missing instances at the initial state — off by default */
    autoCreateInstances: boolean('auto_create_instances').notNull().default(false),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow()
      .$onUpdateFn(() => new Date().toISOString()),
  },
  (t) => [
    index('state_machines_ws_created_idx').on(t.workspaceId, t.createdAt),
    uniqueIndex('state_machines_webhook_token_idx').on(t.webhookTokenHash),
  ],
)

export const machineInstances = dbSchema.table(
  'machine_instances',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    machineId: uuid('machine_id').notNull(),
    workspaceId: uuid('workspace_id').notNull(),
    /** external correlation id, e.g. an order id — one instance per key per machine */
    businessKey: text('business_key').notNull(),
    currentState: text('current_state').notNull(),
    context: jsonb('context').notNull().default({}),
    status: machineInstanceStatusEnum('status').notNull().default('running'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow()
      .$onUpdateFn(() => new Date().toISOString()),
  },
  (t) => [
    uniqueIndex('machine_instances_machine_key_idx').on(t.machineId, t.businessKey),
    index('machine_instances_machine_state_idx').on(t.machineId, t.currentState),
  ],
)

export const machineHistory = dbSchema.table(
  'machine_history',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    instanceId: uuid('instance_id').notNull(),
    machineId: uuid('machine_id').notNull(),
    workspaceId: uuid('workspace_id').notNull(),
    kind: machineHistoryKindEnum('kind').notNull(),
    /** null on the instance-created entry */
    fromState: text('from_state'),
    /** null on ignored entries (no transition matched) */
    toState: text('to_state'),
    event: text('event').notNull(),
    payload: jsonb('payload'),
    transitionId: text('transition_id'),
    /** [{ transitionId, logic, matched, results: [{field, operator, value, actual, passed}] }] */
    conditionsEvaluated: jsonb('conditions_evaluated').notNull().default([]),
    /** snapshot of the TransitionActions enqueued for this entry — the worker reads by index */
    actions: jsonb('actions').notNull().default([]),
    /** { "<actionIndex>": { delivered, detail?, error?, attempts, at } } */
    actionsResult: jsonb('actions_result').notNull().default({}),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [index('machine_history_instance_created_idx').on(t.instanceId, t.createdAt)],
)
