import type { TelemetryFilter } from '../modules/telemetry/schemas.js'

/**
 * docs/CLICKHOUSE.md §2.1 — the one interface every reader and writer of the platform's own
 * telemetry goes through. Nothing here names a physical store: a `Field` is the LOGICAL name the
 * API already speaks (`@timestamp`, `service.name`, `attributes.http.status_code`,
 * `labels.route`), and each backend maps it. That is what lets C4 put ClickHouse behind the same
 * calls without a caller — or the frontend — noticing.
 */

export type Signal = 'logs' | 'traces' | 'metrics' | 'events'

/** A logical field name. */
export type Field = string

export type { TelemetryFilter }

/**
 * What is being read. `workspaceId` is required and the store writes it as the first predicate
 * itself — it is never something a caller's filter list could widen.
 */
export interface Scope {
  signal: Signal
  workspaceId: string
  /** the query bar (Lucene today, IQL from C2) */
  q?: string
  /** ANDed */
  filters?: TelemetryFilter[]
  /**
   * At least one group must match; each group is ANDed. The way "events written about this row,
   * OR events whose payload names it" is said without a raw query body.
   */
  anyOf?: TelemetryFilter[][]
  /** ISO instant or `now-15m` date math (resolved in Node, see `time.ts`); inclusive both ends */
  from?: string
  to?: string
  /**
   * Match identity fields as `field` OR `field.keyword` — for a store holding an index created by
   * dynamic mapping before its template existed. Defaults per signal (events: on).
   */
  tolerant?: boolean
}

export interface Sort {
  field: Field
  direction: 'asc' | 'desc'
}

export interface Hit {
  id: string
  source: Record<string, unknown>
}

export interface SearchPage {
  /** empty = newest first */
  sorts?: Sort[]
  limit: number
  offset?: number
  /** fields to return; absent = the whole document */
  fields?: Field[]
  /** count exactly up to this many matches (default 10 000); `true` = count everything */
  countLimit?: number | true
  /** apply the query-guard timeouts (the explorers do; internal reads historically did not) */
  guarded?: boolean
}

export interface SearchResult {
  items: Hit[]
  total: number
  took: number
  timedOut: boolean
  /** some part of the store could not answer; what came back is still returned */
  partial: boolean
  /** §5.4 notes about the query (`contains_unindexed:*`, `iql_fallback:*`); absent when none */
  warnings?: string[]
}

export interface Bucket {
  key: number
  key_as_string?: string
  doc_count: number
}

export interface HistogramOptions {
  /** fixed interval: `30s`, `5m`, `1h` */
  interval: string
}

export interface ValueCount {
  value: string
  count: number
}

/** One measure computed per output row. */
export type Measure =
  | { fn: 'count'; where?: TelemetryFilter[] }
  | { fn: 'sum' | 'avg' | 'min' | 'max' | 'uniq' | 'valueCount'; field: Field; where?: TelemetryFilter[] }
  /** percentile p (0–100) of a numeric field */
  | { fn: 'percentile'; field: Field; p: number; where?: TelemetryFilter[] }
  /** count(where) / count(row), null over an empty row */
  | { fn: 'ratio'; where: TelemetryFilter[] }
  /** the top `size` distinct values of a field within the row, most frequent first */
  | { fn: 'values'; field: Field; size: number; where?: TelemetryFilter[] }
  /**
   * The newest (or, with `sort`, first-by-sort) document in the row, projected to `fields`.
   * `size` > 1 returns that many. The answer is `Record<string, unknown>[]`.
   */
  | { fn: 'docs'; fields: Field[]; size?: number; sort?: Sort[]; where?: TelemetryFilter[] }

/** One grouping level. Levels nest in array order: the first is outermost. */
export type Dimension =
  | {
      kind: 'terms'
      field: Field
      size: number
      /** the bucket a document without the field lands in; absent = such documents are dropped */
      missing?: string
      /** default: by count, descending */
      order?: { by: 'count' | 'key' | string; direction: 'asc' | 'desc' }
      minCount?: number
    }
  | {
      kind: 'time'
      /** fixed interval: `30s`, `5m`, `1h` */
      every: string
      /** shift bucket boundaries (`1234ms`) */
      offset?: string
      /** emit empty buckets across this range (epoch ms or ISO) */
      bounds?: { min: number | string; max: number | string }
      /** default 0 when `bounds` is set, else 1 */
      minCount?: number
    }

export interface AggregateQuery {
  by?: Dimension[]
  measures: Record<string, Measure>
  /** with no `by`: how far `count` is counted exactly (default: exactly) */
  countLimit?: number
  guarded?: boolean
}

export type MeasureValue = number | null | string[] | Array<Record<string, unknown>>

export interface Row {
  /** terms dimension values, keyed by field */
  key: Record<Field, string>
  /** the time dimension's bucket start, epoch ms */
  bucket?: number
  bucketAsString?: string
  /** documents in the row */
  count: number
  values: Record<string, MeasureValue>
}

export interface AggregateResult {
  rows: Row[]
  timedOut: boolean
  partial: boolean
  warnings?: string[]
}

export interface FieldDef {
  name: string
  type: string
  sampled?: boolean
}

/** One trace in the trace list, measured over its spans. */
export interface TraceGroup {
  traceId: string
  spanCount: number
  start?: string
  end?: string
  errorCount: number
  services: string[]
  root: Record<string, unknown> | null
}

export interface TelemetryReader {
  search(s: Scope, page: SearchPage): Promise<SearchResult>
  histogram(s: Scope, opts: HistogramOptions): Promise<{ items: Bucket[]; timedOut: boolean; partial: boolean; warnings?: string[] }>
  /** facets: top values per field, one round trip */
  topValues(
    s: Scope,
    fields: readonly Field[],
    /** one size for every field, or per field */
    size: number | Record<Field, number>,
    opts?: { missing?: string; guarded?: boolean },
  ): Promise<{ items: Record<Field, ValueCount[]>; timedOut: boolean; partial: boolean; warnings?: string[] }>
  aggregate(s: Scope, q: AggregateQuery): Promise<AggregateResult>
  /** keys seen under a map field (`attributes`, `labels`, `payload`) in recent documents, as `<field>.<key>` */
  sampledKeys(s: Scope, field: Field): Promise<string[]>
  /** one document by its id, tenant-checked: another workspace's id is the same `null` as an unknown one */
  byId(signal: Signal, workspaceId: string, id: string): Promise<Hit | null>
  /** the spans of one trace, oldest first */
  trace(workspaceId: string, traceId: string, limit: number): Promise<{ spans: Array<Record<string, unknown>>; total: number }>
  /** traces matching a span scope, newest first */
  traceGroups(
    s: Scope,
    limit: number,
  ): Promise<{ items: TraceGroup[]; distinct: number; timedOut: boolean; partial: boolean; warnings?: string[] }>
  /** "has anything matching arrived?" — stops at the first match */
  arrival(s: Scope): Promise<boolean>
}

export interface WriteOptions {
  /** O3b: a log retention-tier stream chosen at accept time */
  stream?: string
  /** make the write visible to the next read (the scraper's status agg right after a scrape) */
  visible?: boolean
}

export interface BulkResult {
  indexed: number
  failed: number
  firstError?: string
  /** the documents the store refused one by one, with why — for the DLQ, not to retry here */
  rejected?: Array<{ doc: Record<string, unknown>; error: string }>
}

export interface TelemetryWriter {
  /** batch write; throws when the whole call fails so a queue retries the job */
  write(signal: Signal, docs: Array<Record<string, unknown>>, opts?: WriteOptions): Promise<BulkResult>
  /** fire-and-forget: a failure is logged and dropped, never surfaced to the caller */
  emit(signal: 'metrics' | 'events', doc: Record<string, unknown>): void
  /** remove documents older than `before` that match the scope's filters (a per-service retention sweep) */
  purge(s: Omit<Scope, 'from' | 'to' | 'q'>, before: string): Promise<void>
}

export type RunArchiveKind = 'workflow' | 'pipeline' | 'deployment'

export interface RunArchive {
  /** returns the ref stored on the Postgres row, or null when the archive could not be written */
  put(kind: RunArchiveKind, doc: Record<string, unknown>): Promise<string | null>
  /** reads any ref `put` ever returned, old (`<index>/<id>`) or new (`s3:<key>`) */
  get(ref: string): Promise<Record<string, unknown> | null>
}
