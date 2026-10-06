import { z } from 'zod'
import { config } from '../../config.js'
import { errors } from '../../lib/errors.js'
import { getZoneAnalytics } from '../cloudflare/analytics.js'
import { listDnsRecords } from '../cloudflare/dns.js'
import { listRulePhases } from '../cloudflare/firewall.js'
import {
  listCloudflareAccounts,
  listZones,
  resolveCloudflareAccount,
  type CloudflareAccountRef,
} from '../cloudflare/service.js'
import { getZoneSettings } from '../cloudflare/settings.js'
import { getZoneSsl } from '../cloudflare/ssl.js'
import { getZoneThreats } from '../cloudflare/threats.js'
import type { AssistantTool, ToolContext } from './tools.js'

/**
 * CLOUDFLARE C1–C4 × PLAN_9 — the edge, in the model's hands
 * (`docs/AI_ASSISTANT_TOOLS.md` §10.3 Wave 5).
 *
 * Cloudflare was a zero-coverage module with four shipped read surfaces, and it sits in the
 * one place where "the application is fine and users cannot reach it" gets decided: DNS
 * pointing somewhere else, a firewall rule blocking a country, a certificate, a cache. The
 * origin tools already reach everything behind the edge and nothing at it.
 *
 * Two properties shape every tool here, and neither applies to the rest of the tool set:
 *
 *  1. **These calls leave our infrastructure.** They spend the customer's Cloudflare API
 *     budget, so every one goes through the shipped `cfCached`/`consumeBudget` path exactly
 *     as the UI does — never with `refresh`, which is a button a human presses, not a
 *     decision a model should make on their behalf.
 *  2. **Reads only, and the writes are not "later".** C4 firewall writes require the version
 *     they were read at, refuse a catch-all block and refuse a rule that would lock the
 *     caller out — a model proposing edge writes would have to reproduce that whole guard
 *     chain, and a wrong one takes a site down for everyone. §8's line holds here.
 */

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
})

const clampLimit = (value: number | undefined, fallback = 20): number =>
  Math.min(value ?? fallback, config.ASSISTANT_MAX_TOOL_RESULTS)

const limitSchema = z.coerce.number().int().min(1).transform((n) => Math.min(n, 1_000)).optional()

const RANGES = ['1h', '6h', '24h', '7d', '30d'] as const
const zoneRef = { type: 'string', description: 'the zone, by domain name (example.com) or zone id' }
const rangeField = { type: 'string', enum: [...RANGES], description: 'window to read (default 24h)' }

interface ResolvedZone {
  ref: CloudflareAccountRef
  zoneId: string
  name: string
  plan: string
  status: string
}

/**
 * A model says "example.com", never a 32-character zone id, and a workspace may have several
 * Cloudflare accounts connected. Zone listings are cached by the shipped client, so walking
 * the accounts costs one warm read each rather than a call per guess.
 */
async function resolveZone(ctx: ToolContext, ref: string): Promise<ResolvedZone> {
  const accounts = await listCloudflareAccounts(ctx.workspaceId)
  if (accounts.length === 0) throw errors.badRequest('no_cloudflare_account', 'No Cloudflare account is connected to this workspace')
  const needle = ref.trim().toLowerCase()
  for (const account of accounts) {
    const resolved = await resolveCloudflareAccount(ctx.workspaceId, account.id).catch(() => null)
    if (!resolved) continue
    const { items } = await listZones(resolved, { perPage: 200 }).catch(() => ({ items: [] }))
    const zone =
      items.find((z) => z.id === ref) ??
      items.find((z) => z.name.toLowerCase() === needle) ??
      // a hostname belongs to the zone that is its longest suffix — app.example.com → example.com
      items
        .filter((z) => needle.endsWith(`.${z.name.toLowerCase()}`))
        .sort((a, b) => b.name.length - a.name.length)[0]
    if (zone) return { ref: resolved, zoneId: zone.id, name: zone.name, plan: zone.plan, status: zone.status }
  }
  throw errors.notFound('cloudflare_zone', ref)
}

const zoneCitation = (zone: { zoneId: string; name: string }, tab: string) => [
  {
    kind: 'metric' as const,
    label: zone.name,
    href: `/cloudflare/${zone.zoneId}${tab ? `?tab=${tab}` : ''}`,
    resourceId: zone.zoneId,
  },
]

// ---- zones ------------------------------------------------------------------------------------

const listCloudflareZonesInput = z.object({ q: z.string().max(200).optional(), limit: limitSchema })

const listCloudflareZones: AssistantTool<z.infer<typeof listCloudflareZonesInput>> = {
  name: 'listCloudflareZones',
  description:
    'The Cloudflare zones (domains) this workspace can see, with each zone\'s status, plan, whether it is paused, and its nameservers. ' +
    'Use this to find the exact zone name to pass to the other Cloudflare tools, and to answer "is this domain even on Cloudflare".',
  risk: 'read',
  input: listCloudflareZonesInput,
  parameters: objectSchema({
    q: { type: 'string', description: 'match part of a domain name' },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: config.ASSISTANT_MAX_TOOL_RESULTS,
      description: 'how many zones to return (default 20)',
    },
  }),
  async run(ctx, input) {
    const accounts = await listCloudflareAccounts(ctx.workspaceId)
    if (accounts.length === 0) {
      return { total: 0, items: [], note: 'No Cloudflare account is connected to this workspace, so there are no zones to read.' }
    }
    const limit = clampLimit(input.limit)
    const items: Array<Record<string, unknown>> = []
    for (const account of accounts) {
      const ref = await resolveCloudflareAccount(ctx.workspaceId, account.id).catch(() => null)
      if (!ref) continue
      const page = await listZones(ref, { perPage: 100, search: input.q }).catch(() => ({ items: [] }))
      for (const zone of page.items) {
        items.push({
          id: zone.id,
          name: zone.name,
          account: account.name,
          status: zone.status,
          // a paused zone serves from the origin with the edge switched off, which looks
          // like "Cloudflare is doing nothing" because it is
          paused: zone.paused,
          plan: zone.plan,
          type: zone.type,
          developmentMode: zone.developmentMode,
          nameServers: zone.nameServers,
        })
      }
    }
    return { total: items.length, items: items.slice(0, limit), ...(items.length > limit ? { truncated: true } : {}) }
  },
  cite: () => [{ kind: 'metric', label: 'Cloudflare zones', href: '/cloudflare' }],
}

// ---- DNS ---------------------------------------------------------------------------------------

const listCloudflareDnsInput = z.object({
  zone: z.string().min(1).max(253),
  type: z.string().max(10).optional(),
  name: z.string().max(253).optional(),
  limit: limitSchema,
})

const listCloudflareDns: AssistantTool<z.infer<typeof listCloudflareDnsInput>> = {
  name: 'listCloudflareDnsRecords',
  description:
    'The DNS records on one Cloudflare zone: type, name, content, TTL and whether the record is proxied through Cloudflare. ' +
    'This is what answers "where does this hostname actually point" and "is it going through the edge or straight to the origin". ' +
    'Records the platform published for an application are labelled as managed.',
  risk: 'read',
  input: listCloudflareDnsInput,
  parameters: objectSchema(
    {
      zone: zoneRef,
      type: { type: 'string', description: 'only this record type, e.g. A, AAAA, CNAME, TXT, MX' },
      name: { type: 'string', description: 'only records for this exact hostname' },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: config.ASSISTANT_MAX_TOOL_RESULTS,
        description: 'how many records to return (default 20)',
      },
    },
    ['zone'],
  ),
  async run(ctx, input) {
    const zone = await resolveZone(ctx, input.zone)
    const limit = clampLimit(input.limit)
    const page = await listDnsRecords(zone.ref, zone.zoneId, {
      perPage: Math.min(limit, 100),
      type: input.type,
      name: input.name,
    })
    const rows = page.items ?? []
    return {
      zone: { id: zone.zoneId, name: zone.name },
      total: rows.length,
      items: rows.slice(0, limit).map((record) => ({
        id: record.id,
        type: record.type,
        name: record.name,
        content: record.content,
        // proxied = through the edge; unproxied is DNS only, which is why a zone can be
        // "on Cloudflare" and still serve straight from the origin
        proxied: record.proxied,
        ttl: record.ttl,
        // set when the platform published this record for an application domain
        managedBy: record.managedBy?.domain ?? null,
      })),
    }
  },
  cite: (_input, output) => zoneCitation((output as { zone: { zoneId: string; name: string } }).zone ?? { zoneId: '', name: 'zone' }, 'dns'),
}

// ---- traffic ------------------------------------------------------------------------------------

const getCloudflareTrafficInput = z.object({
  zone: z.string().min(1).max(253),
  range: z.enum(RANGES).optional(),
  dimension: z.enum(['time', 'status', 'country', 'path', 'host', 'referer', 'cache']).optional(),
  host: z.string().max(253).optional(),
})

const getCloudflareTraffic: AssistantTool<z.infer<typeof getCloudflareTrafficInput>> = {
  name: 'getCloudflareTraffic',
  description:
    'Edge traffic for one zone: requests, bytes, cached share, threats and unique visitors over a window, broken down by a dimension you choose — ' +
    'over time, by response status, country, path, host, referer or cache outcome. ' +
    'This is traffic as CLOUDFLARE saw it, which is everything that reached the edge; the origin only ever saw what the edge passed through, ' +
    'so a gap between the two is cache or a block, not lost traffic.',
  risk: 'read',
  input: getCloudflareTrafficInput,
  parameters: objectSchema(
    {
      zone: zoneRef,
      range: rangeField,
      dimension: {
        type: 'string',
        enum: ['time', 'status', 'country', 'path', 'host', 'referer', 'cache'],
        description: 'how to break the traffic down (default time)',
      },
      host: { type: 'string', description: 'restrict to one hostname inside the zone' },
    },
    ['zone'],
  ),
  async run(ctx, input) {
    const zone = await resolveZone(ctx, input.zone)
    const analytics = await getZoneAnalytics(zone.ref, zone.zoneId, {
      range: input.range ?? '24h',
      dimension: input.dimension ?? 'time',
      host: input.host,
    })
    return {
      zone: { id: zone.zoneId, name: zone.name, plan: zone.plan },
      // the window Cloudflare actually answered for: the plan caps retention and
      // granularity, and C3 clamps rather than failing — reporting the asked-for range
      // would misdate every number below
      ...analytics,
      note:
        'Cloudflare samples analytics on some plans; the figures here are already un-sampled by the platform. ' +
        'Requests counted at the edge include cached responses the origin never saw.',
    }
  },
  cite: (_input, output) => zoneCitation((output as { zone: { zoneId: string; name: string } }).zone, 'analytics'),
}

// ---- threats -------------------------------------------------------------------------------------

const getCloudflareThreatsInput = z.object({
  zone: z.string().min(1).max(253),
  range: z.enum(RANGES).optional(),
  limit: limitSchema,
})

const getCloudflareThreats: AssistantTool<z.infer<typeof getCloudflareThreatsInput>> = {
  name: 'getCloudflareThreats',
  description:
    'What the Cloudflare firewall did to traffic on one zone: how many requests were blocked, challenged or skipped, grouped by the rule that acted, ' +
    'by country, host and source (WAF, rate limit, IP access rule, …). ' +
    'Read this before concluding an application is down for users: a managed rule blocking a country, or a rate limit catching a real client, ' +
    'looks exactly like an outage to the person affected and like silence at the origin.',
  risk: 'read',
  input: getCloudflareThreatsInput,
  parameters: objectSchema(
    {
      zone: zoneRef,
      range: rangeField,
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: config.ASSISTANT_MAX_TOOL_RESULTS,
        description: 'how many grouped rows to return (default 20)',
      },
    },
    ['zone'],
  ),
  async run(ctx, input) {
    const zone = await resolveZone(ctx, input.zone)
    const threats = await getZoneThreats(zone.ref, zone.zoneId, {
      range: input.range ?? '24h',
      mode: 'grouped',
      limit: clampLimit(input.limit),
    })
    return { zone: { id: zone.zoneId, name: zone.name, plan: zone.plan }, ...threats }
  },
  cite: (_input, output) => zoneCitation((output as { zone: { zoneId: string; name: string } }).zone, 'threats'),
}

// ---- firewall rules --------------------------------------------------------------------------------

const listCloudflareFirewallRulesInput = z.object({ zone: z.string().min(1).max(253) })

const listCloudflareFirewallRules: AssistantTool<z.infer<typeof listCloudflareFirewallRulesInput>> = {
  name: 'listCloudflareFirewallRules',
  description:
    'The firewall rules configured on one zone, by phase: custom rules, rate limiting, and the managed rulesets with whatever overrides are applied. ' +
    'Each rule carries its expression, action and whether it is enabled. ' +
    'Pair it with getCloudflareThreats — that says what fired, this says what could fire and in what order.',
  risk: 'read',
  input: listCloudflareFirewallRulesInput,
  parameters: objectSchema({ zone: zoneRef }, ['zone']),
  async run(ctx, input) {
    const zone = await resolveZone(ctx, input.zone)
    const { phases } = await listRulePhases(zone.ref, zone.zoneId)
    return {
      zone: { id: zone.zoneId, name: zone.name },
      phases: phases.map((phase) => {
        const p = phase as unknown as {
          phase: string
          rules?: Array<Record<string, unknown>>
          writable?: boolean
          version?: string | null
        }
        return {
          phase: p.phase,
          writable: p.writable ?? null,
          rules: (p.rules ?? []).map((rule) => ({
            id: rule.id ?? null,
            description: rule.description ?? null,
            action: rule.action ?? null,
            expression: rule.expression ?? null,
            enabled: rule.enabled ?? null,
          })),
        }
      }),
      note:
        'Rules are evaluated in the order listed within a phase, and the phases run in Cloudflare\'s own order — ' +
        'an earlier terminating action means a later rule never sees the request.',
    }
  },
  cite: (_input, output) => zoneCitation((output as { zone: { zoneId: string; name: string } }).zone, 'firewall'),
}

// ---- zone settings + certificates -------------------------------------------------------------

const zoneOnlyInput = z.object({ zone: z.string().min(1).max(253) })

const getCloudflareZoneSettings: AssistantTool<z.infer<typeof zoneOnlyInput>> = {
  name: 'getCloudflareZoneSettings',
  description:
    'How one Cloudflare zone is configured: cache level and browser TTL, development mode, minification and compression, security level, ' +
    'bot and challenge settings, HSTS — each with its current value, when it last changed and whether the zone\'s plan lets it be edited. ' +
    'This is where "the site is serving stale content" and "everyone is getting a challenge page" are decided. ' +
    'development_mode ON means the cache is bypassed and it switches itself back off.',
  risk: 'read',
  input: zoneOnlyInput,
  parameters: objectSchema({ zone: zoneRef }, ['zone']),
  async run(ctx, input) {
    const zone = await resolveZone(ctx, input.zone)
    const { items } = await getZoneSettings(zone.ref, zone.zoneId)
    return {
      zone: { zoneId: zone.zoneId, name: zone.name, plan: zone.plan, status: zone.status },
      total: items.length,
      items: items.map((item) => ({
        id: item.id,
        label: item.label,
        group: item.group,
        value: item.value,
        // false = the plan does not include this setting; it is shown because its value
        // still applies, and it explains why nobody could change it
        editable: item.editable,
        modifiedOn: item.modifiedOn,
        ...(item.timeRemaining !== undefined ? { secondsUntilItTurnsOff: item.timeRemaining } : {}),
      })),
      note: 'Only the curated settings this platform manages are listed. A setting Cloudflare did not return does not exist on this zone or plan.',
    }
  },
  cite: (_input, output) => zoneCitation((output as { zone: { zoneId: string; name: string } }).zone, 'cache'),
}

const getCloudflareSsl: AssistantTool<z.infer<typeof zoneOnlyInput>> = {
  name: 'getCloudflareSsl',
  description:
    'TLS for one Cloudflare zone: the encryption mode (off, flexible, full, strict), the minimum TLS version, whether HTTP is redirected, ' +
    'and every certificate pack — hosts covered, issuing authority, status, and days until it expires. ' +
    'Use it for certificate errors, redirect loops (flexible mode in front of an origin that redirects to HTTPS is the classic one) ' +
    'and "is the certificate about to expire". Parts the API token may not read are named rather than shown as empty.',
  risk: 'read',
  input: zoneOnlyInput,
  parameters: objectSchema({ zone: zoneRef }, ['zone']),
  async run(ctx, input) {
    const zone = await resolveZone(ctx, input.zone)
    const ssl = await getZoneSsl(zone.ref, zone.zoneId)
    const packs = ssl.certificatePacks
    const expiring = (packs ?? []).filter((pack) => pack.daysToExpiry !== null && pack.daysToExpiry <= 14)
    return {
      zone: { zoneId: zone.zoneId, name: zone.name, plan: zone.plan, status: zone.status },
      mode: ssl.mode,
      minTlsVersion: ssl.minTlsVersion,
      alwaysUseHttps: ssl.alwaysUseHttps,
      universalSslEnabled: ssl.universalSslEnabled,
      // null = this token could not read certificates, which is NOT "there are none"
      certificatePacks: packs,
      verification: ssl.verification,
      unavailable: ssl.unavailable,
      ...(expiring.length > 0
        ? {
            note: `${expiring.length} certificate pack${expiring.length === 1 ? '' : 's'} expire${expiring.length === 1 ? 's' : ''} within 14 days or already ${expiring.length === 1 ? 'has' : 'have'} (negative days = expired).`,
          }
        : ssl.unavailable.length > 0
          ? { note: 'Some parts could not be read with this API token — see "unavailable". A null there means "not readable", never "not configured".' }
          : {}),
    }
  },
  cite: (_input, output) => zoneCitation((output as { zone: { zoneId: string; name: string } }).zone, 'ssl'),
}

export const ASSISTANT_CLOUDFLARE_TOOLS: AssistantTool<never>[] = [
  listCloudflareZones,
  listCloudflareDns,
  getCloudflareTraffic,
  getCloudflareThreats,
  listCloudflareFirewallRules,
  getCloudflareZoneSettings,
  getCloudflareSsl,
] as unknown as AssistantTool<never>[]
