import type { estypes } from '@elastic/elasticsearch'
import { SEVERITIES } from '../telemetry/schemas.js'

/**
 * PLAN_7 T4 — the tiny expression language the `telemetry` scrape driver reads.
 *
 * Kept in its own file, free of any schema import, so `schemas.ts` can validate an
 * expression at write time without importing the Elasticsearch-facing driver (and
 * without the import cycle that would create).
 *
 * It is deliberately tiny — `fn(arg)` where `arg` is a metric name, a numeric field,
 * or a predicate — and must never grow into a query language: anything richer belongs
 * on `/logs` or `/traces`, where a person can see what they are asking for.
 */

/** Which of our datastreams a mapped metric reads. */
export const TELEMETRY_SOURCES = ['logs', 'traces', 'metrics'] as const
export type TelemetrySource = (typeof TELEMETRY_SOURCES)[number]

// ---- expression language ---------------------------------------------------------------

export const EXPR_FUNCTIONS = ['count', 'rate', 'avg', 'sum', 'min', 'max', 'last', 'p50', 'p95', 'p99'] as const
export type ExprFunction = (typeof EXPR_FUNCTIONS)[number]

/** Statistical functions need a numeric field (or, on `metrics`, a metric name). */
const NUMERIC_FUNCTIONS = new Set<ExprFunction>(['avg', 'sum', 'min', 'max', 'last', 'p50', 'p95', 'p99'])

export const PREDICATE_OPS = ['>=', '<=', '!=', '==', '>', '<', '='] as const
export type PredicateOp = (typeof PREDICATE_OPS)[number]

export interface ExprPredicate {
  field: string
  op: PredicateOp
  value: string
}

export interface ParsedExpr {
  fn: ExprFunction
  /** `avg(system.cpu.utilization)` → the metric name or numeric field */
  field?: string
  /** `rate(severity>=ERROR)` → the matching condition */
  predicate?: ExprPredicate
}

const EXPR_RE = /^([a-z0-9_]+)\s*\(\s*(.*?)\s*\)$/i
const PREDICATE_RE = new RegExp(`^(.+?)\\s*(${PREDICATE_OPS.map((o) => o.replace(/[><=!]/g, '\\$&')).join('|')})\\s*(.+)$`)

/**
 * Parse one mapping expression. Throws with the offending text, because this runs at
 * write time (schema validation) as well as scrape time — an operator typing
 * `p95(duraiton)` should be told at the form, not by an empty chart an hour later.
 */
export function parseTelemetryExpr(raw: string): ParsedExpr {
  const match = EXPR_RE.exec(raw.trim())
  if (!match) throw new Error(`expression must look like fn(...), got "${raw}"`)
  const fn = match[1]!.toLowerCase() as ExprFunction
  if (!EXPR_FUNCTIONS.includes(fn)) {
    throw new Error(`unknown function "${fn}" — expected one of ${EXPR_FUNCTIONS.join(', ')}`)
  }
  const arg = match[2]!
  if (!arg) {
    if (NUMERIC_FUNCTIONS.has(fn)) throw new Error(`${fn}() needs a field, e.g. ${fn}(durationMs)`)
    if (fn === 'rate') throw new Error('rate() needs a condition, e.g. rate(severity>=ERROR)')
    return { fn }
  }
  const predicate = parsePredicate(arg)
  if (predicate) return { fn, predicate }
  if (fn === 'rate') throw new Error(`rate(${arg}) is not a condition — write rate(status==error)`)
  return { fn, field: arg }
}

function parsePredicate(arg: string): ExprPredicate | null {
  const match = PREDICATE_RE.exec(arg)
  if (!match) return null
  const [, field, op, value] = match
  return { field: field!.trim(), op: op as PredicateOp, value: value!.trim().replace(/^["']|["']$/g, '') }
}

/**
 * Validate one mapped metric for the source it reads from. Called by the scrape
 * schema, so a bad mapping is a 400 on the service, not a failing scrape.
 */
export function assertTelemetryExpr(def: { from: TelemetrySource; expr: string }): void {
  const parsed = parseTelemetryExpr(def.expr)
  if (def.from === 'metrics') {
    if (parsed.fn === 'rate') throw new Error('rate() reads logs or traces, not metrics')
    if (!parsed.field) throw new Error('metric expressions name a metric, e.g. avg(system.cpu.utilization)')
  }
}
