import { z } from 'zod'
import { NODE_METRIC_KEYS } from '../infra/schemas.js'

/**
 * PLAN_2 P5 shapes. A shedding decision is: **priority rows** (what matters, and
 * what depends on what) + **settings** (when to act) + **state** (what is already
 * stopped). The three are separate on purpose — an operator edits the first two
 * and the controller owns the third.
 */

export const SERVICE_TIERS = ['critical', 'high', 'medium', 'low'] as const
export type ServiceTier = (typeof SERVICE_TIERS)[number]

/** Higher rank = more important. Shedding walks this ascending; restore descends. */
export const TIER_RANK: Record<ServiceTier, number> = { low: 0, medium: 1, high: 2, critical: 3 }

export const SERVICE_KINDS = ['systemd', 'docker', 'pm2'] as const
export type ServiceKind = (typeof SERVICE_KINDS)[number]

/** Pressure axes the agent already reports. `network` is excluded: kbps has no ceiling to threshold against. */
export const SHED_METRICS = NODE_METRIC_KEYS.filter((m) => m !== 'network') as Array<'cpu' | 'memory' | 'disk'>

const serviceName = z.string().min(1).max(255).regex(/^[A-Za-z0-9._@\-\\/ ]+$/, 'invalid service name')

export const createPrioritySchema = z.object({
  nodeId: z.string().uuid(),
  service: serviceName,
  kind: z.enum(SERVICE_KINDS).default('systemd'),
  tier: z.enum(SERVICE_TIERS).default('medium'),
  /** names of other services ON THE SAME NODE this one needs */
  dependsOn: z.array(serviceName).max(50).default([]),
  description: z.string().max(1000).default(''),
})
export type CreatePriorityInput = z.infer<typeof createPrioritySchema>

export const patchPrioritySchema = createPrioritySchema.omit({ nodeId: true }).partial()

/**
 * Thresholds carry a refinement rather than a comment: `shedThreshold` at or
 * below `restoreThreshold` is not a conservative setting, it is a controller
 * that sheds and restores the same service forever.
 */
export const sheddingSettingsSchema = z
  .object({
    enabled: z.boolean().default(false),
    dryRun: z.boolean().default(true),
    metric: z.enum(['cpu', 'memory', 'disk']).default('memory'),
    shedThreshold: z.number().min(1).max(100).default(85),
    restoreThreshold: z.number().min(0).max(100).default(65),
    /** 0 is allowed so a test (or an operator draining a host) can act on the first tick */
    sustainSeconds: z.number().int().min(0).max(86_400).default(300),
    settleSeconds: z.number().int().min(0).max(86_400).default(600),
    minDwellSeconds: z.number().int().min(0).max(86_400).default(120),
  })
  .refine((s) => s.shedThreshold > s.restoreThreshold, {
    message: 'shedThreshold must be above restoreThreshold — equal thresholds oscillate',
    path: ['restoreThreshold'],
  })

export const patchSheddingSettingsSchema = z
  .object({
    enabled: z.boolean(),
    dryRun: z.boolean(),
    metric: z.enum(['cpu', 'memory', 'disk']),
    shedThreshold: z.number().min(1).max(100),
    restoreThreshold: z.number().min(0).max(100),
    sustainSeconds: z.number().int().min(0).max(86_400),
    settleSeconds: z.number().int().min(0).max(86_400),
    minDwellSeconds: z.number().int().min(0).max(86_400),
  })
  .partial()

export const eventQuerySchema = z.object({
  nodeId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
})

/** One entry on the shed stack — what was stopped, in which order, and by which command. */
export interface ShedEntry {
  service: string
  kind: ServiceKind
  tier: ServiceTier
  at: string
  commandId: string | null
  dryRun: boolean
}
