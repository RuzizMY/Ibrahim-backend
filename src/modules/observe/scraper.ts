import type { Job } from 'bullmq'
import { eq } from 'drizzle-orm'
import { pino } from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { monitoredServices } from '../../db/schema/observe.js'
import { emitEvent, esClient } from '../../events/index.js'
import type { QueuePayloads } from '../../queue/types.js'
import { runScrape, type MetricPoint } from './drivers.js'
import type { ScrapeConfig } from './schemas.js'
import { removeScrapeSchedule } from './scheduling.js'
import { getSummary, loadService, METRIC_INDEX, type MonitoredServiceRow } from './service.js'

const log = pino({ name: 'metric-scrapes', level: config.LOG_LEVEL })

/** window the scrape-time status is computed over (§11.1). */
const STATUS_RANGE = '1h' as const

/**
 * Service timeline entries (§11.1). Written on *transitions* only — a service
 * that has been failing for an hour produces one event, not sixty. Every scrape
 * driver reports through here, so `/services/:id/events` has something to show
 * even when the workspace runs no deployments or alert rules.
 */
function emitServiceEvent(
  row: MonitoredServiceRow,
  kind: string,
  payload: Record<string, unknown>,
): void {
  emitEvent({
    workspaceId: row.workspaceId,
    kind,
    resourceType: 'monitored_service',
    resourceId: row.id,
    payload: {
      // the three shapes getEvents() matches on, so these also surface anywhere
      // an event is correlated by service rather than by resource id
      monitoredServiceId: row.id,
      service: row.slug,
      serviceName: row.name,
      env: row.env,
      ...payload,
    },
  })
}

const STATUS_SEVERITY: Record<string, string> = {
  healthy: 'info',
  degraded: 'warning',
  critical: 'critical',
}

/**
 * Metric scrape worker (plan 15 task 2). Runs the configured driver, writes
 * normalized points to the `ibrahim-metrics` datastream, sweeps retention, and
 * records scrape status + computed status on the row. A scrape failure marks the
 * service critical but never throws or crashes the worker (NFR 7.3).
 */
export async function processMetricScrape(job: Pick<Job<QueuePayloads['metric-scrapes']>, 'data'>): Promise<void> {
  const { serviceId } = job.data
  let row: MonitoredServiceRow
  try {
    row = await db.select().from(monitoredServices).where(eq(monitoredServices.id, serviceId)).limit(1).then((r) => r[0]!)
    if (!row) {
      await removeScrapeSchedule(serviceId) // deleted since scheduling
      return
    }
    if (!row.enabled) {
      await removeScrapeSchedule(serviceId)
      return
    }
  } catch (err) {
    log.warn({ err: (err as Error).message, serviceId }, 'scrape: load failed')
    return
  }

  const scrape = row.scrape as ScrapeConfig
  try {
    const points = await runScrape({ workspaceId: row.workspaceId, serviceId: row.id }, scrape)
    await writeMetricPoints(row, points)
    await sweepRetention(row).catch((err) => log.warn({ err: (err as Error).message, serviceId }, 'retention sweep failed'))

    // compute status over the SLO window now that fresh points are searchable
    const summary = await loadService(row.workspaceId, row.id)
      .then((fresh) => getSummary({ ...fresh, lastScrapeStatus: 'ok' }, STATUS_RANGE))
      .catch(() => null)

    await db
      .update(monitoredServices)
      .set({
        lastScrapeStatus: 'ok',
        lastScrapeAt: new Date().toISOString(),
        lastScrapeError: null,
        ...(summary ? { computedStatus: summary.status } : {}),
      })
      .where(eq(monitoredServices.id, serviceId))

    if (row.lastScrapeStatus === 'failing') {
      emitServiceEvent(row, 'service.scrape_recovered', {
        message: 'Scrape recovered',
        severity: 'info',
        previousError: row.lastScrapeError,
        points: points.length,
      })
    }
    if (summary && summary.status !== row.computedStatus) {
      emitServiceEvent(row, 'service.status_changed', {
        message: `Status ${row.computedStatus} → ${summary.status}`,
        severity: STATUS_SEVERITY[summary.status] ?? 'info',
        from: row.computedStatus,
        to: summary.status,
        window: STATUS_RANGE,
      })
    }
  } catch (err) {
    // scrape failing → critical (plan 15 task 3); never throw (NFR 7.3)
    const message = (err as Error).message.slice(0, 1000)
    await db
      .update(monitoredServices)
      .set({
        lastScrapeStatus: 'failing',
        lastScrapeAt: new Date().toISOString(),
        lastScrapeError: message,
        computedStatus: 'critical',
      })
      .where(eq(monitoredServices.id, serviceId))
      .catch((e) => log.warn({ err: (e as Error).message, serviceId }, 'scrape: status write failed'))

    // first failure of a run only — a service down for an hour writes one event
    if (row.lastScrapeStatus !== 'failing') {
      emitServiceEvent(row, 'service.scrape_failed', {
        message: `Scrape failed: ${message}`,
        severity: 'critical',
        error: message,
        driver: scrape.type,
      })
    }
    if (row.computedStatus !== 'critical') {
      emitServiceEvent(row, 'service.status_changed', {
        message: `Status ${row.computedStatus} → critical`,
        severity: 'critical',
        from: row.computedStatus,
        to: 'critical',
        reason: 'scrape_failed',
      })
    }
    log.warn({ err: message, serviceId }, 'scrape failed')
  }
}

/** Bulk-write points to the datastream (create op required). refresh:wait_for so
 * the status agg immediately after sees them. */
export async function writeMetricPoints(row: MonitoredServiceRow, points: MetricPoint[]): Promise<void> {
  if (points.length === 0) return
  const ts = new Date().toISOString()
  const operations = points.flatMap((p) => [
    { create: {} },
    { '@timestamp': ts, workspaceId: row.workspaceId, serviceId: row.id, metric: p.metric, value: p.value, labels: p.labels },
  ])
  const res = await esClient.bulk({ index: METRIC_INDEX, refresh: 'wait_for', operations })
  if (res.errors) {
    const first = res.items.find((i) => i.create?.error)?.create?.error
    throw new Error(`metric bulk write failed: ${first?.reason ?? 'unknown'}`)
  }
}

/** §11.2 retention (lean): delete points older than retentionDays for this service. */
async function sweepRetention(row: MonitoredServiceRow): Promise<void> {
  const cutoff = new Date(Date.now() - row.retentionDays * 24 * 3600_000).toISOString()
  await esClient.deleteByQuery({
    index: METRIC_INDEX,
    conflicts: 'proceed',
    wait_for_completion: false,
    query: {
      bool: {
        filter: [{ term: { serviceId: row.id } }, { range: { '@timestamp': { lt: cutoff } } }],
      },
    },
  })
}
