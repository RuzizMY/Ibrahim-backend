import { afterEach, describe, expect, it, vi } from 'vitest'
import { equivalentFor } from '../src/modules/capacity/equivalence.js'
import { PRICE_CATALOG } from '../src/modules/capacity/prices.js'
import { driverFor } from '../src/modules/cloud-servers/driver.js'
import { hetznerApi, hetznerLabels, hetznerName } from '../src/modules/cloud-servers/hetzner-api.js'
import { linodeApi, linodeLabel } from '../src/modules/cloud-servers/linode-api.js'
import { TC_MANAGED, judgeTokenPreflight, ownershipTags, stringTagsToRecord, tcWorkspace } from '../src/modules/cloud-servers/token-cloud.js'
import { vultrApi } from '../src/modules/cloud-servers/vultr-api.js'

/**
 * docs/BARE_HOST.md C2 — Linode, Hetzner and Vultr. Everything here runs against a stubbed
 * fetch: the call order (firewall before server), the rules (no SSH unless a block was named),
 * the tag check before every delete, and how each provider's refusal reads. Not run
 * against a real account on any of the three.
 */

const WS = '11111111-2222-4333-8444-555555555555'
const SRV = '99999999-8888-4777-8666-555555555555'
const owner = { workspaceId: WS, serverId: SRV, applicationId: null, environmentId: null }
const json = (status: number, body: unknown) => new Response(status === 204 ? null : JSON.stringify(body), { status })
type Call = { method: string; path: string; body: Record<string, unknown> | null; headers: Record<string, string> }
function record(handler: (c: Call) => Response): Call[] {
  const calls: Call[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const u = new URL(url)
    const c = { method: init.method ?? 'GET', path: u.pathname + u.search, body: init.body ? JSON.parse(String(init.body)) : null, headers: (init.headers ?? {}) as Record<string, string> }
    calls.push(c)
    return handler(c)
  })
  return calls
}

describe('the token clouds are wired', () => {
  it('each has a driver, and every catalog price maps to a cloud', () => {
    for (const c of ['linode', 'hetzner', 'vultr']) expect(driverFor(c).cloud).toBe(c)
    for (const p of PRICE_CATALOG) expect(equivalentFor(p.provider), p.provider).not.toBeNull()
  })
  it('sizes are refused outside the catalog / server-type families', () => {
    expect(driverFor('linode').sizeAllowed('g6-standard-2')).toBe(true)
    expect(driverFor('linode').sizeAllowed('g1-gpu-rtx6000-1')).toBe(false)
    expect(driverFor('vultr').sizeAllowed('vc2-1c-1gb')).toBe(true)
    expect(driverFor('hetzner').sizeAllowed('cx22')).toBe(true)
    expect(driverFor('hetzner').sizeAllowed('cx22; rm')).toBe(false)
  })
  it('Hetzner is never priced in USD — its EUR price is not converted', () => {
    expect(driverFor('hetzner').price('cx22', 'fsn1').monthlyUsd).toBeNull()
    expect(driverFor('linode').price('g6-nanode-1', 'us-east').monthlyUsd).toBe(5)
  })
})

describe('shared token-cloud rules', () => {
  it('value marks fit Linode’s 50-character tag limit and read back as the shared record', () => {
    const tags = ownershipTags({ ...owner, applicationId: WS, environmentId: SRV })
    for (const t of tags) expect(t.length).toBeLessThanOrEqual(50)
    expect(stringTagsToRecord(tags, 'web')).toMatchObject({ Name: 'web', [TC_MANAGED]: 'true', 'ibrahim:workspace': WS, 'ibrahim:server': SRV, 'ibrahim:app': WS })
  })
  it('an unread fact is a refusal, never a pass', () => {
    const r = judgeTokenPreflight({ cloud: 'Linode', region: 'us-east', size: 'g6-nanode-1', account: null, accountError: 'boom', offered: null, sizeError: 'x', image: null, imageError: null })
    expect(r.ok).toBe(false)
    expect(r.plan).toBeNull()
    expect(r.checks.map((c) => c.id)).toEqual(['account', 'offering', 'image'])
  })
  it('names: Linode labels start with a letter, Hetzner names are hostnames', () => {
    expect(linodeLabel('9 Shop Prod!', 'abc')).toBe('shop-prod')
    expect(linodeLabel('!!', 'abcd1234')).toBe('ibr-abcd1234')
    expect(hetznerName('Shop_Prod', 'x')).toBe('shop-prod')
  })
})

describe('Linode (stubbed)', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('firewall first, drop by default, no SSH unless named; user data through Metadata', async () => {
    const calls = record((c) => (c.path.startsWith('/v4/networking/firewalls') ? json(200, { id: 41 }) : json(200, { id: 777 })))
    const made = await linodeApi.create('tok', { name: 'web', plan: { region: 'us-east', size: 'g6-nanode-1', image: 'linode/ubuntu24.04' }, owner, userData: '#!/bin/sh\necho hi', sshCidr: null })
    expect(made).toEqual({ instanceId: '777', firewallId: '41' })
    expect(calls.map((c) => c.path)).toEqual(['/v4/networking/firewalls', '/v4/linode/instances'])
    const rules = calls[0]!.body!.rules as { inbound_policy: string; inbound: Array<{ ports: string }> }
    expect(rules.inbound_policy).toBe('DROP')
    expect(rules.inbound.map((r) => r.ports)).toEqual(['80,443'])
    const inst = calls[1]!.body!
    expect(inst.firewall_id).toBe(41)
    expect(Buffer.from((inst.metadata as { user_data: string }).user_data, 'base64').toString()).toContain('echo hi')
    expect(inst.tags).toEqual(expect.arrayContaining([TC_MANAGED, tcWorkspace(WS)]))
  })

  it('SSH from the named block only', async () => {
    const calls = record((c) => (c.path.startsWith('/v4/networking') ? json(200, { id: 1 }) : json(200, { id: 2 })))
    await linodeApi.create('tok', { name: 'web', plan: { region: 'us-east', size: 'g6-nanode-1', image: 'i' }, owner, userData: '', sshCidr: '203.0.113.7/32' })
    const ssh = (calls[0]!.body!.rules as { inbound: Array<{ ports: string; addresses: unknown }> }).inbound.find((r) => r.ports === '22')
    expect(ssh?.addresses).toEqual({ ipv4: ['203.0.113.7/32'] })
  })

  it('a refused Linode deletes its firewall again', async () => {
    const calls = record((c) =>
      c.path === '/v4/networking/firewalls' ? json(200, { id: 9 }) : c.method === 'DELETE' ? json(200, {}) : json(400, { errors: [{ field: 'type', reason: 'not available' }] }),
    )
    await expect(linodeApi.create('tok', { name: 'web', plan: { region: 'us-east', size: 'x', image: 'i' }, owner, userData: '', sshCidr: null })).rejects.toThrow(/type: not available/)
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual(['/v4/networking/firewalls/9'])
  })

  it('never deletes a Linode missing this workspace’s tag', async () => {
    const calls = record(() => json(200, { id: 5, label: 'theirs', status: 'running', tags: [TC_MANAGED] }))
    await expect(linodeApi.destroy('tok', WS, '5')).rejects.toThrow(/not deleted/)
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false)
  })

  it('describe filters by the workspace tag server-side and again here', async () => {
    const calls = record(() =>
      json(200, {
        data: [
          { id: 1, label: 'a', status: 'running', type: 'g6-nanode-1', ipv4: ['192.168.1.2', '198.51.100.4'], tags: [TC_MANAGED, tcWorkspace(WS)] },
          { id: 2, label: 'b', status: 'running', tags: [tcWorkspace(WS)] },
        ],
        page: 1,
        pages: 1,
      }),
    )
    const found = await linodeApi.describe('tok', WS)
    expect(found).toEqual([expect.objectContaining({ instanceId: '1', state: 'running', publicIp: '198.51.100.4' })])
    expect(JSON.parse(calls[0]!.headers['x-filter']!)).toEqual({ tags: tcWorkspace(WS) })
  })

  it('a region without Metadata cannot run the install script — refused at preflight', async () => {
    record((c) =>
      c.path === '/v4/profile'
        ? json(200, { username: 'u' })
        : c.path.startsWith('/v4/linode/types/')
          ? json(200, { id: 'g6-nanode-1' })
          : c.path.startsWith('/v4/regions/')
            ? json(200, { id: 'us-east', status: 'ok', capabilities: ['Linodes', 'Cloud Firewall'] })
            : json(200, { id: 'linode/ubuntu24.04', status: 'available' }),
    )
    const r = await linodeApi.preflight('tok', 'us-east', 'g6-nanode-1')
    expect(r.ok).toBe(false)
    expect(r.checks.find((c) => c.id === 'image')!.detail).toMatch(/Metadata/)
  })

  it('every read passing is unknown, not ok — the writes are proven by the first create', () => {
    const checks = [{ id: 'token', label: 'Use the token', ok: true, detail: '' }]
    expect(linodeApi.capability(checks, false).state).toBe('unknown')
    expect(linodeApi.capability(checks, true).state).toBe('ok')
    expect(linodeApi.capability([{ id: 'describe', label: 'Read', ok: false, detail: '403' }], false)).toMatchObject({ state: 'denied', missing: expect.stringContaining('linodes:read_write') })
  })
})

describe('Hetzner (stubbed)', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('labels are key/value and both marks are required to delete', async () => {
    expect(hetznerLabels(owner)).toMatchObject({ 'ibrahim/managed': 'true', 'ibrahim/workspace': WS })
    const calls = record(() => json(200, { server: { id: 3, name: 'x', status: 'running', labels: { 'ibrahim/managed': 'true', 'ibrahim/workspace': 'other' } } }))
    await expect(hetznerApi.destroy('tok', WS, '3')).rejects.toThrow(/not deleted/)
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false)
  })

  it('firewall applied at create; a read-only token is named on the 403', async () => {
    const calls = record((c) =>
      c.path === '/v1/firewalls' ? json(201, { firewall: { id: 12 } }) : c.method === 'DELETE' ? json(204, null) : json(403, { error: { code: 'forbidden', message: 'insufficient permissions' } }),
    )
    await expect(
      hetznerApi.create('tok', { name: 'web', plan: { region: 'fsn1', size: 'cx22', image: '161547269' }, owner, userData: '#!', sshCidr: null }),
    ).rejects.toThrow(/Read & Write token/)
    const server = calls.find((c) => c.path === '/v1/servers')!.body!
    expect(server.firewalls).toEqual([{ firewall: 12 }])
    expect(server.image).toBe(161547269)
    expect((calls[0]!.body!.rules as Array<{ port: string }>).map((r) => r.port)).toEqual(['80', '443'])
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/v1/firewalls/12' })
  })

  it('sizes show Hetzner’s EUR price, never a USD figure', async () => {
    record(() =>
      json(200, {
        server_types: [
          { name: 'cx22', cores: 2, memory: 4, architecture: 'x86', prices: [{ location: 'fsn1', price_monthly: { gross: '4.5900', net: '3.8571' } }] },
          { name: 'cx11', cores: 1, memory: 2, architecture: 'x86', deprecation: { announced: 'x' }, prices: [] },
        ],
      }),
    )
    const sizes = await hetznerApi.sizes('tok', 'fsn1')
    expect(sizes).toEqual([expect.objectContaining({ name: 'cx22', monthlyUsd: null, available: true, note: expect.stringContaining('€4.59') })])
  })
})

describe('Vultr (stubbed)', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('a 401 from the key’s IP allow-list says so and names what to add', async () => {
    record(() => json(401, { error: 'Unauthorized IP address: 203.0.113.50', status: 401 }))
    const checks = await vultrApi.test('tok', 'ewr')
    expect(checks[0]!.ok).toBe(false)
    expect(checks[0]!.detail).toMatch(/Access Control/)
    expect(vultrApi.capability(checks, false)).toMatchObject({ state: 'denied', missing: expect.stringContaining('outbound address') })
  })

  it('firewall group carries the marks in its description; rules for v4 + v6 web, no SSH', async () => {
    const calls = record((c) =>
      c.path === '/v2/firewalls' ? json(201, { firewall_group: { id: 'fg1' } }) : c.path === '/v2/instances' ? json(202, { instance: { id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' } }) : json(201, {}),
    )
    const made = await vultrApi.create('tok', { name: 'web', plan: { region: 'ewr', size: 'vc2-1c-1gb', image: '2284' }, owner, userData: 'x', sshCidr: null })
    expect(made.firewallId).toBe('fg1')
    expect(String(calls[0]!.body!.description)).toContain(TC_MANAGED)
    const rules = calls.filter((c) => c.path === '/v2/firewalls/fg1/rules').map((c) => `${c.body!.ip_type}:${c.body!.port}`)
    expect(rules).toEqual(['v4:80', 'v6:80', 'v4:443', 'v6:443'])
    const inst = calls.find((c) => c.path === '/v2/instances')!.body!
    expect(inst).toMatchObject({ os_id: 2284, firewall_group_id: 'fg1' })
  })

  it('a firewall group not made by Ibrahim is left alone; one still in use is retried later', async () => {
    record(() => json(200, { firewall_group: { description: 'their group', instance_count: 0 } }))
    await expect(vultrApi.deleteFirewall('tok', 'fg', SRV)).resolves.toBe(true)
    const calls = record(() => json(200, { firewall_group: { description: `${TC_MANAGED} x`, instance_count: 1 } }))
    await expect(vultrApi.deleteFirewall('tok', 'fg', SRV)).resolves.toBe(false)
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false)
  })
})
