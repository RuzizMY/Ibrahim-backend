import { describe, expect, it } from 'vitest'
import type { CloudResource } from '../src/modules/cloud-accounts/drivers.js'
import {
  listAzureRelations,
  listCloudflareRelations,
  listGcpRelations,
  listLinodeRelations,
  type JsonGet,
  type ResourceLink,
} from '../src/modules/cloud-accounts/relations.js'
import { azureSizeKey, normalizeRegion, normalizeType, parseCatalog } from '../src/modules/cloud/catalog.js'
import { alternativesFor } from '../src/modules/cloud/compare.js'
import {
  applyReviews,
  matchesFilter,
  type OverviewFinding,
  type ReviewState,
} from '../src/modules/cloud/overview.js'
import { fingerprintSchema, matchResource, reviewBodySchema, viewFilterSchema } from '../src/modules/cloud/workspace.js'

/**
 * docs/CLOUD.md phases 3 + 5 — relationship graphs for Azure, GCP, Linode and
 * Cloudflare, the review state of a finding, view filters, and the Azure/GCP
 * catalogues. The enumerators take a `get`, so each provider is a table of
 * canned responses here: no network, no database.
 */

/** A `get` that answers by URL prefix (longest wins) and records what was asked. */
function fakeGet(routes: Record<string, unknown>, failing: string[] = []) {
  const calls: string[] = []
  const keys = Object.keys(routes).sort((a, b) => b.length - a.length)
  const get: JsonGet = async <T>(url: string) => {
    calls.push(url)
    if (failing.some((f) => url.includes(f))) throw new Error('403 forbidden')
    const path = url.replace(/^https?:\/\/[^/]+/, '')
    const key = keys.find((k) => path.startsWith(k))
    if (!key) throw new Error(`no route for ${path}`)
    return routes[key] as T
  }
  return { get, calls }
}

const byId = (rs: CloudResource[]) => new Map(rs.map((r) => [r.id, r]))
const links = (r: CloudResource | undefined) => ((r?.metadata.links as ResourceLink[]) ?? []).map((l) => `${l.kind}:${l.to}`)

describe('Azure relationships', () => {
  const RG = '/subscriptions/s1/resourceGroups/Prod-RG'
  const routes = {
    '/subscriptions/s1/resources': {
      value: [
        { id: `${RG}/providers/Microsoft.Compute/virtualMachines/web1`, name: 'web1', type: 'Microsoft.Compute/virtualMachines', location: 'eastus' },
        { id: `${RG}/providers/Microsoft.Storage/storageAccounts/logs`, name: 'logs', type: 'Microsoft.Storage/storageAccounts', location: 'eastus' },
      ],
    },
    '/subscriptions/s1/resourcegroups': { value: [{ id: RG, name: 'Prod-RG', location: 'eastus', tags: { env: 'prod' } }] },
    '/subscriptions/s1/providers/Microsoft.Network/virtualNetworks': {
      value: [
        {
          id: `${RG}/providers/Microsoft.Network/virtualNetworks/vnet1`,
          name: 'vnet1',
          location: 'eastus',
          properties: {
            provisioningState: 'Succeeded',
            addressSpace: { addressPrefixes: ['10.0.0.0/16'] },
            subnets: [{ id: `${RG}/providers/Microsoft.Network/virtualNetworks/vnet1/subnets/app`, name: 'app', properties: { addressPrefix: '10.0.1.0/24' } }],
          },
        },
      ],
    },
    '/subscriptions/s1/providers/Microsoft.Network/networkInterfaces': {
      value: [
        {
          id: `${RG}/providers/Microsoft.Network/networkInterfaces/nic1`,
          properties: {
            virtualMachine: { id: `${RG}/providers/Microsoft.Compute/virtualMachines/WEB1` },
            ipConfigurations: [{ properties: { subnet: { id: `${RG}/providers/Microsoft.Network/virtualNetworks/vnet1/subnets/app` } } }],
          },
        },
      ],
    },
    '/subscriptions/s1/providers/Microsoft.Compute/virtualMachines': {
      value: [
        {
          id: `${RG}/providers/Microsoft.Compute/virtualMachines/web1`,
          name: 'web1',
          location: 'eastus',
          tags: { team: 'checkout' },
          properties: {
            hardwareProfile: { vmSize: 'Standard_D4s_v5' },
            networkProfile: { networkInterfaces: [{ id: `${RG}/providers/Microsoft.Network/networkInterfaces/NIC1` }] },
            storageProfile: { osDisk: { osType: 'Linux', managedDisk: { id: `${RG}/providers/Microsoft.Compute/disks/web1-os` } } },
            instanceView: { statuses: [{ code: 'ProvisioningState/succeeded' }, { code: 'PowerState/deallocated' }] },
          },
        },
      ],
    },
    '/subscriptions/s1/providers/Microsoft.Network/loadBalancers': {
      value: [
        {
          id: `${RG}/providers/Microsoft.Network/loadBalancers/lb1`,
          name: 'lb1',
          location: 'eastus',
          sku: { name: 'Standard' },
          properties: {
            backendAddressPools: [
              { properties: { backendIPConfigurations: [{ id: `${RG}/providers/Microsoft.Network/networkInterfaces/nic1/ipConfigurations/ipconfig1` }] } },
            ],
            loadBalancingRules: [{}],
          },
        },
      ],
    },
    '/subscriptions/s1/providers/Microsoft.ContainerService': { value: [] },
  }

  it('nests subscription → resource group → VNet → subnet → VM, case-insensitively', async () => {
    const { get } = fakeGet(routes, ['DBforPostgreSQL'])
    const out = byId(await listAzureRelations(get, 'https://m', 's1'))
    const rg = '/subscriptions/s1/resourcegroups/prod-rg'
    const vm = out.get(`${rg}/providers/microsoft.compute/virtualmachines/web1`)!
    expect(out.get(rg)!.metadata.parentId).toBe('/subscriptions/s1')
    expect(out.get(`${rg}/providers/microsoft.network/virtualnetworks/vnet1`)!.metadata.parentId).toBe(rg)
    expect(vm.metadata.parentId).toBe(`${rg}/providers/microsoft.network/virtualnetworks/vnet1/subnets/app`)
    expect(vm.metadata.vmSize).toBe('Standard_D4s_v5')
    expect(vm.status).toBe('deallocated')
    // the storage account the generic list found stays, inside its resource group
    expect(out.get(`${rg}/providers/microsoft.storage/storageaccounts/logs`)!.metadata.parentId).toBe(rg)
  })

  it('draws the load balancer to the VM behind its backend pool, through the NIC', async () => {
    const { get } = fakeGet(routes, ['DBforPostgreSQL'])
    const out = byId(await listAzureRelations(get, 'https://m', 's1'))
    expect(links(out.get('/subscriptions/s1/resourcegroups/prod-rg/providers/microsoft.network/loadbalancers/lb1'))).toEqual([
      'routes_to:/subscriptions/s1/resourcegroups/prod-rg/providers/microsoft.compute/virtualmachines/web1',
    ])
  })

  it('names a layer it could not read instead of failing the graph', async () => {
    const { get } = fakeGet(routes, ['DBforPostgreSQL'])
    const out = byId(await listAzureRelations(get, 'https://m', 's1'))
    expect(out.get('/subscriptions/s1')!.metadata.gaps).toEqual(['PostgreSQL flexible servers: 403 forbidden'])
    // the OS disk is not in the inventory, so no edge points into nothing
    expect(links(out.get('/subscriptions/s1/resourcegroups/prod-rg/providers/microsoft.compute/virtualmachines/web1'))).toEqual([])
  })
})

describe('GCP relationships', () => {
  const C = '/compute/v1/projects/p1'
  const NET = 'https://www.googleapis.com/compute/v1/projects/p1/global/networks/default'
  const SUB = 'https://www.googleapis.com/compute/v1/projects/p1/regions/us-central1/subnetworks/default'
  const VM = 'https://www.googleapis.com/compute/v1/projects/p1/zones/us-central1-a/instances/web-1'
  const IG = 'https://www.googleapis.com/compute/v1/projects/p1/zones/us-central1-a/instanceGroups/web'
  const BS = 'https://www.googleapis.com/compute/v1/projects/p1/global/backendServices/web-bs'
  const routes = {
    [`${C}/aggregated/instances`]: {
      items: {
        'zones/us-central1-a': {
          instances: [{ id: '111', name: 'web-1', status: 'RUNNING', zone: 'zones/us-central1-a', machineType: 'zones/us-central1-a/machineTypes/n2-standard-4', selfLink: VM, labels: { env: 'prod' }, networkInterfaces: [{ network: NET, subnetwork: SUB, networkIP: '10.128.0.2' }] }],
        },
      },
    },
    [`${C}/global/networks`]: { items: [{ name: 'default', selfLink: NET, autoCreateSubnetworks: true }] },
    [`${C}/aggregated/subnetworks`]: { items: { 'regions/us-central1': { subnetworks: [{ name: 'default', selfLink: SUB, network: NET, ipCidrRange: '10.128.0.0/20' }] } } },
    [`${C}/aggregated/forwardingRules`]: { items: { global: { forwardingRules: [{ name: 'web-fr', selfLink: 'https://www.googleapis.com/compute/v1/projects/p1/global/forwardingRules/web-fr', backendService: BS, IPAddress: '34.1.1.1' }] } } },
    [`${C}/aggregated/backendServices`]: { items: { global: { backendServices: [{ name: 'web-bs', selfLink: BS, backends: [{ group: IG }] }] } } },
    [`${C}/aggregated/instanceGroups`]: { items: { 'zones/us-central1-a': { instanceGroups: [{ name: 'web', selfLink: IG, network: NET, subnetwork: SUB, size: 1 }] } } },
    [`${C}/zones/us-central1-a/instanceGroups/web/listInstances`]: { items: [{ instance: VM }] },
    '/sql/v1beta4/projects/p1/instances': { items: [{ name: 'orders', region: 'us-central1', state: 'RUNNABLE', settings: { tier: 'db-custom-2-8192', ipConfiguration: { privateNetwork: 'projects/p1/global/networks/default' } } }] },
    '/v1/projects/p1/locations/-/clusters': { clusters: [] },
  }

  it('follows forwarding rule → backend service → instance group → instance', async () => {
    const { get } = fakeGet(routes)
    const out = byId(await listGcpRelations(get, 'https://www.googleapis.com', 'https://container.googleapis.com', 'p1'))
    expect(links(out.get('https://www.googleapis.com/compute/v1/projects/p1/global/forwardingRules/web-fr'))).toEqual([`routes_to:${BS}`])
    expect(links(out.get(BS))).toEqual([`routes_to:${IG}`])
    // the member selfLink resolves onto the instance's id
    expect(links(out.get(IG))).toEqual(['routes_to:111'])
    expect(out.get('111')!.metadata.parentId).toBe(SUB)
    expect(out.get('111')!.metadata.machineType).toBe('n2-standard-4')
    expect(out.get('sql/orders')!.metadata.parentId).toBe(NET)
    expect(out.get(SUB)!.metadata.parentId).toBe(NET)
  })
})

describe('Linode relationships', () => {
  const routes = {
    '/v4/linode/instances': { data: [{ id: 1, label: 'web-1', status: 'running', region: 'ap-south', type: 'g6-standard-2', ipv4: ['172.104.1.1', '192.168.1.10'], tags: ['prod'] }] },
    '/v4/volumes': { data: [{ id: 9, label: 'data', status: 'active', region: 'ap-south', size: 50, linode_id: 1 }] },
    '/v4/nodebalancers/5/configs/7/nodes': { data: [{ address: '192.168.1.10:80', status: 'DOWN' }] },
    '/v4/nodebalancers/5/configs': { data: [{ id: 7 }] },
    '/v4/nodebalancers': { data: [{ id: 5, label: 'web-nb', region: 'ap-south' }] },
    '/v4/vpcs/3/subnets': { data: [{ id: 4, label: 'app', ipv4: '10.0.0.0/24', linodes: [{ id: 1 }] }] },
    '/v4/vpcs': { data: [{ id: 3, label: 'prod-vpc', region: 'ap-south' }] },
    '/v4/lke/clusters': { data: [] },
    '/v4/databases/instances': { data: [] },
  }

  it('places the instance in its VPC subnet and maps the NodeBalancer backend by private IP', async () => {
    const { get } = fakeGet(routes)
    const out = byId(await listLinodeRelations(get, 'https://api.linode.com'))
    expect(out.get('1')!.metadata.parentId).toBe('subnet:4')
    expect(out.get('subnet:4')!.metadata.parentId).toBe('vpc:3')
    expect(links(out.get('nb:5'))).toEqual(['routes_to:1'])
    // every backend down → the balancer itself is unhealthy
    expect(out.get('nb:5')!.status).toBe('unhealthy')
    expect(links(out.get('1'))).toEqual(['uses:9'])
  })
})

describe('Cloudflare relationships', () => {
  const routes = {
    '/client/v4/zones?': { result: [{ id: 'z1', name: 'shop.example', status: 'active', plan: { name: 'Pro' } }] },
    '/client/v4/zones/z1/dns_records': {
      result: [
        { id: 'r1', name: 'shop.example', type: 'A', content: '203.0.113.5', proxied: true },
        { id: 'r2', name: 'api.shop.example', type: 'CNAME', content: 'lb.origin.example', proxied: false },
        { id: 'r3', name: 'shop.example', type: 'TXT', content: 'v=spf1' },
      ],
    },
    '/client/v4/zones/z1/workers/routes': { result: [{ pattern: 'shop.example/api/*', script: 'edge-auth' }] },
    '/client/v4/accounts/a1/workers/scripts': { result: [{ id: 'edge-auth' }] },
    '/client/v4/accounts/a1/r2/buckets': { result: { buckets: [] } },
  }

  it('draws zone → DNS record → origin, and zone → Worker by route', async () => {
    const { get } = fakeGet(routes)
    const out = byId(await listCloudflareRelations(get, 'https://api.cloudflare.com', 'a1'))
    expect(links(out.get('z1'))).toEqual(['routes_to:edge-auth'])
    expect(out.get('dns:r1')!.metadata.parentId).toBe('z1')
    expect(links(out.get('dns:r1'))).toEqual(['routes_to:origin:203.0.113.5'])
    expect(out.get('dns:r3')).toBeUndefined()
    expect(out.get('origin:lb.origin.example')!.metadata.kind).toBe('hostname')
  })
})

// --- reviews, filters, search ---------------------------------------------------

const finding = (fingerprint: string): OverviewFinding => ({
  fingerprint,
  area: 'optimisation',
  severity: 'warn',
  title: 't',
  detail: null,
  evidence: [],
  accountId: 'a',
  accountName: 'A',
  provider: 'aws',
  resourceId: null,
  source: 's',
  observedAt: new Date().toISOString(),
  estimatedMonthlySaving: null,
  currency: null,
  review: null,
})
const review = (over: Partial<ReviewState>): ReviewState => ({
  state: 'open',
  assigneeId: null,
  note: '',
  snoozedUntil: null,
  decidedBy: 'u',
  decidedAt: new Date().toISOString(),
  ...over,
})

describe('reviews', () => {
  it('moves a dismissal out of the count only while its snooze lasts', () => {
    const now = Date.now()
    const reviews = new Map([
      ['signal:a:1', review({ state: 'dismissed' })],
      ['signal:a:2', review({ state: 'dismissed', snoozedUntil: new Date(now + 86_400_000).toISOString() })],
      ['signal:a:3', review({ state: 'dismissed', snoozedUntil: new Date(now - 1000).toISOString() })],
      ['signal:a:4', review({ state: 'assigned', assigneeId: 'u2' })],
    ])
    const { active, dismissed } = applyReviews(['signal:a:1', 'signal:a:2', 'signal:a:3', 'signal:a:4', 'signal:a:5'].map(finding), reviews, now)
    expect(dismissed.map((f) => f.fingerprint)).toEqual(['signal:a:1', 'signal:a:2'])
    // an expired snooze counts again; assigned stays visible with its review
    expect(active.map((f) => [f.fingerprint, f.review?.state ?? null])).toEqual([
      ['signal:a:3', 'dismissed'],
      ['signal:a:4', 'assigned'],
      ['signal:a:5', null],
    ])
  })

  it('refuses an assignment without an assignee and a snooze on anything but a dismissal', () => {
    const base = { kind: 'idle_load_balancer', title: 't' }
    expect(reviewBodySchema.safeParse({ ...base, state: 'assigned' }).success).toBe(false)
    expect(reviewBodySchema.safeParse({ ...base, state: 'approved', snoozeDays: 7 }).success).toBe(false)
    expect(reviewBodySchema.safeParse({ ...base, state: 'dismissed', snoozeDays: 30 }).success).toBe(true)
    expect(fingerprintSchema.safeParse('signal:acc:kind:i-123').success).toBe(true)
    expect(fingerprintSchema.safeParse('has spaces: no').success).toBe(false)
  })
})

describe('view filters and search', () => {
  const ec2: CloudResource = {
    id: 'i-0abc',
    type: 'compute',
    name: 'checkout-api',
    region: 'ap-southeast-1a',
    status: 'running',
    metadata: { service: 'ec2', tags: { Environment: 'prod', Team: 'payments' } },
  }

  it('matches a region by its AZ, tags case-insensitively, and a bare tag key', () => {
    expect(matchesFilter(ec2, { regions: ['ap-southeast-1'] })).toBe(true)
    expect(matchesFilter(ec2, { regions: ['eu-west-1'] })).toBe(false)
    expect(matchesFilter(ec2, { tags: [{ key: 'environment', value: 'PROD' }] })).toBe(true)
    expect(matchesFilter(ec2, { tags: [{ key: 'team' }] })).toBe(true)
    expect(matchesFilter(ec2, { tags: [{ key: 'owner' }] })).toBe(false)
    expect(matchesFilter(ec2, { types: ['database'] })).toBe(false)
  })

  it('says which field a search hit matched on', () => {
    expect(matchResource(ec2, 'checkout')).toBe('name')
    expect(matchResource(ec2, 'i-0ab')).toBe('id')
    expect(matchResource(ec2, 'ec2')).toBe('type')
    expect(matchResource(ec2, 'team=pay')).toBe('tag')
    expect(matchResource(ec2, 'nothing')).toBeNull()
  })

  it('keeps a view filter strict', () => {
    expect(viewFilterSchema.safeParse({ regions: ['eu-west-1'], problemsOnly: true }).success).toBe(true)
    expect(viewFilterSchema.safeParse({ sql: 'drop' }).success).toBe(false)
  })
})

// --- Azure + GCP catalogues ---------------------------------------------------------

describe('Azure and GCP catalogues', () => {
  const azureFeed = JSON.stringify([
    {
      instance_type: 'd4sv5',
      pretty_name_azure: 'D4s v5',
      category: 'generalpurpose',
      vcpu: 4,
      memory: 16,
      GPU: '0',
      arch: ['x64'],
      regions: { 'us-east': 'East US' },
      pricing: { 'us-east': { linux: { ondemand: 0.192, reserved: { 'yrTerm1Standard.allUpfront': 0.118, 'yrTerm3Standard.allUpfront': 0.076 }, spot_min: 0.04 } } },
    },
    {
      instance_type: 'd4asv5',
      pretty_name_azure: 'D4as v5',
      category: 'generalpurpose',
      vcpu: 4,
      memory: 16,
      GPU: '0',
      arch: ['x64'],
      regions: { 'us-east': 'East US' },
      pricing: { 'us-east': { linux: { ondemand: 0.172 } } },
    },
  ])

  it('maps an ARM VM size and an Azure location onto the feed', () => {
    const c = parseCatalog('azure', azureFeed)
    expect(azureSizeKey('Standard_D4s_v5')).toBe('d4sv5')
    expect(normalizeType('azure', 'Standard_D4as_v5')).toBe('d4asv5')
    expect(normalizeRegion('eastus', c)).toBe('us-east')
    expect(normalizeRegion('East US', c)).toBe('us-east')
    const alt = alternativesFor(c, 'd4sv5', 'us-east', 'linux')!
    expect(alt.purchaseOptions.map((o) => o.option)).toEqual([
      'Pay-as-you-go',
      '1-year reservation, all upfront (effective hourly)',
      '3-year reservation, all upfront (effective hourly)',
      'Spot (lowest observed)',
    ])
    expect(alt.alternatives.map((a) => a.row.type)).toEqual(['d4asv5'])
  })

  it('reads GCP committed-use discounts and strips a zone to its region', () => {
    const c = parseCatalog(
      'gcp',
      JSON.stringify([
        { instance_type: 'n2-standard-4', family: 'General purpose', vCPU: 4, memory: 16, GPU: 0, pricing: { 'us-central1': { linux: { ondemand: '0.194', cud_1yr: '0.122', cud_3yr: '0.087', spot: '0.117' } } } },
        { instance_type: 'g2-standard-4', family: 'GPU', vCPU: 4, memory: 16, GPU: 1, pricing: { 'us-central1': { linux: { ondemand: '0.1' } } } },
        { instance_type: 'c4a-standard-4', family: 'General purpose', vCPU: 4, memory: 16, GPU: 0, pricing: { 'us-central1': { linux: { ondemand: '0.18' } } } },
      ]),
    )
    expect(normalizeRegion('us-central1-a', c)).toBe('us-central1')
    const alt = alternativesFor(c, 'n2-standard-4', 'us-central1', 'linux')!
    expect(alt.purchaseOptions[1]).toMatchObject({ option: '1-year committed use discount', hourly: 0.122 })
    // a GPU type is never offered as a like-for-like replacement; Axion is named as ARM
    expect(alt.alternatives.map((a) => a.row.type)).toEqual(['c4a-standard-4'])
    expect(alt.alternatives[0]!.tradeoffs.join(' ')).toMatch(/arm64/)
  })
})
