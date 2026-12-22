import {
  AutoScalingClient,
  DescribeAutoScalingGroupsCommand,
} from '@aws-sdk/client-auto-scaling'
import {
  DescribeInstancesCommand,
  DescribeNatGatewaysCommand,
  DescribeSecurityGroupsCommand,
  DescribeSubnetsCommand,
  DescribeVpcsCommand,
  DescribeVpnConnectionsCommand,
  EC2Client,
} from '@aws-sdk/client-ec2'
import {
  type Action,
  DescribeListenersCommand,
  DescribeLoadBalancersCommand,
  DescribeRulesCommand,
  DescribeTargetGroupsCommand,
  DescribeTargetHealthCommand,
  ElasticLoadBalancingV2Client,
  type Listener,
  type RuleCondition,
} from '@aws-sdk/client-elastic-load-balancing-v2'
import { CloudWatchClient, GetMetricStatisticsCommand, type Statistic } from '@aws-sdk/client-cloudwatch'
import { CloudFrontClient, ListDistributionsCommand } from '@aws-sdk/client-cloudfront'
import { DescribeTableCommand, DynamoDBClient, ListTablesCommand } from '@aws-sdk/client-dynamodb'
import { DescribeCacheClustersCommand, ElastiCacheClient } from '@aws-sdk/client-elasticache'
import { DescribeClusterCommand, EKSClient, ListClustersCommand as EksListClustersCommand } from '@aws-sdk/client-eks'
import { DescribeDBInstancesCommand, RDSClient } from '@aws-sdk/client-rds'
import {
  GetBucketEncryptionCommand,
  GetBucketLocationCommand,
  GetBucketVersioningCommand,
  ListBucketsCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import { fromNodeProviderChain, fromTemporaryCredentials } from '@aws-sdk/credential-providers'
import { Agent, fetch as undiciFetch } from 'undici'
import { config as appConfig } from '../../config.js'
import { eksK8sToken, signRequest, type AwsCreds } from './aws-sigv4.js'
import { ProviderError, type CloudResource, type Config, type ResourceType, type Secrets } from './drivers.js'

/**
 * §14.2 deep AWS enumeration. XML query APIs (EC2, RDS, ELBv2, Auto Scaling, S3)
 * go through the AWS SDK v3 per-service clients — the SDK does the signing + XML
 * parsing for us. JSON APIs (Lambda, ECS) stay on the hand-rolled SigV4 + fetch
 * path here; Cost Explorer stays in drivers.ts. Credentials (static, or STS-
 * assumed when a roleArn is configured) are resolved ONCE and shared by both
 * paths. Every call is wall-clock bounded and errors normalize to ProviderError.
 */

interface AwsClientOpts {
  region: string
  credentials: AwsCreds
  maxAttempts: number
  endpoint?: string
}

/**
 * Resolve concrete AWS creds for an account. Two modes:
 *   (A) cross-account role — `config.roleArn` set: STS-assume it (with optional
 *       `config.externalId`). Master creds = the account's own static keys if
 *       given, otherwise the platform's ambient identity (env / instance role
 *       via the default provider chain) — so a customer can grant access with a
 *       role trust + external id and never share keys.
 *   (B) static keys — no roleArn: use `accessKeyId`/`secretAccessKey` directly.
 * Shared by every AWS call (ping, resources, cost, metrics).
 */
export async function resolveAwsCreds(config: Config, secrets: Secrets, region: string): Promise<AwsCreds> {
  const hasStatic = Boolean(secrets.accessKeyId && secrets.secretAccessKey)

  if (config.roleArn) {
    const master = hasStatic
      ? { accessKeyId: secrets.accessKeyId!, secretAccessKey: secrets.secretAccessKey!, sessionToken: secrets.sessionToken }
      : fromNodeProviderChain() // platform's own identity assumes the customer role
    try {
      const provider = fromTemporaryCredentials({
        masterCredentials: master,
        params: {
          RoleArn: config.roleArn,
          RoleSessionName: 'ibrahim-cloud-accounts',
          ...(config.externalId ? { ExternalId: config.externalId } : {}),
        },
        clientConfig: { region },
      })
      const c = await provider()
      return { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey, sessionToken: c.sessionToken }
    } catch (err) {
      throw awsError(err)
    }
  }

  if (!hasStatic) {
    throw new ProviderError('wrong_credentials', 'AWS account needs either a roleArn or accessKeyId + secretAccessKey')
  }
  return { accessKeyId: secrets.accessKeyId!, secretAccessKey: secrets.secretAccessKey!, sessionToken: secrets.sessionToken }
}

/** SDK client options from already-resolved creds. */
function clientOpts(credentials: AwsCreds, region: string): AwsClientOpts {
  const opts: AwsClientOpts = { region, credentials, maxAttempts: 2 }
  // AWS_API_BASE set → redirect all AWS traffic (tests point it at a mock)
  if (appConfig.AWS_API_BASE) opts.endpoint = appConfig.AWS_API_BASE.replace(/\/$/, '')
  return opts
}

/** Endpoint for an AWS service+region, honoring the AWS_API_BASE test override. */
function awsEndpoint(service: string, region: string): string {
  if (appConfig.AWS_API_BASE) return appConfig.AWS_API_BASE.replace(/\/$/, '')
  return `https://${service}.${region}.amazonaws.com`
}

/** Signed JSON call to an AWS JSON/REST service (Lambda, ECS) via SigV4 + fetch. */
async function signedJson<T>(
  service: string,
  region: string,
  creds: AwsCreds,
  opts: { method: string; path: string; body?: string; target?: string },
): Promise<T> {
  const url = awsEndpoint(service, region) + opts.path
  const headers: Record<string, string> = {}
  if (opts.target) {
    headers['x-amz-target'] = opts.target
    headers['content-type'] = 'application/x-amz-json-1.1'
  }
  const signed = signRequest(creds, { method: opts.method, url, region, service, body: opts.body ?? '', headers })
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), appConfig.CLOUD_PROVIDER_TIMEOUT_MS)
  let res: Response
  try {
    res = await fetch(url, { method: opts.method, headers: signed, body: opts.body, signal: ctrl.signal })
  } catch (err) {
    throw new ProviderError('unreachable', err instanceof Error ? err.message : String(err))
  } finally {
    clearTimeout(timer)
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    const msg = `aws ${service} responded ${res.status}${text ? `: ${text.slice(0, 300)}` : ''}`
    if (res.status === 401 || res.status === 403) throw new ProviderError('wrong_credentials', msg)
    throw new ProviderError('unreachable', msg)
  }
  return (await res.json()) as T
}

/** AWS SDK error → ProviderError (auth failures → wrong_credentials, rest → unreachable). */
function awsError(err: unknown): ProviderError {
  const name = (err as { name?: string })?.name ?? ''
  const msg = err instanceof Error ? err.message : String(err)
  if (/AuthFailure|UnauthorizedOperation|InvalidClientTokenId|SignatureDoesNotMatch|AccessDenied|InvalidAccessKeyId|ExpiredToken/i.test(name + msg)) {
    return new ProviderError('wrong_credentials', msg)
  }
  return new ProviderError('unreachable', msg)
}

/** Bound a single SDK call by the shared cloud-provider wall clock. */
function withTimeout<T>(promise: Promise<T>): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new ProviderError('unreachable', 'AWS request timed out')), appConfig.CLOUD_PROVIDER_TIMEOUT_MS),
    ),
  ])
}

const tagName = (tags?: Array<{ Key?: string; Value?: string }>): string | undefined =>
  tags?.find((t) => t.Key === 'Name')?.Value

// --- per-service describers (each returns normalized CloudResource[]) -------

async function ec2Instances(client: EC2Client, region: string): Promise<CloudResource[]> {
  const res = await withTimeout(client.send(new DescribeInstancesCommand({ MaxResults: 1000 })))
  const out: CloudResource[] = []
  for (const r of res.Reservations ?? []) {
    for (const i of r.Instances ?? []) {
      out.push({
        id: i.InstanceId ?? '',
        type: 'compute',
        name: tagName(i.Tags) ?? i.InstanceId ?? '',
        region: i.Placement?.AvailabilityZone ?? region,
        status: i.State?.Name ?? 'unknown',
        metadata: {
          service: 'ec2',
          instanceType: i.InstanceType,
          cpuArch: i.Architecture,
          privateIp: i.PrivateIpAddress,
          publicIp: i.PublicIpAddress,
          launchTime: i.LaunchTime?.toISOString?.() ?? null,
          vpcId: i.VpcId,
          subnetId: i.SubnetId,
          securityGroups: (i.SecurityGroups ?? []).map((g) => ({ id: g.GroupId, name: g.GroupName })),
          amiId: i.ImageId,
          volumeIds: (i.BlockDeviceMappings ?? []).map((b) => b.Ebs?.VolumeId).filter(Boolean),
          availabilityZone: i.Placement?.AvailabilityZone,
          tags: Object.fromEntries((i.Tags ?? []).map((t) => [t.Key, t.Value])),
        },
      })
    }
  }
  return out
}

async function ec2Network(client: EC2Client, region: string): Promise<CloudResource[]> {
  const [vpcs, subnets, sgs, nats, vpns] = await Promise.all([
    withTimeout(client.send(new DescribeVpcsCommand({}))),
    withTimeout(client.send(new DescribeSubnetsCommand({}))),
    withTimeout(client.send(new DescribeSecurityGroupsCommand({}))),
    withTimeout(client.send(new DescribeNatGatewaysCommand({}))),
    withTimeout(client.send(new DescribeVpnConnectionsCommand({}))),
  ])
  const out: CloudResource[] = []
  const net = (id: string, name: string, status: string, metadata: Record<string, unknown>): CloudResource => ({
    id,
    type: 'network',
    name,
    region,
    status,
    metadata,
  })
  for (const v of vpcs.Vpcs ?? []) {
    out.push(net(v.VpcId ?? '', tagName(v.Tags) ?? v.VpcId ?? '', v.State ?? 'available', { service: 'vpc', cidr: v.CidrBlock, isDefault: v.IsDefault }))
  }
  for (const s of subnets.Subnets ?? []) {
    out.push(net(s.SubnetId ?? '', tagName(s.Tags) ?? s.SubnetId ?? '', s.State ?? 'available', { service: 'subnet', vpcId: s.VpcId, cidr: s.CidrBlock, az: s.AvailabilityZone }))
  }
  for (const g of sgs.SecurityGroups ?? []) {
    out.push(net(g.GroupId ?? '', g.GroupName ?? g.GroupId ?? '', 'active', { service: 'security_group', vpcId: g.VpcId, ingress: g.IpPermissions?.length ?? 0, egress: g.IpPermissionsEgress?.length ?? 0 }))
  }
  for (const n of nats.NatGateways ?? []) {
    out.push(net(n.NatGatewayId ?? '', tagName(n.Tags) ?? n.NatGatewayId ?? '', n.State ?? 'unknown', { service: 'nat_gateway', vpcId: n.VpcId, subnetId: n.SubnetId }))
  }
  // VPN — tunnel + BGP telemetry (VgwTelemetry)
  for (const c of vpns.VpnConnections ?? []) {
    out.push(
      net(c.VpnConnectionId ?? '', tagName(c.Tags) ?? c.VpnConnectionId ?? '', c.State ?? 'unknown', {
        service: 'vpn_connection',
        customerGatewayId: c.CustomerGatewayId,
        vpnGatewayId: c.VpnGatewayId,
        category: c.Category,
        tunnels: (c.VgwTelemetry ?? []).map((t) => ({
          outsideIp: t.OutsideIpAddress,
          status: t.Status, // UP | DOWN
          statusMessage: t.StatusMessage,
          acceptedRouteCount: t.AcceptedRouteCount,
          lastStatusChange: t.LastStatusChange?.toISOString?.() ?? null,
        })),
      }),
    )
  }
  return out
}

/** Normalize an ELBv2 rule/listener Action into the doc's `AlbAction` shape. */
function normalizeAlbAction(a: Action): Record<string, unknown> {
  const out: Record<string, unknown> = { type: a.Type }
  if (a.Order != null) out.order = a.Order
  if (a.TargetGroupArn) out.targetGroupArn = a.TargetGroupArn
  if (a.ForwardConfig) {
    out.forwardConfig = {
      targetGroups: (a.ForwardConfig.TargetGroups ?? []).map((t) => ({ targetGroupArn: t.TargetGroupArn, weight: t.Weight })),
    }
    // convenience mirror so the frontend can read one field regardless of single/multi forward
    out.targetGroups = (a.ForwardConfig.TargetGroups ?? []).map((t) => ({ targetGroupArn: t.TargetGroupArn, weight: t.Weight }))
  }
  if (a.RedirectConfig) {
    const r = a.RedirectConfig
    out.redirectConfig = { protocol: r.Protocol, port: r.Port, host: r.Host, path: r.Path, query: r.Query, statusCode: r.StatusCode }
  }
  if (a.FixedResponseConfig) {
    const f = a.FixedResponseConfig
    out.fixedResponseConfig = { statusCode: f.StatusCode, contentType: f.ContentType, messageBody: f.MessageBody }
  }
  return out
}

/** Flatten a rule condition's match values across `Values` and the typed configs. */
function conditionValues(c: RuleCondition): string[] {
  if (c.Values?.length) return c.Values
  return [
    ...(c.HostHeaderConfig?.Values ?? []),
    ...(c.PathPatternConfig?.Values ?? []),
    ...(c.HttpRequestMethodConfig?.Values ?? []),
    ...(c.SourceIpConfig?.Values ?? []),
    ...(c.HttpHeaderConfig?.Values ?? []),
    ...(c.QueryStringConfig?.Values ?? []).map((v) => `${v.Key ?? ''}=${v.Value ?? ''}`),
  ]
}

/**
 * Best-effort listener + rule discovery for one application LB. Returns `[]`
 * when the caller lacks `elasticloadbalancing:DescribeListeners` /
 * `DescribeRules` so the ALB is still returned without routing metadata.
 */
async function albListeners(client: ElasticLoadBalancingV2Client, lbArn: string): Promise<Record<string, unknown>[]> {
  let listeners: Listener[]
  try {
    const res = await withTimeout(client.send(new DescribeListenersCommand({ LoadBalancerArn: lbArn })))
    listeners = res.Listeners ?? []
  } catch {
    return []
  }
  return Promise.all(
    listeners.map(async (l) => {
      let rules: Record<string, unknown>[] = []
      if (l.ListenerArn) {
        try {
          const r = await withTimeout(client.send(new DescribeRulesCommand({ ListenerArn: l.ListenerArn })))
          rules = (r.Rules ?? []).map((rule) => ({
            ruleArn: rule.RuleArn,
            priority: rule.Priority,
            isDefault: rule.IsDefault ?? false,
            conditions: (rule.Conditions ?? []).map((c) => ({ field: c.Field, values: conditionValues(c) })),
            actions: (rule.Actions ?? []).map(normalizeAlbAction),
          }))
        } catch {
          /* best-effort: keep the listener, drop its rules */
        }
      }
      return {
        listenerArn: l.ListenerArn,
        protocol: l.Protocol,
        port: l.Port,
        sslPolicy: l.SslPolicy,
        certificateArns: (l.Certificates ?? []).map((c) => c.CertificateArn).filter((x): x is string => !!x),
        defaultActions: (l.DefaultActions ?? []).map(normalizeAlbAction),
        rules,
      }
    }),
  )
}

async function loadBalancers(client: ElasticLoadBalancingV2Client, region: string): Promise<CloudResource[]> {
  const lbs = await withTimeout(client.send(new DescribeLoadBalancersCommand({})))
  const tgs = await withTimeout(client.send(new DescribeTargetGroupsCommand({}))).catch(() => ({ TargetGroups: [] }))
  // fetch health per target group (bounded, concurrent)
  const healthByTg = new Map<string, unknown>()
  await Promise.all(
    (tgs.TargetGroups ?? []).map(async (tg) => {
      if (!tg.TargetGroupArn) return
      try {
        const h = await withTimeout(client.send(new DescribeTargetHealthCommand({ TargetGroupArn: tg.TargetGroupArn })))
        healthByTg.set(
          tg.TargetGroupArn,
          (h.TargetHealthDescriptions ?? []).map((d) => ({ target: d.Target?.Id, state: d.TargetHealth?.State })),
        )
      } catch {
        /* ignore per-tg health failure */
      }
    }),
  )
  return Promise.all(
    (lbs.LoadBalancers ?? []).map(async (lb) => {
      const groups = (tgs.TargetGroups ?? []).filter((tg) => (tg.LoadBalancerArns ?? []).includes(lb.LoadBalancerArn ?? '__none__'))
      // Listener/rule routing tree is only meaningful (and only fetched) for ALBs.
      const listeners =
        lb.Type === 'application' && lb.LoadBalancerArn ? await albListeners(client, lb.LoadBalancerArn) : []
      return {
        id: lb.LoadBalancerArn ?? '',
        type: 'loadbalancer' as ResourceType,
        name: lb.LoadBalancerName ?? '',
        region: lb.AvailabilityZones?.[0]?.ZoneName ? region : region,
        status: lb.State?.Code ?? 'unknown',
        metadata: {
          service: 'elbv2',
          lbType: lb.Type, // application | network | gateway
          scheme: lb.Scheme,
          dnsName: lb.DNSName,
          vpcId: lb.VpcId,
          availabilityZones: (lb.AvailabilityZones ?? []).map((z) => z.ZoneName),
          targetGroups: groups.map((tg) => ({
            targetGroupArn: tg.TargetGroupArn,
            name: tg.TargetGroupName,
            protocol: tg.Protocol,
            port: tg.Port,
            health: healthByTg.get(tg.TargetGroupArn ?? '') ?? [],
          })),
          listeners,
        },
      }
    }),
  )
}

async function rdsInstances(client: RDSClient, region: string): Promise<CloudResource[]> {
  const res = await withTimeout(client.send(new DescribeDBInstancesCommand({})))
  return (res.DBInstances ?? []).map((db) => ({
    id: db.DBInstanceIdentifier ?? '',
    type: 'database' as ResourceType,
    name: db.DBInstanceIdentifier ?? '',
    region: db.AvailabilityZone ?? region,
    status: db.DBInstanceStatus ?? 'unknown',
    metadata: {
      service: 'rds',
      engine: db.Engine,
      engineVersion: db.EngineVersion,
      instanceClass: db.DBInstanceClass,
      allocatedStorageGb: db.AllocatedStorage,
      multiAz: db.MultiAZ,
      readReplicaSourceId: db.ReadReplicaSourceDBInstanceIdentifier,
      readReplicas: db.ReadReplicaDBInstanceIdentifiers,
      backupRetentionDays: db.BackupRetentionPeriod,
      endpoint: db.Endpoint?.Address,
    },
  }))
}

async function autoScalingGroups(client: AutoScalingClient, region: string): Promise<CloudResource[]> {
  const res = await withTimeout(client.send(new DescribeAutoScalingGroupsCommand({})))
  return (res.AutoScalingGroups ?? []).map((g) => ({
    id: g.AutoScalingGroupARN ?? g.AutoScalingGroupName ?? '',
    type: 'compute' as ResourceType,
    name: g.AutoScalingGroupName ?? '',
    region,
    status: 'active',
    metadata: {
      service: 'autoscaling',
      desiredCapacity: g.DesiredCapacity,
      minSize: g.MinSize,
      maxSize: g.MaxSize,
      currentCapacity: g.Instances?.length ?? 0,
      instanceIds: (g.Instances ?? []).map((i) => i.InstanceId),
    },
  }))
}

/** Max buckets to fetch per-bucket detail for (bounds the fan-out of extra calls). */
const S3_DETAIL_CAP = 50

/** One S3 daily-storage CloudWatch metric → latest datapoint value (null if none). */
async function s3Metric(cw: CloudWatchClient, bucket: string, metric: string, storageType: string): Promise<number | null> {
  const end = new Date()
  const start = new Date(end.getTime() - 2 * 86400 * 1000)
  try {
    const res = await withTimeout(
      cw.send(
        new GetMetricStatisticsCommand({
          Namespace: 'AWS/S3',
          MetricName: metric,
          Dimensions: [
            { Name: 'BucketName', Value: bucket },
            { Name: 'StorageType', Value: storageType },
          ],
          StartTime: start,
          EndTime: end,
          Period: 86400,
          Statistics: ['Average'],
        }),
      ),
    )
    const points = (res.Datapoints ?? []).sort((a, b) => (a.Timestamp! < b.Timestamp! ? -1 : 1))
    const last = points[points.length - 1]
    return last?.Average ?? null
  } catch {
    return null
  }
}

async function s3Buckets(client: S3Client, cw: CloudWatchClient): Promise<CloudResource[]> {
  const res = await withTimeout(client.send(new ListBucketsCommand({})))
  const buckets = res.Buckets ?? []
  return Promise.all(
    buckets.map(async (b, idx): Promise<CloudResource> => {
      const name = b.Name ?? ''
      const base: CloudResource = {
        id: name,
        type: 'storage',
        name,
        region: 'unknown',
        status: 'active',
        metadata: { service: 's3', creationDate: b.CreationDate?.toISOString?.() ?? null },
      }
      if (idx >= S3_DETAIL_CAP || !name) return base
      // per-bucket detail — each call independent + failure-tolerant
      const [loc, versioning, encryption, sizeBytes, objectCount] = await Promise.all([
        withTimeout(client.send(new GetBucketLocationCommand({ Bucket: name }))).catch(() => null),
        withTimeout(client.send(new GetBucketVersioningCommand({ Bucket: name }))).catch(() => null),
        withTimeout(client.send(new GetBucketEncryptionCommand({ Bucket: name }))).catch(() => null),
        s3Metric(cw, name, 'BucketSizeBytes', 'StandardStorage'),
        s3Metric(cw, name, 'NumberOfObjects', 'AllStorageTypes'),
      ])
      const region = loc?.LocationConstraint || 'us-east-1'
      const sse = encryption?.ServerSideEncryptionConfiguration?.Rules?.[0]?.ApplyServerSideEncryptionByDefault?.SSEAlgorithm
      return {
        ...base,
        region,
        metadata: {
          ...base.metadata,
          region,
          versioning: versioning?.Status ?? 'Disabled', // Enabled | Suspended | Disabled
          encryption: sse ?? 'none', // AES256 | aws:kms | none
          sizeBytes,
          objectCount,
        },
      }
    }),
  )
}

/** Lambda — JSON REST API, SigV4 + fetch (no XML). */
async function lambdaFunctions(creds: AwsCreds, region: string): Promise<CloudResource[]> {
  const body = await signedJson<{
    Functions?: Array<{ FunctionName?: string; FunctionArn?: string; Runtime?: string; MemorySize?: number; Timeout?: number; LastModified?: string; Handler?: string }>
  }>('lambda', region, creds, { method: 'GET', path: '/2015-03-31/functions/' })
  return (body.Functions ?? []).map((f) => ({
    id: f.FunctionArn ?? f.FunctionName ?? '',
    type: 'serverless' as ResourceType,
    name: f.FunctionName ?? '',
    region,
    status: 'active',
    metadata: { service: 'lambda', runtime: f.Runtime, memoryMb: f.MemorySize, timeoutSec: f.Timeout, handler: f.Handler, lastModified: f.LastModified },
  }))
}

/** ECS — JSON (x-amz-json-1.1), SigV4 + fetch. Lists clusters then describes them. */
async function ecsClusters(creds: AwsCreds, region: string): Promise<CloudResource[]> {
  const list = await signedJson<{ clusterArns?: string[] }>('ecs', region, creds, {
    method: 'POST',
    path: '/',
    body: JSON.stringify({}),
    target: 'AmazonEC2ContainerServiceV20141113.ListClusters',
  })
  const arns = list.clusterArns ?? []
  if (arns.length === 0) return []
  const desc = await signedJson<{
    clusters?: Array<{ clusterArn?: string; clusterName?: string; status?: string; registeredContainerInstancesCount?: number; runningTasksCount?: number; activeServicesCount?: number }>
  }>('ecs', region, creds, {
    method: 'POST',
    path: '/',
    body: JSON.stringify({ clusters: arns }),
    target: 'AmazonEC2ContainerServiceV20141113.DescribeClusters',
  })
  return (desc.clusters ?? []).map((c) => ({
    id: c.clusterArn ?? c.clusterName ?? '',
    type: 'compute' as ResourceType,
    name: c.clusterName ?? '',
    region,
    status: c.status ?? 'unknown',
    metadata: {
      service: 'ecs',
      containerInstances: c.registeredContainerInstancesCount,
      runningTasks: c.runningTasksCount,
      activeServices: c.activeServicesCount,
    },
  }))
}

/** Count items from a k8s list endpoint over the cluster's private CA (best-effort). */
async function k8sCount(endpoint: string, ca: string, token: string, path: string): Promise<number | null> {
  const agent = new Agent({ connect: { ca }, headersTimeout: appConfig.CLOUD_PROVIDER_TIMEOUT_MS, bodyTimeout: appConfig.CLOUD_PROVIDER_TIMEOUT_MS })
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), appConfig.CLOUD_PROVIDER_TIMEOUT_MS)
  try {
    const res = await undiciFetch(`${endpoint}${path}`, { headers: { authorization: `Bearer ${token}` }, dispatcher: agent, signal: ctrl.signal })
    if (!res.ok) return null
    const body = (await res.json()) as { items?: unknown[] }
    return (body.items ?? []).length
  } catch {
    return null
  } finally {
    clearTimeout(timer)
    await agent.close().catch(() => {})
  }
}

async function eksClusters(client: EKSClient, creds: AwsCreds, region: string): Promise<CloudResource[]> {
  const list = await withTimeout(client.send(new EksListClustersCommand({})))
  const names = list.clusters ?? []
  return Promise.all(
    names.map(async (name): Promise<CloudResource> => {
      const d = await withTimeout(client.send(new DescribeClusterCommand({ name })))
      const c = d.cluster
      const metadata: Record<string, unknown> = {
        service: 'eks',
        version: c?.version,
        platformVersion: c?.platformVersion,
        endpoint: c?.endpoint,
        arn: c?.arn,
      }
      // best-effort k8s node/pod counts via an IAM-signed bearer token
      const endpoint = c?.endpoint
      const caData = c?.certificateAuthority?.data
      if (endpoint && caData) {
        try {
          const ca = Buffer.from(caData, 'base64').toString('utf8')
          const token = eksK8sToken(creds, region, name)
          const [nodes, pods] = await Promise.all([
            k8sCount(endpoint, ca, token, '/api/v1/nodes'),
            k8sCount(endpoint, ca, token, '/api/v1/pods'),
          ])
          metadata.nodeCount = nodes
          metadata.podCount = pods
        } catch {
          /* k8s enrichment is optional — leave counts absent */
        }
      }
      return {
        id: c?.arn ?? name,
        type: 'compute',
        name,
        region,
        status: c?.status ?? 'unknown',
        metadata,
      }
    }),
  )
}

async function cloudfrontDistributions(client: CloudFrontClient): Promise<CloudResource[]> {
  const res = await withTimeout(client.send(new ListDistributionsCommand({})))
  return (res.DistributionList?.Items ?? []).map((d) => ({
    id: d.Id ?? '',
    type: 'cdn' as ResourceType,
    name: d.DomainName ?? d.Id ?? '',
    region: 'global',
    status: d.Status ?? 'unknown',
    metadata: {
      service: 'cloudfront',
      domainName: d.DomainName,
      enabled: d.Enabled,
      aliases: d.Aliases?.Items ?? [],
      origins: (d.Origins?.Items ?? []).map((o) => o.DomainName),
      priceClass: d.PriceClass,
    },
  }))
}

async function elastiCacheClusters(client: ElastiCacheClient, region: string): Promise<CloudResource[]> {
  const res = await withTimeout(client.send(new DescribeCacheClustersCommand({})))
  return (res.CacheClusters ?? []).map((c) => ({
    id: c.CacheClusterId ?? '',
    type: 'database' as ResourceType,
    name: c.CacheClusterId ?? '',
    region: c.PreferredAvailabilityZone ?? region,
    status: c.CacheClusterStatus ?? 'unknown',
    metadata: {
      service: 'elasticache',
      engine: c.Engine,
      engineVersion: c.EngineVersion,
      nodeType: c.CacheNodeType,
      numNodes: c.NumCacheNodes,
    },
  }))
}

/** Max DynamoDB tables to describe (bounds per-table DescribeTable fan-out). */
const DDB_DETAIL_CAP = 50

async function dynamoTables(client: DynamoDBClient, region: string): Promise<CloudResource[]> {
  const list = await withTimeout(client.send(new ListTablesCommand({})))
  const names = (list.TableNames ?? []).slice(0, DDB_DETAIL_CAP)
  return Promise.all(
    names.map(async (name): Promise<CloudResource> => {
      const d = await withTimeout(client.send(new DescribeTableCommand({ TableName: name }))).catch(() => null)
      const t = d?.Table
      return {
        id: t?.TableArn ?? name,
        type: 'database',
        name,
        region,
        status: t?.TableStatus ?? 'unknown',
        metadata: {
          service: 'dynamodb',
          itemCount: t?.ItemCount,
          sizeBytes: t?.TableSizeBytes,
          billingMode: t?.BillingModeSummary?.BillingMode,
          globalSecondaryIndexes: (t?.GlobalSecondaryIndexes ?? []).length,
        },
      }
    }),
  )
}

/**
 * Deep AWS resource enumeration. Resolves creds once (assuming a role if
 * configured), then runs all per-service describers concurrently — SDK clients
 * for the XML/JSON APIs (EC2/VPC/VPN, ELBv2, RDS, Auto Scaling, S3, EKS,
 * CloudFront, ElastiCache, DynamoDB) and SigV4+fetch for Lambda/ECS. EKS is
 * additionally enriched with node/pod counts from the cluster's k8s API via an
 * IAM-signed token. A service failing on a non-credential error is skipped
 * (partial results); a credential failure propagates.
 */
export async function listAwsResourcesDeep(config: Config, secrets: Secrets, region: string): Promise<CloudResource[]> {
  const creds = await resolveAwsCreds(config, secrets, region)
  const opts = clientOpts(creds, region)
  const ec2 = new EC2Client(opts)
  const elb = new ElasticLoadBalancingV2Client(opts)
  const rds = new RDSClient(opts)
  const asg = new AutoScalingClient(opts)
  const s3 = new S3Client(opts)
  const cw = new CloudWatchClient(opts)
  const eks = new EKSClient(opts)
  const cf = new CloudFrontClient({ ...opts, region: 'us-east-1' }) // CloudFront is global
  const cache = new ElastiCacheClient(opts)
  const ddb = new DynamoDBClient(opts)

  const tasks: Array<Promise<CloudResource[]>> = [
    ec2Instances(ec2, region),
    ec2Network(ec2, region),
    loadBalancers(elb, region),
    rdsInstances(rds, region),
    autoScalingGroups(asg, region),
    s3Buckets(s3, cw),
    lambdaFunctions(creds, region),
    ecsClusters(creds, region),
    eksClusters(eks, creds, region),
    cloudfrontDistributions(cf),
    elastiCacheClusters(cache, region),
    dynamoTables(ddb, region),
  ]

  const settled = await Promise.allSettled(tasks)
  const out: CloudResource[] = []
  for (const s of settled) {
    if (s.status === 'fulfilled') {
      out.push(...s.value)
    } else {
      const err = awsError(s.reason)
      // credential problems are not partial — surface them
      if (err.kind === 'wrong_credentials') throw err
    }
  }
  return out
}

// --- CloudWatch metrics ---------------------------------------------------

export interface MetricPoint {
  t: string
  value: number
}

export interface AwsMetricQuery {
  namespace: string
  metric: string
  stat: Statistic
  dimensions: Array<{ Name: string; Value: string }>
  startTime: Date
  endTime: Date
  period: number
}

/** CloudWatch `GetMetricStatistics` for one metric → sorted timeseries points. */
export async function getAwsMetrics(config: Config, secrets: Secrets, region: string, q: AwsMetricQuery): Promise<MetricPoint[]> {
  const creds = await resolveAwsCreds(config, secrets, region)
  const cw = new CloudWatchClient(clientOpts(creds, region))
  let res
  try {
    res = await withTimeout(
      cw.send(
        new GetMetricStatisticsCommand({
          Namespace: q.namespace,
          MetricName: q.metric,
          Dimensions: q.dimensions,
          StartTime: q.startTime,
          EndTime: q.endTime,
          Period: q.period,
          Statistics: [q.stat],
        }),
      ),
    )
  } catch (err) {
    throw awsError(err)
  }
  return (res.Datapoints ?? [])
    .map((d) => ({ t: d.Timestamp?.toISOString?.() ?? '', value: Number(d[q.stat] ?? 0) }))
    .sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0))
}
