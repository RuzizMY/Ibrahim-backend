import { setTimeout as sleep } from 'node:timers/promises'
import {
  DeregisterTargetsCommand,
  DescribeLoadBalancersCommand,
  DescribeTargetHealthCommand,
  ElasticLoadBalancingV2Client,
  ModifyRuleCommand,
  RegisterTargetsCommand,
  type TargetDescription,
} from '@aws-sdk/client-elastic-load-balancing-v2'
import { and, eq } from 'drizzle-orm'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { appEnvironments, applications } from '../../db/schema/applications.js'
import { resolveAwsCreds } from '../cloud-accounts/aws-deep.js'
import { loadAccount, loadAccountSecrets } from '../cloud-accounts/service.js'
import type { DeployContext, TrafficShift } from './drivers.js'

export type TrafficRouterType = 'none' | 'aws_alb' | 'kubernetes_ingress' | 'host_proxy'
export type RolloutStrategy = 'instant' | 'rolling' | 'gradual'
export type RolloutPreset = '5-25-50-100' | '10-50-100' | 'manual'

export interface TrafficRouterConfig {
  type: TrafficRouterType
  strategy: RolloutStrategy
  preset?: RolloutPreset
  autoRollback?: boolean
  healthCheckPath?: string
  aws?: {
    cloudAccountId?: string
    region?: string
    listenerArn?: string
    ruleArn?: string
    stableTargetGroupArn?: string
    canaryTargetGroupArn?: string
    stickinessSeconds?: number
  }
}

export async function trafficRouterFor(ctx: DeployContext): Promise<TrafficRouterConfig | null> {
  try {
    const [row] = await db
      .select({ trafficRouter: appEnvironments.trafficRouter })
      .from(applications)
      .innerJoin(appEnvironments, eq(appEnvironments.appId, applications.id))
      .where(
        and(
          eq(applications.workspaceId, ctx.deployment.workspaceId),
          eq(applications.serviceId, ctx.service.id),
          eq(appEnvironments.slot, ctx.deployment.environment),
        ),
      )
      .limit(1)
    return (row?.trafficRouter as TrafficRouterConfig | null | undefined) ?? null
  } catch (err) {
    if (String((err as Error).message ?? err).includes('app_environments.traffic_router')) return null
    throw err
  }
}

export function routerCanarySteps(router: TrafficRouterConfig): { weightPct: number; holdMinutes: number }[] {
  if (router.preset === '10-50-100') {
    return [
      { weightPct: 10, holdMinutes: 5 },
      { weightPct: 50, holdMinutes: 10 },
      { weightPct: 100, holdMinutes: 0 },
    ]
  }
  return [
    { weightPct: 5, holdMinutes: 5 },
    { weightPct: 25, holdMinutes: 10 },
    { weightPct: 50, holdMinutes: 10 },
    { weightPct: 100, holdMinutes: 0 },
  ]
}

function cfg(record: unknown): Record<string, unknown> {
  return (record as Record<string, unknown> | null) ?? {}
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function targetForAlb(ctx: DeployContext): TargetDescription {
  const deployCfg = cfg(ctx.service.deployConfig)
  const targetCfg = cfg(ctx.target.config)
  const host =
    str(deployCfg.albTargetHost) ??
    str(deployCfg.healthHost) ??
    str(targetCfg.host)
  // hostPort: an environment sharing its host with another publishes elsewhere (applications/env-workload.ts)
  const port =
    num(deployCfg.albTargetPort) ?? num(deployCfg.publishPort) ?? num(deployCfg.hostPort) ?? num(deployCfg.port)
  if (!host || !port) {
    throw new Error(
      'aws_alb router needs deployConfig.albTargetHost/albTargetPort, or a host target with deployConfig.port',
    )
  }
  return { Id: host, Port: port }
}

async function albClient(ctx: DeployContext, router: TrafficRouterConfig): Promise<ElasticLoadBalancingV2Client> {
  return albClientFor(ctx.deployment.workspaceId, router)
}

async function albClientFor(workspaceId: string, router: TrafficRouterConfig): Promise<ElasticLoadBalancingV2Client> {
  const aws = router.aws ?? {}
  if (!aws.cloudAccountId || !aws.region) throw new Error('aws_alb router requires aws.cloudAccountId and aws.region')
  const account = await loadAccount(workspaceId, aws.cloudAccountId)
  if (account.provider !== 'aws') throw new Error('aws_alb router cloudAccountId must point at an AWS account')
  const secrets = await loadAccountSecrets(account.id)
  const credentials = await resolveAwsCreds(account.config as Record<string, string>, secrets, aws.region)
  const opts: ConstructorParameters<typeof ElasticLoadBalancingV2Client>[0] = {
    region: aws.region,
    credentials,
    maxAttempts: 2,
  }
  if (config.AWS_API_BASE) opts.endpoint = config.AWS_API_BASE.replace(/\/$/, '')
  return new ElasticLoadBalancingV2Client(opts)
}

function requireAlb(router: TrafficRouterConfig): Required<NonNullable<TrafficRouterConfig['aws']>> {
  const aws = router.aws ?? {}
  if (!aws.ruleArn || !aws.stableTargetGroupArn || !aws.canaryTargetGroupArn) {
    throw new Error('aws_alb router requires ruleArn, stableTargetGroupArn and canaryTargetGroupArn')
  }
  return {
    cloudAccountId: aws.cloudAccountId ?? '',
    region: aws.region ?? '',
    listenerArn: aws.listenerArn ?? '',
    ruleArn: aws.ruleArn,
    stableTargetGroupArn: aws.stableTargetGroupArn,
    canaryTargetGroupArn: aws.canaryTargetGroupArn,
    stickinessSeconds: aws.stickinessSeconds ?? 0,
  }
}

async function setAlbWeights(
  client: ElasticLoadBalancingV2Client,
  router: TrafficRouterConfig,
  weightPct: number,
): Promise<void> {
  const aws = requireAlb(router)
  const canary = Math.max(0, Math.min(100, Math.round(weightPct)))
  const stable = 100 - canary
  await client.send(
    new ModifyRuleCommand({
      RuleArn: aws.ruleArn,
      Actions: [
        {
          Type: 'forward',
          ForwardConfig: {
            TargetGroups: [
              { TargetGroupArn: aws.stableTargetGroupArn, Weight: stable },
              { TargetGroupArn: aws.canaryTargetGroupArn, Weight: canary },
            ],
            ...(aws.stickinessSeconds > 0
              ? {
                  TargetGroupStickinessConfig: {
                    Enabled: true,
                    DurationSeconds: aws.stickinessSeconds,
                  },
                }
              : {}),
          },
        },
      ],
    }),
  )
}

async function waitHealthy(
  client: ElasticLoadBalancingV2Client,
  targetGroupArn: string,
  target: TargetDescription,
): Promise<void> {
  const deadline = Date.now() + config.DEPLOY_ROLLOUT_TIMEOUT_MS
  for (;;) {
    const res = await client.send(new DescribeTargetHealthCommand({ TargetGroupArn: targetGroupArn, Targets: [target] }))
    const state = res.TargetHealthDescriptions?.[0]?.TargetHealth?.State
    if (state === 'healthy') return
    if (state === 'unhealthy' || state === 'unused') {
      throw new Error(`aws_alb target ${target.Id}:${target.Port} is ${state}`)
    }
    if (Date.now() > deadline) {
      throw new Error(`aws_alb target ${target.Id}:${target.Port} did not become healthy within rollout timeout`)
    }
    await sleep(5000)
  }
}

export async function prepareAwsAlbCanary(ctx: DeployContext, router: TrafficRouterConfig): Promise<void> {
  const client = await albClient(ctx, router)
  const aws = requireAlb(router)
  const target = targetForAlb(ctx)
  ctx.log('system', `aws_alb: registering canary target ${target.Id}:${target.Port}`)
  await client.send(new RegisterTargetsCommand({ TargetGroupArn: aws.canaryTargetGroupArn, Targets: [target] }))
  ctx.log('system', `aws_alb: waiting for ${target.Id}:${target.Port} in canary target group`)
  await waitHealthy(client, aws.canaryTargetGroupArn, target)
}

export async function setAwsAlbTraffic(ctx: DeployContext, router: TrafficRouterConfig, weightPct: number): Promise<TrafficShift> {
  const client = await albClient(ctx, router)
  await setAlbWeights(client, router, weightPct)
  return {
    weightPct,
    routing: 'aws-alb',
    honored: true,
    detail: `AWS ALB target-group weights: ${weightPct}% canary`,
  }
}

export async function promoteAwsAlb(ctx: DeployContext, router: TrafficRouterConfig): Promise<void> {
  const client = await albClient(ctx, router)
  const aws = requireAlb(router)
  const target = targetForAlb(ctx)
  ctx.log('system', `aws_alb: promoting ${target.Id}:${target.Port} into stable target group`)
  await client.send(new RegisterTargetsCommand({ TargetGroupArn: aws.stableTargetGroupArn, Targets: [target] }))
  await waitHealthy(client, aws.stableTargetGroupArn, target)
  await setAlbWeights(client, router, 0)

  const existing = await client.send(new DescribeTargetHealthCommand({ TargetGroupArn: aws.stableTargetGroupArn }))
  const stale =
    existing.TargetHealthDescriptions?.map((d) => d.Target).filter(
      (t): t is TargetDescription => Boolean(t?.Id) && !(t!.Id === target.Id && t!.Port === target.Port),
    ) ?? []
  if (stale.length > 0) {
    ctx.log('system', `aws_alb: draining ${stale.length} old stable target(s)`)
    await client.send(new DeregisterTargetsCommand({ TargetGroupArn: aws.stableTargetGroupArn, Targets: stale }))
  }
  await client.send(new DeregisterTargetsCommand({ TargetGroupArn: aws.canaryTargetGroupArn, Targets: [target] }))
}

// ---- the ALB's public name, for DNS ---------------------------------------------------------

/**
 * A listener's and a listener rule's ARN both carry their load balancer's:
 *   …:listener/app/<name>/<lb-id>/<listener-id>
 *   …:listener-rule/app/<name>/<lb-id>/<listener-id>/<rule-id>
 *   …:loadbalancer/app/<name>/<lb-id>
 * so the load balancer is named without a DescribeListeners call.
 */
export function loadBalancerArnOf(arn: string): string | null {
  const m = /^(arn:[^:]+:elasticloadbalancing:[^:]+:\d+):listener(?:-rule)?\/(app|net)\/([^/]+)\/([^/]+)\//.exec(arn.trim())
  return m ? `${m[1]}:loadbalancer/${m[2]}/${m[3]}/${m[4]}` : null
}

export interface AlbEntryAddress {
  /** the load balancer's DNS name, lower-cased; '' when it could not be read */
  address: string
  error: string | null
}

const ALB_DNS_TTL_MS = 10 * 60_000
const ALB_DNS_FAIL_TTL_MS = 60_000
const ALB_DNS_TIMEOUT_MS = 4_000
const albDnsCache = new Map<string, { value: AlbEntryAddress; until: number }>()

/**
 * Where DNS for an environment behind an `aws_alb` router should point: the
 * ALB's own DNS name, read through the AWS account the router already names.
 * Cached per load balancer (the domain check sweep would otherwise call AWS for
 * every domain on every pass); a failure is cached briefly and returned as an
 * error, never as an empty "nothing to point at" that reads like success.
 */
export async function albEntryAddress(workspaceId: string, routerRaw: unknown): Promise<AlbEntryAddress | null> {
  const router = routerRaw as TrafficRouterConfig | null | undefined
  if (router?.type !== 'aws_alb' || !router.aws?.cloudAccountId || !router.aws.region) return null
  const lbArn = loadBalancerArnOf(router.aws.listenerArn ?? '') ?? loadBalancerArnOf(router.aws.ruleArn ?? '')
  if (!lbArn) {
    return { address: '', error: 'The aws_alb router names no listener or rule ARN to find its load balancer from' }
  }
  const key = `${workspaceId}\u0000${router.aws.cloudAccountId}\u0000${lbArn}`
  const hit = albDnsCache.get(key)
  if (hit && hit.until > Date.now()) return hit.value

  let value: AlbEntryAddress
  try {
    const client = await albClientFor(workspaceId, router)
    const res = await client.send(new DescribeLoadBalancersCommand({ LoadBalancerArns: [lbArn] }), {
      abortSignal: AbortSignal.timeout(ALB_DNS_TIMEOUT_MS),
    })
    const dns = res.LoadBalancers?.[0]?.DNSName?.trim().toLowerCase().replace(/\.$/, '') ?? ''
    value = dns
      ? { address: dns, error: null }
      : { address: '', error: `AWS returned no DNS name for ${lbArn}` }
  } catch (err) {
    value = { address: '', error: `Could not read the load balancer's DNS name: ${(err as Error).message}` }
  }
  albDnsCache.set(key, { value, until: Date.now() + (value.address ? ALB_DNS_TTL_MS : ALB_DNS_FAIL_TTL_MS) })
  return value
}

/** tests only */
export const _clearAlbDnsCache = (): void => albDnsCache.clear()
