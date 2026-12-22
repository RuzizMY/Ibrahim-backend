import { createHash } from 'node:crypto'
import { AppError } from '../../lib/errors.js'
import { guardedFetch } from '../../lib/ssrf.js'
import {
  authHeaders,
  readCounterSnapshots,
  writeCounterSnapshots,
  type ScrapeContext,
} from './drivers.js'
import {
  evaluateExposition,
  expositionSeriesPresent,
  needsCounterState,
  parseExpositionExpr,
  type CounterSnapshot,
} from './exposition-expr.js'
import { metaFor, parseExposition, parseExpositionMeta, parseInstantQuery, type PromMetricType, type PromSample } from './prometheus.js'
import type { MetricUnit, ScrapeConfig } from './schemas.js'

/**
 * The metric BROWSER: read a target's catalog so a mapping can be assembled from
 * what is actually there, instead of typed from memory.
 *
 * A Keycloak `/metrics` page is ~500 series across ~150 names, and the service form
 * shipped as blank rows plus a Test button that answered `missing` — which tells you
 * a guess was wrong and never what the right one was. Browse answers "what does this
 * target expose", `evaluateExpr` answers "what does THIS expression read right now".
 *
 * Neither stores anything: no service row, no metric point, no counter baseline that
 * outlives the form (`evaluateExpr`'s snapshot is keyed by target and expires in
 * minutes, and exists only so a second click on a `rate()` can answer with a number
 * rather than "next scrape").
 */

const BROWSE_TIMEOUT_MS = 10_000
/** Enough for a Keycloak or JVM page with room over; past it the browser is the wrong tool. */
const MAX_CATALOG_METRICS = 2000
/** Distinct values kept per label — a picker, not an inventory. `pod` has thousands. */
const MAX_LABEL_VALUES = 40
/** How long a browse/evaluate counter baseline lives. Long enough to click twice. */
const PROBE_STATE_TTL_SECONDS = 600

export const BROWSABLE_DRIVERS = ['prometheus', 'promql'] as const

export interface CatalogMetric {
  name: string
  type: PromMetricType
  help: string | null
  /** label key → the distinct values seen, capped. Empty for a promql target. */
  labels: Record<string, string[]>
  /** how many label sets carry this name on the page */
  seriesCount: number
  /** one value, so the reader sees the scale before mapping it */
  sample: number | null
  /** the expression we would write for it, ready to drop into a mapping row */
  suggested: string
  /** unit guessed from the name suffix, for the mapping row's unit select */
  unit: MetricUnit
  /** every series read the exporter's "not measured" sentinel — mapping it charts a lie */
  allSentinel?: boolean
}

export interface MetricCatalog {
  source: 'exposition' | 'promql'
  target: { status: number; latencyMs: number; bytes?: number } | null
  /** total series on the page (exposition) or metric names known (promql) */
  series: number
  /** the catalog was cut at MAX_CATALOG_METRICS */
  truncated: boolean
  /** a promql target's label values are not enumerated — one call per metric */
  labelsKnown: boolean
  metrics: CatalogMetric[]
}

// ---- unit + expression suggestion ---------------------------------------------------

/** Name suffixes carry the unit by convention, and every exporter follows it. */
function guessUnit(name: string): MetricUnit {
  if (/_bytes(_total)?$/.test(name) || /_kb$/.test(name)) return 'bytes'
  if (/_(nanos|micros|millis|ms)(_total)?$/.test(name)) return 'ms'
  if (/_seconds(_total)?$/.test(name) || /_time$/.test(name)) return 's'
  if (/_(ratio|percent|percentage)$/.test(name)) return 'percent'
  if (/_total$/.test(name)) return 'ops'
  if (/_(count|entries|size|num|connections|threads)$/.test(name)) return 'count'
  return 'none'
}

/** Names whose series add up to something meaningful — heap across pools is memory;
 * an average read time across caches is not a number anybody wants. */
const ADDITIVE_RE = /_(bytes|total|count|entries|size|num|connections|threads|kb)$/

/** Infinispan (so Keycloak), and a few JMX exporters, write -1 for "statistic off". */
const SENTINEL = -1

function escapeLabelValue(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/**
 * The expression to offer for one metric. The rules are the ones that are right
 * almost always, and the one that matters most is the last: a page where every
 * series reads the "off" sentinel gets NO suggestion, because summing -1 across
 * twelve caches renders a panel that is wrong rather than empty.
 */
export function suggestExpr(
  name: string,
  type: PromMetricType,
  samples: PromSample[],
  hasSumCount: boolean,
): { expr: string; allSentinel: boolean } {
  const values = samples.map((s) => s.value)
  const allSentinel = values.length > 0 && values.every((v) => v === SENTINEL)
  const many = samples.length > 1

  if (allSentinel) return { expr: name, allSentinel }
  // a timer exposed as `<base>_sum` + `<base>_count` is a mean, which is the only
  // reading of it that is not a running total
  if (hasSumCount) return { expr: `mean(${name})`, allSentinel }
  if (type === 'counter' || /_total$/.test(name)) return { expr: `rate(${name})`, allSentinel }
  if (!many) return { expr: name, allSentinel }
  return { expr: `${ADDITIVE_RE.test(name) ? 'sum' : 'avg'}(${name})`, allSentinel }
}

/** `name{label="value"}` for the picker's "narrow to one label value" click. */
export function selectorWithLabel(expr: string, label: string, value: string): string {
  const matcher = `${label}="${escapeLabelValue(value)}"`
  // insert into the selector's own brace list, whether or not it sits inside a function
  const brace = expr.indexOf('{')
  if (brace >= 0) {
    const close = expr.indexOf('}', brace)
    if (close > brace) {
      const inner = expr.slice(brace + 1, close).trim()
      return `${expr.slice(0, brace + 1)}${inner ? `${inner},` : ''}${matcher}${expr.slice(close)}`
    }
  }
  const nameEnd = expr.indexOf('(') >= 0 ? expr.lastIndexOf(')') : expr.length
  return `${expr.slice(0, nameEnd)}{${matcher}}${expr.slice(nameEnd)}`
}

// ---- exposition catalog -------------------------------------------------------------

export function catalogFromExposition(text: string): Omit<MetricCatalog, 'source' | 'target'> {
  const samples = parseExposition(text)
  const meta = parseExpositionMeta(text)

  const byName = new Map<string, PromSample[]>()
  for (const s of samples) {
    const list = byName.get(s.name)
    if (list) list.push(s)
    else byName.set(s.name, [s])
  }

  const names = [...byName.keys()].sort()
  const truncated = names.length > MAX_CATALOG_METRICS
  const kept = truncated ? names.slice(0, MAX_CATALOG_METRICS) : names

  const metrics: CatalogMetric[] = kept.map((name) => {
    const group = byName.get(name)!
    const info = metaFor(meta, name)
    const labels: Record<string, Set<string>> = {}
    for (const s of group) {
      for (const [k, v] of Object.entries(s.labels)) {
        const set = (labels[k] ??= new Set())
        if (set.size < MAX_LABEL_VALUES) set.add(v)
      }
    }
    // a timer only reads as a mean when BOTH halves are on the page
    const hasSumCount = byName.has(`${name}_sum`) && byName.has(`${name}_count`)
    const { expr, allSentinel } = suggestExpr(name, info?.type ?? 'untyped', group, hasSumCount)
    return {
      name,
      type: info?.type ?? 'untyped',
      help: info?.help ?? null,
      labels: Object.fromEntries(Object.entries(labels).map(([k, v]) => [k, [...v].sort()])),
      seriesCount: group.length,
      sample: group[0]?.value ?? null,
      suggested: expr,
      unit: guessUnit(name),
      ...(allSentinel ? { allSentinel: true } : {}),
    }
  })

  return { series: samples.length, truncated, labelsKnown: true, metrics }
}

// ---- promql catalog -----------------------------------------------------------------

interface PromMetadataBody {
  data?: Record<string, Array<{ type?: string; help?: string }>>
}

/**
 * A Prometheus-compatible server's own catalog: `/api/v1/metadata` for name → type +
 * help, `/api/v1/label/__name__/values` for the names it actually stores (metadata is
 * what the targets DECLARE, which drifts from what has been ingested).
 *
 * Label values are deliberately not enumerated: that is one `/api/v1/series` call per
 * metric name, and on a server with a thousand names it is a denial of service we
 * aimed at the customer. `labelsKnown: false` says so, and the reader writes the
 * matcher by hand — which on a promql target is PromQL and theirs to write anyway.
 */
function catalogFromPromMetadata(metadata: unknown, names: string[]): Omit<MetricCatalog, 'source' | 'target'> {
  const data = (metadata as PromMetadataBody | null)?.data ?? {}
  const all = names.length ? names : Object.keys(data)
  const sorted = [...new Set(all)].sort()
  const truncated = sorted.length > MAX_CATALOG_METRICS
  const kept = truncated ? sorted.slice(0, MAX_CATALOG_METRICS) : sorted

  const metrics: CatalogMetric[] = kept.map((name) => {
    const entry = data[name]?.[0]
    const declared = (entry?.type ?? '').toLowerCase()
    const type = (['counter', 'gauge', 'histogram', 'summary'].includes(declared) ? declared : 'untyped') as PromMetricType
    // PromQL evaluates on the server, so the offer is PromQL, not our exposition grammar
    const expr =
      type === 'histogram'
        ? `histogram_quantile(0.95, sum by (le) (rate(${name}_bucket[5m])))`
        : type === 'counter' || /_total$/.test(name)
          ? `sum(rate(${name}[5m]))`
          : `avg(${name})`
    return {
      name,
      type,
      help: entry?.help?.trim() || null,
      labels: {},
      seriesCount: 0,
      sample: null,
      suggested: expr,
      unit: type === 'histogram' ? 's' : guessUnit(name),
    }
  })

  return { series: sorted.length, truncated, labelsKnown: false, metrics }
}

// ---- browse -------------------------------------------------------------------------

function describeError(err: unknown): AppError {
  if (err instanceof AppError) return err
  const e = err as Error & { cause?: { code?: string; message?: string } }
  const detail = e.cause?.code ? `${e.cause.code}${e.cause.message ? ` — ${e.cause.message}` : ''}` : e.message
  return new AppError('browse_failed', `Could not read the target: ${detail}`, 502)
}

export async function browseTarget(ctx: ScrapeContext, scrape: ScrapeConfig): Promise<MetricCatalog> {
  if (scrape.type === 'prometheus') {
    const startedAt = Date.now()
    const res = await guardedFetch(ctx.workspaceId, new URL(scrape.url), {
      method: 'GET',
      headers: { accept: 'text/plain', ...(await authHeaders(ctx, scrape.auth)) },
      timeoutMs: BROWSE_TIMEOUT_MS,
    }).catch((err) => {
      throw describeError(err)
    })
    const body = await res.text()
    const target = { status: res.status, latencyMs: Date.now() - startedAt, bytes: Buffer.byteLength(body) }
    if (!res.ok) {
      throw new AppError(`http_${res.status}`, `The target answered ${res.status}`, 502)
    }
    const catalog = catalogFromExposition(body)
    if (catalog.metrics.length === 0) {
      throw new AppError('not_exposition', 'The target answered, but not with Prometheus metrics — check the path (often /metrics)', 422)
    }
    return { source: 'exposition', target, ...catalog }
  }

  if (scrape.type === 'promql') {
    const base = scrape.url.replace(/\/+$/, '')
    const headers = { accept: 'application/json', ...(await authHeaders(ctx, scrape.auth)) }
    const startedAt = Date.now()
    const get = async (path: string): Promise<unknown> => {
      const res = await guardedFetch(ctx.workspaceId, new URL(`${base}${path}`), {
        method: 'GET',
        headers,
        timeoutMs: BROWSE_TIMEOUT_MS,
      })
      if (!res.ok) throw new AppError(`http_${res.status}`, `The query API answered ${res.status} for ${path}`, 502)
      return res.json()
    }
    // metadata is optional on some Prometheus-compatible servers; names are not
    const [metadata, nameBody] = await Promise.all([
      get('/api/v1/metadata').catch(() => null),
      get('/api/v1/label/__name__/values').catch((err) => {
        throw describeError(err)
      }),
    ])
    const names = ((nameBody as { data?: unknown } | null)?.data ?? []) as string[]
    return {
      source: 'promql',
      target: { status: 200, latencyMs: Date.now() - startedAt },
      ...catalogFromPromMetadata(metadata, Array.isArray(names) ? names : []),
    }
  }

  throw new AppError('browse_unsupported', `A ${scrape.type} service has no exposition page to browse`, 400)
}

// ---- evaluate one expression ---------------------------------------------------------

export interface ExprEvaluation {
  ok: boolean
  /** `pending` = the series is there but a rate/mean needs a second reading */
  status: 'ok' | 'pending' | 'missing' | 'invalid'
  error: string | null
  /** every label set the expression returned, capped for display */
  values: Array<{ value: number; labels: Record<string, string> }>
  /** total returned before the cap */
  matched: number
}

const MAX_EVAL_VALUES = 50

/** One scratch baseline per (workspace, target), so clicking Evaluate twice on a
 * `rate()` answers with a rate rather than forever saying "next scrape". */
const probeKey = (workspaceId: string, url: string) =>
  `observe:probe:${workspaceId}:${createHash('sha256').update(url).digest('hex').slice(0, 24)}`

export async function evaluateExpr(ctx: ScrapeContext, scrape: ScrapeConfig, expr: string): Promise<ExprEvaluation> {
  if (scrape.type === 'promql') {
    const url = new URL(`${scrape.url.replace(/\/+$/, '')}/api/v1/query`)
    url.searchParams.set('query', expr)
    const res = await guardedFetch(ctx.workspaceId, url, {
      method: 'GET',
      headers: { accept: 'application/json', ...(await authHeaders(ctx, scrape.auth)) },
      timeoutMs: BROWSE_TIMEOUT_MS,
    }).catch((err) => {
      throw describeError(err)
    })
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    if (!res.ok) {
      // the server's own parse error is the most useful thing we can show
      return { ok: false, status: 'invalid', error: body?.error ?? `query ${res.status}`, values: [], matched: 0 }
    }
    let samples: PromSample[]
    try {
      samples = parseInstantQuery(body)
    } catch (err) {
      return { ok: false, status: 'invalid', error: (err as Error).message, values: [], matched: 0 }
    }
    return {
      ok: samples.length > 0,
      status: samples.length ? 'ok' : 'missing',
      error: null,
      values: samples.slice(0, MAX_EVAL_VALUES).map((s) => ({ value: s.value, labels: s.labels })),
      matched: samples.length,
    }
  }

  if (scrape.type !== 'prometheus') {
    throw new AppError('browse_unsupported', `A ${scrape.type} service has no expression to evaluate here`, 400)
  }

  let parsed
  try {
    parsed = parseExpositionExpr(expr)
  } catch (err) {
    return { ok: false, status: 'invalid', error: (err as Error).message, values: [], matched: 0 }
  }

  const res = await guardedFetch(ctx.workspaceId, new URL(scrape.url), {
    method: 'GET',
    headers: { accept: 'text/plain', ...(await authHeaders(ctx, scrape.auth)) },
    timeoutMs: BROWSE_TIMEOUT_MS,
  }).catch((err) => {
    throw describeError(err)
  })
  if (!res.ok) throw new AppError(`http_${res.status}`, `The target answered ${res.status}`, 502)
  const samples = parseExposition(await res.text())

  const key = probeKey(ctx.workspaceId, scrape.url)
  const stateful = needsCounterState(parsed)
  // the baseline is per EXPRESSION, the way the scheduled scrape keys per metric
  const field = createHash('sha256').update(expr).digest('hex').slice(0, 16)
  const prev: CounterSnapshot | null = stateful ? ((await readCounterSnapshots(key, [field]))[field] ?? null) : null

  const { values, state } = evaluateExposition(parsed, samples, Date.now(), prev)
  if (state) await writeCounterSnapshots(key, { [field]: state }, PROBE_STATE_TTL_SECONDS)

  if (values.length === 0) {
    // "the counter is there, the rate arrives on the next reading" is not "nothing
    // matched" — the page says which, so say which
    const pending = stateful && expositionSeriesPresent(parsed, samples)
    return {
      ok: false,
      status: pending ? 'pending' : 'missing',
      error: pending
        ? 'Read once — click again in a moment for the rate'
        : 'Nothing on the page matches this expression',
      values: [],
      matched: 0,
    }
  }
  return {
    ok: true,
    status: 'ok',
    error: null,
    values: values.slice(0, MAX_EVAL_VALUES),
    matched: values.length,
  }
}
