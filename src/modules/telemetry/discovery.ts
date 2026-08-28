import { and, eq, inArray, sql } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { pino } from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { monitoredServices } from '../../db/schema/observe.js'
import { telemetryServices } from '../../db/schema/telemetry.js'
import { errors } from '../../lib/errors.js'
import { createRedis } from '../../redis.js'
import {
  defaultTelemetryMapping,
  scrapeSchema,
  sloSchema,
  toObserveEnvironment,
  EMPTY_DASHBOARD,
  type ScrapeConfig,
  type SloConfig,
  type TelemetryMetricDef,
} from '../observe/schemas.js'
import { syncScrapeSchedule } from '../observe/scheduling.js'
import { uniqueServiceSlug } from '../observe/service.js'
import { defaultDashboardForScrape } from '../observe/templates.js'
import type { LogDocument, MetricDocument, TraceDocument } from './schemas.js'
import type { TelemetrySignal } from './store.js'

/**
 * PLAN_7 T4 — service discovery.
 *
 * "Stop asking users to register what we can already see." The ingest worker records
 * `(service.name, environment, signal, nodeId)` into a Redis window; a scheduled
 * flush drains it every `TELEMETRY_DISCOVERY_INTERVAL_MS` and upserts
 * `telemetry_services`.
 *
 * The window is the whole design. A Postgres write per document would put the
 * database back in the ingest hot path (PLAN_7 §44), which is exactly what the queue
 * exists to prevent — so write volume is bounded by the number of DISTINCT services
 * seen in a window, never by throughput.
 */

const log = pino({ name: 'telemetry-discovery', level: config.LOG_LEVEL })

export type DetectedRow = typeof telemetryServices.$inferSelect

/** Where the ingest worker accumulates the current window. */
const PENDING_KEY = 'telemetry:discovery'
/** Renamed-to key the flush reads from, so ingest never blocks on a drain. */
const STAGING_KEY = 'telemetry:discovery:flush'
/** NUL — the one byte a service name, an environment or a uuid cannot contain. */
const FIELD_SEP = String.fromCharCode(0)

/** Telemetry with no environment at all — recorded honestly rather than guessed. */
export const UNKNOWN_ENVIRONMENT = 'unknown'

/** Hosts remembered per service. A service on 500 nodes is a service, not 500 facts. */
const MAX_NODE_IDS = 25
/** Guard against a workspace whose `service.name` is really a request id. */
const MAX_SERVICES_PER_WORKSPACE = 500
/** Fields in one window. Past this the window is already unrepresentative. */
const MAX_PENDING_FIELDS = 20_000

let redisClient: Redis | null = null
const redis = (): Redis => (redisClient ??= createRedis('telemetry-discovery'))

export function closeTelemetryDiscovery(): void {
  redisClient?.disconnect()
  redisClient = null
  seen.clear()
}

// ---- the ingest-side window ---------------------------------------------------------------

/**
 * Per-process suppression: one service on one signal reaches Redis at most once per
 * window. Without it a busy host would issue an `HSET` per log line to restate a fact
 * that has not changed since the previous line.
 */
const seen = new Map<string, number>()

function suppressed(field: string, now: number): boolean {
  const last = seen.get(field)
  if (last !== undefined && now - last < config.TELEMETRY_DISCOVERY_INTERVAL_MS) return true
  // bounded by distinct services in practice; a full clear is cheaper than an LRU
  // and costs one redundant write per key when it does happen
  if (seen.size > MAX_PENDING_FIELDS) seen.clear()
  seen.set(field, now)
  return false
}

interface Observed {
  name: string
  environment: string
  nodeId: string | null
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Pull the identity out of whichever document shape the signal writes. Metric points
 * keep the SHIPPED `{ serviceId, metric, value, labels }` shape (D2), so the service
 * they belong to is a label rather than a §4 identity field.
 */
export function observedIdentity(signal: TelemetrySignal, doc: unknown): Observed | null {
  if (!doc || typeof doc !== 'object') return null
  if (signal === 'metrics') {
    const metric = doc as MetricDocument
    const labels = (metric.labels ?? {}) as Record<string, unknown>
    const name = typeof labels.service === 'string' ? labels.service : null
    if (!name) return null
    return {
      name,
      environment: typeof labels.environment === 'string' ? labels.environment : UNKNOWN_ENVIRONMENT,
      // host metrics carry the enrolled node as their serviceId; direct-OTLP ones do not
      nodeId: UUID_RE.test(metric.serviceId ?? '') ? metric.serviceId : null,
    }
  }
  const telemetry = doc as LogDocument | TraceDocument
  const name = telemetry['service.name']
  if (!name) return null
  return { name, environment: telemetry.environment || UNKNOWN_ENVIRONMENT, nodeId: telemetry.nodeId ?? null }
}

/**
 * Record what a written batch just proved exists. Fire-and-forget: the durable copy
 * is in Elasticsearch by the time this runs, and losing a tick costs one interval of
 * freshness on a list, never a document.
 */
export function recordDiscovery(workspaceId: string, signal: TelemetrySignal, docs: unknown[]): void {
  if (docs.length === 0) return
  const now = Date.now()
  const at = new Date(now).toISOString()
  const fields = new Map<string, string>()
  for (const doc of docs) {
    const observed = observedIdentity(signal, doc)
    if (!observed) continue
    const field = [workspaceId, observed.name, observed.environment, signal, observed.nodeId ?? ''].join(FIELD_SEP)
    if (fields.has(field) || suppressed(field, now)) continue
    fields.set(field, at)
    if (fields.size >= MAX_PENDING_FIELDS) break
  }
  if (fields.size === 0) return
  void redis()
    .hset(PENDING_KEY, Object.fromEntries(fields))
    .catch((err: Error) => log.debug({ err: err.message }, 'discovery window write dropped'))
}

// ---- the flush --------------------------------------------------------------------------

export interface Aggregated {
  workspaceId: string
  name: string
  environment: string
  signals: Record<string, string>
  nodeIds: Set<string>
  lastSeenAt: string
}

/** Fold raw window fields into one entry per `(workspace, name, environment)`. */
export function aggregateWindow(entries: Record<string, string>): Aggregated[] {
  const byKey = new Map<string, Aggregated>()
  for (const [field, at] of Object.entries(entries)) {
    const [workspaceId, name, environment, signal, nodeId] = field.split(FIELD_SEP)
    if (!workspaceId || !name || !environment || !signal) continue
    const key = [workspaceId, name, environment].join(FIELD_SEP)
    const entry = byKey.get(key) ?? {
      workspaceId,
      name,
      environment,
      signals: {},
      nodeIds: new Set<string>(),
      lastSeenAt: at,
    }
    if (!entry.signals[signal] || entry.signals[signal]! < at) entry.signals[signal] = at
    if (entry.lastSeenAt < at) entry.lastSeenAt = at
    if (nodeId) entry.nodeIds.add(nodeId)
    byKey.set(key, entry)
  }
  return [...byKey.values()]
}

/** Existing row + this window → what to write. Exported so the merge is testable. */
export function mergeDetected(
  existing: Pick<DetectedRow, 'signals' | 'nodeIds'> | null,
  entry: Aggregated,
): { signals: Record<string, string>; nodeIds: string[] } {
  const signals: Record<string, string> = { ...((existing?.signals as Record<string, string>) ?? {}) }
  for (const [signal, at] of Object.entries(entry.signals)) {
    if (!signals[signal] || signals[signal]! < at) signals[signal] = at
  }
  // hosts seen in this window first, so the cap drops the ones that went quiet
  const nodeIds = [...entry.nodeIds]
  for (const id of (existing?.nodeIds as string[]) ?? []) {
    if (!nodeIds.includes(id)) nodeIds.push(id)
  }
  return { signals, nodeIds: nodeIds.slice(0, MAX_NODE_IDS) }
}

/**
 * Drain the window into `telemetry_services`.
 *
 * The window is RENAMED before it is read, so ingest keeps writing into a fresh key
 * while the flush works and nothing observed mid-drain is lost. A staging key left by
 * a crashed flush is picked up first, for the same reason.
 */
export async function drainDiscovery(): Promise<{ services: number; observations: number }> {
  const client = redis()
  const batches: Array<Record<string, string>> = []

  const leftover = await client.hgetall(STAGING_KEY)
  if (Object.keys(leftover).length > 0) batches.push(leftover)
  await client.del(STAGING_KEY)

  try {
    await client.rename(PENDING_KEY, STAGING_KEY)
    batches.push(await client.hgetall(STAGING_KEY))
    await client.del(STAGING_KEY)
  } catch (err) {
    // an empty window surfaces as "no such key" — nothing happened, not a fault
    if (!/no such key/i.test((err as Error).message)) throw err
  }

  const entries = aggregateWindow(Object.assign({}, ...batches) as Record<string, string>)
  if (entries.length === 0) return { services: 0, observations: 0 }

  let written = 0
  for (const [workspaceId, group] of groupByWorkspace(entries)) {
    written += await upsertWorkspace(workspaceId, group)
  }
  const observations = batches.reduce((n, batch) => n + Object.keys(batch).length, 0)
  log.debug({ services: written, observations }, 'discovery window flushed')
  return { services: written, observations }
}

function groupByWorkspace(entries: Aggregated[]): Map<string, Aggregated[]> {
  const out = new Map<string, Aggregated[]>()
  for (const entry of entries) {
    const list = out.get(entry.workspaceId) ?? []
    list.push(entry)
    out.set(entry.workspaceId, list)
  }
  return out
}

async function upsertWorkspace(workspaceId: string, entries: Aggregated[]): Promise<number> {
  const existing = await db
    .select()
    .from(telemetryServices)
    .where(
      and(
        eq(telemetryServices.workspaceId, workspaceId),
        inArray(telemetryServices.name, [...new Set(entries.map((e) => e.name))]),
      ),
    )
  const byKey = new Map(existing.map((row) => [[row.name, row.environment].join(FIELD_SEP), row]))

  // at the cap a workspace keeps refreshing what it already knows and stops recording
  // new names: a bounded, logged failure rather than a table that grows with traffic
  const [counted] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(telemetryServices)
    .where(eq(telemetryServices.workspaceId, workspaceId))
  let room = MAX_SERVICES_PER_WORKSPACE - (counted?.count ?? 0)
  let written = 0
  let skipped = 0

  for (const entry of entries) {
    const current = byKey.get([entry.name, entry.environment].join(FIELD_SEP)) ?? null
    if (!current && room <= 0) {
      skipped += 1
      continue
    }
    const { signals, nodeIds } = mergeDetected(current, entry)
    await db
      .insert(telemetryServices)
      .values({
        workspaceId,
        name: entry.name,
        environment: entry.environment,
        signals,
        nodeIds,
        firstSeenAt: current?.firstSeenAt ?? entry.lastSeenAt,
        lastSeenAt: entry.lastSeenAt,
      })
      .onConflictDoUpdate({
        target: [telemetryServices.workspaceId, telemetryServices.name, telemetryServices.environment],
        set: { signals, nodeIds, lastSeenAt: entry.lastSeenAt, updatedAt: new Date().toISOString() },
      })
    if (!current) room -= 1
    written += 1
  }
  if (skipped > 0) {
    log.warn({ workspaceId, skipped, cap: MAX_SERVICES_PER_WORKSPACE }, 'discovery cardinality cap reached')
  }
  return written
}

// ---- read + promotion ---------------------------------------------------------------------

export interface DetectedService {
  id: string
  name: string
  environment: string
  /** last-seen per signal; a missing key means this service has never sent it */
  signals: Record<string, string>
  nodeIds: string[]
  nodeCount: number
  firstSeenAt: string
  lastSeenAt: string
  /** null until promoted — then the `monitored_services` row driving the shipped UI */
  monitoredServiceId: string | null
}

export const serializeDetected = (row: DetectedRow): DetectedService => {
  const nodeIds = (row.nodeIds as string[]) ?? []
  return {
    id: row.id,
    name: row.name,
    environment: row.environment,
    signals: (row.signals as Record<string, string>) ?? {},
    nodeIds,
    nodeCount: nodeIds.length,
    firstSeenAt: row.firstSeenAt,
    lastSeenAt: row.lastSeenAt,
    monitoredServiceId: row.monitoredServiceId,
  }
}

export async function loadDetected(workspaceId: string, id: string): Promise<DetectedRow> {
  const [row] = await db
    .select()
    .from(telemetryServices)
    .where(and(eq(telemetryServices.id, id), eq(telemetryServices.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('detected service', id)
  return row
}

/** What a promoted service starts on — the same defaults the shipped templates use. */
const DEFAULT_SLO: SloConfig = { p95LatencyMs: 500, errorRatePct: 1, uptimePct: 99.9 }

export interface PromoteInput {
  name?: string
  team?: string | null
  intervalSeconds?: number
  slo?: SloConfig
  mapping?: Record<string, TelemetryMetricDef>
}

/**
 * One click: detected service into a `monitored_services` row on the `telemetry`
 * scrape type. Everything downstream (scraper worker, SLO evaluation,
 * `computedStatus`, panels, dashboards, alerts) then works over it with no new UI —
 * the whole reason for promoting into the shipped table instead of building a second
 * monitoring screen.
 */
export async function promoteDetected(args: {
  workspaceId: string
  row: DetectedRow
  input: PromoteInput
  actorId: string
}): Promise<{ serviceId: string; row: DetectedRow }> {
  const { workspaceId, row, input, actorId } = args
  if (row.monitoredServiceId) {
    // re-promoting would leave two services scraping the identical signal
    throw errors.conflict('already_monitored', `${row.name} is already monitored`)
  }

  const signals = (row.signals as Record<string, string>) ?? {}
  const mapping =
    input.mapping ??
    defaultTelemetryMapping({ logs: !!signals.logs, traces: !!signals.traces, metrics: !!signals.metrics })

  // parsed rather than trusted: a caller-supplied mapping reaches here shaped but not
  // semantically checked, and `scrapeSchema` is where an expression like `p95(duraiton)`
  // becomes a 400 instead of a scrape that quietly writes nothing for an hour
  const scrape: ScrapeConfig = scrapeSchema.parse({
    type: 'telemetry',
    service: row.name,
    // an unknown environment monitors the service across all of them rather than
    // filtering on a literal "unknown" that no document carries
    ...(row.environment && row.environment !== UNKNOWN_ENVIRONMENT ? { environment: row.environment } : {}),
    intervalSeconds: input.intervalSeconds ?? 60,
    mapping,
  })
  const name = input.name?.trim() || row.name
  const dashboard = defaultDashboardForScrape(scrape) ?? EMPTY_DASHBOARD

  const [service] = await db
    .insert(monitoredServices)
    .values({
      workspaceId,
      slug: await uniqueServiceSlug(workspaceId, name),
      name,
      env: toObserveEnvironment(row.environment),
      team: input.team ?? null,
      scrape,
      slo: sloSchema.parse(input.slo ?? DEFAULT_SLO),
      dashboard,
      createdBy: actorId,
    })
    .returning()

  const [updated] = await db
    .update(telemetryServices)
    .set({ monitoredServiceId: service!.id })
    .where(and(eq(telemetryServices.id, row.id), eq(telemetryServices.workspaceId, workspaceId)))
    .returning()

  await syncScrapeSchedule(service!)
  return { serviceId: service!.id, row: updated ?? row }
}
