import { AppError } from '../../lib/errors.js'
import { guardedFetch } from '../../lib/ssrf.js'
import type { Config, Secrets } from '../data-sources/drivers.js'
import { getPool } from '../data-sources/pools.js'
import { loadSourceSecrets } from '../data-sources/service.js'
import { probeFields, readJsonPath } from './probe.js'
import { parseExposition, parseInstantQuery } from './prometheus.js'
import { evaluateExposition, needsCounterState, parseExpositionExpr, type CounterSnapshot } from './exposition-expr.js'
import { createRedis } from '../../redis.js'
import {
  normalizeMapping,
  normalizeTelemetryMapping,
  SCRAPE_SECRET_KEYS,
  type MetricAgg,
  type MetricDef,
  type MetricKey,
  type ScrapeAuth,
  type ScrapeConfig,
} from './schemas.js'
import { runModelScrape } from './model-driver.js'
import { loadEsSource, loadScrapeSecrets } from './service.js'
import { runTelemetryScrape } from './telemetry-driver.js'

/** normalized point written to the `ibrahim-metrics` datastream (§11.1) */
export interface MetricPoint {
  metric: MetricKey
  value: number
  labels: Record<string, string>
}

/** Context every driver gets — the service row identity, not the whole row, so
 * drivers stay testable without a DB round-trip. */
export interface ScrapeContext {
  workspaceId: string
  /** empty for a connection test of a service that does not exist yet */
  serviceId: string
  /** auth material typed into the form and not vaulted yet (connection test only);
   * wins over the vault, so editing a password can be tested before it is saved */
  secrets?: Record<string, string>
}

const SCRAPE_TIMEOUT_MS = 10_000

/**
 * Resolve the outbound auth header from the vaulted material (§22.1). Secrets
 * live under (`monitored_service`, serviceId) — the config jsonb only records
 * which scheme is in use.
 */
export async function authHeaders(ctx: ScrapeContext, auth: ScrapeAuth | undefined): Promise<Record<string, string>> {
  if (!auth || auth.type === 'none') return {}
  const secrets = { ...(ctx.serviceId ? await loadScrapeSecrets(ctx.serviceId) : {}), ...ctx.secrets }

  if (auth.type === 'bearer') {
    const token = secrets[SCRAPE_SECRET_KEYS.token]
    if (!token) throw new Error('bearer auth configured but no token is stored')
    return { authorization: `Bearer ${token}` }
  }
  const password = secrets[SCRAPE_SECRET_KEYS.password]
  if (!password) throw new Error('basic auth configured but no password is stored')
  return { authorization: `Basic ${Buffer.from(`${auth.username}:${password}`).toString('base64')}` }
}

// ---- counter state for the direct scrape --------------------------------------------------

/** `rate()`/`mean()` compare against the previous scrape. Kept in Redis rather than
 * in the worker, because consecutive ticks of one service need not land on the same
 * process. Outlives a few missed ticks, then lapses — a stale baseline would turn
 * an hour of traffic into one tick's rate. */
const COUNTER_STATE_TTL_SECONDS = 2 * 60 * 60
let counterRedis: ReturnType<typeof createRedis> | null = null
const counterKey = (serviceId: string) => `observe:counters:${serviceId}`

function redisForCounters() {
  if (!counterRedis) counterRedis = createRedis('observe-counters')
  return counterRedis
}

export function closeObserveCounterState(): void {
  counterRedis?.disconnect()
  counterRedis = null
}

/** Counter baselines under an arbitrary Redis key — the scheduled scrape keys by
 * service id, the metric browser's "evaluate" by target, so the hash key is the
 * caller's to choose. */
export async function readCounterSnapshots(key: string, metrics: string[]): Promise<Record<string, CounterSnapshot>> {
  if (metrics.length === 0) return {}
  try {
    const raw = await redisForCounters().hmget(key, ...metrics)
    const out: Record<string, CounterSnapshot> = {}
    metrics.forEach((m, i) => {
      const v = raw[i]
      if (!v) return
      try {
        out[m] = JSON.parse(v) as CounterSnapshot
      } catch {
        // an unreadable baseline is the same as none: this tick emits no rate
      }
    })
    return out
  } catch {
    // Redis down: rates skip a tick rather than failing the whole scrape
    return {}
  }
}

export async function writeCounterSnapshots(
  key: string,
  next: Record<string, CounterSnapshot>,
  ttlSeconds = COUNTER_STATE_TTL_SECONDS,
): Promise<void> {
  const entries = Object.entries(next)
  if (entries.length === 0) return
  try {
    await redisForCounters()
      .multi()
      .hset(key, Object.fromEntries(entries.map(([m, s]) => [m, JSON.stringify(s)])))
      .expire(key, ttlSeconds)
      .exec()
  } catch {
    // best-effort, as above
  }
}

const readCounterState = (serviceId: string, metrics: MetricKey[]) =>
  readCounterSnapshots(counterKey(serviceId), metrics)

const writeCounterState = (serviceId: string, next: Record<string, CounterSnapshot>) =>
  writeCounterSnapshots(counterKey(serviceId), next)

/** Stored mapping → `[key, def]` pairs, normalizing the legacy bare-string shape. */
function mappedMetrics(mapping: unknown): Array<[MetricKey, MetricDef]> {
  return Object.entries(normalizeMapping(mapping))
}

/**
 * Elasticsearch scrape-time aggregation for a metric's configured collapse
 * function. `last` takes the newest document in the interval rather than a
 * statistic over it; `p95` uses a percentiles agg and reads the 95th.
 */
function esAggregation(def: MetricDef, timeField: string): Record<string, unknown> {
  const field = def.expr
  switch (def.agg) {
    case 'sum':
      return { sum: { field } }
    case 'min':
      return { min: { field } }
    case 'max':
      return { max: { field } }
    case 'p95':
      return { percentiles: { field, percents: [95] } }
    case 'last':
      return { top_hits: { size: 1, sort: [{ [timeField]: 'desc' }], _source: [field] } }
    default:
      return { avg: { field } }
  }
}

/** Read a dotted field path out of a source document — ES fields like
 * `system.cpu.pct` may come back nested or flattened depending on the mapping. */
function readPath(source: Record<string, unknown>, path: string): unknown {
  if (path in source) return source[path]
  let cur: unknown = source
  for (const part of path.split('.')) {
    if (!cur || typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur
}

/** Pull the numeric result out of whichever agg shape `esAggregation` produced. */
function readEsAggValue(raw: unknown, def: MetricDef): number | null {
  if (!raw || typeof raw !== 'object') return null
  const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

  if (def.agg === 'p95') {
    const values = (raw as { values?: Record<string, number | null> }).values
    return finite(values?.['95.0'])
  }
  if (def.agg === 'last') {
    const source = (raw as { hits?: { hits?: Array<{ _source?: Record<string, unknown> }> } }).hits?.hits?.[0]?._source
    return source ? finite(readPath(source, def.expr)) : null
  }
  return finite((raw as { value?: number | null }).value)
}

/**
 * Driver registry (plan 15 task 2). Each driver returns normalized points for
 * one scrape tick; the scraper stamps `@timestamp`/serviceId and bulk-writes
 * them. Mutable so tests can swap a driver against a fixture if needed —
 * mirrors the deployment driver registry.
 */
export const observeDrivers = {
  /**
   * Probe a plain HTTP endpoint. This is the driver for something that exposes
   * no metrics at all — a marketing site, a frontend, a health check — and for
   * JSON APIs whose own response carries the numbers worth charting.
   *
   * A failed or unreachable target is recorded (`probe.up = 0`), not thrown:
   * "the site is down" is the measurement, not a broken scrape. Only a config
   * fault (blocked target, unusable URL) fails the tick.
   */
  async http(ctx: ScrapeContext, scrape: Extract<ScrapeConfig, { type: 'http' }>): Promise<MetricPoint[]> {
    const startedAt = Date.now()
    let status = 0
    let bodyText = ''
    let reachable = false

    try {
      const res = await guardedFetch(ctx.workspaceId, new URL(scrape.url), {
        method: scrape.method,
        headers: {
          accept: '*/*',
          ...(scrape.headers ?? {}),
          ...(await authHeaders(ctx, scrape.auth)),
        },
        body: scrape.method === 'POST' ? scrape.body : undefined,
        timeoutMs: scrape.timeoutMs,
      })
      status = res.status
      reachable = true
      // HEAD has no body to read; cancel so the socket is released
      if (scrape.method === 'HEAD') await res.body?.cancel()
      else bodyText = await res.text()
    } catch (err) {
      // an SSRF refusal or a bad vault state is a misconfiguration, not a down site
      if (err instanceof AppError) throw err
      if (/auth configured but no/.test((err as Error).message)) throw err
    }

    const probe = probeFields({
      reachable,
      status,
      latencyMs: Date.now() - startedAt,
      bodyText,
      contentMatch: scrape.contentMatch,
      expectStatus: scrape.expectStatus,
    })

    // body is parsed once, and only if some metric actually needs a JSON path
    let parsed: unknown
    let parsedDone = false
    const jsonBody = (): unknown => {
      if (!parsedDone) {
        parsedDone = true
        try {
          parsed = JSON.parse(bodyText)
        } catch {
          parsed = null
        }
      }
      return parsed
    }

    const points: MetricPoint[] = []
    for (const [metric, def] of mappedMetrics(scrape.mapping)) {
      const builtin = probe[def.expr]
      if (builtin != null) {
        points.push({ metric, value: builtin, labels: {} })
        continue
      }
      // a JSON path can only be read from a successful response
      if (!probe['probe.up']) continue
      const value = readJsonPath(jsonBody(), def.expr)
      if (value != null) points.push({ metric, value, labels: {} })
    }
    return points
  },

  /** Pull-scrape an OpenMetrics/Prometheus text exposition endpoint. Works for
   * anything speaking that format: app `/metrics`, node/cAdvisor/blackbox
   * exporters, kube-state-metrics, an OTel collector's prometheus exporter. */
  async prometheus(ctx: ScrapeContext, scrape: Extract<ScrapeConfig, { type: 'prometheus' }>): Promise<MetricPoint[]> {
    const res = await guardedFetch(ctx.workspaceId, new URL(scrape.url), {
      method: 'GET',
      headers: { accept: 'text/plain', ...(await authHeaders(ctx, scrape.auth)) },
      timeoutMs: SCRAPE_TIMEOUT_MS,
    })
    if (!res.ok) throw new Error(`prometheus scrape ${res.status}`)
    const samples = parseExposition(await res.text())
    const now = Date.now()

    const parsed: Array<[MetricKey, ReturnType<typeof parseExpositionExpr>]> = []
    for (const [metric, def] of mappedMetrics(scrape.mapping)) {
      try {
        parsed.push([metric, parseExpositionExpr(def.expr)])
      } catch {
        // validated at write time; a row stored before the grammar matched nothing then too
      }
    }

    const stateful = parsed.filter(([, p]) => needsCounterState(p)).map(([metric]) => metric)
    const prev = await readCounterState(ctx.serviceId, stateful)
    const next: Record<string, CounterSnapshot> = {}

    const points: MetricPoint[] = []
    for (const [metric, p] of parsed) {
      const { values, state } = evaluateExposition(p, samples, now, prev[metric] ?? null)
      if (state) next[metric] = state
      for (const v of values) points.push({ metric, value: v.value, labels: v.labels })
    }
    await writeCounterState(ctx.serviceId, next)
    return points
  },

  /**
   * Evaluate one PromQL expression per mapped metric against a Prometheus-compatible
   * query API. Unlike the raw exposition scrape this gets the server's own
   * evaluation — `rate()`, `histogram_quantile()`, aggregations — so latency and
   * error-rate arrive already computed instead of as raw counters. Queries run
   * concurrently so a full tick costs one round-trip, not one per metric.
   */
  async promql(ctx: ScrapeContext, scrape: Extract<ScrapeConfig, { type: 'promql' }>): Promise<MetricPoint[]> {
    const headers = { accept: 'application/json', ...(await authHeaders(ctx, scrape.auth)) }
    const base = scrape.url.replace(/\/+$/, '')
    const entries = mappedMetrics(scrape.mapping)

    const perMetric = await Promise.all(
      entries.map(async ([metric, def]) => {
        const url = new URL(`${base}/api/v1/query`)
        url.searchParams.set('query', def.expr)
        const res = await guardedFetch(ctx.workspaceId, url, { method: 'GET', headers, timeoutMs: SCRAPE_TIMEOUT_MS })
        // the API returns its failure detail as JSON on 4xx — parse it into the error
        const body = await res.json().catch(() => null)
        if (!res.ok) {
          const detail = (body as { error?: string } | null)?.error
          throw new Error(`promql query ${res.status} for "${metric}"${detail ? `: ${detail}` : ''}`)
        }
        return parseInstantQuery(body).map((s): MetricPoint => ({ metric, value: s.value, labels: s.labels }))
      }),
    )
    return perMetric.flat()
  },

  /**
   * PLAN_7 T4 — read OUR OWN telemetry (`ibrahim-logs` / `ibrahim-traces` /
   * `ibrahim-metrics`) for a service discovered from the signals it emits, instead
   * of reaching out to something the customer runs. Returns the same `MetricPoint[]`
   * as every other driver, which is why nothing downstream needed a change.
   */
  async telemetry(ctx: ScrapeContext, scrape: Extract<ScrapeConfig, { type: 'telemetry' }>): Promise<MetricPoint[]> {
    return runTelemetryScrape(
      ctx,
      {
        service: scrape.service,
        environment: scrape.environment,
        // the window is the interval: consecutive ticks then tile the timeline
        // without double-counting a document into two adjacent points
        windowSeconds: scrape.intervalSeconds,
      },
      Object.entries(normalizeTelemetryMapping(scrape.mapping)),
    )
  },

  /**
   * A registered model's own call traffic. Same shape as every other driver, but
   * the "target" is our own `ibrahim-metrics` datastream and the subject is a model
   * id — the predict route and the assistant already write a document per call, so
   * this reads what exists rather than collecting anything new.
   */
  async model(ctx: ScrapeContext, scrape: Extract<ScrapeConfig, { type: 'model' }>): Promise<MetricPoint[]> {
    return runModelScrape(
      ctx,
      { modelId: scrape.modelId, windowSeconds: scrape.intervalSeconds },
      mappedMetrics(scrape.mapping),
    )
  },

  /** Aggregate a numeric field on an existing elasticsearch data source over the
   * interval — for services that already ship metrics into ES rather than exposing them. */
  async elasticsearch(
    _ctx: ScrapeContext,
    scrape: Extract<ScrapeConfig, { type: 'elasticsearch' }>,
  ): Promise<MetricPoint[]> {
    const secrets = await loadSourceSecrets(scrape.sourceId)
    const source = await loadEsSource(scrape.sourceId)
    const pool = getPool(scrape.sourceId, 'elasticsearch', source.config as Config, secrets as Secrets)
    if (pool.kind !== 'elasticsearch') throw new Error('scrape source is not elasticsearch')

    const entries = mappedMetrics(scrape.mapping)
    const aggregations = Object.fromEntries(
      entries.map(([metric, def]) => [metric, esAggregation(def, scrape.timeField)]),
    )
    const res = await pool.client.search({
      index: scrape.index,
      size: 0,
      query: { range: { [scrape.timeField]: { gte: `now-${scrape.intervalSeconds}s`, lte: 'now' } } },
      aggregations,
    })

    const points: MetricPoint[] = []
    for (const [metric, def] of entries) {
      const value = readEsAggValue(res.aggregations?.[metric], def)
      if (value != null) points.push({ metric, value, labels: {} })
    }
    return points
  },
}

export async function runScrape(ctx: ScrapeContext, scrape: ScrapeConfig): Promise<MetricPoint[]> {
  switch (scrape.type) {
    case 'http':
      return observeDrivers.http(ctx, scrape)
    case 'prometheus':
      return observeDrivers.prometheus(ctx, scrape)
    case 'promql':
      return observeDrivers.promql(ctx, scrape)
    case 'elasticsearch':
      return observeDrivers.elasticsearch(ctx, scrape)
    case 'telemetry':
      return observeDrivers.telemetry(ctx, scrape)
    case 'model':
      return observeDrivers.model(ctx, scrape)
  }
}
