import { config } from '../../config.js'
import { ProviderError, type CloudResource } from './drivers.js'

/**
 * DigitalOcean architecture inventory.
 *
 * A DigitalOcean token can be limited to individual read scopes. Droplets are
 * the baseline resource for this driver and therefore remain required; every
 * other service is best-effort so a token returns the parts of the account it
 * is allowed to see. The API paginates all list operations at 200 records, so
 * discovery follows provider-supplied `links.pages.next` links with a hard cap.
 */

interface PageEnvelope {
  links?: { pages?: { next?: string } }
}

interface DoRegion {
  slug?: string
}

interface DoNetworkAddress {
  ip_address?: string
  netmask?: string
  gateway?: string
  type?: string
}

interface DoDroplet {
  id?: number
  name?: string
  status?: string
  region?: DoRegion
  size_slug?: string
  memory?: number
  vcpus?: number
  disk?: number
  locked?: boolean
  created_at?: string
  features?: string[]
  tags?: string[]
  volume_ids?: string[]
  vpc_uuid?: string
  image?: { id?: number; name?: string; distribution?: string; slug?: string; type?: string }
  networks?: { v4?: DoNetworkAddress[]; v6?: DoNetworkAddress[] }
}

interface DoVpc {
  id?: string
  urn?: string
  name?: string
  description?: string
  region?: string
  ip_range?: string
  created_at?: string
  default?: boolean
}

interface DoVpcPeering {
  id?: string
  name?: string
  status?: string
  vpc_ids?: string[]
  created_at?: string
}

interface DoFirewallRulePeers {
  addresses?: string[]
  droplet_ids?: number[]
  load_balancer_uids?: string[]
  kubernetes_ids?: string[]
  tags?: string[]
}

interface DoFirewallRule {
  protocol?: string
  ports?: string
  sources?: DoFirewallRulePeers
  destinations?: DoFirewallRulePeers
}

interface DoFirewall {
  id?: string
  name?: string
  status?: string
  created_at?: string
  droplet_ids?: number[]
  tags?: string[]
  inbound_rules?: DoFirewallRule[]
  outbound_rules?: DoFirewallRule[]
}

interface DoVolume {
  id?: string
  name?: string
  description?: string
  region?: DoRegion
  size_gigabytes?: number
  created_at?: string
  droplet_ids?: number[]
  filesystem_type?: string
  filesystem_label?: string
  tags?: string[]
}

interface DoDatabase {
  id?: string
  name?: string
  status?: string
  region?: string
  engine?: string
  version?: string
  size?: string
  num_nodes?: number
  private_network_uuid?: string
  project_id?: string
  created_at?: string
  connection?: { host?: string; port?: number }
  private_connection?: { host?: string; port?: number }
  maintenance_window?: { day?: string; hour?: string; pending?: boolean }
  tags?: string[]
}

interface DoForwardingRule {
  entry_protocol?: string
  entry_port?: number
  target_protocol?: string
  target_port?: number
  certificate_id?: string
  tls_passthrough?: boolean
}

interface DoLoadBalancer {
  id?: string
  name?: string
  status?: string
  region?: DoRegion
  ip?: string
  ipv6?: string
  size?: string
  size_unit?: number
  type?: string
  algorithm?: string
  vpc_uuid?: string
  project_id?: string
  droplet_ids?: number[]
  tag?: string
  forwarding_rules?: DoForwardingRule[]
  health_check?: { protocol?: string; port?: number; path?: string; check_interval_seconds?: number }
  redirect_http_to_https?: boolean
  enable_proxy_protocol?: boolean
  enable_backend_keepalive?: boolean
  disable_lets_encrypt_dns_records?: boolean
  created_at?: string
}

interface DoKubernetesNodePool {
  id?: string
  name?: string
  size?: string
  count?: number
  tags?: string[]
  labels?: Record<string, string>
  auto_scale?: boolean
  min_nodes?: number
  max_nodes?: number
  nodes?: Array<{ id?: string; name?: string; status?: { state?: string }; droplet_id?: string }>
}

interface DoKubernetesCluster {
  id?: string
  name?: string
  region?: string
  status?: { state?: string; message?: string }
  version?: string
  endpoint?: string
  ipv4?: string
  cluster_subnet?: string
  service_subnet?: string
  vpc_uuid?: string
  project_id?: string
  ha?: boolean
  auto_upgrade?: boolean
  surge_upgrade?: boolean
  created_at?: string
  updated_at?: string
  maintenance_policy?: { start_time?: string; day?: string; duration?: string }
  node_pools?: DoKubernetesNodePool[]
  tags?: string[]
}

interface DoAppComponent {
  name?: string
  instance_count?: number
  instance_size_slug?: string
}

interface DoApp {
  id?: string
  spec?: {
    name?: string
    region?: string
    services?: DoAppComponent[]
    static_sites?: DoAppComponent[]
    functions?: DoAppComponent[]
    workers?: DoAppComponent[]
    jobs?: DoAppComponent[]
    databases?: Array<{ name?: string; cluster_name?: string; engine?: string; production?: boolean }>
    domains?: Array<{ domain?: string; type?: string; zone?: string }>
  }
  active_deployment?: { id?: string; phase?: string; created_at?: string }
  in_progress_deployment?: { id?: string; phase?: string }
  default_ingress?: string
  live_url?: string
  project_id?: string
  tier_slug?: string
  created_at?: string
  updated_at?: string
}

interface DoCdnEndpoint {
  id?: string
  origin?: string
  endpoint?: string
  custom_domain?: string
  certificate_id?: string
  ttl?: number
  created_at?: string
}

interface DoReservedIp {
  ip?: string
  locked?: boolean
  project_id?: string
  region?: DoRegion
  droplet?: { id?: number; name?: string }
}

interface DoDomain {
  name?: string
  ttl?: number
}

interface DoSnapshot {
  id?: string
  name?: string
  created_at?: string
  regions?: string[]
  resource_id?: string
  resource_type?: string
  min_disk_size?: number
  size_gigabytes?: number
  tags?: string[]
}

interface DoFunctionsNamespace {
  namespace?: string
  uuid?: string
  label?: string
  region?: string
  api_host?: string
  created_at?: string
  updated_at?: string
  // The API also returns a secret `key`; it is intentionally never modeled or serialized.
}

interface DoRegistry {
  name?: string
  region?: string
  storage_usage_bytes?: number
  storage_usage_bytes_updated_at?: string
  created_at?: string
  subscription?: { tier?: { slug?: string }; created_at?: string; updated_at?: string }
}

class DigitalOceanScopeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DigitalOceanScopeError'
  }
}

const MAX_PAGES = 50

function apiUrl(path: string): URL {
  return new URL(`${config.DO_API_BASE.replace(/\/$/, '')}${path}`)
}

/** Keep pagination on the configured DigitalOcean API host and under /v2/. */
function paginationUrl(value: string): URL {
  let candidate: URL
  try {
    candidate = new URL(value, config.DO_API_BASE)
  } catch {
    throw new ProviderError('unreachable', 'DigitalOcean returned an invalid pagination URL')
  }
  if (!candidate.pathname.startsWith('/v2/')) {
    throw new ProviderError('unreachable', 'DigitalOcean returned an unsafe pagination URL')
  }
  const base = new URL(config.DO_API_BASE)
  return new URL(`${candidate.pathname}${candidate.search}`, base)
}

async function fetchPage<T extends PageEnvelope>(url: URL, token: string): Promise<T> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), config.CLOUD_PROVIDER_TIMEOUT_MS)
  let res: Response
  try {
    res = await fetch(url, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: ctrl.signal,
    })
  } catch (err) {
    throw new ProviderError('unreachable', err instanceof Error ? err.message : String(err))
  } finally {
    clearTimeout(timer)
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '')
    const message = `digitalocean responded ${res.status}${text ? `: ${text.slice(0, 300)}` : ''}`
    if (res.status === 401) throw new ProviderError('wrong_credentials', message)
    // DigitalOcean custom-scope tokens use 403 for a resource the token cannot read.
    if (res.status === 403) throw new DigitalOceanScopeError(message)
    throw new ProviderError('unreachable', message)
  }

  try {
    return (await res.json()) as T
  } catch (err) {
    throw new ProviderError(
      'unreachable',
      `DigitalOcean returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

async function listAll<T>(path: string, key: string, token: string): Promise<T[]> {
  const out: T[] = []
  const seen = new Set<string>()
  let next: URL | undefined = apiUrl(path)

  for (let page = 0; next && page < MAX_PAGES; page += 1) {
    if (seen.has(next.href)) throw new ProviderError('unreachable', 'DigitalOcean pagination loop detected')
    seen.add(next.href)
    const body: PageEnvelope & Record<string, unknown> = await fetchPage<
      PageEnvelope & Record<string, unknown>
    >(next, token)
    const items = body[key]
    if (!Array.isArray(items)) {
      throw new ProviderError('unreachable', `DigitalOcean response is missing the ${key} array`)
    }
    out.push(...(items as T[]))
    const href: string | undefined = body.links?.pages?.next
    next = href ? paginationUrl(href) : undefined
  }

  if (next) throw new ProviderError('unreachable', `DigitalOcean pagination exceeded ${MAX_PAGES} pages`)
  return out
}

async function optional(task: () => Promise<CloudResource[]>): Promise<CloudResource[]> {
  try {
    return await task()
  } catch (err) {
    if (err instanceof DigitalOceanScopeError || err instanceof ProviderError) return []
    throw err
  }
}

async function required(task: () => Promise<CloudResource[]>, scope: string): Promise<CloudResource[]> {
  try {
    return await task()
  } catch (err) {
    if (err instanceof DigitalOceanScopeError) {
      throw new ProviderError('wrong_credentials', `DigitalOcean token needs the ${scope} scope`)
    }
    throw err
  }
}

const normalizeRules = (rules?: DoFirewallRule[]): Array<Record<string, unknown>> =>
  (rules ?? []).map((rule) => ({
    protocol: rule.protocol,
    ports: rule.ports,
    ...(rule.sources ? { sources: rule.sources } : {}),
    ...(rule.destinations ? { destinations: rule.destinations } : {}),
  }))

async function droplets(token: string): Promise<CloudResource[]> {
  const items = await listAll<DoDroplet>('/v2/droplets?per_page=200', 'droplets', token)
  return items.map((droplet) => {
    const ipv4 = droplet.networks?.v4 ?? []
    const ipv6 = droplet.networks?.v6 ?? []
    return {
      id: String(droplet.id ?? ''),
      type: 'compute',
      name: droplet.name ?? String(droplet.id ?? ''),
      region: droplet.region?.slug ?? '',
      status: droplet.status ?? 'unknown',
      metadata: {
        service: 'droplet',
        size: droplet.size_slug,
        vcpus: droplet.vcpus,
        memoryMb: droplet.memory,
        diskGb: droplet.disk,
        vpcId: droplet.vpc_uuid,
        privateIp: ipv4.find((address) => address.type === 'private')?.ip_address,
        publicIp: ipv4.find((address) => address.type === 'public')?.ip_address,
        ipv4,
        ipv6,
        volumeIds: droplet.volume_ids ?? [],
        image: droplet.image
          ? {
              id: droplet.image.id,
              name: droplet.image.name,
              distribution: droplet.image.distribution,
              slug: droplet.image.slug,
              type: droplet.image.type,
            }
          : null,
        features: droplet.features ?? [],
        tags: droplet.tags ?? [],
        locked: droplet.locked,
        createdAt: droplet.created_at,
      },
    }
  })
}

async function vpcs(token: string): Promise<CloudResource[]> {
  const items = await listAll<DoVpc>('/v2/vpcs?per_page=200', 'vpcs', token)
  return items.map((vpc) => ({
    id: vpc.id ?? '',
    type: 'network',
    name: vpc.name ?? vpc.id ?? '',
    region: vpc.region ?? '',
    status: 'active',
    metadata: {
      service: 'vpc',
      cidr: vpc.ip_range,
      isDefault: vpc.default,
      description: vpc.description,
      urn: vpc.urn,
      createdAt: vpc.created_at,
    },
  }))
}

async function vpcPeerings(token: string): Promise<CloudResource[]> {
  const items = await listAll<DoVpcPeering>('/v2/vpc_peerings?per_page=200', 'vpc_peerings', token)
  return items.map((peering) => ({
    id: peering.id ?? '',
    type: 'network',
    name: peering.name ?? peering.id ?? '',
    region: 'global',
    status: peering.status ?? 'unknown',
    metadata: { service: 'vpc_peering', vpcIds: peering.vpc_ids ?? [], createdAt: peering.created_at },
  }))
}

async function firewalls(token: string): Promise<CloudResource[]> {
  const items = await listAll<DoFirewall>('/v2/firewalls?per_page=200', 'firewalls', token)
  return items.map((firewall) => ({
    id: firewall.id ?? '',
    type: 'network',
    name: firewall.name ?? firewall.id ?? '',
    region: 'global',
    status: firewall.status ?? 'unknown',
    metadata: {
      service: 'firewall',
      dropletIds: (firewall.droplet_ids ?? []).map(String),
      tags: firewall.tags ?? [],
      inboundRules: normalizeRules(firewall.inbound_rules),
      outboundRules: normalizeRules(firewall.outbound_rules),
      createdAt: firewall.created_at,
    },
  }))
}

async function volumes(token: string): Promise<CloudResource[]> {
  const items = await listAll<DoVolume>('/v2/volumes?per_page=200', 'volumes', token)
  return items.map((volume) => ({
    id: volume.id ?? '',
    type: 'storage',
    name: volume.name ?? volume.id ?? '',
    region: volume.region?.slug ?? '',
    status: (volume.droplet_ids?.length ?? 0) > 0 ? 'attached' : 'available',
    metadata: {
      service: 'volume',
      sizeGb: volume.size_gigabytes,
      dropletIds: (volume.droplet_ids ?? []).map(String),
      filesystemType: volume.filesystem_type,
      filesystemLabel: volume.filesystem_label,
      description: volume.description,
      tags: volume.tags ?? [],
      createdAt: volume.created_at,
    },
  }))
}

async function databases(token: string): Promise<CloudResource[]> {
  const items = await listAll<DoDatabase>('/v2/databases?per_page=200', 'databases', token)
  return items.map((database) => ({
    id: database.id ?? '',
    type: 'database',
    name: database.name ?? database.id ?? '',
    region: database.region ?? '',
    status: database.status ?? 'unknown',
    metadata: {
      service: 'database',
      engine: database.engine,
      version: database.version,
      size: database.size,
      nodeCount: database.num_nodes,
      vpcId: database.private_network_uuid,
      projectId: database.project_id,
      publicEndpoint: database.connection
        ? { host: database.connection.host, port: database.connection.port }
        : null,
      privateEndpoint: database.private_connection
        ? { host: database.private_connection.host, port: database.private_connection.port }
        : null,
      maintenanceWindow: database.maintenance_window,
      tags: database.tags ?? [],
      createdAt: database.created_at,
    },
  }))
}

async function loadBalancers(token: string): Promise<CloudResource[]> {
  const items = await listAll<DoLoadBalancer>('/v2/load_balancers?per_page=200', 'load_balancers', token)
  return items.map((loadBalancer) => ({
    id: loadBalancer.id ?? '',
    type: 'loadbalancer',
    name: loadBalancer.name ?? loadBalancer.id ?? '',
    region: loadBalancer.region?.slug ?? 'global',
    status: loadBalancer.status ?? 'unknown',
    metadata: {
      service: 'load_balancer',
      lbType: loadBalancer.type,
      size: loadBalancer.size,
      sizeUnits: loadBalancer.size_unit,
      algorithm: loadBalancer.algorithm,
      ip: loadBalancer.ip,
      ipv6: loadBalancer.ipv6,
      vpcId: loadBalancer.vpc_uuid,
      projectId: loadBalancer.project_id,
      dropletIds: (loadBalancer.droplet_ids ?? []).map(String),
      tag: loadBalancer.tag,
      forwardingRules: (loadBalancer.forwarding_rules ?? []).map((rule) => ({
        entryProtocol: rule.entry_protocol,
        entryPort: rule.entry_port,
        targetProtocol: rule.target_protocol,
        targetPort: rule.target_port,
        certificateId: rule.certificate_id,
        tlsPassthrough: rule.tls_passthrough,
      })),
      healthCheck: loadBalancer.health_check,
      redirectHttpToHttps: loadBalancer.redirect_http_to_https,
      proxyProtocol: loadBalancer.enable_proxy_protocol,
      backendKeepalive: loadBalancer.enable_backend_keepalive,
      createdAt: loadBalancer.created_at,
    },
  }))
}

async function kubernetesClusters(token: string): Promise<CloudResource[]> {
  const items = await listAll<DoKubernetesCluster>(
    '/v2/kubernetes/clusters?per_page=200',
    'kubernetes_clusters',
    token,
  )
  return items.map((cluster) => ({
    id: cluster.id ?? '',
    type: 'compute',
    name: cluster.name ?? cluster.id ?? '',
    region: cluster.region ?? '',
    status: cluster.status?.state ?? 'unknown',
    metadata: {
      service: 'kubernetes',
      statusMessage: cluster.status?.message,
      version: cluster.version,
      endpoint: cluster.endpoint,
      ipv4: cluster.ipv4,
      clusterSubnet: cluster.cluster_subnet,
      serviceSubnet: cluster.service_subnet,
      vpcId: cluster.vpc_uuid,
      projectId: cluster.project_id,
      highAvailability: cluster.ha,
      autoUpgrade: cluster.auto_upgrade,
      surgeUpgrade: cluster.surge_upgrade,
      maintenancePolicy: cluster.maintenance_policy,
      nodePools: (cluster.node_pools ?? []).map((pool) => ({
        id: pool.id,
        name: pool.name,
        size: pool.size,
        count: pool.count,
        autoScale: pool.auto_scale,
        minNodes: pool.min_nodes,
        maxNodes: pool.max_nodes,
        tags: pool.tags ?? [],
        labels: pool.labels ?? {},
        nodes: (pool.nodes ?? []).map((node) => ({
          id: node.id,
          dropletId: node.droplet_id,
          name: node.name,
          status: node.status?.state,
        })),
      })),
      tags: cluster.tags ?? [],
      createdAt: cluster.created_at,
      updatedAt: cluster.updated_at,
    },
  }))
}

const summarizeComponents = (components?: DoAppComponent[]): Array<Record<string, unknown>> =>
  (components ?? []).map((component) => ({
    name: component.name,
    instanceCount: component.instance_count,
    instanceSize: component.instance_size_slug,
  }))

async function apps(token: string): Promise<CloudResource[]> {
  const items = await listAll<DoApp>('/v2/apps?per_page=200&with_projects=true', 'apps', token)
  return items.map((app) => ({
    id: app.id ?? '',
    type: 'serverless',
    name: app.spec?.name ?? app.id ?? '',
    region: app.spec?.region ?? 'global',
    status: app.in_progress_deployment?.phase ?? app.active_deployment?.phase ?? 'unknown',
    metadata: {
      service: 'app_platform',
      projectId: app.project_id,
      tier: app.tier_slug,
      defaultIngress: app.default_ingress,
      liveUrl: app.live_url,
      activeDeploymentId: app.active_deployment?.id,
      services: summarizeComponents(app.spec?.services),
      staticSites: summarizeComponents(app.spec?.static_sites),
      functions: summarizeComponents(app.spec?.functions),
      workers: summarizeComponents(app.spec?.workers),
      jobs: summarizeComponents(app.spec?.jobs),
      databases: (app.spec?.databases ?? []).map((database) => ({
        name: database.name,
        clusterName: database.cluster_name,
        engine: database.engine,
        production: database.production,
      })),
      domains: app.spec?.domains ?? [],
      createdAt: app.created_at,
      updatedAt: app.updated_at,
    },
  }))
}

function spaceFromOrigin(origin?: string): { name?: string; region?: string } {
  if (!origin) return {}
  const match = origin.match(/^([^.]+)\.([^.]+)\.digitaloceanspaces\.com$/i)
  return match ? { name: match[1], region: match[2] } : {}
}

async function cdnEndpoints(token: string): Promise<CloudResource[]> {
  const items = await listAll<DoCdnEndpoint>('/v2/cdn/endpoints?per_page=200', 'endpoints', token)
  return items.map((endpoint) => {
    const space = spaceFromOrigin(endpoint.origin)
    return {
      id: endpoint.id ?? '',
      type: 'cdn',
      name: endpoint.custom_domain ?? endpoint.endpoint ?? endpoint.id ?? '',
      region: space.region ?? 'global',
      status: 'active',
      metadata: {
        service: 'cdn',
        origin: endpoint.origin,
        endpoint: endpoint.endpoint,
        customDomain: endpoint.custom_domain,
        certificateId: endpoint.certificate_id,
        ttl: endpoint.ttl,
        spaceName: space.name,
        createdAt: endpoint.created_at,
      },
    }
  })
}

async function reservedIps(token: string): Promise<CloudResource[]> {
  const items = await listAll<DoReservedIp>('/v2/reserved_ips?per_page=200', 'reserved_ips', token)
  return items.map((reservedIp) => ({
    id: reservedIp.ip ?? '',
    type: 'network',
    name: reservedIp.ip ?? '',
    region: reservedIp.region?.slug ?? '',
    status: reservedIp.droplet ? 'assigned' : 'available',
    metadata: {
      service: 'reserved_ip',
      dropletId: reservedIp.droplet?.id !== undefined ? String(reservedIp.droplet.id) : undefined,
      dropletName: reservedIp.droplet?.name,
      projectId: reservedIp.project_id,
      locked: reservedIp.locked,
    },
  }))
}

async function domains(token: string): Promise<CloudResource[]> {
  const items = await listAll<DoDomain>('/v2/domains?per_page=200', 'domains', token)
  return items.map((domain) => ({
    id: domain.name ?? '',
    type: 'network',
    name: domain.name ?? '',
    region: 'global',
    status: 'active',
    // Deliberately omit zone_file; it can be large and records are not needed for topology.
    metadata: { service: 'dns_domain', ttl: domain.ttl },
  }))
}

async function snapshots(token: string): Promise<CloudResource[]> {
  const items = await listAll<DoSnapshot>('/v2/snapshots?per_page=200', 'snapshots', token)
  return items.map((snapshot) => ({
    id: snapshot.id ?? '',
    type: 'storage',
    name: snapshot.name ?? snapshot.id ?? '',
    region: snapshot.regions?.[0] ?? 'global',
    status: 'available',
    metadata: {
      service: 'snapshot',
      regions: snapshot.regions ?? [],
      resourceId: snapshot.resource_id,
      resourceType: snapshot.resource_type,
      minDiskSizeGb: snapshot.min_disk_size,
      sizeGb: snapshot.size_gigabytes,
      tags: snapshot.tags ?? [],
      createdAt: snapshot.created_at,
    },
  }))
}

async function functionsNamespaces(token: string): Promise<CloudResource[]> {
  const items = await listAll<DoFunctionsNamespace>(
    '/v2/functions/namespaces?per_page=200',
    'namespaces',
    token,
  )
  return items.map((namespace) => ({
    id: namespace.namespace ?? namespace.uuid ?? '',
    type: 'serverless',
    name: namespace.label ?? namespace.namespace ?? namespace.uuid ?? '',
    region: namespace.region ?? '',
    status: 'active',
    metadata: {
      service: 'functions',
      uuid: namespace.uuid,
      apiHost: namespace.api_host,
      createdAt: namespace.created_at,
      updatedAt: namespace.updated_at,
      // Never expose the namespace's API key returned by DigitalOcean.
    },
  }))
}

async function registries(token: string): Promise<CloudResource[]> {
  const items = await listAll<DoRegistry>('/v2/registries?per_page=200', 'registries', token)
  return items.map((registry) => ({
    id: registry.name ?? '',
    type: 'storage',
    name: registry.name ?? '',
    region: registry.region ?? 'global',
    status: 'active',
    metadata: {
      service: 'container_registry',
      storageUsageBytes: registry.storage_usage_bytes,
      storageUsageUpdatedAt: registry.storage_usage_bytes_updated_at,
      subscriptionTier: registry.subscription?.tier?.slug,
      createdAt: registry.created_at,
    },
  }))
}

export async function listDigitalOceanResourcesDeep(token: string): Promise<CloudResource[]> {
  const tasks: Array<Promise<CloudResource[]>> = [
    required(() => droplets(token), 'droplet:read (or api:read)'),
    optional(() => vpcs(token)),
    optional(() => vpcPeerings(token)),
    optional(() => firewalls(token)),
    optional(() => volumes(token)),
    optional(() => databases(token)),
    optional(() => loadBalancers(token)),
    optional(() => kubernetesClusters(token)),
    optional(() => apps(token)),
    optional(() => cdnEndpoints(token)),
    optional(() => reservedIps(token)),
    optional(() => domains(token)),
    optional(() => snapshots(token)),
    optional(() => functionsNamespaces(token)),
    optional(() => registries(token)),
  ]
  return (await Promise.all(tasks)).flat()
}
