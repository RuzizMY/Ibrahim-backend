import { and, eq, sql } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { monitoredServices } from '../../db/schema/observe.js'
import { errors } from '../../lib/errors.js'
import { defaultDashboardForScrape } from '../observe/templates.js'
import { syncScrapeSchedule } from '../observe/scheduling.js'
import {
  EMPTY_DASHBOARD,
  scrapeSchema,
  sloSchema,
  toObserveEnvironment,
  type ObserveEnvironment,
  type ScrapeConfig,
  type SloConfig,
} from '../observe/schemas.js'
import { uniqueServiceSlug } from '../observe/service.js'
import type { ModelRegistryMetadata } from './schemas.js'
import type { ModelRow } from './service.js'

/**
 * "Monitor this model" — a registered model as an ordinary Observe service.
 *
 * `getModelStats` answers "how much traffic, how slow, how many errors, over the
 * last 24 hours" and nothing else: no status, no uptime, no error budget, no chart,
 * no alert rule. Those are all things `monitored_services` already does, over any
 * driver. So rather than growing a second monitoring surface inside the model
 * registry, monitoring a model creates a service on the `model` scrape type — and
 * every shipped screen (SLO summary, panels, alerts, the assistant's
 * `getServiceMetrics`) starts working over it with no further code.
 */

/** What a monitored model starts on — the same defaults a promoted telemetry service uses. */
const DEFAULT_SLO: SloConfig = { p95LatencyMs: 500, errorRatePct: 1, uptimePct: 99.9 }

/**
 * Registry stage → observe environment. `validation` has no observe counterpart
 * and lands on `other` rather than being quietly relabelled as staging; a model
 * with no stage recorded is assumed to be what an unmarked model in use is —
 * production.
 */
function envForModel(model: ModelRow): ObserveEnvironment {
  const stage = (model.registry as ModelRegistryMetadata | null)?.stage
  if (!stage || stage === 'archived') return 'production'
  return toObserveEnvironment(stage)
}

/** The service already monitoring this model, if one exists. */
export async function findModelService(workspaceId: string, modelId: string): Promise<{ id: string } | null> {
  const [row] = await db
    .select({ id: monitoredServices.id })
    .from(monitoredServices)
    .where(
      and(
        eq(monitoredServices.workspaceId, workspaceId),
        sql`${monitoredServices.scrape} ->> 'type' = 'model'`,
        sql`${monitoredServices.scrape} ->> 'modelId' = ${modelId}`,
      ),
    )
    .limit(1)
  return row ?? null
}

export interface MonitorModelInput {
  name?: string
  team?: string | null
  intervalSeconds?: number
  slo?: SloConfig
}

export async function monitorModel(args: {
  workspaceId: string
  model: ModelRow
  input?: MonitorModelInput
  actorId: string
}): Promise<{ serviceId: string; created: boolean }> {
  const { workspaceId, model, actorId } = args
  const input = args.input ?? {}

  // idempotent rather than a 409: the button that calls this is "Monitor", and a
  // second press should land on the service, not on an error
  const existing = await findModelService(workspaceId, model.id)
  if (existing) return { serviceId: existing.id, created: false }

  const scrape: ScrapeConfig = scrapeSchema.parse({
    type: 'model',
    modelId: model.id,
    intervalSeconds: input.intervalSeconds ?? 60,
  })
  const name = input.name?.trim() || model.name
  const dashboard = defaultDashboardForScrape(scrape) ?? EMPTY_DASHBOARD

  const [service] = await db
    .insert(monitoredServices)
    .values({
      workspaceId,
      slug: await uniqueServiceSlug(workspaceId, name),
      name,
      env: envForModel(model),
      team: input.team ?? null,
      scrape,
      slo: sloSchema.parse(input.slo ?? DEFAULT_SLO),
      dashboard,
      createdBy: actorId,
    })
    .returning()
  if (!service) throw errors.internal('service insert failed')

  await syncScrapeSchedule(service)
  return { serviceId: service.id, created: true }
}
