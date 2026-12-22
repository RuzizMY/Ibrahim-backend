import { and, desc, eq } from 'drizzle-orm'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { cloudAccounts } from '../../db/schema/cloud-accounts.js'
import { errors } from '../../lib/errors.js'
import { isConnectedAccount, loadAccountSecrets, type CloudAccountRow } from '../cloud-accounts/service.js'
import { cfGet, isScopeDenied, type CfContext } from './client.js'
import { cfGraphql, gqlLiteral } from './graphql.js'

/**
 * CLOUDFLARE C0 — account resolution and the capability matrix.
 *
 * A "Cloudflare connection" is not its own entity: it is a `cloud_accounts` row
 * with provider='cloudflare', config.accountId and a vault-held apiToken. This
 * module is the only place that turns such a row into a usable `CfContext`.
 */

// ---- account resolution -----------------------------------------------------------------------

export interface CloudflareAccountRef {
  row: CloudAccountRow
  ctx: CfContext
}

/** Workspace-scoped Cloudflare accounts, newest first. */
export async function listCloudflareAccounts(workspaceId: string): Promise<CloudAccountRow[]> {
  return db
    .select()
    .from(cloudAccounts)
    .where(and(eq(cloudAccounts.workspaceId, workspaceId), eq(cloudAccounts.provider, 'cloudflare')))
    .orderBy(desc(cloudAccounts.createdAt))
}

/**
 * Resolve a cloud account into a Cloudflare call context, or fail with the same
 * error codes the shipped domain-publish path already uses (`wrong_provider`,
 * `missing_credentials`) so both surfaces read identically to the UI.
 */
export async function resolveCloudflareAccount(workspaceId: string, accountId: string): Promise<CloudflareAccountRef> {
  const [row] = await db
    .select()
    .from(cloudAccounts)
    .where(and(eq(cloudAccounts.id, accountId), eq(cloudAccounts.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('cloud_account', accountId)
  if (row.provider !== 'cloudflare') {
    throw errors.badRequest('wrong_provider', `"${row.name}" is a ${row.provider} account, not Cloudflare`)
  }

  const cfAccountId = (row.config as Record<string, string>).accountId
  if (!cfAccountId) {
    throw errors.badRequest('missing_config', `"${row.name}" has no Cloudflare account id configured`)
  }

  const secrets = await loadAccountSecrets(row.id)
  const token = secrets.apiToken
  if (!token) throw errors.badRequest('missing_credentials', `"${row.name}" has no API token stored`)

  return { row, ctx: { accountId: row.id, cfAccountId, token, oauth: isConnectedAccount(row) } }
}

// ---- capabilities -----------------------------------------------------------------------------

/**
 * Cloudflare has **no scope-introspection endpoint for scoped API tokens**:
 * `/user/tokens/verify` reports only that a token is live, and `/user/tokens/:id`
 * needs a user-owned (not scoped) credential. So capability is measured, not read
 * — one cheap call per capability, and a 403 means "this token cannot do it".
 *
 * `unknown` is a first-class answer. A write capability cannot be probed without
 * writing, and a phase that has not shipped yet does not probe at all; the UI says
 * "not checked" instead of inventing a green tick.
 */
export type ProbeState = 'ok' | 'denied' | 'error' | 'unknown'

export const CAPABILITY_KEYS = [
  'account',
  'zones',
  'dns',
  'zoneSettings',
  'firewall',
  'cachePurge',
  'analytics',
  'logs',
  'healthChecks',
] as const
export type CapabilityKey = (typeof CAPABILITY_KEYS)[number]

export interface CapabilityProbe {
  state: ProbeState
  /** the Cloudflare token permission to grant when `denied` */
  permission: string
  /** what this capability unlocks, for the Settings checklist */
  label: string
  message: string | null
}

export interface CloudflareCapabilities {
  accountId: string
  cfAccountId: string
  accountName: string | null
  tokenValid: boolean
  /** active | disabled | expired — from /user/tokens/verify */
  tokenStatus: string | null
  /** why the verify call failed, when it did — the token is wrong, not the account */
  tokenError: string | null
  zoneCount: number | null
  /** zone the zone-level probes ran against; null = account-level probes only */
  probedZoneId: string | null
  probes: Record<CapabilityKey, CapabilityProbe>
  checkedAt: string
}

const PROBE_META: Record<CapabilityKey, { permission: string; label: string }> = {
  account: { permission: 'Account Settings:Read', label: 'Read the account' },
  zones: { permission: 'Zone:Read', label: 'List zones' },
  dns: { permission: 'DNS:Read (DNS:Edit to change records)', label: 'Read DNS records' },
  zoneSettings: { permission: 'Zone Settings:Read (…:Edit to change them)', label: 'Read zone settings' },
  firewall: { permission: 'Firewall Services:Read (…:Edit to change rules)', label: 'Read firewall rules' },
  cachePurge: { permission: 'Cache Purge:Purge', label: 'Purge cache' },
  analytics: { permission: 'Analytics:Read', label: 'Read traffic analytics' },
  logs: { permission: 'Logs:Read', label: 'Read edge logs (Logpush)' },
  healthChecks: { permission: 'Health Checks:Read', label: 'Read health checks' },
}

function probe(key: CapabilityKey, state: ProbeState, message: string | null = null): CapabilityProbe {
  return { state, message, permission: PROBE_META[key].permission, label: PROBE_META[key].label }
}

/** One probe call: `ok` on success, `denied` on a 403, `error` on anything else. */
async function runProbe(key: CapabilityKey, call: () => Promise<unknown>): Promise<CapabilityProbe> {
  try {
    await call()
    return probe(key, 'ok')
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return probe(key, isScopeDenied(err) ? 'denied' : 'error', message)
  }
}

interface TokenVerifyResult {
  id?: string
  status?: string
}

interface AccountResult {
  id?: string
  name?: string
}

interface ZoneStub {
  id: string
}

/**
 * Is the credential live? `/user/tokens/verify` answers only for API tokens, so an
 * OAuth access token is checked by reading its account: an answer, or a refusal over
 * one missing permission, both mean Cloudflare accepted the token itself.
 */
async function readTokenStatus(ctx: CfContext, opts: { ttlMs?: number; refresh?: boolean }): Promise<string | null> {
  if (!ctx.oauth) return (await cfGet<TokenVerifyResult>(ctx, '/user/tokens/verify', opts)).result?.status ?? null
  try {
    await cfGet(ctx, `/accounts/${encodeURIComponent(ctx.cfAccountId)}`, opts)
  } catch (err) {
    if (!isScopeDenied(err)) throw err
  }
  return 'active'
}

/**
 * Probe what the stored token can actually do. Account-level probes always run;
 * zone-level probes need a zone, so pass one (the UI passes the selected zone).
 * Results are cached for CLOUDFLARE_CAPABILITY_TTL_MS through the client's read
 * cache, so re-opening the Settings tab does not re-spend the budget.
 */
export async function probeCapabilities(
  ref: CloudflareAccountRef,
  opts: { zoneId?: string; refresh?: boolean } = {},
): Promise<CloudflareCapabilities> {
  const { ctx } = ref
  const ttlMs = config.CLOUDFLARE_CAPABILITY_TTL_MS
  const refresh = opts.refresh ?? false

  // Token liveness first — every other probe is noise if the token is dead.
  let tokenValid = false
  let tokenStatus: string | null = null
  let tokenError: string | null = null
  try {
    tokenStatus = await readTokenStatus(ctx, { ttlMs, refresh })
    tokenValid = tokenStatus === 'active'
  } catch (err) {
    tokenError = err instanceof Error ? err.message : String(err)
  }

  const probes = Object.fromEntries(CAPABILITY_KEYS.map((k) => [k, probe(k, 'unknown')])) as Record<
    CapabilityKey,
    CapabilityProbe
  >

  if (!tokenValid) {
    return {
      accountId: ref.row.id,
      cfAccountId: ctx.cfAccountId,
      accountName: null,
      tokenValid: false,
      tokenStatus,
      tokenError,
      zoneCount: null,
      probedZoneId: null,
      probes,
      checkedAt: new Date().toISOString(),
    }
  }

  let accountName: string | null = null
  let zoneCount: number | null = null

  probes.account = await runProbe('account', async () => {
    const res = await cfGet<AccountResult>(ctx, `/accounts/${encodeURIComponent(ctx.cfAccountId)}`, { ttlMs, refresh })
    accountName = res.result?.name ?? null
  })

  probes.zones = await runProbe('zones', async () => {
    const res = await cfGet<ZoneStub[]>(
      ctx,
      `/zones?account.id=${encodeURIComponent(ctx.cfAccountId)}&per_page=1`,
      { ttlMs, refresh },
    )
    zoneCount = res.info?.total ?? res.result?.length ?? null
  })

  // Zone-level probes need a subject. Without one the account is still usable —
  // the UI just shows "not checked" until a zone is picked.
  const zoneId = opts.zoneId
  if (zoneId) {
    probes.dns = await runProbe('dns', () =>
      cfGet(ctx, `/zones/${encodeURIComponent(zoneId)}/dns_records?per_page=1`, { ttlMs, refresh }),
    )
    probes.zoneSettings = await runProbe('zoneSettings', () =>
      cfGet(ctx, `/zones/${encodeURIComponent(zoneId)}/settings`, { ttlMs, refresh }),
    )
    probes.firewall = await runProbe('firewall', () =>
      cfGet(ctx, `/zones/${encodeURIComponent(zoneId)}/rulesets`, { ttlMs, refresh }),
    )
    // C3: analytics lives behind GraphQL and its own permission, so it is probed
    // with the cheapest possible query rather than assumed from the REST probes.
    probes.analytics = await runProbe('analytics', () =>
      cfGraphql(
        ctx,
        `query IbrahimAnalyticsProbe {
  viewer {
    zones(filter: { zoneTag: ${gqlLiteral(zoneId)} }) {
      httpRequestsAdaptiveGroups(limit: 1, filter: { datetime_geq: ${gqlLiteral(
        new Date(Date.now() - 3_600_000).toISOString(),
      )} }) {
        count
      }
    }
  }
}`,
        {},
        { cacheId: `probe:analytics:${zoneId}`, ttlMs, refresh },
      ),
    )
  }

  return {
    accountId: ref.row.id,
    cfAccountId: ctx.cfAccountId,
    accountName,
    tokenValid,
    tokenStatus,
    tokenError,
    zoneCount,
    probedZoneId: zoneId ?? null,
    probes,
    checkedAt: new Date().toISOString(),
  }
}

// ---- zones ------------------------------------------------------------------------------------

/** Cloudflare's zone object, reduced to what the platform renders. */
export interface CfZone {
  id: string
  name: string
  status: string
  paused: boolean
  type: string
  plan: string
  planId: string | null
  nameServers: string[]
  originalNameServers: string[]
  developmentMode: number
  createdOn: string | null
  activatedOn: string | null
  modifiedOn: string | null
  permissions: string[]
}

interface RawZone {
  id: string
  name: string
  status?: string
  paused?: boolean
  type?: string
  plan?: { name?: string; id?: string }
  name_servers?: string[]
  original_name_servers?: string[]
  development_mode?: number
  created_on?: string
  activated_on?: string
  modified_on?: string
  permissions?: string[]
}

export function normalizeZone(raw: RawZone): CfZone {
  return {
    id: raw.id,
    name: raw.name,
    status: raw.status ?? 'unknown',
    paused: raw.paused ?? false,
    type: raw.type ?? 'full',
    plan: raw.plan?.name ?? 'unknown',
    planId: raw.plan?.id ?? null,
    nameServers: raw.name_servers ?? [],
    originalNameServers: raw.original_name_servers ?? [],
    developmentMode: raw.development_mode ?? 0,
    createdOn: raw.created_on ?? null,
    activatedOn: raw.activated_on ?? null,
    modifiedOn: raw.modified_on ?? null,
    permissions: raw.permissions ?? [],
  }
}

export interface ListZonesArgs {
  page?: number
  perPage?: number
  search?: string
  status?: string
  refresh?: boolean
}

export async function listZones(
  ref: CloudflareAccountRef,
  args: ListZonesArgs = {},
): Promise<{ items: CfZone[]; page: number; perPage: number; total: number; totalPages: number }> {
  const page = args.page ?? 1
  const perPage = args.perPage ?? 50
  const query = new URLSearchParams({
    'account.id': ref.ctx.cfAccountId,
    page: String(page),
    per_page: String(perPage),
  })
  if (args.search) query.set('name', `contains:${args.search}`)
  if (args.status) query.set('status', args.status)

  const res = await cfGet<RawZone[]>(ref.ctx, `/zones?${query.toString()}`, { refresh: args.refresh })
  return {
    items: (res.result ?? []).map(normalizeZone),
    page: res.info?.page ?? page,
    perPage: res.info?.perPage ?? perPage,
    total: res.info?.total ?? res.result?.length ?? 0,
    totalPages: res.info?.totalPages ?? 1,
  }
}

export async function getZone(ref: CloudflareAccountRef, zoneId: string, refresh = false): Promise<CfZone> {
  const res = await cfGet<RawZone>(ref.ctx, `/zones/${encodeURIComponent(zoneId)}`, { refresh })
  if (!res.result) throw errors.notFound('cloudflare_zone', zoneId)
  return normalizeZone(res.result)
}

/**
 * The zone that owns a hostname — longest suffix match, not a label count.
 * Mirrors the shipped `cloudflareZoneFor` in `applications/domains.ts`; C1 deletes
 * that copy and points it here.
 */
export async function zoneForHostname(ref: CloudflareAccountRef, hostname: string): Promise<CfZone | null> {
  const { items } = await listZones(ref, { perPage: 200 })
  return (
    items
      .filter((z) => hostname === z.name || hostname.endsWith(`.${z.name}`))
      .sort((a, b) => b.name.length - a.name.length)[0] ?? null
  )
}

// ---- health persistence -----------------------------------------------------------------------

/**
 * Reuse the shipped cloud-account health fields so a Cloudflare token that has
 * gone bad shows as `error` on /cloud and /settings without a second status model.
 */
export async function persistAccountHealth(accountId: string, ok: boolean, message: string): Promise<void> {
  await db
    .update(cloudAccounts)
    .set({
      status: ok ? 'connected' : 'error',
      statusMessage: message,
      lastCheckedAt: new Date().toISOString(),
    })
    .where(eq(cloudAccounts.id, accountId))
}

/** Cheap liveness check used by the verify route. */
export async function pingToken(ref: CloudflareAccountRef): Promise<{ ok: boolean; message: string }> {
  try {
    // never cached: this is what "Re-check" reports
    const status = await readTokenStatus(ref.ctx, { ttlMs: 0, refresh: true })
    const ok = status === 'active'
    return { ok, message: ok ? 'token active' : `token status: ${status ?? 'unknown'}` }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}
