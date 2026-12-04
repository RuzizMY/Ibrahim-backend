/**
 * docs/PLAN.md §7A N1.2 — the price catalog.
 *
 * Versioned, dated LIST prices in code. Every figure carries `asOf` (the day it was
 * last checked against `source`) and the catalog carries a version, so a report can
 * say exactly which prices it was priced with — and a report written in March does
 * not silently re-price itself when the catalog moves in May (reports freeze the
 * entries they used).
 *
 * What this is NOT: the customer's bill. Discounts, Savings Plans, reserved
 * instances and credits are not here; a report labels every figure "list price".
 * Updating a price is: check the source page, change the number, bump `asOf` on that
 * entry and `PRICE_CATALOG_VERSION`. Never bump `asOf` without checking.
 */

export const PRICE_CATALOG_VERSION = '2026-10-19.1'

/** AWS and DigitalOcean both bill a month as 730 hours. */
export const HOURS_PER_MONTH = 730

export type PriceProvider = 'ibrahim' | 'digitalocean' | 'aws-ec2' | 'aws-fargate' | 'aws-lambda' | 'linode' | 'vultr'

/** A server you rent whole: a droplet, an EC2 instance, a managed server. */
export interface ServerPrice {
  kind: 'server'
  id: string
  provider: PriceProvider
  /** what the provider calls it — `s-2vcpu-4gb`, `t3.medium` */
  name: string
  region: string
  vcpu: number
  memoryGb: number
  /**
   * Burstable instances (AWS T family, DO basic droplets are NOT burstable) only
   * sustain a fraction of their vCPUs; a sustained load test result must be scaled
   * by this, not by `vcpu`. 1 = not burstable.
   */
  sustainedCpuShare: number
  /** null = not priced yet (said, never treated as free) */
  hourlyUsd: number | null
  asOf: string
  source: string
  note?: string
}

/** Serverless containers: priced per vCPU-hour and per GB-hour of the task. */
export interface FargatePrice {
  kind: 'fargate'
  id: string
  provider: 'aws-fargate'
  region: string
  perVcpuHourUsd: number
  perGbHourUsd: number
  /** valid task sizes: vCPU → allowed memory range in GB */
  sizes: Array<{ vcpu: number; minGb: number; maxGb: number }>
  asOf: string
  source: string
}

/** Functions: priced per GB-second of run time and per request. */
export interface LambdaPrice {
  kind: 'lambda'
  id: string
  provider: 'aws-lambda'
  region: string
  perGbSecondUsd: number
  perMillionRequestsUsd: number
  asOf: string
  source: string
}

export type PriceEntry = ServerPrice | FargatePrice | LambdaPrice

const DO_SOURCE = 'https://www.digitalocean.com/pricing/droplets'
const EC2_SOURCE = 'https://aws.amazon.com/ec2/pricing/on-demand/'
const DO_AS_OF = '2025-01-15'
const AWS_AS_OF = '2025-01-15'

const droplet = (name: string, vcpu: number, memoryGb: number, monthly: number): ServerPrice => ({
  kind: 'server',
  id: `digitalocean:${name}`,
  provider: 'digitalocean',
  name,
  region: 'any',
  vcpu,
  memoryGb,
  sustainedCpuShare: 1,
  // DO publishes a monthly cap; the hourly rate is that cap over 730 hours
  hourlyUsd: Math.round((monthly / HOURS_PER_MONTH) * 100_000) / 100_000,
  asOf: DO_AS_OF,
  source: DO_SOURCE,
  note: 'Basic droplet (shared CPU)',
})

/**
 * docs/BARE_HOST.md C2 — Linode and Vultr publish one monthly price per plan, the same in
 * every region, like DigitalOcean. Hetzner is NOT here: it bills in EUR per location, so its
 * wizard shows Hetzner's own answer instead of a converted figure.
 */
const LINODE_SOURCE = 'https://www.linode.com/pricing/'
const VULTR_SOURCE = 'https://www.vultr.com/pricing/'
const C2_AS_OF = '2025-06-01'
const flat = (provider: 'linode' | 'vultr', name: string, vcpu: number, memoryGb: number, monthly: number, note: string): ServerPrice => ({
  kind: 'server',
  id: `${provider}:${name}`,
  provider,
  name,
  region: 'any',
  vcpu,
  memoryGb,
  sustainedCpuShare: 1,
  hourlyUsd: Math.round((monthly / HOURS_PER_MONTH) * 100_000) / 100_000,
  asOf: C2_AS_OF,
  source: provider === 'linode' ? LINODE_SOURCE : VULTR_SOURCE,
  note,
})

const ec2 = (name: string, vcpu: number, memoryGb: number, hourly: number, sustainedCpuShare = 1): ServerPrice => ({
  kind: 'server',
  id: `aws-ec2:us-east-1:${name}`,
  provider: 'aws-ec2',
  name,
  region: 'us-east-1',
  vcpu,
  memoryGb,
  sustainedCpuShare,
  hourlyUsd: hourly,
  asOf: AWS_AS_OF,
  source: EC2_SOURCE,
  ...(sustainedCpuShare < 1
    ? { note: `Burstable: sustains ${Math.round(sustainedCpuShare * 100)}% of its vCPUs without spending credits` }
    : {}),
})

export const PRICE_CATALOG: readonly PriceEntry[] = [
  // The managed server is not sold yet (docs/PLAN.md §10 #7 — provider not chosen). It
  // is listed so the options table can say "not priced yet" instead of omitting it.
  {
    kind: 'server',
    id: 'ibrahim:managed-2vcpu-4gb',
    provider: 'ibrahim',
    name: 'Managed server (2 vCPU · 4 GB)',
    region: 'n/a',
    vcpu: 2,
    memoryGb: 4,
    sustainedCpuShare: 1,
    hourlyUsd: null,
    asOf: '2026-10-19',
    source: 'docs/PLAN.md §10 #7',
    note: 'Not offered yet — price set when the provider is chosen',
  },

  flat('linode', 'g6-nanode-1', 1, 1, 5, 'Shared CPU'),
  flat('linode', 'g6-standard-1', 1, 2, 12, 'Shared CPU'),
  flat('linode', 'g6-standard-2', 2, 4, 24, 'Shared CPU'),
  flat('linode', 'g6-standard-4', 4, 8, 48, 'Shared CPU'),
  flat('linode', 'g6-standard-6', 6, 16, 96, 'Shared CPU'),
  flat('vultr', 'vc2-1c-1gb', 1, 1, 5, 'Regular Cloud Compute'),
  flat('vultr', 'vc2-1c-2gb', 1, 2, 10, 'Regular Cloud Compute'),
  flat('vultr', 'vc2-2c-4gb', 2, 4, 20, 'Regular Cloud Compute'),
  flat('vultr', 'vc2-4c-8gb', 4, 8, 40, 'Regular Cloud Compute'),
  flat('vultr', 'vc2-6c-16gb', 6, 16, 80, 'Regular Cloud Compute'),

  droplet('s-1vcpu-1gb', 1, 1, 6),
  droplet('s-1vcpu-2gb', 1, 2, 12),
  droplet('s-2vcpu-2gb', 2, 2, 18),
  droplet('s-2vcpu-4gb', 2, 4, 24),
  droplet('s-4vcpu-8gb', 4, 8, 48),
  droplet('s-8vcpu-16gb', 8, 16, 96),

  // T3 baselines: micro 10%, small/medium 20%, large 30%, xlarge 40% per vCPU
  ec2('t3.micro', 2, 1, 0.0104, 0.1),
  ec2('t3.small', 2, 2, 0.0208, 0.2),
  ec2('t3.medium', 2, 4, 0.0416, 0.2),
  ec2('t3.large', 2, 8, 0.0832, 0.3),
  ec2('t3.xlarge', 4, 16, 0.1664, 0.4),
  ec2('c6i.large', 2, 4, 0.085),
  ec2('c6i.xlarge', 4, 8, 0.17),
  ec2('c6i.2xlarge', 8, 16, 0.34),
  ec2('m6i.large', 2, 8, 0.096),
  ec2('m6i.xlarge', 4, 16, 0.192),

  {
    kind: 'fargate',
    id: 'aws-fargate:us-east-1:linux-x86',
    provider: 'aws-fargate',
    region: 'us-east-1',
    perVcpuHourUsd: 0.04048,
    perGbHourUsd: 0.004445,
    sizes: [
      { vcpu: 0.25, minGb: 0.5, maxGb: 2 },
      { vcpu: 0.5, minGb: 1, maxGb: 4 },
      { vcpu: 1, minGb: 2, maxGb: 8 },
      { vcpu: 2, minGb: 4, maxGb: 16 },
      { vcpu: 4, minGb: 8, maxGb: 30 },
    ],
    asOf: AWS_AS_OF,
    source: 'https://aws.amazon.com/fargate/pricing/',
  },
  {
    kind: 'lambda',
    id: 'aws-lambda:us-east-1:x86',
    provider: 'aws-lambda',
    region: 'us-east-1',
    perGbSecondUsd: 0.0000166667,
    perMillionRequestsUsd: 0.2,
    asOf: AWS_AS_OF,
    source: 'https://aws.amazon.com/lambda/pricing/',
  },
]

export const monthlyOf = (hourlyUsd: number | null): number | null =>
  hourlyUsd === null ? null : Math.round(hourlyUsd * HOURS_PER_MONTH * 100) / 100

export const serverPrices = (): ServerPrice[] => PRICE_CATALOG.filter((p): p is ServerPrice => p.kind === 'server')

/**
 * Provider spellings an operator types on a node (`cloud.provider`) → catalog provider.
 * Anything else is not ours to guess.
 */
const PROVIDER_ALIASES: Record<string, PriceProvider> = {
  aws: 'aws-ec2',
  ec2: 'aws-ec2',
  'aws-ec2': 'aws-ec2',
  amazon: 'aws-ec2',
  digitalocean: 'digitalocean',
  do: 'digitalocean',
  linode: 'linode',
  akamai: 'linode',
  vultr: 'vultr',
}

/**
 * The list price for a node's `{ provider, instanceType, region }`, or null when the
 * catalog does not know it. Region must match for AWS (prices differ by region) —
 * a missing region is read as the catalog's region only for DigitalOcean, where the
 * price is the same everywhere.
 */
export function lookupServerPrice(cloud: { provider?: string; instanceType?: string; region?: string }): ServerPrice | null {
  const provider = PROVIDER_ALIASES[(cloud.provider ?? '').trim().toLowerCase()]
  const name = (cloud.instanceType ?? '').trim().toLowerCase()
  if (!provider || !name) return null
  const region = (cloud.region ?? '').trim().toLowerCase()
  return (
    serverPrices().find(
      (p) => p.provider === provider && p.name === name && (p.region === 'any' || p.region === region) && p.hourlyUsd !== null,
    ) ?? null
  )
}
