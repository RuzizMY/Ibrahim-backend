import type { CloudProvider } from './types.js'

/**
 * docs/CCC.md §15 — region is a first-class constraint. A geography lists, per
 * provider, the regions that serve it in preference order; when a provider has
 * none, the search moves to the geography's `fallback` and the answer says the
 * region changed. A Malaysian workload is never compared to Virginia quietly.
 *
 * Region ids are each provider's own API spelling. A listed id the price source
 * does not carry is simply skipped, so an entry here can never invent a price.
 */

export interface Geography {
  id: string
  name: string
  regions: Record<CloudProvider, string[]>
  fallback?: string
}

export const GEOGRAPHIES: readonly Geography[] = [
  {
    id: 'malaysia',
    name: 'Malaysia',
    regions: {
      aws: ['ap-southeast-5'],
      azure: ['malaysiawest'],
      gcp: [],
      digitalocean: [],
    },
    fallback: 'singapore',
  },
  {
    id: 'singapore',
    name: 'Singapore',
    regions: {
      aws: ['ap-southeast-1'],
      azure: ['southeastasia'],
      gcp: ['asia-southeast1'],
      digitalocean: ['sgp1'],
    },
  },
  {
    id: 'indonesia',
    name: 'Indonesia',
    regions: {
      aws: ['ap-southeast-3'],
      azure: ['indonesiacentral'],
      gcp: ['asia-southeast2'],
      digitalocean: [],
    },
    fallback: 'singapore',
  },
  {
    id: 'thailand',
    name: 'Thailand',
    regions: { aws: ['ap-southeast-7'], azure: [], gcp: [], digitalocean: [] },
    fallback: 'singapore',
  },
  {
    id: 'india',
    name: 'India',
    regions: {
      aws: ['ap-south-1', 'ap-south-2'],
      azure: ['centralindia', 'southindia'],
      gcp: ['asia-south1', 'asia-south2'],
      digitalocean: ['blr1'],
    },
    fallback: 'singapore',
  },
  {
    id: 'japan',
    name: 'Japan',
    regions: {
      aws: ['ap-northeast-1', 'ap-northeast-3'],
      azure: ['japaneast', 'japanwest'],
      gcp: ['asia-northeast1', 'asia-northeast2'],
      digitalocean: [],
    },
    fallback: 'singapore',
  },
  {
    id: 'australia',
    name: 'Australia',
    regions: {
      aws: ['ap-southeast-2', 'ap-southeast-4'],
      azure: ['australiaeast', 'australiasoutheast'],
      gcp: ['australia-southeast1', 'australia-southeast2'],
      digitalocean: ['syd1'],
    },
    fallback: 'singapore',
  },
  {
    id: 'us-east',
    name: 'US East',
    regions: {
      aws: ['us-east-1', 'us-east-2'],
      azure: ['eastus', 'eastus2'],
      gcp: ['us-east1', 'us-east4'],
      digitalocean: ['nyc3', 'nyc1'],
    },
    fallback: 'us-west',
  },
  {
    id: 'us-west',
    name: 'US West',
    regions: {
      aws: ['us-west-2', 'us-west-1'],
      azure: ['westus2', 'westus'],
      gcp: ['us-west1', 'us-west2'],
      digitalocean: ['sfo3'],
    },
    fallback: 'us-east',
  },
  {
    id: 'europe-west',
    name: 'Western Europe',
    regions: {
      aws: ['eu-west-1', 'eu-west-2', 'eu-central-1'],
      azure: ['westeurope', 'northeurope', 'uksouth', 'germanywestcentral'],
      gcp: ['europe-west1', 'europe-west2', 'europe-west3', 'europe-west4'],
      digitalocean: ['ams3', 'lon1', 'fra1'],
    },
  },
]

const byId = new Map(GEOGRAPHIES.map((g) => [g.id, g]))

/** Strip an AWS AZ / GCP zone suffix so `ap-southeast-1a` and `asia-southeast1-b` find their region. */
export function regionKey(region: string): string {
  const r = region.trim().toLowerCase()
  const aws = /^([a-z]{2}(?:-gov)?-[a-z]+-\d+)[a-z]$/.exec(r)
  if (aws) return aws[1]!
  const gcp = /^([a-z]+-[a-z]+\d+)-[a-z]$/.exec(r)
  if (gcp) return gcp[1]!
  return r.replace(/\s+/g, '')
}

export function geographyOf(provider: CloudProvider | 'other', region: string | null | undefined): Geography | null {
  if (!region) return null
  const key = regionKey(region)
  for (const g of GEOGRAPHIES) {
    if (provider !== 'other' && g.regions[provider].includes(key)) return g
  }
  // a region id is unique across providers in practice, so look everywhere
  for (const g of GEOGRAPHIES) {
    if (Object.values(g.regions).some((list) => list.includes(key))) return g
  }
  return null
}

export interface RegionChoice {
  region: string
  regionChanged: boolean
  note: string | null
}

/**
 * Regions to try on `target`, best first: the same geography, then its
 * fallback chain. Unknown geography → nothing; the caller says so.
 */
export function candidateRegions(target: CloudProvider, from: Geography | null): RegionChoice[] {
  const out: RegionChoice[] = []
  const seen = new Set<string>()
  let g: Geography | undefined | null = from
  let hops = 0
  while (g && hops < 3) {
    for (const r of g.regions[target]) {
      if (seen.has(r)) continue
      seen.add(r)
      out.push({
        region: r,
        regionChanged: hops > 0,
        note: hops > 0 ? `No ${from!.name} region on this provider — priced in ${g.name} (${r})` : null,
      })
    }
    g = g.fallback ? byId.get(g.fallback) : null
    hops++
  }
  return out
}
