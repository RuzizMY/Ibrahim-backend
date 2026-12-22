import { z } from 'zod'
import { metricKeySchema } from '../observe/schemas.js'

/**
 * P4 — SLO objects and their error budgets (§11 follow-up).
 *
 * An SLI is measured out of the service's own points in `ibrahim-metrics`, in one of
 * two ways, and the names say which:
 *  - `ratio` is event-based. Bad and total are two mapped metrics, summed over the
 *    window — `errors` / `requests` by default, the same pair the summary reads, so a
 *    probe service (`probe.down` / `probe.checks`) works without a mapping change.
 *  - `latency` is time-slice. Each sample of the metric (usually a per-scrape p95) is
 *    one slice; a slice over `thresholdMs` is bad. It is NOT "share of requests under
 *    X ms" — the store holds one aggregate per scrape, not per-request durations.
 */
export const sliSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('ratio'),
    bad: metricKeySchema.default('errors'),
    total: metricKeySchema.default('requests'),
  }),
  z.object({
    type: z.literal('latency'),
    metric: metricKeySchema.default('latency'),
    thresholdMs: z.number().positive().max(600_000),
  }),
])
export type SliConfig = z.infer<typeof sliSchema>

/** The metric keys an SLI reads — each must be in the service's scrape mapping. */
export function sliMetricKeys(sli: SliConfig): string[] {
  return sli.type === 'ratio' ? [sli.bad, sli.total] : [sli.metric]
}

/** Points are kept per service `retentionDays` (30 by default) — a longer window would count gaps as good time. */
export const SLO_WINDOW_DAYS = [7, 14, 28, 30] as const

const sloBase = {
  name: z.string().min(1).max(120),
  description: z.string().max(2000).default(''),
  sli: sliSchema,
  /** 100 would leave no budget at all, so every bad event would be an exhausted budget */
  objectivePct: z.number().min(50).max(99.999),
  windowDays: z
    .number()
    .int()
    .refine((d) => (SLO_WINDOW_DAYS as readonly number[]).includes(d), `windowDays must be one of ${SLO_WINDOW_DAYS.join(', ')}`)
    .default(30),
}

export const createSloSchema = z.object({ serviceId: z.string().uuid(), ...sloBase })
export type CreateSloInput = z.infer<typeof createSloSchema>

/** The service is not patchable: an SLO moved to another service is a different SLO, and its rules' history would lie. */
export const patchSloSchema = z
  .object({
    name: sloBase.name,
    description: z.string().max(2000),
    sli: sliSchema,
    objectivePct: sloBase.objectivePct,
    windowDays: sloBase.windowDays.removeDefault(),
  })
  .partial()

export const listSlosQuerySchema = z.object({ serviceId: z.string().uuid().optional() })

export const historyQuerySchema = z.object({
  /** buckets across the SLO window; daily for a 30d window by default */
  buckets: z.coerce.number().int().min(2).max(200).default(30),
})

/**
 * Multi-window, multi-burn-rate alerting, after the Google SRE workbook (ch. 5).
 * Each tier fires when BOTH windows burn faster than `budgetPct` of the whole budget
 * would allow over the long window: the long window says the burn is significant,
 * the short one says it is still happening, so the alert clears soon after the fix.
 * The burn-rate threshold is derived from the SLO's own window, so a 7-day SLO pages
 * at the same budget spend a 30-day one does.
 */
export const BURN_RATE_TIERS = {
  /** 2% of the budget in an hour — 14.4× on a 30-day window */
  fast: { longWindow: '1h', shortWindow: '5m', budgetPct: 2, severity: 'critical', evaluateEvery: '1m' },
  /** 5% in six hours — 6× */
  slow: { longWindow: '6h', shortWindow: '30m', budgetPct: 5, severity: 'critical', evaluateEvery: '5m' },
  /** 10% in three days — 1×, a ticket rather than a page */
  ticket: { longWindow: '72h', shortWindow: '6h', budgetPct: 10, severity: 'warning', evaluateEvery: '15m' },
} as const
export type BurnRateTier = keyof typeof BURN_RATE_TIERS
export const BURN_RATE_TIER_NAMES = Object.keys(BURN_RATE_TIERS) as BurnRateTier[]

export const createSloAlertsSchema = z.object({
  tiers: z.array(z.enum(BURN_RATE_TIER_NAMES as [BurnRateTier, ...BurnRateTier[]])).min(1).default([...BURN_RATE_TIER_NAMES]),
  channels: z.array(z.object({ sourceId: z.string().uuid(), template: z.string().max(20_000).optional() })).max(20).default([]),
  openIncident: z.boolean().optional(),
})
