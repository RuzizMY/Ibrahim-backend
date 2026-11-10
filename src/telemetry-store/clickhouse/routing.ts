import { pino } from 'pino'
import { config } from '../../config.js'
import { breakerFor, isDependencyFailure } from '../../lib/breaker.js'
import { clickhouseConfigured } from '../../lib/clickhouse.js'
import { newId } from '../../lib/ids.js'
import type { BulkResult, Scope, Signal, TelemetryReader, TelemetryWriter } from '../types.js'
import { shadowReader, type ShadowDeps } from '../shadow.js'
import { clickhouseReader } from './reader.js'
import { replayClickHouseLag, writeLag } from './lag.js'
import { clickhouseWriter, dedupTokenFor, type ClickHouseWriteOptions } from './writer.js'
import { readModes, SIGNALS, writeModes, type ReadMode, type WriteMode } from '../modes.js'

const log = pino({ name: 'telemetry-store-routing', level: config.LOG_LEVEL })

/**
 * docs/CLICKHOUSE.md §2.2 / §6.4 — `TELEMETRY_WRITE_<SIGNAL>` decides where each signal is
 * written. The returned writer has the same shape as the one it wraps, so the queue, the DLQ
 * and every emitter keep calling `telemetryWriter` and never learn a mode exists.
 *
 *   es          today: Elasticsearch only
 *   dual        Elasticsearch first, and its failure still fails the job (it is the source of
 *               truth); then ClickHouse, whose failure is COUNTED and parked in the lag DLQ for
 *               the replay sweep, never surfaced to the job
 *   clickhouse  ClickHouse only — refused at boot unless READ is clickhouse too
 */

export { readModes, writeModes, type ReadMode, type WriteMode } from '../modes.js'
/** Signals that touch ClickHouse at all, written or read. */
export const clickhouseSignals = (modes = writeModes(), reads = readModes()): Signal[] =>
  SIGNALS.filter((s) => modes[s] !== 'es' || reads[s] !== 'es')

/**
 * Boot refusal of impossible pairs (§2.2): a reader must read a store somebody writes.
 *
 *   READ clickhouse   needs WRITE dual or clickhouse
 *   READ shadow       needs WRITE dual — it serves ES and compares ClickHouse, so both are written
 *   READ es           refuses WRITE clickhouse — ES would stop receiving what it is asked for
 *
 * Any non-`es` mode without ClickHouse configured is refused too, rather than silently degrading.
 */
export function assertWriteModes(modes = writeModes(), configured = clickhouseConfigured(), reads = readModes()): void {
  for (const s of SIGNALS) {
    const w = modes[s]
    const r = reads[s]
    const S = s.toUpperCase()
    if (r === 'clickhouse' && w === 'es') {
      throw new Error(`TELEMETRY_READ_${S}=clickhouse with TELEMETRY_WRITE_${S}=es is refused: nothing writes what it would read — use WRITE=dual first`)
    }
    if (r === 'shadow' && w !== 'dual') {
      throw new Error(`TELEMETRY_READ_${S}=shadow needs TELEMETRY_WRITE_${S}=dual: shadow compares the two stores, so both must be written`)
    }
    if (r === 'es' && w === 'clickhouse') {
      throw new Error(`TELEMETRY_WRITE_${S}=clickhouse with TELEMETRY_READ_${S}=es is refused: readers would read a store nobody writes — switch READ to clickhouse first`)
    }
  }
  const used = clickhouseSignals(modes, reads)
  if (used.length && !configured) {
    const s = used[0]!
    const which = modes[s] !== 'es' ? `TELEMETRY_WRITE_${s.toUpperCase()}=${modes[s]}` : `TELEMETRY_READ_${s.toUpperCase()}=${reads[s]}`
    throw new Error(`${which} needs ClickHouse, but CLICKHOUSE_URL is blank`)
  }
}

const withIds = (docs: Array<Record<string, unknown>>): Array<Record<string, unknown>> =>
  docs.map((d) => (typeof d.id === 'string' && d.id ? d : { ...d, id: newId() }))

type ChWriter = typeof clickhouseWriter

/**
 * A ClickHouse node that is down must not cost every dual-written job the request timeout: after
 * five consecutive failures the circuit opens and batches go straight to the lag DLQ for 15s.
 * Off under test (lib/breaker.ts), where suites fail the store on purpose.
 */
const writeBreaker = () => breakerFor('clickhouse:write', { failureThreshold: 5, cooldownMs: 15_000, isFailure: isDependencyFailure })

/**
 * The writer the store exports. `es` and `ch` are injected so the routing itself is testable
 * without either store; `modes` is read per call, so a test can flip a signal without reloading.
 */
export function routedWriter(es: TelemetryWriter, ch: ChWriter = clickhouseWriter, modes: () => Record<Signal, WriteMode> = writeModes): TelemetryWriter {
  const dualFailed = (signal: Signal, workspaceId: string, reason: 'failed' | 'rejected', count: number): void => {
    // the store's own health rides the metric path it is measuring — ES, the source of truth here
    es.emit('metrics', {
      '@timestamp': new Date().toISOString(),
      workspaceId,
      serviceId: 'telemetry-store',
      metric: 'telemetry.store.dual_write_failed',
      value: count,
      labels: { kind: 'telemetry-store', signal, reason },
    })
  }

  return {
    async write(signal, docs, opts = {}): Promise<BulkResult> {
      const mode = modes()[signal]
      if (mode === 'es') return es.write(signal, docs, opts)
      if (mode === 'clickhouse') return ch.write(signal, docs, opts)
      // the SAME ids go to both stores, so a link made during dual write resolves after cutover
      const stamped = withIds(docs)
      const result = await es.write(signal, stamped, opts)
      const dedupToken = (opts as ClickHouseWriteOptions).dedupToken ?? dedupTokenFor(signal, stamped)
      const workspaceId = String(stamped[0]?.workspaceId ?? '')
      const header = { version: 1 as const, signal, workspaceId, ...(opts.stream ? { stream: opts.stream } : {}), dedupToken }
      try {
        const res = await writeBreaker().exec(() => ch.write(signal, stamped, { stream: opts.stream, dedupToken }))
        if (res.rejected?.length) {
          dualFailed(signal, workspaceId, 'rejected', res.rejected.length)
          await writeLag(
            { ...header, kind: 'rejected', failedAt: new Date().toISOString(), error: res.firstError ?? 'rejected', count: res.rejected.length, errors: res.rejected.map((r) => r.error) },
            res.rejected.map((r) => r.doc),
          )
        }
      } catch (err) {
        const error = (err as Error).message
        log.warn({ signal, count: stamped.length, err: error }, 'dual write: ClickHouse insert failed — parked for replay')
        dualFailed(signal, workspaceId, 'failed', stamped.length)
        await writeLag({ ...header, kind: 'failed', failedAt: new Date().toISOString(), error, count: stamped.length }, stamped)
      }
      return result
    },

    emit(signal, doc): void {
      const mode = modes()[signal]
      if (mode === 'es') return es.emit(signal, doc)
      if (mode === 'clickhouse') return ch.emit(signal, doc)
      const stamped = typeof doc.id === 'string' && doc.id ? doc : { ...doc, id: newId() }
      es.emit(signal, stamped)
      ch.emit(signal, stamped)
    },

    async purge(s: Omit<Scope, 'from' | 'to' | 'q'>, before: string): Promise<void> {
      const mode = modes()[s.signal]
      if (mode === 'es') return es.purge(s, before)
      if (mode === 'clickhouse') return ch.purge(s, before)
      await es.purge(s, before)
      // best-effort on the shadow store: its TTL bounds what a missed purge leaves behind
      await ch.purge(s, before).catch((err: Error) => log.warn({ signal: s.signal, err: err.message }, 'dual write: ClickHouse purge failed'))
    },
  }
}

// ---- the lag replay sweep ------------------------------------------------------------------

let sweep: NodeJS.Timeout | null = null

/**
 * Started by the worker when any signal is dual-written. A plain interval, not a queue job:
 * it is one S3 listing per tick, idempotent (dedup tokens), and a second worker running it at
 * the same time only means one of them deletes an object the other already wrote.
 */
export function startClickHouseLagReplay(ch: ChWriter = clickhouseWriter): void {
  if (sweep || config.CLICKHOUSE_LAG_REPLAY_INTERVAL_MS === 0 || clickhouseSignals().length === 0) return
  sweep = setInterval(() => {
    replayClickHouseLag((signal, docs, opts) => ch.write(signal, docs, opts))
      .then((r) => {
        if (r.replayed || r.stopped) log.info(r, 'ClickHouse lag replay')
      })
      .catch((err: Error) => log.warn({ err: err.message }, 'ClickHouse lag replay failed'))
  }, config.CLICKHOUSE_LAG_REPLAY_INTERVAL_MS)
  sweep.unref()
}

export function stopClickHouseLagReplay(): void {
  if (sweep) clearInterval(sweep)
  sweep = null
}

// ---- reads ------------------------------------------------------------------------------------

/**
 * §2.2 — `TELEMETRY_READ_<SIGNAL>` decides where each primitive reads. Same shape as the readers
 * it wraps; `modes` is read per call, so a test can flip a signal without reloading.
 */
export function routedReader(
  es: TelemetryReader,
  ch: TelemetryReader = clickhouseReader,
  modes: () => Record<Signal, ReadMode> = readModes,
  deps: Omit<ShadowDeps, 'emit'> & { emit?: ShadowDeps['emit'] } = {},
): TelemetryReader {
  const shadow = shadowReader(es, ch, (signal) => modes()[signal] === 'shadow', {
    emit: deps.emit ?? ((signal, doc) => esEmit?.(signal, doc)),
    ...deps,
  })
  const pick = (signal: Signal): TelemetryReader => {
    const m = modes()[signal]
    return m === 'clickhouse' ? ch : m === 'shadow' ? shadow : es
  }
  return {
    search: (s, page) => pick(s.signal).search(s, page),
    histogram: (s, opts) => pick(s.signal).histogram(s, opts),
    topValues: (s, fields, size, opts) => pick(s.signal).topValues(s, fields, size, opts),
    aggregate: (s, q) => pick(s.signal).aggregate(s, q),
    sampledKeys: (s, field) => pick(s.signal).sampledKeys(s, field),
    byId: (signal, workspaceId, id) => pick(signal).byId(signal, workspaceId, id),
    trace: (workspaceId, traceId, limit) => pick('traces').trace(workspaceId, traceId, limit),
    traceGroups: (s, limit) => pick('traces').traceGroups(s, limit),
    arrival: (s) => pick(s.signal).arrival(s),
  }
}

/**
 * docs/CLICKHOUSE.md C7 — the store a shadowed signal is compared against, for a caller that
 * compares a DECISION rather than a primitive: an alert rule's state is a threshold applied to an
 * aggregate, and two aggregates inside the §7.2 tolerance can still land either side of it. Null
 * unless the signal reads `shadow`, so nothing outside shadow mode ever touches ClickHouse here.
 */
export function shadowTarget(signal: Signal, modes: () => Record<Signal, ReadMode> = readModes, ch: TelemetryReader = clickhouseReader): TelemetryReader | null {
  return modes()[signal] === 'shadow' ? ch : null
}

/**
 * The shadow metric rides the ES writer (the source of truth while shadowing), set by the store's
 * index so this module does not import the ES backend.
 */
let esEmit: TelemetryWriter['emit'] | null = null
export const setShadowEmitter = (emit: TelemetryWriter['emit']): void => {
  esEmit = emit
}

// ---- status (GET /telemetry/store) ------------------------------------------------------------

export interface StoreStatus {
  signal: Signal
  write: WriteMode
  read: ReadMode
  /** a one-word summary of the pair, for the settings row */
  store: 'elasticsearch' | 'dual' | 'shadow' | 'clickhouse'
  /** when this process first saw the signal dual-written (absent when it is not) */
  dualSince?: string
  /**
   * when a worker first booted with READ=clickhouse (absent when it is not, or when no worker has
   * booted with it yet) — §7.5's 7 days before WRITE=clickhouse are measured from here
   */
  readSince?: string
}

export const DUAL_SINCE_KEY = (s: Signal) => `telemetry:store:dual-since:${s}`
export const READ_SINCE_KEY = (s: Signal) => `telemetry:store:read-since:${s}`
/**
 * C7 — when a process first booted with `TELEMETRY_IQL_STRICT` on. Deployment-wide (strict mode is
 * one flag for every signal), SET NX like `dualSince` and cleared when strict is switched off, so
 * "strict for 14 days" restarts after any lapse rather than counting days it was not on.
 */
export const IQL_STRICT_SINCE_KEY = 'telemetry:store:iql-strict-since'

/**
 * The live pair per signal. `dualSince` is recorded in Redis by the first process that boots with
 * the signal dual-written (SET NX), and cleared when the signal goes back to `es`, so it reads as
 * "since when has ClickHouse been collecting this" — the length §7.3 measures a cutover by.
 */
export async function storeStatus(redis: { get(k: string): Promise<string | null> }): Promise<StoreStatus[]> {
  const w = writeModes()
  const r = readModes()
  return Promise.all(
    SIGNALS.map(async (signal) => {
      const since = w[signal] === 'es' ? null : await redis.get(DUAL_SINCE_KEY(signal)).catch(() => null)
      const readSince = r[signal] === 'clickhouse' ? await redis.get(READ_SINCE_KEY(signal)).catch(() => null) : null
      const store: StoreStatus['store'] =
        w[signal] === 'es' ? 'elasticsearch' : r[signal] === 'clickhouse' ? 'clickhouse' : r[signal] === 'shadow' ? 'shadow' : 'dual'
      return {
        signal,
        write: w[signal],
        read: r[signal],
        store,
        ...(since ? { dualSince: since } : {}),
        ...(readSince ? { readSince } : {}),
      }
    }),
  )
}

export async function recordStoreModes(redis: {
  set(k: string, v: string, mode: 'NX'): Promise<unknown>
  del(k: string): Promise<unknown>
}, strict: boolean = config.TELEMETRY_IQL_STRICT): Promise<void> {
  const w = writeModes()
  const r = readModes()
  const now = new Date().toISOString()
  await Promise.all([
    ...SIGNALS.flatMap((s) => [
      w[s] === 'es' ? redis.del(DUAL_SINCE_KEY(s)) : redis.set(DUAL_SINCE_KEY(s), now, 'NX'),
      r[s] === 'clickhouse' ? redis.set(READ_SINCE_KEY(s), now, 'NX') : redis.del(READ_SINCE_KEY(s)),
    ]),
    strict ? redis.set(IQL_STRICT_SINCE_KEY, now, 'NX') : redis.del(IQL_STRICT_SINCE_KEY),
  ]).catch((err: Error) => log.warn({ err: err.message }, 'could not record the telemetry store modes'))
}
