import { AppError } from '../../lib/errors.js'
import { guardedFetch } from '../../lib/ssrf.js'
import { authHeaders, runScrape, type ScrapeContext } from './drivers.js'
import { evaluateExposition, expositionSeriesPresent, needsCounterState, parseExpositionExpr } from './exposition-expr.js'
import { parseExposition, type PromSample } from './prometheus.js'
import { normalizeMapping, type MetricKey, type ScrapeConfig } from './schemas.js'

/**
 * "Test connection" for the service form: one scrape of the configured target,
 * through the same SSRF guard, auth and parsers the scheduled scrape uses, with
 * nothing stored — no metric point, no counter baseline, no service row.
 *
 * It answers two questions separately, because they fail for different reasons
 * and are fixed in different places: can the platform REACH the target (egress
 * allow-list, firewall, port, credentials), and does what comes back carry the
 * series the mapping names (wrong template, wrong version, a feature switched off).
 */

const TEST_TIMEOUT_MS = 10_000

/** Drivers whose target is typed into the form. Telemetry and model services are
 * created by promotion from our own store and have nothing to reach. */
export const TESTABLE_DRIVERS = ['http', 'prometheus', 'promql', 'elasticsearch'] as const

export type MetricVerdict =
  /** evaluated to a value on this scrape */
  | 'ok'
  /** the series is on the page, but a rate/mean needs a second scrape to compare against */
  | 'pending'
  /** nothing on the target matches — a wrong expression, or an event that has not happened yet */
  | 'missing'

export interface ScrapeTestResult {
  ok: boolean
  /** how far the test got: `reach` failed before anything came back */
  stage: 'reach' | 'metrics'
  target: { status: number; latencyMs: number; bytes?: number; contentType?: string | null } | null
  error: { code: string; message: string } | null
  /** series on an exposition page — a scrape of the wrong URL tends to read 0 */
  seriesOnPage?: number
  metrics: Array<{ key: MetricKey; label?: string; status: MetricVerdict; value?: number; points?: number }>
}

function describeError(err: unknown): { code: string; message: string } {
  if (err instanceof AppError) return { code: err.code, message: err.message }
  const e = err as Error & { cause?: { code?: string; message?: string } }
  if (e.name === 'TimeoutError' || e.name === 'AbortError') {
    return { code: 'timeout', message: `No response within ${TEST_TIMEOUT_MS / 1000}s — a firewall dropping the packets reads like this` }
  }
  // undici hides the socket error in `cause`: ECONNREFUSED, ENOTFOUND, a TLS failure
  const cause = e.cause?.code ? `${e.cause.code}${e.cause.message ? ` — ${e.cause.message}` : ''}` : null
  return { code: e.cause?.code?.toLowerCase() ?? 'unreachable', message: cause ?? e.message }
}

function reachUrl(scrape: ScrapeConfig): URL | null {
  if (scrape.type === 'http' || scrape.type === 'prometheus') return new URL(scrape.url)
  // a query every Prometheus-compatible API answers, whatever it stores
  if (scrape.type === 'promql') return new URL(`${scrape.url.replace(/\/+$/, '')}/api/v1/query?query=vector(1)`)
  return null
}

/** Verdicts for an exposition page from ONE scrape: rates and means cannot have a value yet. */
export function verdictsForExposition(
  mapping: Record<string, { expr: string; label?: string }>,
  samples: PromSample[],
): ScrapeTestResult['metrics'] {
  return Object.entries(mapping).map(([key, def]) => {
    const parsed = parseExpositionExpr(def.expr)
    const label = def.label
    if (needsCounterState(parsed)) {
      return { key, label, status: expositionSeriesPresent(parsed, samples) ? 'pending' : 'missing' }
    }
    const { values } = evaluateExposition(parsed, samples, Date.now(), null)
    if (values.length === 0) return { key, label, status: 'missing' }
    return { key, label, status: 'ok', value: values[0]!.value, points: values.length }
  })
}

export async function testScrape(ctx: ScrapeContext, scrape: ScrapeConfig): Promise<ScrapeTestResult> {
  const mapping = normalizeMapping(scrape.mapping)
  const url = reachUrl(scrape)
  let target: ScrapeTestResult['target'] = null
  let body = ''

  if (url) {
    const startedAt = Date.now()
    try {
      const res = await guardedFetch(ctx.workspaceId, url, {
        method: scrape.type === 'http' ? scrape.method : 'GET',
        headers: {
          accept: scrape.type === 'prometheus' ? 'text/plain' : '*/*',
          ...(scrape.type === 'http' ? (scrape.headers ?? {}) : {}),
          ...(await authHeaders(ctx, 'auth' in scrape ? scrape.auth : undefined)),
        },
        body: scrape.type === 'http' && scrape.method === 'POST' ? scrape.body : undefined,
        timeoutMs: TEST_TIMEOUT_MS,
      })
      body = scrape.type === 'http' && scrape.method === 'HEAD' ? '' : await res.text()
      target = {
        status: res.status,
        latencyMs: Date.now() - startedAt,
        bytes: Buffer.byteLength(body),
        contentType: res.headers.get('content-type'),
      }
      // a probe decides for itself which statuses count as up; everything else needs a 2xx
      if (scrape.type !== 'http' && !res.ok) {
        const hint =
          res.status === 401 || res.status === 403
            ? ' — the target wants credentials (set Authentication)'
            : res.status === 404
              ? ' — nothing is served at this path'
              : ''
        return {
          ok: false,
          stage: 'reach',
          target,
          error: { code: `http_${res.status}`, message: `The target answered ${res.status}${hint}` },
          metrics: [],
        }
      }
    } catch (err) {
      return { ok: false, stage: 'reach', target, error: describeError(err), metrics: [] }
    }
  }

  // the page is already in hand: evaluate it rather than fetching it a second time
  if (scrape.type === 'prometheus') {
    const samples = parseExposition(body)
    const metrics = verdictsForExposition(mapping, samples)
    return {
      ok: samples.length > 0,
      stage: 'metrics',
      target,
      error:
        samples.length === 0
          ? { code: 'not_exposition', message: 'The target answered, but not with Prometheus metrics — check the path' }
          : null,
      seriesOnPage: samples.length,
      metrics,
    }
  }

  try {
    const points = await runScrape(ctx, scrape)
    const byKey = new Map<string, number[]>()
    for (const p of points) byKey.set(p.metric, [...(byKey.get(p.metric) ?? []), p.value])
    return {
      ok: true,
      stage: 'metrics',
      target,
      error: null,
      metrics: Object.entries(mapping).map(([key, def]) => {
        const values = byKey.get(key)
        return values?.length
          ? { key, label: def.label, status: 'ok' as const, value: values[0], points: values.length }
          : { key, label: def.label, status: 'missing' as const }
      }),
    }
  } catch (err) {
    return { ok: false, stage: 'metrics', target, error: describeError(err), metrics: [] }
  }
}
