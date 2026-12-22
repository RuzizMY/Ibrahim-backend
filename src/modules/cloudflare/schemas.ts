import { z } from 'zod'

/** CLOUDFLARE C0 — request shapes. Response shapes are the interfaces in service.ts. */

export const accountParamsSchema = z.object({
  accountId: z.string().uuid(),
})

export const zoneParamsSchema = z.object({
  accountId: z.string().uuid(),
  zoneId: z.string().min(1).max(64),
})

export const verifyQuerySchema = z.object({
  /** run the zone-level probes against this zone as well as the account ones */
  zoneId: z.string().min(1).max(64).optional(),
  /** bypass the cached probe results and re-measure */
  refresh: z.coerce.boolean().default(false),
})

/** Cloudflare paginates by page/per_page, not by our cursor — this list is a
 *  passthrough of a remote listing, not a page over our own rows. */
export const listZonesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  perPage: z.coerce.number().int().min(1).max(200).default(50),
  search: z.string().min(1).max(200).optional(),
  status: z.enum(['active', 'pending', 'initializing', 'moved', 'deleted', 'deactivated']).optional(),
  refresh: z.coerce.boolean().default(false),
})

export const zoneQuerySchema = z.object({
  refresh: z.coerce.boolean().default(false),
})

// ---- C1: DNS + SSL ------------------------------------------------------------------------------

export const dnsRecordParamsSchema = z.object({
  accountId: z.string().uuid(),
  zoneId: z.string().min(1).max(64),
  recordId: z.string().min(1).max(64),
})

export const listDnsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  perPage: z.coerce.number().int().min(1).max(200).default(50),
  /** exact Cloudflare record type, e.g. "A" — any type may be listed, not only editable ones */
  type: z.string().min(1).max(16).optional(),
  /** exact record name */
  name: z.string().min(1).max(255).optional(),
  /** Cloudflare matches this against name OR content — what a filter box means */
  search: z.string().min(1).max(255).optional(),
  refresh: z.coerce.boolean().default(false),
})

/** Only types with a plain string `content`. Structured types (SRV/CAA/TLSA…) list
 *  read-only rather than being half-editable — see dns.ts. */
export const EDITABLE_DNS_TYPES = ['A', 'AAAA', 'CNAME', 'TXT', 'MX', 'NS'] as const

/** TTL 1 = automatic; Cloudflare's own floor for an explicit value is 60s. */
const ttlField = z.union([z.literal(1), z.coerce.number().int().min(60).max(86400)])

export const createDnsSchema = z.object({
  type: z.enum(EDITABLE_DNS_TYPES),
  name: z.string().min(1).max(255),
  content: z.string().min(1).max(2048),
  ttl: ttlField.optional(),
  proxied: z.boolean().optional(),
  priority: z.coerce.number().int().min(0).max(65535).optional(),
  comment: z.string().max(500).optional(),
})

export const patchDnsSchema = z
  .object({
    type: z.enum(EDITABLE_DNS_TYPES).optional(),
    name: z.string().min(1).max(255).optional(),
    content: z.string().min(1).max(2048).optional(),
    ttl: ttlField.optional(),
    proxied: z.boolean().optional(),
    priority: z.coerce.number().int().min(0).max(65535).optional(),
    comment: z.string().max(500).optional(),
    /** proceed even though proxying breaks the app certificate's HTTP-01 renewal */
    acknowledgeProxyBreaksAcme: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).some((k) => k !== 'acknowledgeProxyBreaksAcme'), {
    message: 'no fields to update',
  })

// ---- C2: zone settings + cache purge ------------------------------------------------------------

/** One setting write. The id is checked against the curated allow-list in settings.ts. */
const settingWriteSchema = z.object({
  id: z.string().min(1).max(64),
  value: z.union([z.string().min(1).max(64), z.number()]),
})

export const patchSettingsSchema = z.object({
  items: z.array(settingWriteSchema).min(1).max(20),
  /** proceed with a change that measurably weakens the zone's security posture */
  acknowledgeInsecure: z.boolean().optional(),
})

// ---- C3: analytics + threats ---------------------------------------------------------------------

/** Ranges the UI offers. Anything wider than the zone's plan retains is clamped
 *  server-side (graphql.ts) rather than refused — the response says it was. */
export const ANALYTICS_RANGE_VALUES = ['1h', '6h', '24h', '7d', '30d'] as const

export const analyticsQuerySchema = z.object({
  range: z.enum(ANALYTICS_RANGE_VALUES).default('24h'),
  dimension: z.enum(['time', 'status', 'country', 'path', 'host', 'referer', 'cache']).default('time'),
  /** top-N for the non-time dimensions; ignored for `time` */
  limit: z.coerce.number().int().min(1).max(100).default(15),
  /** C5 — narrow to one hostname inside the zone (an application's domain) */
  host: z.string().min(1).max(255).optional(),
  refresh: z.coerce.boolean().default(false),
})

export const threatsQuerySchema = z.object({
  range: z.enum(ANALYTICS_RANGE_VALUES).default('24h'),
  /** `grouped` is the facet rail; `raw` additionally pulls individual events */
  mode: z.enum(['grouped', 'raw']).default('grouped'),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  action: z.string().min(1).max(64).optional(),
  ruleId: z.string().min(1).max(64).optional(),
  country: z.string().min(1).max(64).optional(),
  host: z.string().min(1).max(255).optional(),
  refresh: z.coerce.boolean().default(false),
})

export const workersAnalyticsQuerySchema = z.object({
  range: z.enum(ANALYTICS_RANGE_VALUES).default('24h'),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  refresh: z.coerce.boolean().default(false),
})

// ---- C4: firewall (ruleset engine) + access rules --------------------------------------------------

export const RULE_PHASE_VALUES = [
  'http_request_firewall_custom',
  'http_ratelimit',
  'http_request_firewall_managed',
] as const

export const phaseParamsSchema = z.object({
  accountId: z.string().uuid(),
  zoneId: z.string().min(1).max(64),
  phase: z.enum(RULE_PHASE_VALUES),
})

export const rulePathSchema = phaseParamsSchema.extend({
  ruleId: z.string().min(1).max(64),
})

/**
 * Cloudflare's rule actions. `execute` is deliberately absent: deploying a managed
 * ruleset is not something this API creates — the managed phase is override-only.
 */
export const RULE_ACTIONS = [
  'block',
  'challenge',
  'js_challenge',
  'managed_challenge',
  'log',
  'skip',
] as const

/**
 * `actionParameters` and `ratelimit` are opaque on purpose. A phase write replaces
 * every rule in it, so a field this schema strips is a field Cloudflare deletes —
 * the client echoes back what it read, and rules we do not model survive intact.
 */
const ruleWriteSchema = z.object({
  id: z.string().min(1).max(64).optional(),
  action: z.enum(RULE_ACTIONS),
  expression: z.string().min(1).max(4096),
  description: z.string().max(500).nullable().optional(),
  enabled: z.boolean().optional(),
  ref: z.string().max(64).nullable().optional(),
  actionParameters: z.record(z.string(), z.unknown()).nullable().optional(),
  ratelimit: z.record(z.string(), z.unknown()).nullable().optional(),
})

export const replacePhaseSchema = z.object({
  /** the whole phase, in evaluation order — an empty array clears it */
  rules: z.array(ruleWriteSchema).max(200),
  /** the `version` the edit was made against; required when the phase already exists */
  expectedVersion: z.string().min(1).max(64).optional(),
  /** proceed with a rule that blocks or challenges every request to the zone */
  acknowledgeBlocksEverything: z.boolean().optional(),
})

const managedOverridesSchema = z.object({
  enabled: z.boolean().optional(),
  action: z.string().min(1).max(32).optional(),
  categories: z
    .array(
      z.object({
        category: z.string().min(1).max(64),
        action: z.string().min(1).max(32).optional(),
        enabled: z.boolean().optional(),
      }),
    )
    .max(100)
    .optional(),
  rules: z
    .array(
      z.object({
        id: z.string().min(1).max(64),
        action: z.string().min(1).max(32).optional(),
        enabled: z.boolean().optional(),
      }),
    )
    .max(500)
    .optional(),
})

export const patchRuleSchema = z
  .object({
    enabled: z.boolean().optional(),
    action: z.enum(RULE_ACTIONS).optional(),
    expression: z.string().min(1).max(4096).optional(),
    description: z.string().max(500).nullable().optional(),
    /** managed phase only */
    overrides: managedOverridesSchema.optional(),
    acknowledgeBlocksEverything: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).some((k) => k !== 'acknowledgeBlocksEverything'), {
    message: 'no fields to update',
  })

export const listAccessRulesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  perPage: z.coerce.number().int().min(1).max(200).default(50),
  mode: z.enum(['block', 'challenge', 'js_challenge', 'managed_challenge', 'whitelist']).optional(),
  target: z.enum(['ip', 'ip6', 'ip_range', 'asn', 'country']).optional(),
  search: z.string().min(1).max(64).optional(),
  refresh: z.coerce.boolean().default(false),
})

export const createAccessRuleSchema = z.object({
  mode: z.enum(['block', 'challenge', 'js_challenge', 'managed_challenge', 'whitelist']),
  target: z.enum(['ip', 'ip6', 'ip_range', 'asn', 'country']),
  value: z.string().min(1).max(64),
  notes: z.string().max(500).optional(),
  /** proceed with a rule matching the address this request came from */
  acknowledgeSelfBlock: z.boolean().optional(),
})

export const accessRuleParamsSchema = z.object({
  accountId: z.string().uuid(),
  zoneId: z.string().min(1).max(64),
  ruleId: z.string().min(1).max(64),
})

export const PURGE_SCOPES = ['everything', 'files', 'hosts', 'tags', 'prefixes'] as const

export const purgeSchema = z
  .object({
    scope: z.enum(PURGE_SCOPES),
    values: z.array(z.string().min(1).max(2048)).max(30).optional(),
    /**
     * `everything` sends every subsequent request straight to the origin, so it
     * cannot be triggered by an under-specified body — the caller must say so.
     */
    confirmPurgeEverything: z.boolean().optional(),
  })
  .refine((v) => v.scope !== 'everything' || v.confirmPurgeEverything === true, {
    path: ['confirmPurgeEverything'],
    message: 'Purging the whole zone requires confirmPurgeEverything: true',
  })
  .refine((v) => v.scope === 'everything' || (v.values?.length ?? 0) > 0, {
    path: ['values'],
    message: 'this purge scope needs at least one value',
  })
