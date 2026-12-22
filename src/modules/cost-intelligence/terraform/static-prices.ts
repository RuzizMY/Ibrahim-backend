/**
 * Fixed and per-GB charges no instance catalogue carries (a load balancer's
 * hourly fee, an EKS control plane, a GB-month of EBS). Published on-demand
 * rates for the stated reference region; a resource elsewhere is priced at
 * this rate WITH a caveat saying so, never silently.
 *
 * Usage-driven parts (LCUs, NAT data processing, IOPS, requests) are not here
 * and are named as caveats on the line instead.
 */

export const STATIC_AS_OF = '2025-01-15'

export interface StaticRate {
  provider: 'aws' | 'gcp' | 'digitalocean'
  /** reference region the rate is for; `any` = same price everywhere */
  region: string
  monthlyUsd?: number
  perGbMonthUsd?: number
  usage?: string
  source: string
}

const H = 730
const AWS_REF = 'us-east-1'

const RATES = {
  'aws:alb': {
    provider: 'aws',
    region: AWS_REF,
    monthlyUsd: 0.0225 * H,
    usage: 'LCU charges depend on traffic and are not included',
    source: 'https://aws.amazon.com/elasticloadbalancing/pricing/',
  },
  'aws:nlb': {
    provider: 'aws',
    region: AWS_REF,
    monthlyUsd: 0.0225 * H,
    usage: 'NLCU charges depend on traffic and are not included',
    source: 'https://aws.amazon.com/elasticloadbalancing/pricing/',
  },
  'aws:gwlb': {
    provider: 'aws',
    region: AWS_REF,
    monthlyUsd: 0.0125 * H,
    usage: 'GLCU charges depend on traffic and are not included',
    source: 'https://aws.amazon.com/elasticloadbalancing/pricing/',
  },
  'aws:nat': {
    provider: 'aws',
    region: AWS_REF,
    monthlyUsd: 0.045 * H,
    usage: 'Data processing ($/GB) is not included',
    source: 'https://aws.amazon.com/vpc/pricing/',
  },
  'aws:eks': {
    provider: 'aws',
    region: AWS_REF,
    monthlyUsd: 0.1 * H,
    usage: 'Standard support; extended-support versions cost more',
    source: 'https://aws.amazon.com/eks/pricing/',
  },
  'aws:ipv4': {
    provider: 'aws',
    region: 'any',
    monthlyUsd: 0.005 * H,
    source: 'https://aws.amazon.com/vpc/pricing/',
  },
  'aws:route53_zone': {
    provider: 'aws',
    region: 'any',
    monthlyUsd: 0.5,
    usage: 'Queries are billed per million and not included',
    source: 'https://aws.amazon.com/route53/pricing/',
  },
  'aws:kms_key': {
    provider: 'aws',
    region: 'any',
    monthlyUsd: 1,
    usage: 'API requests are not included',
    source: 'https://aws.amazon.com/kms/pricing/',
  },
  'aws:secret': {
    provider: 'aws',
    region: 'any',
    monthlyUsd: 0.4,
    usage: 'API calls are not included',
    source: 'https://aws.amazon.com/secrets-manager/pricing/',
  },
  'aws:ebs:gp3': {
    provider: 'aws',
    region: AWS_REF,
    perGbMonthUsd: 0.08,
    usage: 'IOPS/throughput above the gp3 baseline are not included',
    source: 'https://aws.amazon.com/ebs/pricing/',
  },
  'aws:ebs:gp2': {
    provider: 'aws',
    region: AWS_REF,
    perGbMonthUsd: 0.1,
    source: 'https://aws.amazon.com/ebs/pricing/',
  },
  'aws:ebs:io1': {
    provider: 'aws',
    region: AWS_REF,
    perGbMonthUsd: 0.125,
    usage: 'Provisioned IOPS are not included',
    source: 'https://aws.amazon.com/ebs/pricing/',
  },
  'aws:ebs:io2': {
    provider: 'aws',
    region: AWS_REF,
    perGbMonthUsd: 0.125,
    usage: 'Provisioned IOPS are not included',
    source: 'https://aws.amazon.com/ebs/pricing/',
  },
  'aws:ebs:st1': {
    provider: 'aws',
    region: AWS_REF,
    perGbMonthUsd: 0.045,
    source: 'https://aws.amazon.com/ebs/pricing/',
  },
  'aws:ebs:sc1': {
    provider: 'aws',
    region: AWS_REF,
    perGbMonthUsd: 0.015,
    source: 'https://aws.amazon.com/ebs/pricing/',
  },
  'aws:ebs:standard': {
    provider: 'aws',
    region: AWS_REF,
    perGbMonthUsd: 0.05,
    source: 'https://aws.amazon.com/ebs/pricing/',
  },
  'aws:rds_storage:gp': {
    provider: 'aws',
    region: AWS_REF,
    perGbMonthUsd: 0.115,
    usage: 'Backup storage beyond the DB size and I/O are not included',
    source: 'https://aws.amazon.com/rds/pricing/',
  },
  'aws:rds_storage:io1': {
    provider: 'aws',
    region: AWS_REF,
    perGbMonthUsd: 0.125,
    usage: 'Provisioned IOPS are not included',
    source: 'https://aws.amazon.com/rds/pricing/',
  },
  'gcp:gke': {
    provider: 'gcp',
    region: 'any',
    monthlyUsd: 0.1 * H,
    usage: 'GKE gives a monthly credit covering one zonal or Autopilot cluster',
    source: 'https://cloud.google.com/kubernetes-engine/pricing',
  },
  'digitalocean:lb': {
    provider: 'digitalocean',
    region: 'any',
    monthlyUsd: 12,
    source: 'https://www.digitalocean.com/pricing/load-balancers',
  },
  'digitalocean:volume': {
    provider: 'digitalocean',
    region: 'any',
    perGbMonthUsd: 0.1,
    source: 'https://www.digitalocean.com/pricing/volumes',
  },
  'digitalocean:spaces': {
    provider: 'digitalocean',
    region: 'any',
    monthlyUsd: 5,
    usage: 'Includes 250 GiB storage and 1 TiB transfer; more is billed per GB',
    source: 'https://www.digitalocean.com/pricing/spaces-object-storage',
  },
} satisfies Record<string, StaticRate>

export type StaticRateKey = keyof typeof RATES
export const STATIC_RATES: Record<StaticRateKey, StaticRate> = RATES
