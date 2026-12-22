import { afterEach, describe, expect, it, vi } from 'vitest'
import { listDigitalOceanResourcesDeep } from '../src/modules/cloud-accounts/digitalocean-deep.js'
import { ProviderError } from '../src/modules/cloud-accounts/drivers.js'

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('DigitalOcean deep resource discovery', () => {
  it('paginates inventory, preserves topology links, and strips provider secrets', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input))
      if (url.pathname === '/v2/droplets' && url.searchParams.get('page') === '2') {
        return json({ droplets: [{ id: 102, name: 'worker', status: 'off', region: { slug: 'nyc3' } }] })
      }
      if (url.pathname === '/v2/droplets') {
        return json({
          droplets: [{
            id: 101,
            name: 'web',
            status: 'active',
            region: { slug: 'nyc3' },
            vpc_uuid: 'vpc-1',
            volume_ids: ['vol-1'],
            networks: { v4: [{ ip_address: '10.0.0.2', type: 'private' }] },
          }],
          links: { pages: { next: 'https://api.digitalocean.com/v2/droplets?per_page=200&page=2' } },
        })
      }
      if (url.pathname === '/v2/vpcs') {
        return json({ vpcs: [{ id: 'vpc-1', name: 'production', region: 'nyc3', ip_range: '10.0.0.0/20' }] })
      }
      if (url.pathname === '/v2/volumes') {
        return json({ volumes: [{ id: 'vol-1', name: 'data', region: { slug: 'nyc3' }, droplet_ids: [101] }] })
      }
      if (url.pathname === '/v2/databases') {
        return json({
          databases: [{
            id: 'db-1',
            name: 'orders',
            region: 'nyc3',
            status: 'online',
            private_network_uuid: 'vpc-1',
            connection: { host: 'orders.example.test', port: 25060, password: 'database-secret' },
          }],
        })
      }
      if (url.pathname === '/v2/functions/namespaces') {
        return json({ namespaces: [{ namespace: 'fn-1', label: 'workers', region: 'nyc3', key: 'function-secret' }] })
      }
      if (url.pathname === '/v2/apps') {
        return json({ apps: [{ id: 'app-1', spec: { name: 'api', region: 'nyc', envs: [{ value: 'app-secret' }] } }] })
      }
      if (url.pathname === '/v2/domains') {
        return json({ domains: [{ name: 'example.test', zone_file: 'dns-secret' }] })
      }
      return json({ message: 'scope denied' }, 403)
    })
    vi.stubGlobal('fetch', fetchMock)

    const resources = await listDigitalOceanResourcesDeep('read-only-token')

    expect(resources.some((resource) => resource.name === 'worker')).toBe(true)
    expect(resources.find((resource) => resource.id === '101')?.metadata).toMatchObject({
      service: 'droplet',
      vpcId: 'vpc-1',
      volumeIds: ['vol-1'],
      privateIp: '10.0.0.2',
    })
    expect(resources.find((resource) => resource.id === 'vol-1')?.metadata).toMatchObject({
      service: 'volume',
      dropletIds: ['101'],
    })
    expect(resources.find((resource) => resource.id === 'db-1')?.metadata).toMatchObject({
      vpcId: 'vpc-1',
      publicEndpoint: { host: 'orders.example.test', port: 25060 },
    })
    expect(resources.find((resource) => resource.id === 'fn-1')?.metadata).toEqual(
      expect.objectContaining({ service: 'functions' }),
    )
    expect(JSON.stringify(resources)).not.toMatch(/database-secret|function-secret|app-secret|dns-secret/)
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('page=2'))).toBe(true)
  })

  it('returns the baseline Droplet inventory when optional scopes are denied', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input))
        if (url.pathname === '/v2/droplets') {
          return json({ droplets: [{ id: 101, name: 'web', status: 'active', region: { slug: 'nyc3' } }] })
        }
        return json({ message: 'scope denied' }, 403)
      }),
    )

    const resources = await listDigitalOceanResourcesDeep('droplet-only-token')
    expect(resources).toHaveLength(1)
    expect(resources[0]).toMatchObject({ id: '101', type: 'compute', name: 'web' })
  })

  it('rejects invalid credentials and a token without droplet read access', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ message: 'unauthorized' }, 401)))
    await expect(listDigitalOceanResourcesDeep('bad-token')).rejects.toMatchObject<Partial<ProviderError>>({
      kind: 'wrong_credentials',
    })

    vi.stubGlobal('fetch', vi.fn(async () => json({ message: 'scope denied' }, 403)))
    await expect(listDigitalOceanResourcesDeep('no-droplet-scope')).rejects.toMatchObject<Partial<ProviderError>>({
      kind: 'wrong_credentials',
      message: expect.stringContaining('droplet:read'),
    })
  })
})
