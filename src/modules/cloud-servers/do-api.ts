import { config } from '../../config.js'
import {
  DO_MANAGED_TAG,
  DO_UBUNTU_IMAGE,
  doWorkspaceTag,
  isOursOnDo,
  tagsToRecord,
} from './do-grant.js'
import { judgeDoPreflight, type DoPreflightFacts, type PreflightResult } from './preflight.js'
import type { GrantCheck, ManagedInstance } from './aws-ec2.js'

/**
 * docs/PLAN.md §7A N4 — the DigitalOcean calls behind "Create this server". The token
 * can reach every Droplet in the team (do-grant.ts), so the narrowing is here: a delete
 * re-reads the Droplet and refuses unless it carries this workspace's managed tags.
 */

export interface DoSession {
  token: string
  region: string
}

export class DoApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'DoApiError'
  }
}

/** `DigitalOcean 403: You are not authorized…` — short enough for a row's error line. */
export const doMessage = (err: unknown): string => {
  const e = err as { message?: string }
  const text = e?.message ?? String(err)
  return text.length > 400 ? `${text.slice(0, 400)}…` : text
}

async function call<T>(s: DoSession, method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<T | null> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), config.CLOUD_PROVIDER_TIMEOUT_MS)
  let res: Response
  try {
    res = await fetch(`${config.DO_API_BASE.replace(/\/$/, '')}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${s.token}`,
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    })
  } catch (err) {
    throw new DoApiError(0, `DigitalOcean unreachable: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    clearTimeout(timer)
  }
  if (res.status === 204) return null
  const text = await res.text().catch(() => '')
  if (!res.ok) {
    let msg = text.slice(0, 300)
    try {
      const parsed = JSON.parse(text) as { id?: string; message?: string }
      msg = `${parsed.id ? `${parsed.id}: ` : ''}${parsed.message ?? msg}`
    } catch {
      /* keep the raw text */
    }
    const hint = res.status === 403 ? ' — the token lacks a scope this needs' : res.status === 401 ? ' — the token was rejected' : ''
    throw new DoApiError(res.status, `DigitalOcean ${res.status}: ${msg}${hint}`)
  }
  return text ? (JSON.parse(text) as T) : null
}

const get = <T>(s: DoSession, path: string) => call<T>(s, 'GET', path).then((r) => r as T)

// ---- reads ------------------------------------------------------------------------------

interface DoAccount {
  account?: { status?: string; email_verified?: boolean; droplet_limit?: number; status_message?: string; team?: { name?: string } }
}
export interface DoSize {
  slug: string
  available: boolean
  regions: string[]
  vcpus: number
}
interface DoDroplet {
  id: number
  name: string
  status: string
  size_slug?: string
  created_at?: string
  tags?: string[]
  networks?: { v4?: Array<{ ip_address: string; type: string }> }
}

export async function listSizes(s: DoSession): Promise<DoSize[]> {
  const out: DoSize[] = []
  for (let page = 1; page <= 5; page += 1) {
    const r = await get<{ sizes?: DoSize[]; links?: { pages?: { next?: string } } }>(s, `/v2/sizes?per_page=200&page=${page}`)
    out.push(...(r.sizes ?? []))
    if (!r.links?.pages?.next) break
  }
  return out
}

/** Read every fact the create depends on; each read fails on its own, never the whole set. */
export async function readDoPreflightFacts(s: DoSession, size: string): Promise<DoPreflightFacts> {
  const settle = async <T>(p: Promise<T>): Promise<{ v: T | null; e: string | null }> =>
    p.then((v) => ({ v, e: null })).catch((err: unknown) => ({ v: null, e: doMessage(err) }))

  const [account, count, sizes, image] = await Promise.all([
    settle(get<DoAccount>(s, '/v2/account')),
    settle(get<{ meta?: { total?: number } }>(s, '/v2/droplets?per_page=1')),
    settle(listSizes(s)),
    settle(get<{ image?: { slug?: string; status?: string; regions?: string[] } }>(s, `/v2/images/${DO_UBUNTU_IMAGE}`)),
  ])
  const a = account.v?.account
  const found = sizes.v ? sizes.v.find((x) => x.slug === size) : null
  return {
    region: s.region,
    size,
    account:
      a && typeof a.droplet_limit === 'number'
        ? { status: a.status ?? 'unknown', emailVerified: Boolean(a.email_verified), dropletLimit: a.droplet_limit, statusMessage: a.status_message ?? '' }
        : null,
    accountError: account.e ?? (a ? null : 'the account answer had no Droplet limit'),
    dropletCount: typeof count.v?.meta?.total === 'number' ? count.v.meta.total : null,
    countError: count.e,
    sizeInfo: sizes.v ? (found ? { available: found.available, regions: found.regions ?? [], vcpus: found.vcpus } : undefined) : null,
    sizeError: sizes.e,
    image: image.v?.image ? { slug: image.v.image.slug ?? DO_UBUNTU_IMAGE, status: image.v.image.status ?? 'unknown', regions: image.v.image.regions ?? [] } : null,
    imageError: image.e,
  }
}

export async function doPreflight(s: DoSession, size: string): Promise<PreflightResult> {
  return judgeDoPreflight(await readDoPreflightFacts(s, size))
}

// ---- the grant test -------------------------------------------------------------------

/**
 * What the Test button answers: every READ the preflight needs. The three writes cannot
 * be proven without making something — DigitalOcean has no dry run — so they are not
 * reported as passing; the connect screen says the first approved create proves them.
 */
export async function testDoGrant(s: DoSession): Promise<GrantCheck[]> {
  const checks: GrantCheck[] = []
  const probe = async (id: string, label: string, run: () => Promise<string>) => {
    try {
      checks.push({ id, label, ok: true, detail: await run() })
    } catch (err) {
      checks.push({ id, label, ok: false, detail: doMessage(err) })
    }
  }
  await probe('account', 'Read the account', async () => {
    const a = (await get<DoAccount>(s, '/v2/account')).account
    if (!a) throw new Error('no account in the answer')
    if (a.status !== 'active' || !a.email_verified) throw new Error(`the account is ${a.status ?? 'unknown'}${a.email_verified ? '' : ', email not verified'}`)
    return `${a.team?.name ? `Team ${a.team.name}` : 'Account'} active · Droplet limit ${a.droplet_limit ?? '?'}.`
  })
  await probe('describe', 'Read Droplets and firewalls', async () => {
    const d = await get<{ meta?: { total?: number } }>(s, '/v2/droplets?per_page=1')
    await get(s, '/v2/firewalls?per_page=1')
    const total = d.meta?.total ?? 0
    const ours = await get<{ meta?: { total?: number } }>(s, `/v2/droplets?per_page=1&tag_name=${encodeURIComponent(DO_MANAGED_TAG)}`)
    const others = total - (ours.meta?.total ?? 0)
    return others > 0
      ? `${others} Droplet${others === 1 ? '' : 's'} here were not made by Ibrahim — this token could delete them. A team for Ibrahim alone is safer.`
      : `${total} Droplet${total === 1 ? '' : 's'}, all made by Ibrahim.`
  })
  await probe('tags', 'Read tags', async () => {
    await get(s, '/v2/tags?per_page=1')
    return 'Allowed.'
  })
  await probe('sizes', 'Read sizes', async () => `${(await listSizes(s)).filter((x) => x.available).length} sizes on sale.`)
  await probe('image', 'Find the Ubuntu image', async () => {
    const i = (await get<{ image?: { regions?: string[] } }>(s, `/v2/images/${DO_UBUNTU_IMAGE}`)).image
    if (!i?.regions?.includes(s.region)) throw new Error(`Ubuntu 24.04 is not offered in ${s.region}`)
    return `${DO_UBUNTU_IMAGE} in ${s.region}.`
  })
  return checks
}

// ---- create / terminate ---------------------------------------------------------------

async function ensureTag(s: DoSession, name: string): Promise<void> {
  try {
    await call(s, 'POST', '/v2/tags', { name })
  } catch (err) {
    // an existing tag is fine
    if (!(err instanceof DoApiError && err.status === 422)) throw err
  }
}

export interface DoCreateArgs {
  name: string
  serverTag: string
  /** docs/BARE_HOST.md C1 — SSH from this one block only; absent = no SSH at all */
  sshCidr?: string | null
  plan: Record<string, string>
  tags: string[]
  userData: string
}

/**
 * Tags, then a firewall bound to the server's tag (80 + 443 in, 22 only from the one block a request named;
 * every port out, because a DigitalOcean firewall with no outbound rule blocks all of it),
 * then the Droplet carrying that tag, so it is covered from its first second. A refused
 * Droplet deletes the firewall again: a failed create leaves nothing but tags.
 */
export async function createDroplet(s: DoSession, args: DoCreateArgs): Promise<{ instanceId: string; firewallId: string }> {
  for (const t of args.tags) await ensureTag(s, t)
  const everywhere = { addresses: ['0.0.0.0/0', '::/0'] }
  const fw = await call<{ firewall?: { id?: string } }>(s, 'POST', '/v2/firewalls', {
    name: `ibrahim-${args.serverTag.split(':').pop()}`.slice(0, 60),
    inbound_rules: [
      { protocol: 'tcp', ports: '80', sources: everywhere },
      { protocol: 'tcp', ports: '443', sources: everywhere },
      ...(args.sshCidr ? [{ protocol: 'tcp', ports: '22', sources: { addresses: [args.sshCidr] } }] : []),
    ],
    outbound_rules: [
      { protocol: 'tcp', ports: 'all', destinations: everywhere },
      { protocol: 'udp', ports: 'all', destinations: everywhere },
      { protocol: 'icmp', destinations: everywhere },
    ],
    tags: [args.serverTag],
  })
  const firewallId = fw?.firewall?.id
  if (!firewallId) throw new Error('DigitalOcean returned no firewall id')
  try {
    const made = await call<{ droplet?: { id?: number } }>(s, 'POST', '/v2/droplets', {
      name: args.name,
      region: args.plan.region,
      size: args.plan.size,
      image: args.plan.image,
      user_data: args.userData,
      tags: args.tags,
      ipv6: true,
      monitoring: false,
      backups: false,
    })
    const id = made?.droplet?.id
    if (!id) throw new Error('DigitalOcean returned no Droplet id')
    return { instanceId: String(id), firewallId }
  } catch (err) {
    await call(s, 'DELETE', `/v2/firewalls/${encodeURIComponent(firewallId)}`).catch(() => {})
    throw err
  }
}

const toManaged = (d: DoDroplet): ManagedInstance => ({
  instanceId: String(d.id),
  // the AWS words, so the shared code reads one vocabulary
  state: d.status === 'new' ? 'pending' : d.status === 'active' ? 'running' : d.status === 'off' ? 'stopped' : d.status === 'archive' ? 'terminated' : d.status,
  instanceType: d.size_slug ?? '',
  publicIp: d.networks?.v4?.find((n) => n.type === 'public')?.ip_address ?? null,
  launchedAt: d.created_at ?? null,
  tags: tagsToRecord(d.tags ?? [], d.name),
})

/** Droplets tagged managed for THIS workspace; named ids that no longer exist are simply absent. */
export async function describeDroplets(s: DoSession, workspaceId: string, ids?: string[]): Promise<ManagedInstance[]> {
  const out: ManagedInstance[] = []
  for (let page = 1; page <= 20; page += 1) {
    const r = await get<{ droplets?: DoDroplet[]; links?: { pages?: { next?: string } } }>(
      s,
      `/v2/droplets?per_page=200&page=${page}&tag_name=${encodeURIComponent(doWorkspaceTag(workspaceId))}`,
    )
    for (const d of r.droplets ?? []) if (isOursOnDo(d.tags ?? [], workspaceId)) out.push(toManaged(d))
    if (!r.links?.pages?.next) break
  }
  return ids ? out.filter((d) => ids.includes(d.instanceId)) : out
}

/** Refuses a Droplet that does not carry this workspace's tags — the token could delete it, we will not. */
export async function destroyDroplet(s: DoSession, workspaceId: string, dropletId: string): Promise<void> {
  let d: DoDroplet | undefined
  try {
    d = (await get<{ droplet?: DoDroplet }>(s, `/v2/droplets/${encodeURIComponent(dropletId)}`)).droplet
  } catch (err) {
    if (err instanceof DoApiError && err.status === 404) return // already gone
    throw err
  }
  if (!d || !isOursOnDo(d.tags ?? [], workspaceId)) {
    throw new Error(`Droplet ${dropletId} does not carry this workspace's Ibrahim tags — not deleted`)
  }
  await call(s, 'DELETE', `/v2/droplets/${encodeURIComponent(dropletId)}`)
}

/** The firewall, then the server's own tag. A firewall still attached refuses — false = try later. */
export async function deleteDoFirewall(s: DoSession, firewallId: string, serverTag: string | null): Promise<boolean> {
  try {
    await call(s, 'DELETE', `/v2/firewalls/${encodeURIComponent(firewallId)}`)
  } catch (err) {
    if (!(err instanceof DoApiError && err.status === 404)) return false
  }
  if (serverTag) await call(s, 'DELETE', `/v2/tags/${encodeURIComponent(serverTag)}`).catch(() => {})
  return true
}
