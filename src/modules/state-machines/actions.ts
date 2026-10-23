import type { Job } from 'bullmq'
import { eq } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { pino } from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { machineHistory, machineInstances } from '../../db/schema/state-machines.js'
import { workflows } from '../../db/schema/workflows.js'
import { AppError } from '../../lib/errors.js'
import { guardedFetch } from '../../lib/ssrf.js'
import { webhookHeaders } from '../../lib/webhook-signing.js'
import type { QueuePayloads } from '../../queue/types.js'
import { createRedis } from '../../redis.js'
import { getPool } from '../data-sources/pools.js'
import { SQL_SOURCE_TYPES, sqlDialectOf } from '../data-sources/registry.js'
import type { Config as DriverConfig } from '../data-sources/drivers.js'
import { loadSource, loadSourceSecrets, loadWebhookSigningSecret } from '../data-sources/service.js'
import { enqueueWorkflowRun } from '../workflows/scheduling.js'
import { resolveField } from './engine.js'
import type { TransitionAction } from './schemas.js'
import type { HistoryRow } from './service.js'

const log = pino({ name: 'machine-actions', level: config.LOG_LEVEL })

/**
 * Queued action executor (plan 13 task 2). At-least-once: the queue retries on
 * failure, and the idempotency key (history row id + action index) is checked
 * against machine_history.actions_result BEFORE any side effect — a retried
 * job whose result was already recorded is a no-op.
 */

// worker-side singleton — the worker process has no Fastify app/redis decoration
let actionsRedis: Redis | null = null
function redis(): Redis {
  if (!actionsRedis) actionsRedis = createRedis('machine-actions')
  return actionsRedis
}

export function closeMachineActions(): void {
  actionsRedis?.disconnect()
  actionsRedis = null
}

export interface ActionScope {
  payload: Record<string, unknown>
  context: Record<string, unknown>
  businessKey: string
  event: string
  machineId: string
  instanceId: string
}

const VAR_RE = /\{\{\s*([\w.$-]+)\s*\}\}/g

const stringify = (value: unknown): string => {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/** `{{payload.x}}` / `{{context.x}}` (bare paths fall back payload→context). */
export function renderMachineTemplate(template: string, scope: ActionScope): string {
  return template.replace(VAR_RE, (_match, path: string) => {
    const [head, ...rest] = path.split('.') as [string, ...string[]]
    if (head === 'payload' || head === 'context' || head === 'businessKey' || head === 'event') {
      const root = { payload: scope.payload, context: scope.context, businessKey: scope.businessKey, event: scope.event }
      return stringify(resolveField(path, root, {}))
    }
    return stringify(resolveField(path, scope.payload, scope.context))
  })
}

// `:name` params — skips `::type` casts. Values resolve payload.* then context.*.
const PARAM_RE = /(?<![:\w]):([a-zA-Z_][\w.]*)/g

/** Convert `:name` placeholders to dialect binds + positional param values. */
export function bindSqlParams(
  query: string,
  scope: ActionScope,
  dialect: 'postgresql' | 'mysql',
): { query: string; params: unknown[] } {
  const params: unknown[] = []
  const bound = query.replace(PARAM_RE, (_match, name: string) => {
    const value = resolveField(name, scope.payload, scope.context)
    params.push(value === undefined ? null : value)
    return dialect === 'postgresql' ? `$${params.length}` : '?'
  })
  return { query: bound, params }
}

/**
 * Raw single-statement DML through the plan-02 pool (the §6 execute path is
 * read-wrapped, mutate is structured-only — machine sql actions carry raw
 * INSERT/UPDATE, §17.1). Values are always bound, never interpolated.
 */
async function runActionSql(
  // the CONNECTOR type, not the dialect — `getPool` builds the client from it,
  // and for a supabase source those two are different words
  source: { id: string; type: string; config: unknown },
  query: string,
  params: unknown[],
): Promise<number> {
  const trimmed = query.trim().replace(/;+\s*$/, '')
  if (trimmed.includes(';')) {
    throw new AppError('multi_statement', 'Only a single statement is allowed per sql action', 400)
  }
  const secrets = await loadSourceSecrets(source.id)
  const pool = getPool(source.id, source.type, source.config as DriverConfig, secrets)
  if (pool.kind === 'postgresql') {
    return pool.client.begin(async (tx) => {
      await tx.unsafe('SET LOCAL statement_timeout = 30000')
      const res = await tx.unsafe(trimmed, params as never[])
      return res.count ?? 0
    })
  }
  if (pool.kind === 'mysql') {
    const [res] = await pool.client.execute(trimmed, params as never[])
    return (res as { affectedRows?: number }).affectedRows ?? 0
  }
  throw new AppError('wrong_source_type', `sql action requires a ${SQL_SOURCE_TYPES.join(', ')} source`, 400)
}

/** Execute one TransitionAction. Throws on failure — the caller decides retry. */
export async function executeMachineAction(
  workspaceId: string,
  action: TransitionAction,
  scope: ActionScope,
  /** stable per (history row, action index) so BullMQ retries reuse X-Ibrahim-Delivery */
  deliveryId?: string,
): Promise<Record<string, unknown>> {
  switch (action.type) {
    case 'sql': {
      const source = await loadSource(workspaceId, action.sourceId)
      const dialect = sqlDialectOf(source.type)
      if (!dialect) {
        throw new AppError('wrong_source_type', `sql action requires a ${SQL_SOURCE_TYPES.join(', ')} source`, 400)
      }
      const { query, params } = bindSqlParams(action.query, scope, dialect)
      const rowCount = await runActionSql({ id: source.id, type: source.type, config: source.config }, query, params)
      return { rowCount }
    }
    case 'webhook': {
      // SSRF-guarded (§22.4) — same module as the HTTP proxy (plan 03)
      const body = action.method === 'GET' ? undefined : renderMachineTemplate(action.body, scope)
      const secret = action.signingSourceId ? await loadWebhookSigningSecret(workspaceId, action.signingSourceId) : null
      const res = await guardedFetch(workspaceId, new URL(action.url), {
        method: action.method,
        headers: {
          'content-type': 'application/json',
          ...webhookHeaders({ rawBody: body ?? '', event: 'state_machine.action', deliveryId, secret }),
        },
        body,
        timeoutMs: 30_000,
      })
      await res.body?.cancel()
      if (res.status >= 400) throw new Error(`webhook action failed: HTTP ${res.status}`)
      return { status: res.status }
    }
    case 'workflow': {
      const [workflow] = await db
        .select()
        .from(workflows)
        .where(eq(workflows.id, action.workflowId))
        .limit(1)
      if (!workflow || workflow.workspaceId !== workspaceId) {
        throw new AppError('not_found', `workflow ${action.workflowId} not found`, 404)
      }
      // §17.1: triggers a plan-06 run with the machine event as ctx
      const { runId, status } = await enqueueWorkflowRun(redis(), workflow, {
        trigger: 'manual',
        ctx: {
          payload: scope.payload,
          context: scope.context,
          businessKey: scope.businessKey,
          event: scope.event,
          machineId: scope.machineId,
          instanceId: scope.instanceId,
        },
      })
      return { runId, runStatus: status }
    }
  }
}

interface ActionResultEntry {
  delivered: boolean
  detail?: Record<string, unknown>
  error?: string
  attempts: number
  at: string
}

/** Read-modify-write under FOR UPDATE — parallel indexes of one row can't clobber. */
async function recordResult(historyId: string, actionIndex: number, entry: ActionResultEntry): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ actionsResult: machineHistory.actionsResult })
      .from(machineHistory)
      .where(eq(machineHistory.id, historyId))
      .for('update')
    if (!row) return
    const merged = { ...(row.actionsResult as Record<string, ActionResultEntry>), [String(actionIndex)]: entry }
    await tx.update(machineHistory).set({ actionsResult: merged }).where(eq(machineHistory.id, historyId))
  })
}

export async function processMachineAction(job: Job<QueuePayloads['machine-actions']>): Promise<unknown> {
  const { historyId, actionIndex } = job.data
  const [hist] = await db.select().from(machineHistory).where(eq(machineHistory.id, historyId)).limit(1)
  if (!hist) {
    log.warn({ historyId }, 'history row gone — dropping action job')
    return { skipped: 'history_missing' }
  }

  // idempotency check (§17.2): already delivered → no second side effect
  const results = hist.actionsResult as Record<string, ActionResultEntry>
  const prior = results[String(actionIndex)]
  if (prior?.delivered) return { skipped: 'already_delivered' }

  const action = (hist.actions as TransitionAction[])[actionIndex]
  if (!action) {
    log.warn({ historyId, actionIndex }, 'action index out of range — dropping')
    return { skipped: 'action_missing' }
  }

  const scope = await buildScope(hist)
  const attempts = (prior?.attempts ?? 0) + 1
  try {
    const detail = await executeMachineAction(hist.workspaceId, action, scope, `${historyId}-${actionIndex}`)
    await recordResult(historyId, actionIndex, { delivered: true, detail, attempts, at: new Date().toISOString() })
    return detail
  } catch (err) {
    const message = (err as Error).message || String(err)
    await recordResult(historyId, actionIndex, { delivered: false, error: message, attempts, at: new Date().toISOString() })
    // config/permission errors (4xx) never heal — record and stop retrying
    if (err instanceof AppError && err.statusCode < 500) {
      log.warn({ historyId, actionIndex, err: message }, 'machine action failed permanently')
      return { failed: message }
    }
    throw err // transient — BullMQ retries (at-least-once)
  }
}

async function buildScope(hist: HistoryRow): Promise<ActionScope> {
  const [instance] = await db
    .select()
    .from(machineInstances)
    .where(eq(machineInstances.id, hist.instanceId))
    .limit(1)
  return {
    payload: (hist.payload ?? {}) as Record<string, unknown>,
    context: (instance?.context ?? {}) as Record<string, unknown>,
    businessKey: instance?.businessKey ?? '',
    event: hist.event,
    machineId: hist.machineId,
    instanceId: hist.instanceId,
  }
}
