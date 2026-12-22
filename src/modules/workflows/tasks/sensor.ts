import { and, desc, eq, gte } from 'drizzle-orm'
import { db } from '../../../db/index.js'
import { workflowRuns } from '../../../db/schema/workflows.js'
import { guardedFetch } from '../../../lib/ssrf.js'
import { keyOf } from '../dataref.js'
import { objectExists } from '../../../lib/storage.js'
import { queryProxy } from '../../query-proxy/service.js'
import type { SensorCheck } from '../schemas.js'
import { lookupPath } from '../templates.js'
import type { TaskContext, TaskResult } from './index.js'

/**
 * WORKFLOW_DAG W6 — sensors.
 *
 * A poke loop that answers one boolean: is the thing there yet. What makes it a
 * feature rather than a `while` loop in a script task is what it does BETWEEN
 * pokes — it holds no pool slot (see `withPoolSlot` below) and it does not count
 * against the workflow's parallelism, so "wait up to six hours for the upstream
 * partition" costs one scheduler entry and none of the capacity the rest of the
 * graph is competing for.
 *
 * Timeout is a first-class outcome, not a hang: `onTimeout` decides whether an
 * unmet condition fails the branch or skips it (Airflow's `soft_fail`).
 */

export class SensorTimeout extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SensorTimeout'
  }
}

export async function runSensorTask(ctx: TaskContext): Promise<TaskResult> {
  const spec = ctx.spec.run
  if (spec.kind !== 'sensor') throw new Error('runSensorTask called with a non-sensor task')

  const deadline = Date.now() + spec.timeoutSeconds * 1000
  const pokeMs = spec.pokeSeconds * 1000
  let pokes = 0

  ctx.log(
    'system',
    `sensor waiting for ${describeCheck(spec.check)} — poking every ${spec.pokeSeconds}s, up to ${spec.timeoutSeconds}s`,
  )

  for (;;) {
    if (ctx.signal.aborted) throw new Error('canceled')
    pokes++

    // The check itself is the only part that touches the shared resource, so it
    // is the only part that takes a slot. Between pokes the sensor owns nothing.
    const outcome = await withSlot(ctx, () => poke(ctx, spec.check))

    if (outcome.ready) {
      ctx.log('system', `sensor satisfied after ${pokes} poke${pokes === 1 ? '' : 's'}: ${outcome.detail}`)
      return {
        output: outcome.value ?? { ready: true, pokes, detail: outcome.detail },
        rowCount: outcome.rowCount,
        preview: { sensor: describeCheck(spec.check), pokes, detail: outcome.detail },
      }
    }

    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      const message = `sensor timed out after ${spec.timeoutSeconds}s waiting for ${describeCheck(spec.check)} (${outcome.detail})`
      if (spec.onTimeout === 'skip') {
        // soft fail: the branch below this sensor is not applicable, which is a
        // skip — the same shape a false `when` produces, so descendants skip too
        ctx.log('system', `${message} — treating as skipped (onTimeout: skip)`)
        return { output: { ready: false, pokes, timedOut: true }, skipped: true, preview: { timedOut: true } }
      }
      throw new SensorTimeout(message)
    }

    if (pokes === 1 || pokes % 10 === 0) {
      ctx.log('system', `sensor not ready (${outcome.detail}); ${Math.round(remaining / 1000)}s left`)
    }
    await sleep(Math.min(pokeMs, remaining), ctx.signal)
  }
}

/** Sensors that name a pool take it for the check only — see the header note. */
function withSlot<T>(ctx: TaskContext, fn: () => Promise<T>): Promise<T> {
  return ctx.withPoolSlot ? ctx.withPoolSlot(fn) : fn()
}

async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (signal.aborted) return
    await new Promise((res) => setTimeout(res, Math.min(500, deadline - Date.now())))
  }
}

interface PokeResult {
  ready: boolean
  detail: string
  /** what the sensor hands downstream when it fires (the rows it was waiting on) */
  value?: unknown
  rowCount?: number
}

/**
 * One poke. A check that ERRORS is not ready — it is not a failure either: a
 * sensor waiting for an endpoint that is still 503 is doing exactly its job, and
 * failing the task on the first connection refusal would defeat the point.
 */
async function poke(ctx: TaskContext, check: SensorCheck): Promise<PokeResult> {
  try {
    switch (check.type) {
      case 'http':
        return await pokeHttp(ctx, check)
      case 'query':
        return await pokeQuery(ctx, check)
      case 'dataset':
        return await pokeDataset(check)
      case 'workflow':
        return await pokeWorkflow(ctx, check)
    }
  } catch (err) {
    return { ready: false, detail: `check errored: ${(err as Error).message}` }
  }
}

async function pokeHttp(ctx: TaskContext, check: Extract<SensorCheck, { type: 'http' }>): Promise<PokeResult> {
  // same egress guard as the webhook action — a sensor is not a hole in SSRF
  const res = await guardedFetch(ctx.workspaceId, new URL(check.url), {
    method: check.method,
    headers: check.headers,
  })
  if (res.status !== check.expectStatus) {
    return { ready: false, detail: `HTTP ${res.status}, expected ${check.expectStatus}` }
  }
  if (!check.jsonPath) return { ready: true, detail: `HTTP ${res.status}` }

  const body = await res.json().catch(() => null)
  const value = lookupPath({ body } as Record<string, unknown>, `body.${check.jsonPath}`)
  const ok = check.equals === undefined ? Boolean(value) : String(value) === String(check.equals)
  return {
    ready: ok,
    detail: `${check.jsonPath} = ${JSON.stringify(value ?? null)}`,
    value: ok ? body : undefined,
  }
}

async function pokeQuery(ctx: TaskContext, check: Extract<SensorCheck, { type: 'query' }>): Promise<PokeResult> {
  const rows = await runSensorQuery(ctx.workspaceId, check)
  const ready = rows.length >= check.minRows
  return {
    ready,
    detail: `${rows.length} row${rows.length === 1 ? '' : 's'}, need ${check.minRows}`,
    // the rows are the point: a sensor that waited for a partition should hand
    // it downstream rather than make the next task fetch it a second time
    value: ready ? rows : undefined,
    rowCount: rows.length,
  }
}

const SENSOR_ROW_LIMIT = 1000

async function runSensorQuery(
  workspaceId: string,
  check: Extract<SensorCheck, { type: 'query' }>,
): Promise<unknown[]> {
  const { sourceId, query } = check
  switch (query.kind) {
    case 'es': {
      const res = (await queryProxy.es.search(workspaceId, sourceId, {
        index: query.index,
        query: query.dsl,
        size: SENSOR_ROW_LIMIT,
      })) as { hits?: { hits?: Array<{ _source?: unknown }> } }
      return (res.hits?.hits ?? []).map((h) => h._source ?? h)
    }
    case 'sql': {
      const res = await queryProxy.sql.execute(workspaceId, sourceId, { query: query.text })
      return res.rows.map((row) => Object.fromEntries(res.columns.map((c, i) => [c.name, row[i]])))
    }
    case 'mongo': {
      const res = await queryProxy.mongo.find(workspaceId, sourceId, {
        collection: query.collection,
        filter: query.filter as never,
        limit: SENSOR_ROW_LIMIT,
      })
      return res.items
    }
    case 'http': {
      const res = await queryProxy.http.request(workspaceId, sourceId, { method: query.method, path: query.path })
      return Array.isArray(res.body) ? res.body : [res.body]
    }
  }
}

async function pokeDataset(check: Extract<SensorCheck, { type: 'dataset' }>): Promise<PokeResult> {
  // a bare key is taken as-is; an s3:// uri is resolved through the same key
  // parser the DataRef reader uses, so both spellings mean one thing
  const key = check.uri.includes('://') ? keyOf(check.uri) : check.uri
  const exists = await objectExists(key)
  return { ready: exists, detail: exists ? `${key} exists` : `${key} not found`, value: exists ? { uri: check.uri } : undefined }
}

/**
 * Airflow's ExternalTaskSensor. `interval` matching is the important mode: the
 * question is not "did that workflow run recently" but "did it produce THIS
 * window's data", which is the only version that is correct during a backfill.
 */
async function pokeWorkflow(
  ctx: TaskContext,
  check: Extract<SensorCheck, { type: 'workflow' }>,
): Promise<PokeResult> {
  const conds = [
    eq(workflowRuns.workflowId, check.workflowId),
    eq(workflowRuns.workspaceId, ctx.workspaceId),
  ]
  if (check.match === 'interval') {
    if (!ctx.interval) {
      return { ready: false, detail: 'this run has no logical interval, so no upstream interval can match — use match: "latest"' }
    }
    conds.push(eq(workflowRuns.logicalIntervalEnd, ctx.interval.end))
  } else {
    conds.push(gte(workflowRuns.createdAt, new Date(Date.now() - check.withinMinutes * 60_000).toISOString()))
  }

  const [row] = await db
    .select({ id: workflowRuns.id, status: workflowRuns.status, finishedAt: workflowRuns.finishedAt })
    .from(workflowRuns)
    .where(and(...conds))
    .orderBy(desc(workflowRuns.createdAt))
    .limit(1)

  if (!row) return { ready: false, detail: 'no matching upstream run yet' }
  const terminal = ['success', 'error', 'skipped', 'canceled'].includes(row.status)
  const ready = check.status === 'success' ? row.status === 'success' : terminal
  return {
    ready,
    detail: `upstream run ${row.id.slice(0, 8)} is ${row.status}`,
    value: ready ? { runId: row.id, status: row.status, finishedAt: row.finishedAt } : undefined,
  }
}

export function describeCheck(check: SensorCheck): string {
  switch (check.type) {
    case 'http':
      return `${check.method} ${check.url}`
    case 'query':
      return `${check.query.kind} query returning ≥ ${check.minRows} row${check.minRows === 1 ? '' : 's'}`
    case 'dataset':
      return check.uri
    case 'workflow':
      return `workflow ${check.workflowId.slice(0, 8)} (${check.match === 'interval' ? 'same interval' : `last ${check.withinMinutes}m`})`
  }
}
