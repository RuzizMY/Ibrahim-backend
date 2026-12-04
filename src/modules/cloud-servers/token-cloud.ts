import { randomBytes } from 'node:crypto'
import { config } from '../../config.js'
import { PRICE_CATALOG_VERSION, lookupServerPrice, monthlyOf, serverPrices } from '../capacity/prices.js'
import type { GrantCheck, ManagedInstance } from './aws-ec2.js'
import type { Capability, PriceQuote, SizeOption } from './driver.js'
import type { PreflightCheck, PreflightResult } from './preflight.js'

/**
 * docs/BARE_HOST.md C2 — the clouds a customer grants with ONE token (Linode, Hetzner,
 * Vultr). They share DigitalOcean's shape: a token that reaches the whole account, a
 * firewall made beside the server, tags/labels on everything, and a delete that re-reads
 * the server and refuses unless it carries BOTH the managed and this workspace's mark.
 * Each cloud is a `TokenCloudApi`; `driver.ts` adapts it to the shared ServerDriver seam.
 */

export class TokenCloudError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'TokenCloudError'
  }
}

export const tokenCloudMessage = (err: unknown): string => {
  const text = (err as { message?: string })?.message ?? String(err)
  return text.length > 400 ? `${text.slice(0, 400)}…` : text
}

export interface RestSpec {
  label: string
  base: string
  /** turns the provider's error body into one line */
  errorText(body: unknown, raw: string): string
  /** appended after the message, per status (a 403 means a missing scope, …) */
  hint?(status: number, message: string): string
}

/** One JSON call with the platform timeout; 204/empty → null. */
export async function rest<T>(spec: RestSpec, token: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown, headers?: Record<string, string>): Promise<T> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), config.CLOUD_PROVIDER_TIMEOUT_MS)
  let res: Response
  try {
    res = await fetch(`${spec.base.replace(/\/$/, '')}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(headers ?? {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    })
  } catch (err) {
    throw new TokenCloudError(0, `${spec.label} unreachable: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    clearTimeout(timer)
  }
  const raw = res.status === 204 ? '' : await res.text().catch(() => '')
  if (!res.ok) {
    let parsed: unknown = null
    try {
      parsed = JSON.parse(raw)
    } catch {
      /* not JSON */
    }
    const msg = spec.errorText(parsed, raw.slice(0, 300))
    throw new TokenCloudError(res.status, `${spec.label} ${res.status}: ${msg}${spec.hint?.(res.status, msg) ?? ''}`)
  }
  return (raw ? JSON.parse(raw) : null) as T
}

/** A probe per Test row — a failure is a failed check, never a throw. */
export async function probeAll(probes: Array<[id: string, label: string, run: () => Promise<string>]>): Promise<GrantCheck[]> {
  const out: GrantCheck[] = []
  for (const [id, label, run] of probes) {
    try {
      out.push({ id, label, ok: true, detail: await run() })
    } catch (err) {
      out.push({ id, label, ok: false, detail: tokenCloudMessage(err) })
    }
  }
  return out
}

/** Where a fact could not be read, the check says so — "unread" never passes. */
export interface TokenPreflightFacts {
  cloud: string
  region: string
  size: string
  account: { ok: boolean; detail: string; fix?: string } | null
  accountError: string | null
  /** a server-count limit where the provider publishes one; undefined = it does not */
  quota?: { used: number; limit: number; fix: string; unit?: 'servers' | 'vCPUs'; needed?: number; scope?: string } | null
  quotaError?: string | null
  /** null = unread, undefined = the provider does not sell this size at all */
  offered: { inRegion: boolean; regions: string[] } | null | undefined
  sizeError: string | null
  /** the image id the create will use; null = unread or missing */
  image: { id: string; label: string } | null
  imageError: string | null
  /** the plan's cloud-specific extras (Vultr's os id, …) */
  plan?: Record<string, string>
}

export function judgeTokenPreflight(f: TokenPreflightFacts, now = new Date()): PreflightResult {
  const checks: PreflightCheck[] = []
  checks.push(
    f.account
      ? { id: 'account', ok: f.account.ok, label: 'Account', detail: f.account.detail, ...(f.account.fix ? { fix: f.account.fix } : {}) }
      : { id: 'account', ok: false, label: 'Account', detail: `Could not read the ${f.cloud} account (${f.accountError ?? 'no answer'}).`, fix: `Run Test on the ${f.cloud} account — it names what is missing.` },
  )
  if (f.quota === null) {
    checks.push({ id: 'quota', ok: false, label: 'Quota', detail: `Could not read the quota (${f.quotaError ?? 'no answer'}). Nothing is created without it.` })
  } else if (f.quota) {
    const unit = f.quota.unit ?? 'servers'
    const needed = f.quota.needed ?? 1
    const after = f.quota.used + needed
    const ok = after <= f.quota.limit
    const where = f.quota.scope ? ` (${f.quota.scope})` : ''
    checks.push({
      id: 'quota',
      ok,
      label: unit === 'vCPUs' ? 'vCPU quota' : 'Server limit',
      detail: ok
        ? `${after} of ${f.quota.limit} ${unit} after this server${where}.`
        : `This server needs ${needed} ${unit}; ${f.quota.used} of the ${f.quota.limit} allowed are in use${where}.`,
      ...(ok ? {} : { fix: f.quota.fix }),
    })
  }
  if (f.offered === null) {
    checks.push({ id: 'offering', ok: false, label: 'Size', detail: `Could not read ${f.cloud}'s sizes (${f.sizeError ?? 'no answer'}).` })
  } else if (f.offered === undefined) {
    checks.push({ id: 'offering', ok: false, label: 'Size', detail: `${f.cloud} does not list ${f.size}.`, fix: 'Pick another size.' })
  } else {
    const ok = f.offered.inRegion
    checks.push({
      id: 'offering',
      ok,
      label: 'Size',
      detail: ok ? `${f.size} is sold in ${f.region}.` : `${f.size} is not sold in ${f.region} today.`,
      ...(ok ? {} : { fix: `Pick another size or region${f.offered.regions.length ? ` (sold in ${f.offered.regions.slice(0, 6).join(', ')})` : ''}.` }),
    })
  }
  checks.push(
    f.image
      ? { id: 'image', ok: true, label: 'Operating system', detail: `${f.image.label}.` }
      : { id: 'image', ok: false, label: 'Operating system', detail: `Could not find Ubuntu 24.04 in ${f.region} (${f.imageError ?? 'no answer'}).` },
  )
  const ok = checks.every((c) => c.ok)
  return {
    ok,
    checks,
    plan: ok && f.image ? { region: f.region, size: f.size, image: f.image.id, ...(f.plan ?? {}) } : null,
    checkedAt: now.toISOString(),
  }
}

/** The capability every token cloud shares: a failed read is denied; writes are proven by a create. */
export function tokenCapability(checks: GrantCheck[], proven: boolean, opts: { label: string; deniedMissing: (c: GrantCheck) => string; writes: string }): Capability {
  const failed = checks.find((c) => !c.ok)
  if (failed) return { state: 'denied', missing: opts.deniedMissing(failed), detail: `${failed.label}: ${failed.detail}` }
  return proven
    ? { state: 'ok', missing: null, detail: 'A server was already created with this token.' }
    : { state: 'unknown', missing: null, detail: `Every read works. ${opts.label} has no dry run, so ${opts.writes} are confirmed on the first create.` }
}

/** A catalog-priced size: one price in every region. */
export function flatPrice(provider: 'linode' | 'vultr', size: string, region: string): PriceQuote {
  const price = lookupServerPrice({ provider, instanceType: size, region })
  const monthly = price ? monthlyOf(price.hourlyUsd) : null
  if (monthly === null) return { price, monthlyUsd: null, note: `${size} is not in the price catalog — not priced` }
  return { price, monthlyUsd: monthly, note: `list price · catalog ${PRICE_CATALOG_VERSION} · as of ${price!.asOf} · disk included in the size` }
}

export const catalogSizeAllowed = (provider: 'linode' | 'vultr', size: string): boolean =>
  serverPrices().some((p) => p.provider === provider && p.name === size && p.hourlyUsd !== null)

/** Catalog sizes, marked with what the provider sells in the region today. */
export function catalogSizes(provider: 'linode' | 'vultr', region: string, live: Array<{ name: string; regions: string[] }> | null): SizeOption[] {
  return serverPrices()
    .filter((p) => p.provider === provider && p.hourlyUsd !== null)
    .map((p) => {
      const q = flatPrice(provider, p.name, region)
      const offer = live?.find((x) => x.name === p.name)
      return {
        name: p.name,
        vcpu: p.vcpu,
        memoryGb: p.memoryGb,
        monthlyUsd: q.monthlyUsd,
        note: live ? q.note : `${q.note} · availability not read`,
        available: live ? Boolean(offer && (offer.regions.length === 0 || offer.regions.includes(region))) : true,
      }
    })
}

/**
 * Short marks for clouds whose tags are plain strings with a length cap (Linode: 50).
 * `ibrahim:workspace:<uuid>` is 54 characters, so the value-carrying marks use `ibr:`.
 */
export const TC_MANAGED = 'ibrahim:managed'
export const tcWorkspace = (id: string) => `ibr:ws:${id}`
export const tcServer = (id: string) => `ibr:srv:${id}`
export const tcApp = (id: string) => `ibr:app:${id}`
export const tcEnv = (id: string) => `ibr:env:${id}`

export interface TokenOwnership {
  workspaceId: string
  serverId: string
  applicationId: string | null
  environmentId: string | null
}

export const ownershipTags = (o: TokenOwnership): string[] => [
  TC_MANAGED,
  tcWorkspace(o.workspaceId),
  tcServer(o.serverId),
  ...(o.applicationId ? [tcApp(o.applicationId)] : []),
  ...(o.environmentId ? [tcEnv(o.environmentId)] : []),
]

/** String tags → the record the shared code reads (`ibrahim:app` → uuid), like DigitalOcean's. */
export function stringTagsToRecord(tags: string[], name: string): Record<string, string> {
  const out: Record<string, string> = { Name: name }
  const keys: Record<string, string> = { ws: 'ibrahim:workspace', srv: 'ibrahim:server', app: 'ibrahim:app', env: 'ibrahim:env' }
  for (const t of tags) {
    if (t === TC_MANAGED) out[TC_MANAGED] = 'true'
    const m = /^ibr:(ws|srv|app|env):(.+)$/.exec(t)
    if (m) out[keys[m[1]!]!] = m[2]!
  }
  return out
}

export const isOursByTags = (tags: string[], workspaceId: string): boolean => tags.includes(TC_MANAGED) && tags.includes(tcWorkspace(workspaceId))

/** A root password nobody will ever hold — required by some APIs, locked again by user-data. */
export const throwawayRootPassword = (): string => `${randomBytes(24).toString('base64url')}aA1!`

export type { ManagedInstance }

export interface TokenCreateArgs {
  name: string
  plan: Record<string, string>
  owner: TokenOwnership
  userData: string
  sshCidr: string | null
}

/** A cloud granted with one token — what each provider file implements. */
export interface TokenCloudApi {
  cloud: 'linode' | 'hetzner' | 'vultr'
  label: string
  regions: readonly string[]
  defaultRegion: string
  idPattern: RegExp
  sizeRule: string
  sizeAllowed(size: string): boolean
  /** what the connect screen shows: the token to create and how far it reaches */
  tokenHelp: { createUrl: string; scopes: readonly string[]; reach: string }
  test(token: string, region: string): Promise<GrantCheck[]>
  capability(checks: GrantCheck[], proven: boolean): Capability
  preflight(token: string, region: string, size: string): Promise<PreflightResult>
  sizes(token: string, region: string): Promise<SizeOption[]>
  price(size: string, region: string): PriceQuote
  create(token: string, args: TokenCreateArgs): Promise<{ instanceId: string; firewallId: string }>
  destroy(token: string, workspaceId: string, id: string): Promise<void>
  deleteFirewall(token: string, firewallId: string, serverId: string): Promise<boolean>
  describe(token: string, workspaceId: string, ids?: string[]): Promise<ManagedInstance[]>
}

/** Inbound rules every token cloud opens: 80 + 443 from anywhere, 22 only from the one block named. */
export const INBOUND_WEB = ['80', '443'] as const
