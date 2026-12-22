import type { CloudResource, ResourceType } from './drivers.js'

/**
 * docs/CLOUD.md Phase 3 — relationship-aware inventory for Azure, GCP, Linode
 * and Cloudflare, in ONE convention the topology canvas reads generically
 * (AWS and DigitalOcean keep their shipped, provider-specific builders):
 *
 *   metadata.service   what the node is (`vnet`, `subnet`, `vm`, `zone`, …)
 *   metadata.parentId  CONTAINMENT — the id of the resource this one sits inside
 *                      (subscription → resource group → VNet → subnet → VM)
 *   metadata.links     DIRECTIONAL, KNOWN relationships, `from → to` meaning
 *                      "from sends traffic to / depends on to". Only what the
 *                      provider's API states — never inferred from names.
 *
 * Every secondary read is best-effort: one refused permission drops that layer
 * (named in `metadata.gaps` on the account root) rather than the whole graph.
 */

export type LinkKind = 'routes_to' | 'uses' | 'member_of'

export interface ResourceLink {
  to: string
  kind: LinkKind
  label?: string
}

export type JsonGet = <T>(url: string, init?: RequestInit) => Promise<T>

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
const arr = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map(rec) : [])
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)

function node(
  id: string,
  type: ResourceType,
  name: string,
  region: string,
  status: string,
  service: string,
  extra: Record<string, unknown> = {},
  parentId: string | null = null,
  links: ResourceLink[] = [],
): CloudResource {
  return { id, type, name, region, status, metadata: { service, parentId, links, ...extra } }
}

/** Run a best-effort layer; a failure is recorded, not thrown. */
async function layer<T>(gaps: string[], what: string, fn: () => Promise<T>, empty: T): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    gaps.push(`${what}: ${err instanceof Error ? err.message : String(err)}`)
    return empty
  }
}

/** Points a link only at nodes that exist, so the canvas never draws an edge into nothing. */
function pruneLinks(out: CloudResource[]): CloudResource[] {
  const ids = new Set(out.map((r) => r.id))
  for (const r of out) {
    const links = (r.metadata.links as ResourceLink[] | undefined) ?? []
    r.metadata.links = links.filter((l) => ids.has(l.to) && l.to !== r.id)
    const parent = r.metadata.parentId as string | null | undefined
    if (parent && !ids.has(parent)) r.metadata.parentId = null
  }
  return out
}

// --- Azure ---------------------------------------------------------------------

/** Azure resource ids are case-insensitive; everything is keyed lowercased. */
const az = (id: unknown): string => String(id ?? '').toLowerCase()
const azRg = (id: string): string | null => {
  const m = /^(\/subscriptions\/[^/]+\/resourcegroups\/[^/]+)/i.exec(id)
  return m ? m[1]!.toLowerCase() : null
}
/** `…/networkInterfaces/nic1/ipConfigurations/ipconfig1` → the NIC id */
const azNicOf = (ipConfigId: string): string => az(ipConfigId).replace(/\/ipconfigurations\/[^/]+$/, '')

const AZURE_TYPES: Record<string, ResourceType> = {
  'microsoft.compute/virtualmachines': 'compute',
  'microsoft.compute/virtualmachinescalesets': 'compute',
  'microsoft.compute/disks': 'storage',
  'microsoft.storage/storageaccounts': 'storage',
  'microsoft.sql/servers': 'database',
  'microsoft.sql/servers/databases': 'database',
  'microsoft.dbforpostgresql/servers': 'database',
  'microsoft.dbforpostgresql/flexibleservers': 'database',
  'microsoft.dbformysql/flexibleservers': 'database',
  'microsoft.cache/redis': 'database',
  'microsoft.network/loadbalancers': 'loadbalancer',
  'microsoft.network/applicationgateways': 'loadbalancer',
  'microsoft.network/virtualnetworks': 'network',
  'microsoft.network/networksecuritygroups': 'network',
  'microsoft.network/publicipaddresses': 'network',
  'microsoft.network/natgateways': 'network',
  'microsoft.cdn/profiles': 'cdn',
  'microsoft.web/sites': 'serverless',
  'microsoft.containerservice/managedclusters': 'compute',
}

export function azureType(t: string | undefined): ResourceType {
  return AZURE_TYPES[(t ?? '').toLowerCase()] ?? 'other'
}

/** Follows `nextLink` (capped) — every Azure list is paged. */
async function azureAll(get: JsonGet, url: string, pages = 10): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = []
  let next: string | null = url
  for (let i = 0; next && i < pages; i++) {
    const body = rec(await get<unknown>(next))
    out.push(...arr(body.value))
    next = str(body.nextLink)
  }
  return out
}

const azPower = (vm: Record<string, unknown>): string => {
  const statuses = arr(rec(rec(vm.properties).instanceView).statuses)
  const power = statuses.map((s) => str(s.code)).find((c) => c?.startsWith('PowerState/'))
  // PowerState/deallocated → "deallocated": stopped and not billing for compute
  return power ? power.slice('PowerState/'.length) : str(rec(vm.properties).provisioningState)?.toLowerCase() ?? 'unknown'
}

export async function listAzureRelations(get: JsonGet, base: string, subscriptionId: string): Promise<CloudResource[]> {
  const sub = `${base}/subscriptions/${encodeURIComponent(subscriptionId)}`
  const gaps: string[] = []
  const subId = az(`/subscriptions/${subscriptionId}`)

  // The generic list is the inventory of record (it was the whole driver before);
  // it must succeed, everything else enriches it.
  const generic = await azureAll(get, `${sub}/resources?api-version=2021-04-01`)
  const [groups, vnets, nics, vms, lbs, aks, pgs] = await Promise.all([
    layer(gaps, 'resource groups', () => azureAll(get, `${sub}/resourcegroups?api-version=2021-04-01`), []),
    layer(gaps, 'virtual networks', () => azureAll(get, `${sub}/providers/Microsoft.Network/virtualNetworks?api-version=2023-09-01`), []),
    layer(gaps, 'network interfaces', () => azureAll(get, `${sub}/providers/Microsoft.Network/networkInterfaces?api-version=2023-09-01`), []),
    layer(gaps, 'virtual machines', () => azureAll(get, `${sub}/providers/Microsoft.Compute/virtualMachines?api-version=2024-03-01&statusOnly=true`), []),
    layer(gaps, 'load balancers', () => azureAll(get, `${sub}/providers/Microsoft.Network/loadBalancers?api-version=2023-09-01`), []),
    layer(gaps, 'AKS clusters', () => azureAll(get, `${sub}/providers/Microsoft.ContainerService/managedClusters?api-version=2024-02-01`), []),
    layer(gaps, 'PostgreSQL flexible servers', () => azureAll(get, `${sub}/providers/Microsoft.DBforPostgreSQL/flexibleServers?api-version=2022-12-01`), []),
  ])

  const byId = new Map<string, CloudResource>()
  const put = (r: CloudResource) => byId.set(r.id, r)

  put(node(subId, 'other', `subscription ${subscriptionId}`, 'global', 'active', 'subscription', { gaps }))
  for (const g of groups) {
    const id = az(g.id)
    put(node(id, 'other', String(g.name ?? id), String(g.location ?? 'global'), 'active', 'resource_group', { tags: rec(g.tags) }, subId))
  }

  // Everything the generic list knows, inside its resource group.
  for (const r of generic) {
    const id = az(r.id)
    const t = String(r.type ?? '')
    put(
      node(id, azureType(t), String(r.name ?? id), String(r.location ?? ''), 'active', t.split('/').pop()?.toLowerCase() ?? 'resource', {
        azureType: t,
        tags: rec(r.tags),
      }, azRg(id)),
    )
  }

  for (const v of vnets) {
    const id = az(v.id)
    const p = rec(v.properties)
    put(node(id, 'network', String(v.name), String(v.location ?? ''), str(p.provisioningState)?.toLowerCase() === 'succeeded' ? 'available' : String(p.provisioningState ?? 'unknown'), 'vnet', {
      azureType: 'Microsoft.Network/virtualNetworks',
      cidr: Array.isArray(rec(p.addressSpace).addressPrefixes) ? (rec(p.addressSpace).addressPrefixes as string[]).join(', ') : null,
      tags: rec(v.tags),
    }, azRg(id)))
    for (const s of arr(p.subnets)) {
      const sid = az(s.id)
      const sp = rec(s.properties)
      put(node(sid, 'network', String(s.name), String(v.location ?? ''), 'available', 'subnet', { cidr: sp.addressPrefix ?? null }, id))
    }
  }

  // NIC → subnet, NIC → VM: the bridge that puts a VM inside its subnet.
  const nicSubnet = new Map<string, string>()
  const nicVm = new Map<string, string>()
  for (const n of nics) {
    const p = rec(n.properties)
    const vm = str(rec(p.virtualMachine).id)
    if (vm) nicVm.set(az(n.id), az(vm))
    const subnet = arr(p.ipConfigurations).map((c) => str(rec(rec(c.properties).subnet).id)).find(Boolean)
    if (subnet) nicSubnet.set(az(n.id), az(subnet))
  }

  for (const vm of vms) {
    const id = az(vm.id)
    const p = rec(vm.properties)
    const nicIds = arr(rec(p.networkProfile).networkInterfaces).map((n) => az(n.id))
    const subnet = nicIds.map((n) => nicSubnet.get(n)).find(Boolean) ?? null
    const disks = [
      str(rec(rec(rec(p.storageProfile).osDisk).managedDisk).id),
      ...arr(rec(p.storageProfile).dataDisks).map((d) => str(rec(d.managedDisk).id)),
    ].filter((d): d is string => !!d)
    put(node(id, 'compute', String(vm.name), String(vm.location ?? ''), azPower(vm), 'vm', {
      azureType: 'Microsoft.Compute/virtualMachines',
      vmSize: str(rec(p.hardwareProfile).vmSize),
      osType: str(rec(rec(p.storageProfile).osDisk).osType),
      nicIds,
      tags: rec(vm.tags),
    }, subnet ?? azRg(id), disks.map((d) => ({ to: az(d), kind: 'uses' as const }))))
  }

  for (const lb of lbs) {
    const id = az(lb.id)
    const p = rec(lb.properties)
    const targets = new Set<string>()
    for (const pool of arr(p.backendAddressPools)) {
      for (const cfg of arr(rec(pool.properties).backendIPConfigurations)) {
        const vm = nicVm.get(azNicOf(String(cfg.id ?? '')))
        if (vm) targets.add(vm)
      }
    }
    put(node(id, 'loadbalancer', String(lb.name), String(lb.location ?? ''), 'active', 'load_balancer', {
      azureType: 'Microsoft.Network/loadBalancers',
      sku: str(rec(lb.sku).name),
      rules: arr(p.loadBalancingRules).length,
      backends: targets.size,
      tags: rec(lb.tags),
    }, azRg(id), [...targets].map((to) => ({ to, kind: 'routes_to' as const }))))
  }

  for (const c of aks) {
    const id = az(c.id)
    const p = rec(c.properties)
    const subnet = arr(p.agentPoolProfiles).map((a) => str(a.vnetSubnetID)).find(Boolean)
    put(node(id, 'compute', String(c.name), String(c.location ?? ''), String(rec(p.powerState).code ?? p.provisioningState ?? 'unknown').toLowerCase(), 'aks', {
      azureType: 'Microsoft.ContainerService/managedClusters',
      kubernetesVersion: p.kubernetesVersion ?? null,
      nodePools: arr(p.agentPoolProfiles).map((a) => ({ name: a.name, count: a.count, vmSize: a.vmSize })),
      tags: rec(c.tags),
    }, subnet ? az(subnet) : azRg(id)))
  }

  for (const db of pgs) {
    const id = az(db.id)
    const p = rec(db.properties)
    const subnet = str(rec(p.network).delegatedSubnetResourceId)
    put(node(id, 'database', String(db.name), String(db.location ?? ''), String(p.state ?? 'unknown').toLowerCase(), 'postgres_flexible', {
      azureType: 'Microsoft.DBforPostgreSQL/flexibleServers',
      sku: str(rec(db.sku).name),
      version: p.version ?? null,
      tags: rec(db.tags),
    }, subnet ? az(subnet) : azRg(id)))
  }

  return pruneLinks([...byId.values()])
}

// --- GCP -----------------------------------------------------------------------

/** `…/zones/us-central1-a/instances/x` → `us-central1-a`; `…/regions/us-central1/…` → `us-central1` */
const gcpLocation = (selfLink: unknown): string =>
  /\/(?:zones|regions)\/([^/]+)/.exec(String(selfLink ?? ''))?.[1] ?? 'global'

async function gcpAggregated(get: JsonGet, url: string, key: string): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = []
  let token: string | null = null
  for (let i = 0; i < 10; i++) {
    const sep = url.includes('?') ? '&' : '?'
    const body = rec(await get<unknown>(token ? `${url}${sep}pageToken=${encodeURIComponent(token)}` : url))
    for (const scope of Object.values(rec(body.items))) out.push(...arr(rec(scope)[key]))
    token = str(body.nextPageToken)
    if (!token) break
  }
  return out
}

export async function listGcpRelations(
  get: JsonGet,
  base: string,
  containerBase: string,
  projectId: string,
): Promise<CloudResource[]> {
  const p = encodeURIComponent(projectId)
  const compute = `${base}/compute/v1/projects/${p}`
  const gaps: string[] = []
  const projectNode = `projects/${projectId}`

  // Instances were the whole driver before; they must succeed.
  const instances = await gcpAggregated(get, `${compute}/aggregated/instances`, 'instances')
  const [networks, subnets, rules, backends, groups, sql, gke] = await Promise.all([
    layer(gaps, 'networks', async () => arr(rec(await get<unknown>(`${compute}/global/networks`)).items), []),
    layer(gaps, 'subnetworks', () => gcpAggregated(get, `${compute}/aggregated/subnetworks`, 'subnetworks'), []),
    layer(gaps, 'forwarding rules', () => gcpAggregated(get, `${compute}/aggregated/forwardingRules`, 'forwardingRules'), []),
    layer(gaps, 'backend services', () => gcpAggregated(get, `${compute}/aggregated/backendServices`, 'backendServices'), []),
    layer(gaps, 'instance groups', () => gcpAggregated(get, `${compute}/aggregated/instanceGroups`, 'instanceGroups'), []),
    layer(gaps, 'Cloud SQL', async () => arr(rec(await get<unknown>(`${base}/sql/v1beta4/projects/${p}/instances`)).items), []),
    layer(gaps, 'GKE clusters', async () => arr(rec(await get<unknown>(`${containerBase}/v1/projects/${p}/locations/-/clusters`)).clusters), []),
  ])

  const out: CloudResource[] = [node(projectNode, 'other', `project ${projectId}`, 'global', 'active', 'project', { gaps })]
  // Links name GCP objects by selfLink; ids are what the inventory always keyed on.
  const idOf = new Map<string, string>()

  for (const n of networks) {
    const id = String(n.selfLink)
    idOf.set(id, id)
    out.push(node(id, 'network', String(n.name), 'global', 'available', 'vpc_network', { mode: n.autoCreateSubnetworks ? 'auto' : 'custom' }, projectNode))
  }
  for (const s of subnets) {
    const id = String(s.selfLink)
    out.push(node(id, 'network', String(s.name), gcpLocation(s.selfLink), 'available', 'subnet', { cidr: s.ipCidrRange ?? null }, str(s.network)))
  }
  for (const inst of instances) {
    const id = String(inst.id)
    idOf.set(String(inst.selfLink), id)
    const nic = arr(inst.networkInterfaces)[0] ?? {}
    out.push(node(id, 'compute', String(inst.name), gcpLocation(inst.zone), String(inst.status ?? 'unknown'), 'instance', {
      machineType: String(inst.machineType ?? '').split('/').pop(),
      selfLink: inst.selfLink,
      privateIp: nic.networkIP ?? null,
      tags: rec(inst.labels),
    }, str(nic.subnetwork) ?? str(nic.network) ?? projectNode))
  }

  // Instance group → its members: one POST per group, capped — membership is
  // the only thing that connects a load balancer to the machines behind it.
  const memberships = await layer(gaps, 'instance group members', () =>
    Promise.all(
      groups.slice(0, 25).map(async (g) => {
        const self = String(g.selfLink)
        const body = rec(await get<unknown>(`${self}/listInstances`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }))
        return [self, arr(body.items).map((i) => String(i.instance))] as const
      }),
    ), [] as Array<readonly [string, string[]]>)
  const members = new Map(memberships)
  for (const g of groups) {
    const id = String(g.selfLink)
    out.push(node(id, 'compute', String(g.name), gcpLocation(g.selfLink), 'active', 'instance_group', { size: g.size ?? null }, str(g.subnetwork) ?? str(g.network) ?? projectNode,
      (members.get(id) ?? []).map((m) => ({ to: idOf.get(m) ?? m, kind: 'routes_to' as const }))))
  }
  for (const b of backends) {
    const id = String(b.selfLink)
    out.push(node(id, 'loadbalancer', String(b.name), gcpLocation(b.selfLink), 'active', 'backend_service', { protocol: b.protocol ?? null, scheme: b.loadBalancingScheme ?? null }, projectNode,
      arr(b.backends).map((x) => ({ to: String(x.group), kind: 'routes_to' as const }))))
  }
  for (const r of rules) {
    const id = String(r.selfLink)
    const target = str(r.backendService) ?? str(r.target)
    out.push(node(id, 'loadbalancer', String(r.name), gcpLocation(r.selfLink), 'active', 'forwarding_rule', { ip: r.IPAddress ?? null, ports: r.portRange ?? r.ports ?? null, scheme: r.loadBalancingScheme ?? null }, projectNode,
      target ? [{ to: target, kind: 'routes_to' as const }] : []))
  }
  for (const d of sql) {
    const id = `sql/${String(d.name)}`
    const settings = rec(d.settings)
    const net = str(rec(settings.ipConfiguration).privateNetwork)
    // privateNetwork is `projects/p/global/networks/n` — resolve it onto the network's selfLink
    const parent = net ? networks.map((n) => String(n.selfLink)).find((s) => s.endsWith(net)) ?? projectNode : projectNode
    out.push(node(id, 'database', String(d.name), String(d.region ?? 'global'), String(d.state ?? 'unknown'), 'cloud_sql', {
      tier: settings.tier ?? null,
      databaseVersion: d.databaseVersion ?? null,
      availability: settings.availabilityType ?? null,
    }, parent))
  }
  for (const c of gke) {
    const id = `gke/${String(c.location)}/${String(c.name)}`
    const subnet = subnets.find((s) => s.name === c.subnetwork && gcpLocation(s.selfLink) === String(c.location).replace(/-[a-z]$/, ''))
    out.push(node(id, 'compute', String(c.name), String(c.location ?? ''), String(c.status ?? 'unknown'), 'gke', {
      version: c.currentMasterVersion ?? null,
      nodeCount: c.currentNodeCount ?? null,
    }, subnet ? String(subnet.selfLink) : projectNode))
  }

  // A link may name a selfLink where the node is keyed by id (instances).
  for (const r of out) {
    const links = (r.metadata.links as ResourceLink[]) ?? []
    r.metadata.links = links.map((l) => ({ ...l, to: idOf.get(l.to) ?? l.to }))
  }
  return pruneLinks(out)
}

// --- Linode --------------------------------------------------------------------

export async function listLinodeRelations(get: JsonGet, base: string): Promise<CloudResource[]> {
  const gaps: string[] = []
  const all = async (path: string) => arr(rec(await get<unknown>(`${base}/v4/${path}${path.includes('?') ? '&' : '?'}page_size=500`)).data)

  // Instances were the driver's first read before; they must succeed.
  const linodes = await all('linode/instances')
  const [volumes, nodebalancers, vpcs, clusters, databases] = await Promise.all([
    layer(gaps, 'volumes', () => all('volumes'), []),
    layer(gaps, 'NodeBalancers', () => all('nodebalancers'), []),
    layer(gaps, 'VPCs', () => all('vpcs'), []),
    layer(gaps, 'LKE clusters', () => all('lke/clusters'), []),
    layer(gaps, 'managed databases', () => all('databases/instances'), []),
  ])

  const out: CloudResource[] = [node('linode-account', 'other', 'Linode account', 'global', 'active', 'account', { gaps })]
  const region = (r: unknown) => `region:${String(r)}`
  const regions = new Set<string>()
  const regionNode = (r: unknown) => {
    const id = region(r)
    if (!regions.has(id)) {
      regions.add(id)
      out.push(node(id, 'other', String(r), String(r), 'active', 'region', {}, 'linode-account'))
    }
    return id
  }

  // Subnet membership puts an instance inside its VPC.
  const subnetOf = new Map<string, string>()
  const subnetsByVpc = await layer(gaps, 'VPC subnets', () =>
    Promise.all(vpcs.map(async (v) => [v, await all(`vpcs/${String(v.id)}/subnets`)] as const)), [] as Array<readonly [Record<string, unknown>, Record<string, unknown>[]]>)
  for (const [v, subnets] of subnetsByVpc) {
    const vid = `vpc:${String(v.id)}`
    out.push(node(vid, 'network', String(v.label), String(v.region), 'available', 'vpc', {}, regionNode(v.region)))
    for (const s of subnets) {
      const sid = `subnet:${String(s.id)}`
      out.push(node(sid, 'network', String(s.label), String(v.region), 'available', 'subnet', { cidr: s.ipv4 ?? null }, vid))
      for (const l of arr(s.linodes)) subnetOf.set(String(l.id), sid)
    }
  }

  const byPrivateIp = new Map<string, string>()
  for (const l of linodes) {
    const id = String(l.id)
    for (const ip of Array.isArray(l.ipv4) ? (l.ipv4 as string[]) : []) byPrivateIp.set(ip, id)
    out.push(node(id, 'compute', String(l.label), String(l.region), String(l.status ?? 'unknown'), 'linode', {
      type: l.type,
      ipv4: l.ipv4 ?? [],
      tags: Object.fromEntries((Array.isArray(l.tags) ? (l.tags as string[]) : []).map((t) => [t, 'true'])),
    }, subnetOf.get(id) ?? regionNode(l.region)))
  }

  for (const v of volumes) {
    const attached = v.linode_id != null ? String(v.linode_id) : null
    out.push(node(String(v.id), 'storage', String(v.label), String(v.region), String(v.status ?? 'unknown'), 'volume', { sizeGb: v.size ?? null, attached: !!attached }, regionNode(v.region)))
    // the instance depends on its volume
    const inst = attached ? out.find((r) => r.id === attached) : undefined
    if (inst) (inst.metadata.links as ResourceLink[]).push({ to: String(v.id), kind: 'uses' })
  }

  // NodeBalancer → configs → nodes (address `192.168.x.x:80`) → the instance holding that IP.
  const nbTargets = await layer(gaps, 'NodeBalancer backends', () =>
    Promise.all(
      nodebalancers.slice(0, 25).map(async (nb) => {
        const configs = await all(`nodebalancers/${String(nb.id)}/configs`)
        const nodes = (await Promise.all(configs.map((c) => all(`nodebalancers/${String(nb.id)}/configs/${String(c.id)}/nodes`)))).flat()
        return [String(nb.id), nodes] as const
      }),
    ), [] as Array<readonly [string, Record<string, unknown>[]]>)
  const targetsOf = new Map(nbTargets)
  for (const nb of nodebalancers) {
    const id = `nb:${String(nb.id)}`
    const backends = targetsOf.get(String(nb.id)) ?? []
    const links: ResourceLink[] = []
    for (const b of backends) {
      const inst = byPrivateIp.get(String(b.address ?? '').split(':')[0]!)
      if (inst) links.push({ to: inst, kind: 'routes_to', label: String(b.status ?? '') || undefined })
    }
    const down = backends.filter((b) => String(b.status ?? '').toLowerCase() === 'down').length
    out.push(node(id, 'loadbalancer', String(nb.label), String(nb.region), backends.length > 0 && down === backends.length ? 'unhealthy' : 'active', 'nodebalancer', {
      hostname: nb.hostname ?? null,
      backends: backends.length,
      backendsDown: down,
    }, regionNode(nb.region), links))
  }

  const pools = await layer(gaps, 'LKE node pools', () =>
    Promise.all(clusters.map(async (c) => [String(c.id), await all(`lke/clusters/${String(c.id)}/pools`)] as const)), [] as Array<readonly [string, Record<string, unknown>[]]>)
  const poolsOf = new Map(pools)
  for (const c of clusters) {
    const id = `lke:${String(c.id)}`
    const nodes = (poolsOf.get(String(c.id)) ?? []).flatMap((p) => arr(p.nodes))
    out.push(node(id, 'compute', String(c.label), String(c.region), String(c.status ?? 'unknown'), 'lke', { k8sVersion: c.k8s_version ?? null, nodes: nodes.length }, regionNode(c.region),
      nodes.filter((n) => n.instance_id != null).map((n) => ({ to: String(n.instance_id), kind: 'member_of' as const }))))
  }

  for (const d of databases) {
    out.push(node(`db:${String(d.id)}`, 'database', String(d.label), String(d.region), String(d.status ?? 'unknown'), 'database', { engine: d.engine ?? null, type: d.type ?? null, clusterSize: d.cluster_size ?? null }, regionNode(d.region)))
  }

  return pruneLinks(out)
}

// --- Cloudflare ------------------------------------------------------------------

const PROXIED_TYPES = new Set(['A', 'AAAA', 'CNAME'])
export const CLOUDFLARE_GRAPH_ZONE_LIMIT = 25

export async function listCloudflareRelations(get: JsonGet, base: string, accountId: string): Promise<CloudResource[]> {
  const acct = encodeURIComponent(accountId)
  const gaps: string[] = []
  const root = `cf-account:${accountId}`
  const out: CloudResource[] = [node(root, 'other', 'Cloudflare account', 'global', 'active', 'account', { gaps })]

  // Zones were the driver's first read before; they must succeed.
  const zones = arr(rec(await get<unknown>(`${base}/client/v4/zones?account.id=${acct}&per_page=50`)).result)
  const [workers, buckets] = await Promise.all([
    layer(gaps, 'Workers', async () => arr(rec(await get<unknown>(`${base}/client/v4/accounts/${acct}/workers/scripts`)).result), []),
    layer(gaps, 'R2 buckets', async () => arr(rec(rec(await get<unknown>(`${base}/client/v4/accounts/${acct}/r2/buckets`)).result).buckets), []),
  ])
  for (const w of workers) out.push(node(String(w.id), 'serverless', String(w.id), 'global', 'active', 'worker', { kind: 'worker' }, root))
  for (const b of buckets) out.push(node(String(b.name), 'storage', String(b.name), 'global', 'active', 'r2', { kind: 'r2' }, root))

  if (zones.length > CLOUDFLARE_GRAPH_ZONE_LIMIT) {
    gaps.push(`DNS and routes read for the first ${CLOUDFLARE_GRAPH_ZONE_LIMIT} of ${zones.length} zones`)
  }
  const origins = new Map<string, CloudResource>()
  const detail = await Promise.all(
    zones.slice(0, CLOUDFLARE_GRAPH_ZONE_LIMIT).map(async (z) => {
      const zid = String(z.id)
      const [records, routes] = await Promise.all([
        layer(gaps, `DNS for ${String(z.name)}`, async () => arr(rec(await get<unknown>(`${base}/client/v4/zones/${zid}/dns_records?per_page=100`)).result), []),
        layer(gaps, `Worker routes for ${String(z.name)}`, async () => arr(rec(await get<unknown>(`${base}/client/v4/zones/${zid}/workers/routes`)).result), []),
      ])
      return { z, records, routes }
    }),
  )
  const covered = new Set(detail.map((d) => String(d.z.id)))
  for (const z of zones) {
    if (!covered.has(String(z.id))) out.push(node(String(z.id), 'cdn', String(z.name), 'global', String(z.status ?? 'unknown'), 'zone', { kind: 'zone', plan: rec(z.plan).name ?? null }, root))
  }

  for (const { z, records, routes } of detail) {
    const zid = String(z.id)
    out.push(node(zid, 'cdn', String(z.name), 'global', String(z.status ?? 'unknown'), 'zone', { kind: 'zone', plan: rec(z.plan).name ?? null, records: records.length }, root,
      routes.filter((r) => r.script).map((r) => ({ to: String(r.script), kind: 'routes_to' as const, label: String(r.pattern ?? '') }))))
    for (const r of records.filter((x) => PROXIED_TYPES.has(String(x.type)))) {
      const content = String(r.content ?? '')
      const originId = `origin:${content}`
      if (!origins.has(originId)) {
        origins.set(originId, node(originId, 'other', content, 'external', 'unknown', 'origin', { kind: String(r.type) === 'CNAME' ? 'hostname' : 'ip' }, root))
      }
      out.push(node(`dns:${String(r.id)}`, 'network', String(r.name), 'global', 'active', 'dns_record', {
        recordType: r.type,
        proxied: r.proxied === true,
        ttl: r.ttl ?? null,
      }, zid, [{ to: originId, kind: 'routes_to', label: r.proxied ? 'proxied' : 'DNS only' }]))
    }
  }
  out.push(...origins.values())
  return pruneLinks(out)
}
