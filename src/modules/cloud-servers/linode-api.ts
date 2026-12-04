import { config } from '../../config.js'
import {
  INBOUND_WEB,
  TokenCloudError,
  catalogSizeAllowed,
  catalogSizes,
  flatPrice,
  isOursByTags,
  judgeTokenPreflight,
  ownershipTags,
  probeAll,
  rest,
  stringTagsToRecord,
  tcWorkspace,
  throwawayRootPassword,
  tokenCapability,
  type ManagedInstance,
  type RestSpec,
  type TokenCloudApi,
  type TokenPreflightFacts,
} from './token-cloud.js'

/**
 * docs/BARE_HOST.md C2 — Linode (Akamai). A personal access token is scoped per resource
 * TYPE (`linodes:read_write`, `firewall:read_write`), never per resource, so — as on
 * DigitalOcean — the narrowing is ours: every Linode and firewall carries `ibrahim:managed`
 * + `ibr:ws:<workspace>` and nothing is deleted without both on a fresh read. Linode
 * offers no way to read the CURRENT token's scopes (`/profile/tokens` lists all of them
 * without saying which is calling), so the writes stay `unknown` until the first create.
 * User-data rides the Metadata service (cloud-init), which not every region has.
 */

const spec = (): RestSpec => ({
  label: 'Linode',
  base: config.LINODE_API_BASE,
  errorText: (body, raw) => {
    const errs = (body as { errors?: Array<{ reason?: string; field?: string }> } | null)?.errors
    return errs?.length ? errs.map((e) => `${e.field ? `${e.field}: ` : ''}${e.reason ?? ''}`).join('; ') : raw
  },
  hint: (status) => (status === 401 ? ' — the token was rejected' : status === 403 ? ' — the token lacks a scope this needs' : ''),
})

const get = <T>(token: string, path: string, headers?: Record<string, string>) => rest<T>(spec(), token, 'GET', path, undefined, headers)

/** Regions without regional pricing — the catalog's one price is true in all of them. */
export const LINODE_REGIONS = [
  'us-east', 'us-central', 'us-west', 'us-southeast', 'us-ord', 'us-iad', 'us-sea', 'us-lax', 'us-mia', 'ca-central',
  'eu-west', 'eu-central', 'fr-par', 'nl-ams', 'se-sto', 'it-mil',
  'ap-south', 'ap-northeast', 'ap-southeast', 'ap-west', 'in-maa', 'jp-osa',
] as const

export const LINODE_IMAGE = 'linode/ubuntu24.04'
export const LINODE_TOKEN_SCOPES = ['linodes:read_write', 'firewall:read_write'] as const
export const LINODE_ID = /^[1-9][0-9]{0,15}$/

interface LinodeInstance {
  id: number
  label: string
  status: string
  type?: string
  region?: string
  created?: string
  tags?: string[]
  ipv4?: string[]
}
interface LinodeRegion {
  id: string
  status?: string
  capabilities?: string[]
}
interface Page<T> {
  data?: T[]
  page?: number
  pages?: number
  results?: number
}

/** A label Linode accepts: 3–64, letters/digits/`-_.`, starts with a letter, no `--`. */
export function linodeLabel(name: string, fallback: string): string {
  let s = name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/-{2,}/g, '-').replace(/^[^a-z]+/, '').slice(0, 64)
  s = s.replace(/[-_.]+$/, '')
  return s.length >= 3 ? s : `ibr-${fallback}`.slice(0, 64)
}

async function listInstances(token: string, filter?: Record<string, string>): Promise<LinodeInstance[]> {
  const out: LinodeInstance[] = []
  for (let page = 1; page <= 20; page += 1) {
    const r = await get<Page<LinodeInstance>>(token, `/v4/linode/instances?page=${page}&page_size=500`, filter ? { 'x-filter': JSON.stringify(filter) } : undefined)
    out.push(...(r.data ?? []))
    if (!r.pages || page >= r.pages) break
  }
  return out
}

async function readFacts(token: string, region: string, size: string): Promise<TokenPreflightFacts> {
  const settle = async <T>(p: Promise<T>) => p.then((v) => ({ v, e: null as string | null })).catch((err: unknown) => ({ v: null as T | null, e: (err as Error).message }))
  const [profile, type, reg, image] = await Promise.all([
    settle(get<{ username?: string; restricted?: boolean }>(token, '/v4/profile')),
    settle(get<{ id?: string }>(token, `/v4/linode/types/${encodeURIComponent(size)}`)),
    settle(get<LinodeRegion>(token, `/v4/regions/${encodeURIComponent(region)}`)),
    settle(get<{ id?: string; status?: string; capabilities?: string[] }>(token, `/v4/images/${LINODE_IMAGE}`)),
  ])
  const caps = reg.v?.capabilities ?? []
  const typeMissing = type.e?.includes(' 404') ? undefined : null
  return {
    cloud: 'Linode',
    region,
    size,
    account: profile.v ? { ok: true, detail: `Signed in as ${profile.v.username ?? 'the token’s user'}.` } : null,
    accountError: profile.e,
    offered: type.v
      ? reg.v
        ? { inRegion: reg.v.status === 'ok' && caps.includes('Linodes'), regions: [] }
        : null
      : typeMissing,
    sizeError: type.e ?? reg.e,
    image:
      image.v?.status === 'available' && reg.v && caps.includes('Metadata') && caps.includes('Cloud Firewall')
        ? { id: LINODE_IMAGE, label: 'Ubuntu 24.04 LTS (linode/ubuntu24.04, cloud-init through Metadata)' }
        : null,
    imageError:
      image.e ??
      reg.e ??
      (!caps.includes('Metadata')
        ? `${region} has no Metadata service, so the install script cannot run there — pick another region`
        : !caps.includes('Cloud Firewall')
          ? `${region} has no Cloud Firewall`
          : image.v?.status !== 'available'
            ? `the image is ${image.v?.status ?? 'missing'}`
            : null),
  }
}

const toManaged = (l: LinodeInstance): ManagedInstance => ({
  instanceId: String(l.id),
  state:
    l.status === 'provisioning' || l.status === 'booting'
      ? 'pending'
      : l.status === 'offline' || l.status === 'stopped'
        ? 'stopped'
        : l.status === 'shutting_down'
          ? 'stopping'
          : l.status === 'deleting'
            ? 'shutting-down'
            : l.status,
  instanceType: l.type ?? '',
  publicIp: l.ipv4?.find((ip) => !/^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(ip)) ?? null,
  launchedAt: l.created ? new Date(`${l.created}Z`.replace(/ZZ$/, 'Z')).toISOString() : null,
  tags: stringTagsToRecord(l.tags ?? [], l.label),
})

export const linodeApi: TokenCloudApi = {
  cloud: 'linode',
  label: 'Linode',
  regions: LINODE_REGIONS,
  defaultRegion: 'us-east',
  idPattern: LINODE_ID,
  sizeRule: 'a shared-CPU Linode the price catalog lists',
  sizeAllowed: (s) => catalogSizeAllowed('linode', s),
  tokenHelp: {
    createUrl: 'https://cloud.linode.com/profile/tokens',
    scopes: LINODE_TOKEN_SCOPES,
    reach: 'A Linode token reaches every Linode and firewall on the account. Use an account (or a child account) that holds only what Ibrahim runs.',
  },
  test: (token, region) =>
    probeAll([
      ['token', 'Use the token', async () => {
        const p = await get<{ username?: string }>(token, '/v4/profile')
        return `Signed in as ${p.username ?? 'the token’s user'}.`
      }],
      ['describe', 'Read Linodes and firewalls', async () => {
        const all = await get<Page<LinodeInstance>>(token, '/v4/linode/instances?page_size=25')
        await get(token, '/v4/networking/firewalls?page_size=25')
        const ours = await get<Page<LinodeInstance>>(token, '/v4/linode/instances?page_size=25', { 'x-filter': JSON.stringify({ tags: 'ibrahim:managed' }) })
        const others = (all.results ?? 0) - (ours.results ?? 0)
        return others > 0
          ? `${others} Linode${others === 1 ? '' : 's'} here were not made by Ibrahim — this token could delete them. An account for Ibrahim alone is safer.`
          : `${all.results ?? 0} Linode${all.results === 1 ? '' : 's'}, all made by Ibrahim.`
      }],
      ['region', 'Check the region', async () => {
        const r = await get<LinodeRegion>(token, `/v4/regions/${encodeURIComponent(region)}`)
        const caps = r.capabilities ?? []
        if (!caps.includes('Metadata')) throw new Error(`${region} has no Metadata service — the install script cannot run there`)
        if (!caps.includes('Cloud Firewall')) throw new Error(`${region} has no Cloud Firewall`)
        return `${region}: Linodes, Cloud Firewall and Metadata.`
      }],
      ['image', 'Find the Ubuntu image', async () => {
        const i = await get<{ status?: string }>(token, `/v4/images/${LINODE_IMAGE}`)
        if (i.status !== 'available') throw new Error(`${LINODE_IMAGE} is ${i.status ?? 'missing'}`)
        return `${LINODE_IMAGE}.`
      }],
    ]),
  capability: (checks, proven) =>
    tokenCapability(checks, proven, {
      label: 'Linode',
      writes: 'linodes:read_write and firewall:read_write',
      deniedMissing: (c) => (c.id === 'region' || c.id === 'image' ? 'another region' : `a token with the scopes ${LINODE_TOKEN_SCOPES.join(', ')}`),
    }),
  preflight: async (token, region, size) => judgeTokenPreflight(await readFacts(token, region, size)),
  async sizes(token, region) {
    const live = await get<Page<{ id: string }>>(token, '/v4/linode/types?page_size=200')
      .then((r) => (r.data ?? []).map((t) => ({ name: t.id, regions: [] as string[] })))
      .catch(() => null)
    return catalogSizes('linode', region, live)
  },
  price: (size, region) => flatPrice('linode', size, region),
  /**
   * Firewall first (80 + 443 in, 22 only from the named block, everything out, the rest
   * dropped), then the Linode created INTO it — covered from its first boot. A refused
   * Linode deletes the firewall again.
   */
  async create(token, { name, plan, owner, userData, sshCidr }) {
    const tags = ownershipTags(owner)
    const everywhere = { ipv4: ['0.0.0.0/0'], ipv6: ['::/0'] }
    const fw = await rest<{ id?: number }>(spec(), token, 'POST', '/v4/networking/firewalls', {
      label: `ibr-${owner.serverId.replace(/-/g, '').slice(0, 24)}`,
      tags,
      rules: {
        inbound_policy: 'DROP',
        outbound_policy: 'ACCEPT',
        inbound: [
          { label: 'web', action: 'ACCEPT', protocol: 'TCP', ports: INBOUND_WEB.join(','), addresses: everywhere },
          ...(sshCidr ? [{ label: 'ssh', action: 'ACCEPT', protocol: 'TCP', ports: '22', addresses: sshCidr.includes(':') ? { ipv6: [sshCidr] } : { ipv4: [sshCidr] } }] : []),
        ],
        outbound: [],
      },
    })
    if (!fw?.id) throw new Error('Linode returned no firewall id')
    const firewallId = String(fw.id)
    try {
      const made = await rest<{ id?: number }>(spec(), token, 'POST', '/v4/linode/instances', {
        label: linodeLabel(name, owner.serverId.slice(0, 8)),
        region: plan.region,
        type: plan.size,
        image: plan.image,
        root_pass: throwawayRootPassword(),
        tags,
        firewall_id: fw.id,
        booted: true,
        metadata: { user_data: Buffer.from(userData, 'utf8').toString('base64') },
      })
      if (!made?.id) throw new Error('Linode returned no Linode id')
      return { instanceId: String(made.id), firewallId }
    } catch (err) {
      await rest(spec(), token, 'DELETE', `/v4/networking/firewalls/${encodeURIComponent(firewallId)}`).catch(() => {})
      throw err
    }
  },
  async destroy(token, workspaceId, id) {
    let l: LinodeInstance
    try {
      l = await get<LinodeInstance>(token, `/v4/linode/instances/${encodeURIComponent(id)}`)
    } catch (err) {
      if (err instanceof TokenCloudError && err.status === 404) return
      throw err
    }
    if (!isOursByTags(l.tags ?? [], workspaceId)) throw new Error(`Linode ${id} does not carry this workspace's Ibrahim tags — not deleted`)
    await rest(spec(), token, 'DELETE', `/v4/linode/instances/${encodeURIComponent(id)}`)
  },
  async deleteFirewall(token, firewallId) {
    try {
      const f = await get<{ tags?: string[] }>(token, `/v4/networking/firewalls/${encodeURIComponent(firewallId)}`)
      if (!(f.tags ?? []).includes('ibrahim:managed')) return true // not ours — leave it, nothing to retry
      await rest(spec(), token, 'DELETE', `/v4/networking/firewalls/${encodeURIComponent(firewallId)}`)
      return true
    } catch (err) {
      return err instanceof TokenCloudError && err.status === 404
    }
  },
  async describe(token, workspaceId, ids) {
    const out = (await listInstances(token, { tags: tcWorkspace(workspaceId) })).filter((l) => isOursByTags(l.tags ?? [], workspaceId)).map(toManaged)
    return ids ? out.filter((d) => ids.includes(d.instanceId)) : out
  },
}
