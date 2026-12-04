import { afterEach, describe, expect, it, vi } from 'vitest'
import { EQUIVALENCE, equivalentFor, provisionableClouds } from '../src/modules/capacity/equivalence.js'
import { PRICE_CATALOG } from '../src/modules/capacity/prices.js'
import { createDroplet, describeDroplets, destroyDroplet } from '../src/modules/cloud-servers/do-api.js'
import {
  DO_MANAGED_TAG,
  doServerTag,
  doWorkspaceTag,
  dropletSizeAllowed,
  isOursOnDo,
  tagsToRecord,
} from '../src/modules/cloud-servers/do-grant.js'
import { driverFor } from '../src/modules/cloud-servers/driver.js'
import { judgeDoPreflight, type DoPreflightFacts } from '../src/modules/cloud-servers/preflight.js'
import { priceFor, userDataFor } from '../src/modules/cloud-servers/service.js'

/**
 * docs/PLAN.md §7A N4 — DigitalOcean as the second cloud, and the equivalence table that
 * decides which clouds are offered. The judge, the tags and the price are pure; the API
 * calls run against a stubbed fetch. Not run against a real DigitalOcean team.
 */

const WS = '11111111-1111-4111-8111-111111111111'

describe('equivalence table (N4)', () => {
  it('the clouds a server can be created in — the equivalence table decides (docs/BARE_HOST.md C1–C3)', () => {
    expect(provisionableClouds()).toEqual(['aws', 'digitalocean', 'azure', 'gcp', 'linode', 'hetzner', 'vultr'])
  })

  it('every catalog provider maps to one cloud and runtime', () => {
    for (const p of PRICE_CATALOG) expect(equivalentFor(p.provider), p.provider).not.toBeNull()
  })

  it('says Linode has no serverless product rather than leaving it out', () => {
    const linode = EQUIVALENCE.find((c) => c.cloud === 'linode')!
    expect(linode.equivalents.find((e) => e.runtime === 'serverless_container')).toMatchObject({ product: null, provisionable: false })
  })

  it('a cloud with no driver is refused by name', () => {
    expect(() => driverFor('cloudflare')).toThrow(/AWS, DigitalOcean, .* and Vultr/)
    expect(driverFor('digitalocean').label).toBe('DigitalOcean')
  })
})

const facts = (over: Partial<DoPreflightFacts> = {}): DoPreflightFacts => ({
  region: 'fra1',
  size: 's-2vcpu-4gb',
  account: { status: 'active', emailVerified: true, dropletLimit: 10, statusMessage: '' },
  accountError: null,
  dropletCount: 3,
  countError: null,
  sizeInfo: { available: true, regions: ['fra1', 'ams3'], vcpus: 2 },
  sizeError: null,
  image: { slug: 'ubuntu-24-04-x64', status: 'available', regions: ['fra1'] },
  imageError: null,
  ...over,
})

describe('DigitalOcean preflight (N4)', () => {
  it('passes and plans the create when every fact holds', () => {
    const r = judgeDoPreflight(facts())
    expect(r.ok).toBe(true)
    expect(r.plan).toEqual({ region: 'fra1', size: 's-2vcpu-4gb', image: 'ubuntu-24-04-x64' })
  })

  it('names the Droplet limit and how to raise it', () => {
    const r = judgeDoPreflight(facts({ dropletCount: 10 }))
    const q = r.checks.find((c) => c.id === 'quota')!
    expect(r.ok).toBe(false)
    expect(q.detail).toMatch(/10 of the 10/)
    expect(q.fix).toMatch(/support/)
    expect(r.plan).toBeNull()
  })

  it('refuses a size not sold in the region and lists where it is', () => {
    const r = judgeDoPreflight(facts({ region: 'syd1', image: { slug: 'ubuntu-24-04-x64', status: 'available', regions: ['syd1'] } }))
    const o = r.checks.find((c) => c.id === 'offering')!
    expect(o.ok).toBe(false)
    expect(o.fix).toMatch(/fra1/)
  })

  it('an unverified account is a refusal', () => {
    const r = judgeDoPreflight(facts({ account: { status: 'warning', emailVerified: false, dropletLimit: 10, statusMessage: '' } }))
    expect(r.checks.find((c) => c.id === 'account')).toMatchObject({ ok: false })
  })

  it('a fact that could not be read is a refusal, never room', () => {
    const r = judgeDoPreflight(facts({ account: null, accountError: 'DigitalOcean 403', dropletCount: null }))
    expect(r.ok).toBe(false)
    expect(r.checks.find((c) => c.id === 'quota')!.detail).toMatch(/Could not read/)
  })

  it('a size DigitalOcean does not list is named', () => {
    const r = judgeDoPreflight(facts({ sizeInfo: undefined }))
    expect(r.checks.find((c) => c.id === 'offering')!.detail).toMatch(/does not list/)
  })
})

describe('DigitalOcean grant + price (N4)', () => {
  it('only catalog sizes may be requested', () => {
    expect(dropletSizeAllowed('s-2vcpu-4gb')).toBe(true)
    expect(dropletSizeAllowed('g-32vcpu-128gb')).toBe(false)
  })

  it('ours means BOTH the managed tag and this workspace', () => {
    expect(isOursOnDo([DO_MANAGED_TAG, doWorkspaceTag(WS)], WS)).toBe(true)
    expect(isOursOnDo([DO_MANAGED_TAG], WS)).toBe(false)
    expect(isOursOnDo([DO_MANAGED_TAG, doWorkspaceTag('other')], WS)).toBe(false)
  })

  it('tags read back as the record the shared code uses', () => {
    const app = '22222222-2222-4222-8222-222222222222'
    expect(tagsToRecord([DO_MANAGED_TAG, `ibrahim:app:${app}`], 'shop-prod')).toEqual({ Name: 'shop-prod', [DO_MANAGED_TAG]: 'true', 'ibrahim:app': app })
  })

  it('a Droplet is priced the same in every region, disk included', () => {
    const p = priceFor('s-2vcpu-4gb', 'sgp1', 'digitalocean')
    expect(p.monthlyUsd).toBe(24)
    expect(p.note).toMatch(/disk included/)
  })

  it('user data always locks the root password (C1 — a Droplet would mail one otherwise)', () => {
    expect(userDataFor('https://p/api/v1', 'ibrjoin_x')).toContain('passwd -l root')
  })
})

describe('DigitalOcean calls (N4, stubbed fetch)', () => {
  afterEach(() => vi.unstubAllGlobals())
  const s = { token: 'dop_v1_test', region: 'fra1' }
  const json = (status: number, body: unknown) => new Response(status === 204 ? null : JSON.stringify(body), { status })

  it('creates the firewall on the server tag BEFORE the Droplet, with no SSH', async () => {
    const calls: Array<{ method: string; path: string; body: Record<string, unknown> | null }> = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname
      calls.push({ method: init.method ?? 'GET', path, body: init.body ? JSON.parse(String(init.body)) : null })
      if (path === '/v2/tags') return json(422, { id: 'unprocessable_entity', message: 'tag exists' })
      if (path === '/v2/firewalls') return json(202, { firewall: { id: 'fw-1' } })
      if (path === '/v2/droplets') return json(202, { droplet: { id: 987 } })
      return json(404, {})
    })
    const tag = doServerTag('s1')
    const made = await createDroplet(s, { name: 'shop-prod', serverTag: tag, plan: { region: 'fra1', size: 's-1vcpu-1gb', image: 'ubuntu-24-04-x64' }, tags: [DO_MANAGED_TAG, tag], userData: '#!/bin/sh' })
    expect(made).toEqual({ instanceId: '987', firewallId: 'fw-1' })
    const order = calls.map((c) => c.path)
    expect(order.indexOf('/v2/firewalls')).toBeLessThan(order.indexOf('/v2/droplets'))
    const fw = calls.find((c) => c.path === '/v2/firewalls')!.body!
    expect((fw.inbound_rules as Array<{ ports: string }>).map((r) => r.ports)).toEqual(['80', '443'])
    expect(fw.tags).toEqual([tag])
  })

  it('a refused Droplet deletes the firewall made for it', async () => {
    const deleted: string[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname
      if (init.method === 'DELETE') deleted.push(path)
      if (path === '/v2/tags') return json(201, {})
      if (path === '/v2/firewalls') return json(202, { firewall: { id: 'fw-2' } })
      if (path === '/v2/droplets') return json(422, { id: 'forbidden', message: 'droplet limit exceeded' })
      return json(204, null)
    })
    await expect(createDroplet(s, { name: 'x', serverTag: 't', plan: { region: 'fra1', size: 's-1vcpu-1gb', image: 'u' }, tags: ['t'], userData: '' })).rejects.toThrow(/droplet limit/)
    expect(deleted).toEqual(['/v2/firewalls/fw-2'])
  })

  it('never deletes a Droplet without this workspace’s tags', async () => {
    let deleteCalled = false
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      if (init.method === 'DELETE') deleteCalled = true
      return json(200, { droplet: { id: 5, name: 'theirs', status: 'active', tags: [DO_MANAGED_TAG] } })
    })
    await expect(destroyDroplet(s, WS, '5')).rejects.toThrow(/not deleted/)
    expect(deleteCalled).toBe(false)
  })

  it('a Droplet already gone is not an error', async () => {
    vi.stubGlobal('fetch', async () => json(404, { id: 'not_found', message: 'gone' }))
    await expect(destroyDroplet(s, WS, '5')).resolves.toBeUndefined()
  })

  it('describes only Droplets carrying both tags, in the shared vocabulary', async () => {
    vi.stubGlobal('fetch', async () =>
      json(200, {
        droplets: [
          { id: 1, name: 'a', status: 'active', size_slug: 's-1vcpu-1gb', tags: [DO_MANAGED_TAG, doWorkspaceTag(WS)], networks: { v4: [{ type: 'public', ip_address: '203.0.113.9' }] } },
          { id: 2, name: 'b', status: 'active', tags: [doWorkspaceTag(WS)] },
        ],
        links: {},
      }),
    )
    const found = await describeDroplets(s, WS)
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ instanceId: '1', state: 'running', publicIp: '203.0.113.9', instanceType: 's-1vcpu-1gb' })
  })
})
