import { config } from '../../config.js'
import type { PriceQuote, SizeOption } from './driver.js'
import {
  INBOUND_WEB,
  TokenCloudError,
  judgeTokenPreflight,
  probeAll,
  rest,
  tokenCapability,
  type ManagedInstance,
  type RestSpec,
  type TokenCloudApi,
  type TokenOwnership,
  type TokenPreflightFacts,
} from './token-cloud.js'

/**
 * docs/BARE_HOST.md C2 — Hetzner Cloud. A token belongs to ONE project and is either Read
 * or Read & Write; there is no way to ask which, so the writes stay `unknown` until the
 * first create, and a 403 there is named: "create a Read & Write token". Hetzner labels
 * are key/value, so the marks are `ibrahim/managed=true` + `ibrahim/workspace=<id>`, and a
 * delete re-reads both. Prices are EUR per location and are shown as Hetzner states them,
 * never converted.
 */

const spec = (): RestSpec => ({
  label: 'Hetzner',
  base: config.HETZNER_API_BASE,
  errorText: (body, raw) => {
    const e = (body as { error?: { code?: string; message?: string } } | null)?.error
    return e ? `${e.code ? `${e.code}: ` : ''}${e.message ?? ''}` : raw
  },
  hint: (status) =>
    status === 401 ? ' — the token was rejected' : status === 403 ? ' — the token is read-only: create a Read & Write token for this project' : '',
})

const get = <T>(token: string, path: string) => rest<T>(spec(), token, 'GET', path)

export const HETZNER_LOCATIONS = ['fsn1', 'nbg1', 'hel1', 'ash', 'hil', 'sin'] as const
export const HETZNER_ID = /^[1-9][0-9]{0,15}$/
/** Shared (cx, cpx, cax) and dedicated (ccx) server types — confirmed live at preflight. */
export const hetznerSizeAllowed = (s: string): boolean => /^(cx|cpx|cax|ccx)[1-9][0-9]{1,2}$/.test(s)

export const H_MANAGED = 'ibrahim/managed'
export const H_WORKSPACE = 'ibrahim/workspace'
const H_KEYS: Record<string, string> = {
  'ibrahim/workspace': 'ibrahim:workspace',
  'ibrahim/server': 'ibrahim:server',
  'ibrahim/app': 'ibrahim:app',
  'ibrahim/env': 'ibrahim:env',
}

export const hetznerLabels = (o: TokenOwnership): Record<string, string> => ({
  [H_MANAGED]: 'true',
  [H_WORKSPACE]: o.workspaceId,
  'ibrahim/server': o.serverId,
  ...(o.applicationId ? { 'ibrahim/app': o.applicationId } : {}),
  ...(o.environmentId ? { 'ibrahim/env': o.environmentId } : {}),
})

export const isOursOnHetzner = (labels: Record<string, string> | undefined, workspaceId: string): boolean =>
  labels?.[H_MANAGED] === 'true' && labels?.[H_WORKSPACE] === workspaceId

/** A hostname Hetzner accepts: letters, digits, `-`, at most 63. */
export const hetznerName = (name: string, fallback: string): string => {
  const s = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63).replace(/-+$/, '')
  return s || `ibrahim-${fallback}`
}

interface HServer {
  id: number
  name: string
  status: string
  created?: string
  labels?: Record<string, string>
  server_type?: { name?: string }
  public_net?: { ipv4?: { ip?: string } | null }
}
interface HServerType {
  name: string
  cores: number
  memory: number
  architecture?: string
  deprecated?: boolean
  deprecation?: unknown
  prices?: Array<{ location: string; price_monthly?: { gross?: string; net?: string } }>
}

async function serverTypes(token: string): Promise<HServerType[]> {
  return (await get<{ server_types?: HServerType[] }>(token, '/v1/server_types?per_page=50')).server_types ?? []
}

async function ubuntuImage(token: string, arch: string): Promise<{ id: number; description?: string } | null> {
  const r = await get<{ images?: Array<{ id: number; description?: string; architecture?: string; status?: string }> }>(
    token,
    `/v1/images?type=system&name=ubuntu-24.04&architecture=${encodeURIComponent(arch)}`,
  )
  return r.images?.find((i) => (i.status ?? 'available') === 'available') ?? null
}

async function readFacts(token: string, region: string, size: string): Promise<TokenPreflightFacts> {
  const settle = async <T>(p: Promise<T>) => p.then((v) => ({ v, e: null as string | null })).catch((err: unknown) => ({ v: null as T | null, e: (err as Error).message }))
  const [servers, types] = await Promise.all([settle(get<{ meta?: unknown }>(token, '/v1/servers?per_page=1')), settle(serverTypes(token))])
  const type = types.v?.find((t) => t.name === size)
  const image = type ? await settle(ubuntuImage(token, type.architecture ?? 'x86')) : { v: null, e: types.e ?? `${size} is not a Hetzner server type` }
  const where = (type?.prices ?? []).map((p) => p.location)
  return {
    cloud: 'Hetzner',
    region,
    size,
    account: servers.v ? { ok: true, detail: 'The project answers.' } : null,
    accountError: servers.e,
    offered: types.v ? (type ? { inRegion: where.includes(region) && !type.deprecation, regions: where } : undefined) : null,
    sizeError: types.e,
    image: image.v ? { id: String(image.v.id), label: `${image.v.description ?? 'Ubuntu 24.04'} (${type?.architecture ?? 'x86'})` } : null,
    imageError: image.e ?? (type ? 'no Ubuntu 24.04 image for this architecture' : null),
  }
}

const toManaged = (s: HServer): ManagedInstance => {
  const tags: Record<string, string> = { Name: s.name }
  for (const [k, v] of Object.entries(s.labels ?? {})) {
    if (k === H_MANAGED) tags['ibrahim:managed'] = v
    else if (H_KEYS[k]) tags[H_KEYS[k]!] = v
  }
  return {
    instanceId: String(s.id),
    state:
      s.status === 'initializing' || s.status === 'starting'
        ? 'pending'
        : s.status === 'off'
          ? 'stopped'
          : s.status === 'deleting'
            ? 'shutting-down'
            : s.status,
    instanceType: s.server_type?.name ?? '',
    publicIp: s.public_net?.ipv4?.ip ?? null,
    launchedAt: s.created ? new Date(s.created).toISOString() : null,
    tags,
  }
}

const euro = (v: string | undefined) => (v ? `€${Number(v).toFixed(2)}` : null)

export const hetznerApi: TokenCloudApi = {
  cloud: 'hetzner',
  label: 'Hetzner',
  regions: HETZNER_LOCATIONS,
  defaultRegion: 'fsn1',
  idPattern: HETZNER_ID,
  sizeRule: 'a Hetzner cx, cpx, cax or ccx server type',
  sizeAllowed: hetznerSizeAllowed,
  tokenHelp: {
    createUrl: 'https://console.hetzner.cloud/ → your project → Security → API tokens',
    scopes: ['Read & Write'],
    reach: 'A Hetzner token reaches every server and firewall in its project. Make a project for Ibrahim alone.',
  },
  test: (token, region) =>
    probeAll([
      ['describe', 'Read servers', async () => {
        const all = await get<{ meta?: { pagination?: { total_entries?: number } } }>(token, '/v1/servers?per_page=1')
        const ours = await get<{ meta?: { pagination?: { total_entries?: number } } }>(token, `/v1/servers?per_page=1&label_selector=${encodeURIComponent(`${H_MANAGED}=true`)}`)
        const total = all.meta?.pagination?.total_entries ?? 0
        const others = total - (ours.meta?.pagination?.total_entries ?? 0)
        return others > 0
          ? `${others} server${others === 1 ? '' : 's'} in this project were not made by Ibrahim — this token could delete them. A project for Ibrahim alone is safer.`
          : `${total} server${total === 1 ? '' : 's'}, all made by Ibrahim.`
      }],
      ['firewalls', 'Read firewalls', async () => {
        await get(token, '/v1/firewalls?per_page=1')
        return 'Allowed.'
      }],
      ['location', 'Check the location', async () => {
        const l = await get<{ locations?: Array<{ name: string }> }>(token, '/v1/locations')
        if (!l.locations?.some((x) => x.name === region)) throw new Error(`${region} is not a location this project sees`)
        return `${region}.`
      }],
      ['image', 'Find the Ubuntu image', async () => {
        const i = await ubuntuImage(token, 'x86')
        if (!i) throw new Error('no Ubuntu 24.04 system image')
        return `${i.description ?? 'Ubuntu 24.04'} (${i.id}).`
      }],
    ]),
  capability: (checks, proven) =>
    tokenCapability(checks, proven, {
      label: 'Hetzner',
      writes: 'Read & Write (a read-only token is refused there by name)',
      deniedMissing: () => 'a Read & Write API token for the project',
    }),
  preflight: async (token, region, size) => judgeTokenPreflight(await readFacts(token, region, size)),
  async sizes(token, region): Promise<SizeOption[]> {
    const types = await serverTypes(token)
    return types
      .filter((t) => hetznerSizeAllowed(t.name) && !t.deprecation && !t.deprecated)
      .map((t) => {
        const p = t.prices?.find((x) => x.location === region)
        const gross = euro(p?.price_monthly?.gross)
        return {
          name: t.name,
          vcpu: t.cores,
          memoryGb: t.memory,
          monthlyUsd: null,
          note: gross ? `${gross}/month incl. VAT, Hetzner's list price in EUR — not converted${t.architecture === 'arm' ? ' · Arm' : ''}` : 'not sold in this location',
          available: Boolean(p),
        }
      })
      .sort((a, b) => a.vcpu - b.vcpu || a.memoryGb - b.memoryGb)
  },
  price: (size): PriceQuote => ({ price: null, monthlyUsd: null, note: `${size}: Hetzner bills in EUR per location — the size list shows its own price, not converted` }),
  /** Firewall (80 + 443, 22 only from the named block), then the server created with it applied. */
  async create(token, { name, plan, owner, userData, sshCidr }) {
    const labels = hetznerLabels(owner)
    const everywhere = ['0.0.0.0/0', '::/0']
    const fw = await rest<{ firewall?: { id?: number } }>(spec(), token, 'POST', '/v1/firewalls', {
      name: `ibrahim-${owner.serverId}`,
      labels,
      rules: [
        ...INBOUND_WEB.map((port) => ({ direction: 'in', protocol: 'tcp', port, source_ips: everywhere })),
        ...(sshCidr ? [{ direction: 'in', protocol: 'tcp', port: '22', source_ips: [sshCidr] }] : []),
      ],
    })
    const fwId = fw?.firewall?.id
    if (!fwId) throw new Error('Hetzner returned no firewall id')
    try {
      const made = await rest<{ server?: { id?: number } }>(spec(), token, 'POST', '/v1/servers', {
        name: hetznerName(name, owner.serverId.slice(0, 8)),
        server_type: plan.size,
        image: Number(plan.image),
        location: plan.region,
        user_data: userData,
        labels,
        firewalls: [{ firewall: fwId }],
        start_after_create: true,
        public_net: { enable_ipv4: true, enable_ipv6: true },
      })
      if (!made?.server?.id) throw new Error('Hetzner returned no server id')
      return { instanceId: String(made.server.id), firewallId: String(fwId) }
    } catch (err) {
      await rest(spec(), token, 'DELETE', `/v1/firewalls/${fwId}`).catch(() => {})
      throw err
    }
  },
  async destroy(token, workspaceId, id) {
    let s: HServer | undefined
    try {
      s = (await get<{ server?: HServer }>(token, `/v1/servers/${encodeURIComponent(id)}`)).server
    } catch (err) {
      if (err instanceof TokenCloudError && err.status === 404) return
      throw err
    }
    if (!s || !isOursOnHetzner(s.labels, workspaceId)) throw new Error(`Hetzner server ${id} does not carry this workspace's Ibrahim labels — not deleted`)
    await rest(spec(), token, 'DELETE', `/v1/servers/${encodeURIComponent(id)}`)
  },
  async deleteFirewall(token, firewallId) {
    try {
      const f = (await get<{ firewall?: { labels?: Record<string, string> } }>(token, `/v1/firewalls/${encodeURIComponent(firewallId)}`)).firewall
      if (f?.labels?.[H_MANAGED] !== 'true') return true
      await rest(spec(), token, 'DELETE', `/v1/firewalls/${encodeURIComponent(firewallId)}`)
      return true
    } catch (err) {
      // still applied to a server that is being deleted → try on the next read
      return err instanceof TokenCloudError && err.status === 404
    }
  },
  async describe(token, workspaceId, ids) {
    const out: ManagedInstance[] = []
    const selector = encodeURIComponent(`${H_MANAGED}=true,${H_WORKSPACE}=${workspaceId}`)
    for (let page = 1; page <= 20; page += 1) {
      const r = await get<{ servers?: HServer[]; meta?: { pagination?: { next_page?: number | null } } }>(token, `/v1/servers?per_page=50&page=${page}&label_selector=${selector}`)
      for (const s of r.servers ?? []) if (isOursOnHetzner(s.labels, workspaceId)) out.push(toManaged(s))
      if (!r.meta?.pagination?.next_page) break
    }
    return ids ? out.filter((d) => ids.includes(d.instanceId)) : out
  },
}
