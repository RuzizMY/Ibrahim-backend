/** Prometheus text exposition parser (§11.1) — enough of the format to pull
 * configured gauge/counter series. Histogram/summary quantile suffixes are
 * treated as ordinary named series (mapping selects them by `__name__`). */

export interface PromSample {
  name: string
  labels: Record<string, string>
  value: number
}

const LINE_RE = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{(.*)\})?\s+(.+?)(\s+-?\d+)?$/

function parseLabels(raw: string | undefined): Record<string, string> {
  const labels: Record<string, string> = {}
  if (!raw) return labels
  // key="value" pairs; values may contain escaped quotes/backslashes/newlines
  const re = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:\\.|[^"\\])*)"/g
  let m: RegExpExecArray | null
  while ((m = re.exec(raw))) {
    labels[m[1]!] = m[2]!.replace(/\\(["\\n])/g, (_s, c) => (c === 'n' ? '\n' : c))
  }
  return labels
}

const parseValue = (raw: string): number => {
  const v = raw.trim()
  if (v === 'NaN') return NaN
  if (v === '+Inf') return Infinity
  if (v === '-Inf') return -Infinity
  return Number(v)
}

export function parseExposition(text: string): PromSample[] {
  const out: PromSample[] = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const m = LINE_RE.exec(trimmed)
    if (!m) continue
    const value = parseValue(m[4]!)
    if (!Number.isFinite(value)) continue
    out.push({ name: m[1]!, labels: parseLabels(m[3]), value })
  }
  return out
}

// ---- HTTP query API (`/api/v1/query`) ------------------------------------------------

/** Shape of a Prometheus-compatible instant-query response (also Thanos, Mimir,
 * VictoriaMetrics, Cortex — they all speak this API). */
interface InstantQueryBody {
  status?: string
  error?: string
  errorType?: string
  data?: {
    resultType?: string
    result?: unknown
  }
}

type PromValueTuple = [number, string]

const isValueTuple = (v: unknown): v is PromValueTuple =>
  Array.isArray(v) && v.length >= 2 && typeof v[1] === 'string'

/** `__name__` is the series name; the remaining labels ride along on the point. */
function splitMetricLabels(raw: unknown): { name: string; labels: Record<string, string> } {
  const labels: Record<string, string> = {}
  let name = ''
  if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v !== 'string') continue
      if (k === '__name__') name = v
      else labels[k] = v
    }
  }
  return { name, labels }
}

/**
 * Parse an instant-query response into samples (plan: promql driver). Handles
 * every result type the API can return: `vector` (one sample per series),
 * `matrix` (range query — the newest point of each series is taken), and
 * `scalar`. `string` results carry no number and are dropped, as are NaN/Inf.
 * Throws on an API-level error so the scraper marks the service failing.
 */
export function parseInstantQuery(body: unknown): PromSample[] {
  const parsed = (body ?? {}) as InstantQueryBody
  if (parsed.status && parsed.status !== 'success') {
    throw new Error(`promql query ${parsed.errorType ?? 'error'}: ${parsed.error ?? 'unknown'}`)
  }

  const resultType = parsed.data?.resultType
  const result = parsed.data?.result
  const out: PromSample[] = []

  const push = (name: string, labels: Record<string, string>, raw: string): void => {
    const value = parseValue(raw)
    if (Number.isFinite(value)) out.push({ name, labels, value })
  }

  if (resultType === 'scalar') {
    if (isValueTuple(result)) push('', {}, result[1])
    return out
  }

  if (!Array.isArray(result)) return out

  for (const entry of result) {
    if (!entry || typeof entry !== 'object') continue
    const series = entry as { metric?: unknown; value?: unknown; values?: unknown }
    const { name, labels } = splitMetricLabels(series.metric)
    if (isValueTuple(series.value)) {
      push(name, labels, series.value[1])
    } else if (Array.isArray(series.values) && series.values.length > 0) {
      // matrix: newest point wins — one scrape tick stores one value per series
      const last = series.values[series.values.length - 1]
      if (isValueTuple(last)) push(name, labels, last[1])
    }
  }
  return out
}

// ---- metadata (`# HELP` / `# TYPE`) --------------------------------------------------

export type PromMetricType = 'counter' | 'gauge' | 'histogram' | 'summary' | 'untyped'

export interface PromMeta {
  help: string | null
  type: PromMetricType
}

const META_RE = /^#\s+(HELP|TYPE)\s+([a-zA-Z_:][a-zA-Z0-9_:]*)\s*(.*)$/
const PROM_TYPES: readonly string[] = ['counter', 'gauge', 'histogram', 'summary', 'untyped']

/**
 * The `# HELP` / `# TYPE` lines `parseExposition` skips. Kept as a SECOND pass over
 * the same text rather than folded into the parser, because the scheduled scrape runs
 * this text every interval and needs none of it — only the metric browser does.
 *
 * A histogram and a summary declare their type once, on the BASE name, while the
 * series on the page are `<base>_bucket` / `_sum` / `_count`; `metaFor` resolves that
 * rather than reporting every one of them as untyped.
 */
export function parseExpositionMeta(text: string): Map<string, PromMeta> {
  const out = new Map<string, PromMeta>()
  const entry = (name: string): PromMeta => {
    const existing = out.get(name)
    if (existing) return existing
    const fresh: PromMeta = { help: null, type: 'untyped' }
    out.set(name, fresh)
    return fresh
  }
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('#')) continue
    const m = META_RE.exec(trimmed)
    if (!m) continue
    const [, kind, name, rest] = m
    if (kind === 'HELP') {
      // an exporter may emit `# HELP name` with nothing after it (Keycloak does)
      const help = rest!.trim()
      entry(name!).help = help.length ? help.replace(/\\(["\\n])/g, (_s, c) => (c === 'n' ? '\n' : c)) : null
    } else {
      const type = rest!.trim().toLowerCase()
      entry(name!).type = (PROM_TYPES.includes(type) ? type : 'untyped') as PromMetricType
    }
  }
  return out
}

/** Metadata for a series name, falling back to the base name of a histogram/summary part. */
export function metaFor(meta: Map<string, PromMeta>, name: string): PromMeta | null {
  const direct = meta.get(name)
  if (direct) return direct
  for (const suffix of ['_bucket', '_sum', '_count', '_total']) {
    if (!name.endsWith(suffix)) continue
    const base = meta.get(name.slice(0, -suffix.length))
    if (base) return base
  }
  return null
}
