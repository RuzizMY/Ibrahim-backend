import type { PriceProvider } from './prices.js'

/**
 * docs/PLAN.md §7A N4 — multi-cloud equivalence.
 *
 * One table saying what the SAME runtime is called on each cloud, and what Ibrahim can
 * do with it there: price it (the dated catalog has an entry) and create it (a write
 * path exists, with a grant, a preflight and an approval). It is the one place both
 * questions are answered, so the report's options table, the "Create in my …" button
 * and the provisioning routes cannot disagree about which cloud is supported.
 *
 * Facts per cloud come from NORTH_STAR.md "Provider access matrix". A cloud is added to
 * `provisionable` only once it has passed the N2 exit test — create, deploy, delete
 * with no console and no SSH — and never two at a time.
 */

export type Cloud = 'aws' | 'digitalocean' | 'azure' | 'gcp' | 'linode' | 'hetzner' | 'vultr' | 'ibrahim'
export type Runtime = 'vm' | 'serverless_container' | 'function' | 'kubernetes'

export interface Equivalent {
  runtime: Runtime
  /** what the cloud calls it; null = the cloud has no such product (said, never hidden) */
  product: string | null
  /** catalog provider that prices it; null = not in the catalog yet */
  priceProvider: PriceProvider | null
  /** Ibrahim can create it in the customer's account (cloud-servers) */
  provisionable: boolean
  note?: string
}

export interface CloudEntry {
  cloud: Cloud
  name: string
  /** how a customer grants access */
  grant: string
  /** how narrowly that grant can be scoped to what Ibrahim creates */
  scoping: 'strong' | 'good' | 'weak' | 'n/a'
  equivalents: Equivalent[]
}

export const EQUIVALENCE_VERSION = '2026-10-19.1'

export const EQUIVALENCE: readonly CloudEntry[] = [
  {
    cloud: 'aws',
    name: 'AWS',
    grant: 'Cross-account role from one CloudFormation stack — no keys',
    scoping: 'strong',
    equivalents: [
      { runtime: 'vm', product: 'EC2', priceProvider: 'aws-ec2', provisionable: true, note: 'Priced for us-east-1' },
      { runtime: 'serverless_container', product: 'Fargate', priceProvider: 'aws-fargate', provisionable: false },
      { runtime: 'function', product: 'Lambda', priceProvider: 'aws-lambda', provisionable: false },
      { runtime: 'kubernetes', product: 'EKS', priceProvider: null, provisionable: false },
    ],
  },
  {
    cloud: 'digitalocean',
    name: 'DigitalOcean',
    grant: 'API token with custom scopes — use a team that holds only what Ibrahim runs',
    scoping: 'weak',
    equivalents: [
      { runtime: 'vm', product: 'Droplet', priceProvider: 'digitalocean', provisionable: true, note: 'Same price in every region' },
      { runtime: 'serverless_container', product: 'App Platform', priceProvider: null, provisionable: false },
      { runtime: 'function', product: 'Functions', priceProvider: null, provisionable: false, note: 'Limited runtimes' },
      { runtime: 'kubernetes', product: 'DOKS', priceProvider: null, provisionable: false },
    ],
  },
  {
    cloud: 'azure',
    name: 'Azure',
    grant: 'Service principal with Contributor on the subscription — Ibrahim makes one resource group per server and deletes only those',
    scoping: 'good',
    equivalents: [
      { runtime: 'vm', product: 'Virtual Machines', priceProvider: null, provisionable: true, note: 'Prices differ per region — not in the catalog' },
      { runtime: 'serverless_container', product: 'Container Apps', priceProvider: null, provisionable: false },
      { runtime: 'function', product: 'Functions', priceProvider: null, provisionable: false },
      { runtime: 'kubernetes', product: 'AKS', priceProvider: null, provisionable: false },
    ],
  },
  {
    cloud: 'gcp',
    name: 'Google Cloud',
    grant: 'Service-account key for a dedicated project (keys are often blocked by org policy — Workload Identity Federation is not supported yet)',
    scoping: 'good',
    equivalents: [
      { runtime: 'vm', product: 'Compute Engine', priceProvider: null, provisionable: true, note: 'Prices differ per region — not in the catalog' },
      { runtime: 'serverless_container', product: 'Cloud Run', priceProvider: null, provisionable: false },
      { runtime: 'function', product: 'Cloud Run functions', priceProvider: null, provisionable: false },
      { runtime: 'kubernetes', product: 'GKE', priceProvider: null, provisionable: false },
    ],
  },
  {
    cloud: 'linode',
    name: 'Linode',
    grant: 'API token with scopes — use an account that holds only what Ibrahim runs',
    scoping: 'weak',
    equivalents: [
      { runtime: 'vm', product: 'Linode', priceProvider: 'linode', provisionable: true, note: 'Same price in every region' },
      { runtime: 'serverless_container', product: null, provisionable: false, priceProvider: null, note: 'Linode has no serverless container product' },
      { runtime: 'function', product: null, provisionable: false, priceProvider: null, note: 'Linode has no functions product' },
      { runtime: 'kubernetes', product: 'LKE', priceProvider: null, provisionable: false },
    ],
  },
  {
    cloud: 'hetzner',
    name: 'Hetzner',
    grant: 'Read & Write API token for one Hetzner project — a project for Ibrahim alone',
    scoping: 'weak',
    equivalents: [
      { runtime: 'vm', product: 'Cloud server', priceProvider: null, provisionable: true, note: 'Billed in EUR per location — the wizard shows Hetzner’s own price' },
      { runtime: 'serverless_container', product: null, provisionable: false, priceProvider: null, note: 'Hetzner has no serverless container product' },
      { runtime: 'function', product: null, provisionable: false, priceProvider: null, note: 'Hetzner has no functions product' },
      { runtime: 'kubernetes', product: null, provisionable: false, priceProvider: null, note: 'Hetzner has no managed Kubernetes' },
    ],
  },
  {
    cloud: 'vultr',
    name: 'Vultr',
    grant: 'API key — all or nothing, optionally limited to the plane’s IP addresses',
    scoping: 'weak',
    equivalents: [
      { runtime: 'vm', product: 'Cloud Compute', priceProvider: 'vultr', provisionable: true, note: 'Same price in every region' },
      { runtime: 'serverless_container', product: null, provisionable: false, priceProvider: null, note: 'Vultr has no serverless container product' },
      { runtime: 'function', product: null, provisionable: false, priceProvider: null, note: 'Vultr has no functions product' },
      { runtime: 'kubernetes', product: 'VKE', priceProvider: null, provisionable: false },
    ],
  },
  {
    cloud: 'ibrahim',
    name: 'Ibrahim managed',
    grant: 'None — runs on Ibrahim’s account',
    scoping: 'n/a',
    equivalents: [{ runtime: 'vm', product: 'Managed server', priceProvider: 'ibrahim', provisionable: false, note: 'Not offered yet' }],
  },
]

/** The cloud and runtime a catalog provider prices, or null when the table names none. */
export function equivalentFor(priceProvider: string): { cloud: Cloud; equivalent: Equivalent } | null {
  for (const c of EQUIVALENCE) {
    const e = c.equivalents.find((x) => x.priceProvider === priceProvider)
    if (e) return { cloud: c.cloud, equivalent: e }
  }
  return null
}

/** Clouds Ibrahim can create a server in — what `cloud-servers` accepts and nothing else. */
export const provisionableClouds = (): Cloud[] =>
  EQUIVALENCE.filter((c) => c.equivalents.some((e) => e.runtime === 'vm' && e.provisionable)).map((c) => c.cloud)
