import { errors } from '../../lib/errors.js'
import { cfFetch, cfGet, invalidateAccountCache } from './client.js'
import type { CloudflareAccountRef } from './service.js'

/**
 * CLOUDFLARE C4 — IP Access Rules.
 *
 * Not the ruleset engine: this is Cloudflare's separate (and still current)
 * IP/ASN/country allow-block list, which is the right tool for "block this
 * address" and the wrong one for anything conditional. It lives beside
 * `firewall.ts` rather than inside it because the two have different shapes,
 * different endpoints and different failure modes.
 *
 * The guard here is the one specific to a list keyed by client identity: locking
 * *yourself* out. A block rule matching the caller's own address is refused unless
 * acknowledged — the request that creates it succeeds, and every request after it
 * fails, which is a support ticket rather than an error message.
 */

export const ACCESS_MODES = ['block', 'challenge', 'js_challenge', 'managed_challenge', 'whitelist'] as const
export type AccessMode = (typeof ACCESS_MODES)[number]

export const ACCESS_TARGETS = ['ip', 'ip6', 'ip_range', 'asn', 'country'] as const
export type AccessTarget = (typeof ACCESS_TARGETS)[number]

/** Modes that stop or interrupt a request — the ones that can lock you out. */
const RESTRICTIVE: AccessMode[] = ['block', 'challenge', 'js_challenge', 'managed_challenge']

export interface CfAccessRule {
  id: string
  mode: string
  target: string
  value: string
  notes: string | null
  createdOn: string | null
  modifiedOn: string | null
  /** where the rule lives: this zone, or the whole account */
  scope: string
  /** account-scoped rules are visible on a zone but not editable from it */
  editable: boolean
}

interface RawAccessRule {
  id?: string
  mode?: string
  notes?: string
  created_on?: string
  modified_on?: string
  configuration?: { target?: string; value?: string }
  scope?: { type?: string }
}

function normalize(raw: RawAccessRule): CfAccessRule {
  const scope = raw.scope?.type ?? 'zone'
  return {
    id: raw.id ?? '',
    mode: raw.mode ?? 'unknown',
    target: raw.configuration?.target ?? 'unknown',
    value: raw.configuration?.value ?? '',
    notes: raw.notes ?? null,
    createdOn: raw.created_on ?? null,
    modifiedOn: raw.modified_on ?? null,
    scope,
    editable: scope === 'zone',
  }
}

// ---- self-lockout detection ----------------------------------------------------------------------

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let out = 0
  for (const part of parts) {
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255) return null
    out = out * 256 + n
  }
  return out
}

/**
 * Does this rule match the address the request came from? Only IPv4 ranges are
 * computed — Cloudflare's access rules accept /16 and /24 only — and anything not
 * understood answers "no", because a false positive here blocks a legitimate save.
 */
export function matchesClient(target: string, value: string, clientIp: string): boolean {
  const ip = (clientIp || '').replace(/^::ffff:/, '')
  if (!ip) return false
  if (target === 'ip' || target === 'ip6') return value === ip
  if (target === 'ip_range') {
    const [network, bitsRaw] = value.split('/')
    const bits = Number(bitsRaw)
    if (!network || !Number.isInteger(bits) || bits < 1 || bits > 32) return false
    const netInt = ipv4ToInt(network)
    const ipInt = ipv4ToInt(ip)
    if (netInt === null || ipInt === null) return false
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
    return (netInt & mask) === (ipInt & mask)
  }
  // ASN and country cannot be resolved from an address without a lookup we do not
  // have; guessing would refuse valid rules, so they are not guarded.
  return false
}

// ---- reads ----------------------------------------------------------------------------------------

export interface ListAccessRulesArgs {
  page?: number
  perPage?: number
  mode?: string
  target?: string
  search?: string
  refresh?: boolean
}

export async function listAccessRules(
  ref: CloudflareAccountRef,
  zoneId: string,
  args: ListAccessRulesArgs = {},
): Promise<{ items: CfAccessRule[]; page: number; perPage: number; total: number; totalPages: number }> {
  const page = args.page ?? 1
  const perPage = args.perPage ?? 50
  const query = new URLSearchParams({ page: String(page), per_page: String(perPage) })
  if (args.mode) query.set('mode', args.mode)
  if (args.target) query.set('configuration.target', args.target)
  if (args.search) query.set('configuration.value', args.search)

  const res = await cfGet<RawAccessRule[]>(
    ref.ctx,
    `/zones/${encodeURIComponent(zoneId)}/firewall/access_rules/rules?${query.toString()}`,
    { refresh: args.refresh },
  )
  return {
    items: (res.result ?? []).map(normalize),
    page: res.info?.page ?? page,
    perPage: res.info?.perPage ?? perPage,
    total: res.info?.total ?? res.result?.length ?? 0,
    totalPages: res.info?.totalPages ?? 1,
  }
}

// ---- writes ---------------------------------------------------------------------------------------

export interface CreateAccessRuleInput {
  mode: AccessMode
  target: AccessTarget
  value: string
  notes?: string
  /** proceed with a rule that matches the address this request came from */
  acknowledgeSelfBlock?: boolean
}

export async function createAccessRule(
  ref: CloudflareAccountRef,
  zoneId: string,
  input: CreateAccessRuleInput,
  clientIp: string,
): Promise<CfAccessRule> {
  if (
    RESTRICTIVE.includes(input.mode) &&
    matchesClient(input.target, input.value, clientIp) &&
    input.acknowledgeSelfBlock !== true
  ) {
    throw errors.conflict(
      'rule_blocks_you',
      `This rule matches the address you are connecting from (${clientIp}). Saving it locks you out of the site — and, if you administer it from here, out of fixing it.`,
      { clientIp, target: input.target, value: input.value },
    )
  }

  const res = await cfFetch<RawAccessRule>(
    ref.ctx,
    `/zones/${encodeURIComponent(zoneId)}/firewall/access_rules/rules`,
    {
      method: 'POST',
      body: {
        mode: input.mode,
        configuration: { target: input.target, value: input.value },
        notes: input.notes ?? '',
      },
    },
  )
  await invalidateAccountCache(ref.ctx.accountId)
  if (!res.result) throw errors.badRequest('cloudflare_empty_result', 'Cloudflare accepted the rule but returned nothing')
  return normalize(res.result)
}

export async function deleteAccessRule(
  ref: CloudflareAccountRef,
  zoneId: string,
  ruleId: string,
): Promise<void> {
  await cfFetch(
    ref.ctx,
    `/zones/${encodeURIComponent(zoneId)}/firewall/access_rules/rules/${encodeURIComponent(ruleId)}`,
    { method: 'DELETE' },
  )
  await invalidateAccountCache(ref.ctx.accountId)
}
