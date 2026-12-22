import { pino } from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { monitoredServices } from '../../db/schema/observe.js'
import { getQueue } from '../../queue/index.js'
import type { ScrapeConfig } from './schemas.js'
import type { MonitoredServiceRow } from './service.js'

const log = pino({ name: 'observe-scheduler', level: config.LOG_LEVEL })

/**
 * Service → BullMQ job-scheduler sync (plan 15 task 2). DB is the source of
 * truth: create/update/enable upserts a repeatable scrape job at the scrape
 * interval, disable/delete removes it, and the scheduler-leader reconcile
 * repairs drift on boot. Same pattern as alert/health scheduling.
 */

const schedulerId = (serviceId: string) => `scrape:${serviceId}`

export async function syncScrapeSchedule(row: MonitoredServiceRow): Promise<void> {
  if (!row.enabled) {
    await removeScrapeSchedule(row.id)
    return
  }
  const scrape = row.scrape as ScrapeConfig
  await getQueue('metric-scrapes').upsertJobScheduler(
    schedulerId(row.id),
    { every: scrape.intervalSeconds * 1000 },
    {
      name: 'metric-scrape',
      data: { meta: { workspaceId: row.workspaceId, enqueuedAt: new Date().toISOString() }, serviceId: row.id },
    },
  )
}

export async function removeScrapeSchedule(serviceId: string): Promise<void> {
  await getQueue('metric-scrapes').removeJobScheduler(schedulerId(serviceId))
}

/** Scheduler-leader reconcile (§2.1): repair repeatable scrape jobs from the DB. */
export async function reconcileScrapeSchedulers(): Promise<void> {
  const rows = await db.select().from(monitoredServices)
  const wanted = new Set(rows.filter((r) => r.enabled).map((r) => schedulerId(r.id)))
  const queue = getQueue('metric-scrapes')
  for (const scheduler of await queue.getJobSchedulers()) {
    if (scheduler.key.startsWith('scrape:') && !wanted.has(scheduler.key)) {
      await queue.removeJobScheduler(scheduler.key)
    }
  }
  for (const row of rows) {
    if (row.enabled) await syncScrapeSchedule(row)
  }
  log.info({ services: rows.length, scheduled: wanted.size }, 'scrape schedulers reconciled')
}
