import type { Redis } from 'ioredis'
import { describe, expect, it } from 'vitest'
import { CircuitBreaker } from '../src/lib/breaker.js'
import { cachedPricing } from '../src/modules/cost-intelligence/ccc/cache.js'
import {
  CccError,
  cccFetchOf,
  createCccClient,
  pricingUrl,
  resetCccQuotaPause,
} from '../src/modules/cost-intelligence/ccc/client.js'
import { mapCccRecords } from '../src/modules/cost-intelligence/ccc/mapper.js'
import { diffEstimates, estimateTerraform } from '../src/modules/cost-intelligence/estimator.js'
import { createPriceBook } from '../src/modules/cost-intelligence/pricing.js'
import { candidateRegions, geographyOf } from '../src/modules/cost-intelligence/regions.js'
import { parseHcl, resolve } from '../src/modules/cost-intelligence/terraform/parser.js'
import { extractProject } from '../src/modules/cost-intelligence/terraform/resource-mapper.js'
import type { PricingQuery, PricingRecord } from '../src/modules/cost-intelligence/types.js'

// --- fakes ----------------------------------------------------------------------

function fakeRedis(): Redis {
  const m = new Map<string, string>()
  const r = {
    get: async (k: string) => m.get(k) ?? null,
    set: async (k: string, v: string) => {
      m.set(k, v)
      return 'OK'
    },
    del: async (k: string) => (m.delete(k) ? 1 : 0),
    multi() {
      const ops: [string, string][] = []
      const chain = {
        set(k: string, v: string) {
          ops.push([k, v])
          return chain
        },
        exec: async () => {
          for (const [k, v] of ops) m.set(k, v)
          return []
        },
      }
      return chain
    },
    _map: m,
  }
  return r as unknown as Redis
}

const rec = (p: Partial<PricingRecord> & Pick<PricingRecord, 'provider' | 'sku' | 'region' | 'hourlyUsd'>): PricingRecord => ({
  category: 'compute',
  monthlyUsd: Math.round(p.hourlyUsd * 730 * 100) / 100,
  currency: 'USD',
  pricingModel: 'on-demand',
  vcpu: null,
  memoryGb: null,
  arch: ['x86_64'],
  gpu: 0,
  burstable: false,
  previousGeneration: false,
  source: 'vantage',
  retrievedAt: '2026-11-25T00:00:00Z',
  freshness: 'fresh',
  ...p,
})

const CATALOG: PricingRecord[] = [
  rec({
    provider: 'aws',
    sku: 't3.medium',
    region: 'ap-southeast-5',
    hourlyUsd: 0.05,
    vcpu: 2,
    memoryGb: 4,
    burstable: true,
  }),
  rec({
    provider: 'aws',
    sku: 't3.large',
    region: 'ap-southeast-5',
    hourlyUsd: 0.1,
    vcpu: 2,
    memoryGb: 8,
    burstable: true,
  }),
  rec({
    provider: 'aws',
    sku: 'm6i.large',
    region: 'us-east-1',
    hourlyUsd: 0.096,
    vcpu: 2,
    memoryGb: 8,
  }),
  rec({
    provider: 'aws',
    category: 'database',
    sku: 'db.t4g.medium',
    region: 'ap-southeast-5',
    hourlyUsd: 0.08,
    vcpu: 2,
    memoryGb: 4,
  }),
  rec({
    provider: 'azure',
    sku: 'b2s',
    region: 'malaysia-west',
    hourlyUsd: 0.045,
    vcpu: 2,
    memoryGb: 4,
    burstable: true,
  }),
  rec({
    provider: 'gcp',
    sku: 'e2-medium',
    region: 'asia-southeast1',
    hourlyUsd: 0.04,
    vcpu: 2,
    memoryGb: 4,
    burstable: true,
  }),
  rec({
    provider: 'gcp',
    sku: 'e2-standard-2',
    region: 'us-east1',
    hourlyUsd: 0.067,
    vcpu: 2,
    memoryGb: 8,
  }),
  rec({
    provider: 'digitalocean',
    sku: 's-2vcpu-4gb',
    region: 'any',
    hourlyUsd: 24 / 730,
    vcpu: 2,
    memoryGb: 4,
    source: 'static',
  }),
]

/** Azure's region resolves through an alias in the real catalogue; mimic that one. */
const regionMatch = (want: string | undefined, have: string) =>
  !want || have === 'any' || have === want || (want === 'malaysiawest' && have === 'malaysia-west')

function fakeCatalog(q: PricingQuery) {
  const records = CATALOG.filter(
    (r) =>
      q.provider.includes(r.provider) &&
      r.category === q.category &&
      regionMatch(q.region, r.region) &&
      (!q.sku || r.sku === q.sku) &&
      (q.minVcpu == null || (r.vcpu ?? 0) >= q.minVcpu) &&
      (q.minMemoryGb == null || (r.memoryGb ?? 0) >= q.minMemoryGb),
  ).map((r) => (r.region === 'any' ? { ...r, region: q.region ?? 'any' } : r))
  return Promise.resolve({ records, gaps: [] })
}

const book = () => createPriceBook(fakeRedis(), { ccc: null, catalog: fakeCatalog })

// --- parser ---------------------------------------------------------------------

describe('HCL parser', () => {
  it('reads blocks, labels, literals, nested blocks, heredocs and comments', () => {
    const body = parseHcl(`
      # a comment
      provider "aws" { region = "ap-southeast-5" }
      /* block
         comment */
      resource "aws_instance" "api" {
        instance_type = "t3.medium" // trailing
        count         = 2
        tags = { Name = "api", "env" = "prod" }
        ports = [80, 443]
        user_data = <<-EOT
          #!/bin/sh
          echo "hi"
        EOT
        root_block_device {
          volume_size = 30
        }
      }
    `)
    const res = body.blocks.find((b) => b.type === 'resource')!
    expect(res.labels).toEqual(['aws_instance', 'api'])
    expect(res.body.attributes.instance_type).toBe('t3.medium')
    expect(res.body.attributes.count).toBe(2)
    expect(res.body.attributes.tags).toEqual({ Name: 'api', env: 'prod' })
    expect(res.body.attributes.ports).toEqual([80, 443])
    expect(res.body.attributes.user_data).toBe('#!/bin/sh\necho "hi"')
    expect(res.body.blocks[0]!.body.attributes.volume_size).toBe(30)
  })

  it('keeps anything that is not a literal as an expression', () => {
    const body = parseHcl(`
      a = var.size
      b = var.on ? 2 : 0
      c = lookup(var.m, "k", "x")
      d = "\${var.env}-api"
      e = [for s in var.list : upper(s)]
      f = 1 + 2
    `)
    expect(body.attributes.a).toEqual({ $expr: 'var.size' })
    expect(body.attributes.b).toEqual({ $expr: 'var.on ? 2 : 0' })
    expect(body.attributes.c).toEqual({ $expr: 'lookup(var.m, "k", "x")' })
    expect(body.attributes.d).toBe('${var.env}-api')
    expect(body.attributes.e).toEqual({
      $expr: '[for s in var.list : upper(s)]',
    })
    expect(body.attributes.f).toEqual({ $expr: '1 + 2' })
  })

  it('resolves var. and local. references, including interpolation and paths', () => {
    const ctx = {
      vars: {
        size: 't3.large',
        env: 'prod',
        m: { web: { type: 'm6i.large' } },
      },
      locals: { t: { $expr: 'var.size' } },
    }
    expect(resolve({ $expr: 'var.size' }, ctx)).toBe('t3.large')
    expect(resolve({ $expr: 'local.t' }, ctx)).toBe('t3.large')
    expect(resolve('${var.env}-api', ctx)).toBe('prod-api')
    expect(resolve({ $expr: 'var.m.web.type' }, ctx)).toBe('m6i.large')
    expect(resolve({ $expr: 'var.missing' }, ctx)).toEqual({
      $expr: 'var.missing',
    })
    expect(resolve('${var.missing}-x', ctx)).toEqual({
      $expr: '${var.missing}-x',
    })
  })

  it('refuses nesting past the bound instead of recursing', () => {
    const deep = 'a = ' + '['.repeat(200) + ']'.repeat(200)
    expect(() => parseHcl(deep)).toThrow(/nesting/)
  })

  it('reports the line of a syntax error', () => {
    expect(() => parseHcl('resource "x" "y" {\n  a = "unterminated\n}')).toThrow(/line 2/)
  })
})

// --- mapping --------------------------------------------------------------------

describe('Terraform → resources', () => {
  const files = [
    {
      name: 'main.tf',
      content: `
        provider "aws" { region = var.region }
        variable "region" { default = "us-east-1" }
        variable "api_type" { default = "t3.small" }
        variable "replicas" { default = 1 }
        resource "aws_instance" "api" {
          instance_type = var.api_type
          count         = var.replicas
          root_block_device { volume_size = 20 }
        }
        resource "aws_db_instance" "postgres" {
          instance_class    = "db.t4g.medium"
          engine            = "postgres"
          allocated_storage = 50
        }
        resource "aws_vpc" "main" { cidr_block = "10.0.0.0/16" }
        resource "aws_security_group" "web" {}
        resource "aws_s3_bucket" "assets" {}
        resource "aws_lb" "web" {}
        resource "aws_instance" "dynamic" { instance_type = lookup(var.m, "x") }
        resource "aws_instance" "off" {
          instance_type = "t3.micro"
          count = 0
        }
        resource "aws_mystery_thing" "x" {}
        module "eks" { source = "terraform-aws-modules/eks/aws" }
      `,
    },
    {
      name: 'terraform.tfvars',
      content: 'region = "ap-southeast-5"\napi_type = "t3.medium"\nreplicas = 2\n',
    },
  ]

  it('applies tfvars over defaults and classifies every resource', () => {
    const m = extractProject(files)
    const api = m.resources.find((r) => r.address === 'aws_instance.api')!
    expect(api).toMatchObject({
      sku: 't3.medium',
      quantity: 2,
      region: 'ap-southeast-5',
      provider: 'aws',
      category: 'compute',
    })
    expect(m.freeResources).toBe(2)
    expect(m.resources.some((r) => r.address === 'aws_instance.off')).toBe(false)
    const reasons = Object.fromEntries(m.unpriced.map((u) => [u.address, u.reason]))
    expect(reasons).toMatchObject({
      'aws_s3_bucket.assets': 'usage_based',
      'aws_instance.dynamic': 'unresolved',
      'aws_mystery_thing.x': 'unrecognized',
      'module.eks': 'module',
    })
  })

  it('a file that cannot be parsed is a warning, not a failure of the project', () => {
    const m = extractProject([...files, { name: 'broken.tf', content: 'resource "x" {' }])
    expect(m.warnings.some((w) => w.includes('broken.tf'))).toBe(true)
    expect(m.resources.length).toBeGreaterThan(0)
  })
})

// --- estimate -------------------------------------------------------------------

describe('estimate', () => {
  const tf = (type: string, count = 2) => [
    {
      name: 'main.tf',
      content: `
        provider "aws" { region = "ap-southeast-5" }
        resource "aws_instance" "api" {
          instance_type = "${type}"
          count = ${count}
        }
        resource "aws_db_instance" "db" {
          instance_class = "db.t4g.medium"
          engine = "postgres"
          allocated_storage = 100
        }
        resource "aws_lb" "web" {}
        resource "aws_s3_bucket" "b" {}
      `,
    },
  ]

  it('prices lines, never counts the unpriced as zero, and names its confidence', async () => {
    const e = await estimateTerraform(book(), tf('t3.medium'))
    const api = e.lines.find((l) => l.address === 'aws_instance.api')!
    expect(api).toMatchObject({
      quantity: 2,
      unitMonthlyUsd: 36.5,
      monthlyUsd: 73,
      confidence: 'high',
      source: 'vantage',
    })
    const db = e.lines.find((l) => l.address === 'aws_db_instance.db' && l.component === 'instance')!
    expect(db.monthlyUsd).toBe(58.4)
    const lb = e.lines.find((l) => l.address === 'aws_lb.web')!
    expect(lb.confidence).toBe('medium') // us-east-1 rate applied to ap-southeast-5
    expect(lb.caveats.join(' ')).toMatch(/us-east-1 rate/)
    expect(e.unpriced.map((u) => u.address)).toContain('aws_s3_bucket.b')
    expect(e.monthlyUsd).toBe(Math.round(e.lines.reduce((s, l) => s + l.monthlyUsd, 0) * 100) / 100)
    expect(e.annualUsd).toBe(Math.round(e.monthlyUsd * 12 * 100) / 100)
    expect(e.basis).toBe('on_demand_list_price')
  })

  it('an instance type the source cannot price is unpriced with the reason', async () => {
    const e = await estimateTerraform(book(), tf('x9.huge', 1))
    expect(e.lines.some((l) => l.address === 'aws_instance.api')).toBe(false)
    expect(e.unpriced.find((u) => u.address === 'aws_instance.api')).toMatchObject({ reason: 'not_in_catalog' })
    expect(e.confidence).toBe('low')
  })

  it('offers cross-cloud candidates in the same geography, and says when the region changed', async () => {
    const e = await estimateTerraform(book(), tf('t3.medium'))
    const alt = e.alternatives.find((a) => a.address === 'aws_instance.api')!
    const azure = alt.candidates.find((c) => c.provider === 'azure')!
    expect(azure).toMatchObject({
      sku: 'b2s',
      regionChanged: false,
      confidence: 'medium',
    })
    expect(azure.monthlyUsd).toBe(65.7)
    expect(azure.savingsMonthlyUsd).toBe(7.3)
    // GCP has no Malaysia region in the table: Singapore, said so, and LOW
    const gcp = alt.candidates.find((c) => c.provider === 'gcp')!
    expect(gcp).toMatchObject({
      region: 'asia-southeast1',
      regionChanged: true,
      confidence: 'low',
    })
    expect(gcp.regionNote).toMatch(/Malaysia/)
    // never above medium across clouds
    expect(alt.candidates.every((c) => c.confidence !== 'high')).toBe(true)
    const summary = e.providers.find((p) => p.provider === 'aws')!
    expect(summary.computeMonthlyUsd).toBe(73)
  })
})

describe('diff', () => {
  const tf = (type: string) => [
    {
      name: 'main.tf',
      content: `provider "aws" { region = "ap-southeast-5" }\nresource "aws_instance" "api" {\n instance_type = "${type}"\n count = 2\n}`,
    },
  ]

  it('reports the monthly and annual delta, the driver, and a PR comment', async () => {
    const b = book()
    const before = await estimateTerraform(b, tf('t3.medium'), {
      alternatives: false,
    })
    const after = await estimateTerraform(b, tf('t3.large'))
    const d = diffEstimates(before, after)
    expect(d.deltaMonthlyUsd).toBe(73)
    expect(d.deltaAnnualUsd).toBe(876)
    expect(d.topDrivers[0]).toMatchObject({
      address: 'aws_instance.api',
      status: 'changed',
      before: { sku: 't3.medium' },
      after: { sku: 't3.large' },
    })
    expect(d.markdown).toContain('+$73.00/month')
    expect(d.markdown).toContain('list-price estimate')
  })
})

// --- regions --------------------------------------------------------------------

describe('regions', () => {
  it('finds a geography from an AZ and falls back with a note', () => {
    const g = geographyOf('aws', 'ap-southeast-5a')!
    expect(g.id).toBe('malaysia')
    const doRegions = candidateRegions('digitalocean', g)
    expect(doRegions[0]).toMatchObject({ region: 'sgp1', regionChanged: true })
    expect(candidateRegions('aws', g)[0]).toMatchObject({
      region: 'ap-southeast-5',
      regionChanged: false,
    })
  })
})

// --- CCC adapter ----------------------------------------------------------------

describe('CCC mapper', () => {
  it('reads FOCUS-named columns with specs in attributes, and refuses non-hourly units', () => {
    const { records, unmapped } = mapCccRecords(
      [
        {
          ProviderName: 'Amazon Web Services',
          ServiceCategory: 'Compute',
          SkuId: 'm7g.large',
          RegionId: 'ap-southeast-1',
          RegionName: 'Singapore',
          PricingUnit: 'Hours',
          PricingCurrency: 'USD',
          ListUnitPrice: 0.0979,
          attributes: { vcpu: 2, ramGB: 8, architecture: 'arm64' },
        },
        {
          ProviderName: 'Microsoft Azure',
          SkuId: 'premium-ssd',
          RegionId: 'southeastasia',
          PricingUnit: 'GB-Month',
          ListUnitPrice: 0.15,
        },
        { ProviderName: 'Google Cloud', SkuId: 'gpu-box', RegionId: 'us-east1', ListUnitPrice: 3, attributes: { gpu: 'H100' } },
      ],
      'compute',
      '2026-11-25T00:00:00Z',
    )
    expect(unmapped).toBe(1)
    expect(records[0]).toMatchObject({
      provider: 'aws',
      sku: 'm7g.large',
      region: 'ap-southeast-1',
      hourlyUsd: 0.0979,
      monthlyUsd: 71.47,
      vcpu: 2,
      memoryGb: 8,
      arch: ['arm64'],
      gpu: 0,
    })
    expect(records[1]).toMatchObject({ provider: 'gcp', gpu: 1 })
  })

  it('reads several envelope and field spellings and counts what it cannot read', () => {
    const { records, unmapped } = mapCccRecords(
      {
        data: [
          {
            provider: 'AWS',
            instanceType: 't3.medium',
            region: 'ap-southeast-5',
            pricePerHour: '0.0528',
            vcpu: 2,
            memoryGb: 4,
          },
          {
            vendor: 'Google Cloud',
            sku: 'e2-medium',
            location: 'asia-southeast1',
            price: { monthly: 29.2 },
            cpu: 2,
            memory_mb: 4096,
          },
          { provider: 'aws', sku: 'x', region: 'r', price: 1, currency: 'EUR' },
          { provider: 'unknowncloud', sku: 'y', region: 'r', pricePerHour: 1 },
          'junk',
        ],
      },
      'compute',
      '2026-11-25T00:00:00Z',
    )
    expect(records).toHaveLength(2)
    expect(records[0]).toMatchObject({
      provider: 'aws',
      sku: 't3.medium',
      hourlyUsd: 0.0528,
      monthlyUsd: 38.54,
      source: 'ccc',
    })
    expect(records[1]).toMatchObject({
      provider: 'gcp',
      sku: 'e2-medium',
      memoryGb: 4,
    })
    expect(records[1]!.hourlyUsd).toBeCloseTo(0.04)
    expect(unmapped).toBe(3)
  })
})

const AWS_COMPUTE = cccFetchOf({ category: 'compute', provider: ['aws'] })

describe('CCC client', () => {
  const ok = (body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json', ...headers },
    })

  it('builds one URL shape and sends the key only as a header', async () => {
    const seen: { url: string; headers: Record<string, string> }[] = []
    const client = createCccClient({
      apiKey: 'secret-key',
      baseUrl: 'https://ccc.example',
      fetchImpl: (async (url: string, init: RequestInit) => {
        seen.push({ url, headers: init.headers as Record<string, string> })
        return ok(
          [
            {
              provider: 'aws',
              sku: 't3.medium',
              region: 'us-east-1',
              pricePerHour: 0.0416,
            },
          ],
          { 'x-ratelimit-remaining': '42' },
        )
      }) as unknown as typeof fetch,
      breaker: new CircuitBreaker('t'),
    })
    const out = await client.getPricing(
      cccFetchOf({ category: 'compute', provider: ['azure', 'aws'], region: 'ap-southeast-1', minVcpu: 2 }),
      'compute',
    )
    expect(out).toHaveLength(1)
    // only the documented filters travel; region / shape are applied locally
    expect(seen[0]!.url).toBe('https://ccc.example/api/v1/pricing?product=compute&provider=aws%2Cazure')
    expect(seen[0]!.url).not.toContain('secret-key')
    expect(seen[0]!.headers['X-API-Key']).toBe('secret-key')
    expect(pricingUrl('https://x', cccFetchOf({ category: 'database', provider: [] }))).toBe(
      'https://x/api/v1/pricing?product=database',
    )
    // CCC has no cache slug — in-memory stores are listed under database
    expect(cccFetchOf({ category: 'cache', provider: ['aws'] }).product).toBe('database')
  })

  it('retries 429/5xx with backoff, but not a refused key', async () => {
    let calls = 0
    const flaky = createCccClient({
      apiKey: 'k',
      maxRetries: 2,
      sleep: async () => undefined,
      breaker: new CircuitBreaker('t2'),
      fetchImpl: (async () => {
        calls++
        return calls < 3 ? new Response('', { status: calls === 1 ? 429 : 503 }) : ok([])
      }) as unknown as typeof fetch,
    })
    await expect(flaky.getPricing(AWS_COMPUTE, 'compute')).resolves.toEqual([])
    expect(calls).toBe(3)

    let denied = 0
    const bad = createCccClient({
      apiKey: 'k',
      sleep: async () => undefined,
      breaker: new CircuitBreaker('t3'),
      fetchImpl: (async () => {
        denied++
        return new Response(JSON.stringify({ error: 'Missing X-API-Key header.', generateKeyUrl: 'https://x/mcp' }), {
          status: 401,
        })
      }) as unknown as typeof fetch,
    })
    const err = await bad.getPricing(AWS_COMPUTE, 'compute').catch((e) => e)
    expect(err).toBeInstanceOf(CccError)
    expect((err as Error).message).toBe('CCC refused the API key (401: Missing X-API-Key header.)')
    expect(denied).toBe(1)
  })

  it('a used-up quota (429, nothing remaining, no Retry-After) is not retried and parks CCC', async () => {
    resetCccQuotaPause()
    let calls = 0
    const c = createCccClient({
      apiKey: 'k',
      maxRetries: 3,
      sleep: async () => undefined,
      breaker: new CircuitBreaker('t-quota'),
      fetchImpl: (async () => {
        calls++
        return new Response('{}', { status: 429, headers: { 'x-ratelimit-remaining': '0' } })
      }) as unknown as typeof fetch,
    })
    await expect(c.getPricing(AWS_COMPUTE, 'compute')).rejects.toThrow(/quota/)
    await expect(c.getPricing(AWS_COMPUTE, 'compute')).rejects.toThrow(/quota/)
    expect(calls).toBe(1)
    resetCccQuotaPause()
  })

  it('opens the circuit after repeated outages and fails fast', async () => {
    let calls = 0
    const breaker = new CircuitBreaker('t4', {
      failureThreshold: 2,
      cooldownMs: 60_000,
      isFailure: (e) => !(e instanceof CccError) || e.retryable,
    })
    const down = createCccClient({
      apiKey: 'k',
      maxRetries: 0,
      breaker,
      fetchImpl: (async () => {
        calls++
        return new Response('', { status: 502 })
      }) as unknown as typeof fetch,
    })
    for (let i = 0; i < 2; i++) await down.getPricing(AWS_COMPUTE, 'compute').catch(() => undefined)
    await expect(down.getPricing(AWS_COMPUTE, 'compute')).rejects.toThrow(/circuit open/)
    expect(calls).toBe(2)
  })

  it('without a key it is not configured and refuses', async () => {
    const c = createCccClient({ apiKey: '' })
    expect(c.configured).toBe(false)
    await expect(c.getPricing(AWS_COMPUTE, 'compute')).rejects.toThrow(/not configured/)
  })
})

describe('pricing cache + fallback', () => {
  const q: PricingQuery = {
    category: 'compute',
    provider: ['aws'],
    region: 'us-east-1',
  }
  const r = rec({
    provider: 'aws',
    sku: 't3.medium',
    region: 'us-east-1',
    hourlyUsd: 0.0416,
    source: 'ccc',
  })

  it('serves a hit without calling, and the stale copy — marked stale — when the source fails', async () => {
    const redis = fakeRedis()
    let calls = 0
    const first = await cachedPricing(redis, q, async () => {
      calls++
      return [r]
    })
    expect(first).toMatchObject({ freshness: 'fresh', hit: false })
    const second = await cachedPricing(redis, q, async () => {
      calls++
      return []
    })
    expect(second.hit).toBe(true)
    expect(calls).toBe(1)

    // the fresh copy expires; the stale one remains
    const map = (redis as unknown as { _map: Map<string, string> })._map
    for (const k of [...map.keys()]) if (!k.endsWith(':stale')) map.delete(k)
    const third = await cachedPricing(redis, q, async () => {
      throw new Error('CCC answered 503')
    })
    expect(third.freshness).toBe('stale')
    expect(third.records[0]!.freshness).toBe('stale')
    expect(third.error).toMatch(/503/)
  })

  it('with nothing cached, a failure is a failure — never an empty "current" answer', async () => {
    await expect(
      cachedPricing(fakeRedis(), q, async () => {
        throw new Error('down')
      }),
    ).rejects.toThrow('down')
  })

  it('the price book applies region / SKU / shape locally and shares one CCC call per product + provider', async () => {
    let calls = 0
    const ccc = {
      configured: true,
      breaker: new CircuitBreaker('t6'),
      getPricing: async () => {
        calls++
        return [
          rec({ provider: 'aws', sku: 't3.medium', region: 'us-east-1', hourlyUsd: 0.0416, source: 'ccc' }),
          rec({ provider: 'aws', sku: 't3.medium', region: 'ap-southeast-1', hourlyUsd: 0.0528, source: 'ccc' }),
        ]
      },
    }
    const pb = createPriceBook(fakeRedis(), { ccc, catalog: fakeCatalog })
    const sg = await pb.price({ category: 'compute', provider: ['aws'], region: 'ap-southeast-1a', sku: 't3.medium' })
    expect(sg.records).toHaveLength(1)
    expect(sg.records[0]).toMatchObject({ region: 'ap-southeast-1', hourlyUsd: 0.0528, source: 'ccc' })
    const va = await pb.price({ category: 'compute', provider: ['aws'], region: 'us-east-1', sku: 't3.medium' })
    expect(va.records[0]).toMatchObject({ hourlyUsd: 0.0416 })
    expect(calls).toBe(1)
    // a region CCC did not list goes to the catalogue rather than borrowing another region's price
    const my = await pb.price({ category: 'compute', provider: ['aws'], region: 'ap-southeast-5', sku: 't3.medium' })
    expect(my.records[0]).toMatchObject({ source: 'vantage' })
  })

  it('the price book falls back to the catalogue for providers CCC did not answer, and names the gap', async () => {
    const ccc = {
      configured: true,
      breaker: new CircuitBreaker('t5'),
      getPricing: async () => {
        throw new CccError('CCC answered 503', 503, true)
      },
    }
    const pb = createPriceBook(fakeRedis(), { ccc, catalog: fakeCatalog })
    const a = await pb.price({
      category: 'compute',
      provider: ['aws'],
      region: 'ap-southeast-5',
      sku: 't3.medium',
    })
    expect(a.records[0]).toMatchObject({ sku: 't3.medium', source: 'vantage' })
    expect(a.gaps[0]).toMatchObject({ source: 'ccc' })
  })
})
