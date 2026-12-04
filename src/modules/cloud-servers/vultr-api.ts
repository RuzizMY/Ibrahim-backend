import { config } from '../../config.js'
import {
  INBOUND_WEB,
  TC_MANAGED,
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
  tcServer,
  tcWorkspace,
  tokenCapability,
  type ManagedInstance,
  type RestSpec,
  type TokenCloudApi,
  type TokenPreflightFacts,
} from './token-cloud.js'

/**
 * docs/BARE_HOST.md C2 — Vultr. An API key is all or nothing, and the only narrowing Vultr
 * offers is an IP allow-list on the key — which, when set, must include the plane's
 * outbound address, or every call answers 401 "Unauthorized IP address". So the Test says
 * which of the two a 401 is. Instances carry string tags like Linode's; a firewall GROUP has
 * no tags, so its description carries the marks and a delete reads them first.
 */

const ipRefusal = (msg: string) => /unauthori[sz]ed ip|ip address/i.test(msg)

const spec = (): RestSpec => ({
  label: 'Vultr',
  base: config.VULTR_API_BASE,
  errorText: (body, raw) => (body as { error?: string } | null)?.error ?? raw,
  hint: (status, msg) =>
    status === 401
      ? ipRefusal(msg)
        ? " — the key's Access Control does not include the Ibrahim plane's outbound address; add it, or allow all IPv4/IPv6"
        : ' — the key was rejected'
      : '',
})

const get = <T>(token: string, path: string) => rest<T>(spec(), token, 'GET', path)

export const VULTR_REGIONS = [
  'ewr', 'ord', 'dfw', 'sea', 'lax', 'atl', 'mia', 'sjc', 'yto',
  'lhr', 'fra', 'ams', 'cdg', 'sto', 'waw', 'mad',
  'nrt', 'icn', 'sgp', 'syd', 'bom', 'blr', 'del', 'jnb', 'sao', 'mex',
] as const
export const VULTR_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const VULTR_UBUNTU = 'Ubuntu 24.04 LTS x64'

interface VInstance {
  id: string
  label: string
  status: string
  power_status?: string
  plan?: string
  main_ip?: string
  date_created?: string
  tags?: string[]
}
interface VPlan {
  id: string
  vcpu_count: number
  ram: number
  monthly_cost?: number
  locations?: string[]
}

async function plans(token: string): Promise<VPlan[]> {
  return (await get<{ plans?: VPlan[] }>(token, '/v2/plans?type=vc2&per_page=500')).plans ?? []
}

async function ubuntuOs(token: string): Promise<{ id: number; name: string } | null> {
  const r = await get<{ os?: Array<{ id: number; name: string }> }>(token, '/v2/os?per_page=500')
  return r.os?.find((o) => o.name === VULTR_UBUNTU) ?? null
}

async function readFacts(token: string, region: string, size: string): Promise<TokenPreflightFacts> {
  const settle = async <T>(p: Promise<T>) => p.then((v) => ({ v, e: null as string | null })).catch((err: unknown) => ({ v: null as T | null, e: (err as Error).message }))
  const [account, ps, os] = await Promise.all([
    settle(get<{ account?: { name?: string; email?: string; balance?: number; pending_charges?: number } }>(token, '/v2/account')),
    settle(plans(token)),
    settle(ubuntuOs(token)),
  ])
  const plan = ps.v?.find((p) => p.id === size)
  return {
    cloud: 'Vultr',
    region,
    size,
    account: account.v?.account ? { ok: true, detail: `${account.v.account.name || 'The account'} answers.` } : null,
    accountError: account.e,
    offered: ps.v ? (plan ? { inRegion: (plan.locations ?? []).includes(region), regions: plan.locations ?? [] } : undefined) : null,
    sizeError: ps.e,
    image: os.v ? { id: String(os.v.id), label: `${VULTR_UBUNTU} (os ${os.v.id})` } : null,
    imageError: os.e ?? (os.v ? null : `${VULTR_UBUNTU} is not offered`),
  }
}

const toManaged = (v: VInstance): ManagedInstance => ({
  instanceId: v.id,
  state:
    v.status === 'pending'
      ? 'pending'
      : v.status === 'active'
        ? v.power_status === 'stopped'
          ? 'stopped'
          : 'running'
        : v.status,
  instanceType: v.plan ?? '',
  publicIp: v.main_ip && v.main_ip !== '0.0.0.0' ? v.main_ip : null,
  launchedAt: v.date_created ? new Date(v.date_created).toISOString() : null,
  tags: stringTagsToRecord(v.tags ?? [], v.label),
})

const fwDescription = (workspaceId: string, serverId: string) => `${TC_MANAGED} ${tcWorkspace(workspaceId)} ${tcServer(serverId)}`

export const vultrApi: TokenCloudApi = {
  cloud: 'vultr',
  label: 'Vultr',
  regions: VULTR_REGIONS,
  defaultRegion: 'ewr',
  idPattern: VULTR_ID,
  sizeRule: 'a Regular Cloud Compute (vc2) plan the price catalog lists',
  sizeAllowed: (s) => catalogSizeAllowed('vultr', s),
  tokenHelp: {
    createUrl: 'https://my.vultr.com/settings/#settingsapi',
    scopes: ['API key (all or nothing)', 'Access Control: the plane’s outbound address, or all IPv4/IPv6'],
    reach: 'A Vultr API key reaches everything on the account. Use a sub-account for Ibrahim alone.',
  },
  test: (token, region) =>
    probeAll([
      ['token', 'Use the key', async () => {
        const a = (await get<{ account?: { name?: string } }>(token, '/v2/account')).account
        return `${a?.name || 'Account'} answers — the key works from the plane's address.`
      }],
      ['describe', 'Read instances and firewall groups', async () => {
        const all = await get<{ meta?: { total?: number } }>(token, '/v2/instances?per_page=1')
        await get(token, '/v2/firewalls?per_page=1')
        const ours = await get<{ meta?: { total?: number } }>(token, `/v2/instances?per_page=1&tag=${encodeURIComponent(TC_MANAGED)}`)
        const others = (all.meta?.total ?? 0) - (ours.meta?.total ?? 0)
        return others > 0
          ? `${others} instance${others === 1 ? '' : 's'} here were not made by Ibrahim — this key could delete them. A sub-account for Ibrahim alone is safer.`
          : `${all.meta?.total ?? 0} instance${all.meta?.total === 1 ? '' : 's'}, all made by Ibrahim.`
      }],
      ['region', 'Check the region', async () => {
        const r = await get<{ regions?: Array<{ id: string }> }>(token, '/v2/regions?per_page=500')
        if (!r.regions?.some((x) => x.id === region)) throw new Error(`${region} is not a Vultr region`)
        return `${region}.`
      }],
      ['image', 'Find the Ubuntu image', async () => {
        const os = await ubuntuOs(token)
        if (!os) throw new Error(`${VULTR_UBUNTU} is not offered`)
        return `${os.name} (os ${os.id}).`
      }],
    ]),
  capability: (checks, proven) =>
    tokenCapability(checks, proven, {
      label: 'Vultr',
      writes: 'creating instances and firewall groups',
      deniedMissing: (c) =>
        ipRefusal(c.detail) ? "the Ibrahim plane's outbound address in the API key's Access Control" : c.id === 'region' || c.id === 'image' ? 'another region' : 'a working API key',
    }),
  preflight: async (token, region, size) => judgeTokenPreflight(await readFacts(token, region, size)),
  async sizes(token, region) {
    const live = await plans(token)
      .then((ps) => ps.map((p) => ({ name: p.id, regions: p.locations ?? [] })))
      .catch(() => null)
    return catalogSizes('vultr', region, live)
  },
  price: (size, region) => flatPrice('vultr', size, region),
  /** Firewall group + its rules (80, 443, 22 from the named block), then the instance in it. */
  async create(token, { name, plan, owner, userData, sshCidr }) {
    const fw = await rest<{ firewall_group?: { id?: string } }>(spec(), token, 'POST', '/v2/firewalls', {
      description: fwDescription(owner.workspaceId, owner.serverId),
    })
    const fwId = fw?.firewall_group?.id
    if (!fwId) throw new Error('Vultr returned no firewall group id')
    try {
      const rules: Array<{ ip_type: string; subnet: string; subnet_size: number; port: string }> = []
      for (const port of INBOUND_WEB) {
        rules.push({ ip_type: 'v4', subnet: '0.0.0.0', subnet_size: 0, port }, { ip_type: 'v6', subnet: '::', subnet_size: 0, port })
      }
      if (sshCidr) {
        const [subnet, size] = sshCidr.split('/')
        rules.push({ ip_type: sshCidr.includes(':') ? 'v6' : 'v4', subnet: subnet!, subnet_size: Number(size), port: '22' })
      }
      for (const r of rules) await rest(spec(), token, 'POST', `/v2/firewalls/${fwId}/rules`, { ...r, protocol: 'tcp', notes: 'ibrahim' })
      const made = await rest<{ instance?: { id?: string } }>(spec(), token, 'POST', '/v2/instances', {
        region: plan.region,
        plan: plan.size,
        os_id: Number(plan.image),
        label: name.slice(0, 64),
        hostname: name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63) || 'ibrahim',
        tags: ownershipTags(owner),
        user_data: Buffer.from(userData, 'utf8').toString('base64'),
        firewall_group_id: fwId,
        enable_ipv6: true,
        backups: 'disabled',
      })
      if (!made?.instance?.id) throw new Error('Vultr returned no instance id')
      return { instanceId: made.instance.id, firewallId: fwId }
    } catch (err) {
      await rest(spec(), token, 'DELETE', `/v2/firewalls/${fwId}`).catch(() => {})
      throw err
    }
  },
  async destroy(token, workspaceId, id) {
    let v: VInstance | undefined
    try {
      v = (await get<{ instance?: VInstance }>(token, `/v2/instances/${encodeURIComponent(id)}`)).instance
    } catch (err) {
      if (err instanceof TokenCloudError && err.status === 404) return
      throw err
    }
    if (!v || !isOursByTags(v.tags ?? [], workspaceId)) throw new Error(`Vultr instance ${id} does not carry this workspace's Ibrahim tags — not deleted`)
    await rest(spec(), token, 'DELETE', `/v2/instances/${encodeURIComponent(id)}`)
  },
  async deleteFirewall(token, firewallId) {
    try {
      const g = (await get<{ firewall_group?: { description?: string; instance_count?: number } }>(token, `/v2/firewalls/${encodeURIComponent(firewallId)}`)).firewall_group
      if (!g?.description?.split(' ').includes(TC_MANAGED)) return true
      if ((g.instance_count ?? 0) > 0) return false // the instance is still going away
      await rest(spec(), token, 'DELETE', `/v2/firewalls/${encodeURIComponent(firewallId)}`)
      return true
    } catch (err) {
      return err instanceof TokenCloudError && err.status === 404
    }
  },
  async describe(token, workspaceId, ids) {
    const out: ManagedInstance[] = []
    let cursor = ''
    for (let i = 0; i < 20; i += 1) {
      const r = await get<{ instances?: VInstance[]; meta?: { links?: { next?: string } } }>(
        token,
        `/v2/instances?per_page=500&tag=${encodeURIComponent(tcWorkspace(workspaceId))}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      )
      for (const v of r.instances ?? []) if (isOursByTags(v.tags ?? [], workspaceId)) out.push(toManaged(v))
      cursor = r.meta?.links?.next ?? ''
      if (!cursor) break
    }
    return ids ? out.filter((d) => ids.includes(d.instanceId)) : out
  },
}
