import {
  AuthorizeSecurityGroupIngressCommand,
  CreateSecurityGroupCommand,
  DeleteSecurityGroupCommand,
  DescribeInstanceTypeOfferingsCommand,
  DescribeInstanceTypesCommand,
  DescribeInstancesCommand,
  DescribeSubnetsCommand,
  DescribeVpcsCommand,
  EC2Client,
  ModifyInstanceAttributeCommand,
  RunInstancesCommand,
  StartInstancesCommand,
  StopInstancesCommand,
  TerminateInstancesCommand,
  type Instance,
  type Tag,
} from '@aws-sdk/client-ec2'
import { config as appConfig } from '../../config.js'
import { resolveAwsCreds } from '../cloud-accounts/aws-deep.js'
import type { AwsCreds } from '../cloud-accounts/aws-sigv4.js'
import { awsPost, ProviderError } from '../cloud-accounts/drivers.js'
import { MANAGED_TAG, UBUNTU_AMI_PARAMETER, WORKSPACE_TAG } from './aws-grant.js'
import { STANDARD_VCPU_QUOTA_CODE, isStandardFamily, judgePreflight, type PreflightFacts, type PreflightResult } from './preflight.js'

/**
 * docs/PLAN.md §7A N2 — the AWS calls behind "Create this server". Reads go through
 * whatever the role allows; the three writes (security group, instance, terminate) carry
 * or require the `ibrahim:managed` tag the role is scoped to, so a call this file makes
 * against something the platform did not create is refused by AWS, not just by us.
 */

export interface AwsSession {
  ec2: EC2Client
  creds: AwsCreds
  region: string
}

export async function awsSession(config: Record<string, string>, secrets: Record<string, string>): Promise<AwsSession> {
  const region = config.region || 'us-east-1'
  const creds = await resolveAwsCreds(config, secrets, region)
  const ec2 = new EC2Client({
    region,
    credentials: creds,
    maxAttempts: 2,
    ...(appConfig.AWS_API_BASE ? { endpoint: appConfig.AWS_API_BASE.replace(/\/$/, '') } : {}),
  })
  return { ec2, creds, region }
}

/** The SDK's error name + message, short: `UnauthorizedOperation: You are not authorized…`. */
export const awsMessage = (err: unknown): string => {
  const e = err as { name?: string; message?: string }
  const text = `${e?.name ?? 'Error'}: ${e?.message ?? String(err)}`
  return text.length > 400 ? `${text.slice(0, 400)}…` : text
}

const isDryRunPass = (err: unknown): boolean => (err as { name?: string })?.name === 'DryRunOperation'

async function jsonCall<T>(s: AwsSession, service: string, target: string, body: unknown): Promise<T> {
  const res = await awsPost(service, s.region, s.creds, JSON.stringify(body), {
    'content-type': 'application/x-amz-json-1.1',
    'x-amz-target': target,
  })
  const text = await res.text()
  if (!res.ok) {
    let msg = text.slice(0, 300)
    try {
      const parsed = JSON.parse(text) as { __type?: string; message?: string; Message?: string }
      msg = `${(parsed.__type ?? '').split('#').pop() || res.status}: ${parsed.message ?? parsed.Message ?? ''}`
    } catch {
      /* keep the raw text */
    }
    throw new ProviderError(res.status === 400 && /AccessDenied/i.test(text) ? 'wrong_credentials' : 'unreachable', msg)
  }
  return JSON.parse(text) as T
}

async function standardVcpuQuota(s: AwsSession): Promise<number> {
  const params = { ServiceCode: 'ec2', QuotaCode: STANDARD_VCPU_QUOTA_CODE }
  type Answer = { Quota?: { Value?: number } }
  try {
    const r = await jsonCall<Answer>(s, 'servicequotas', 'ServiceQuotasV20190624.GetServiceQuota', params)
    if (typeof r.Quota?.Value === 'number') return r.Quota.Value
  } catch (err) {
    // an account that never changed the quota has no applied value — the default is the answer
    if (!/NoSuchResource/i.test((err as Error).message)) throw err
  }
  const d = await jsonCall<Answer>(s, 'servicequotas', 'ServiceQuotasV20190624.GetAWSDefaultServiceQuota', params)
  if (typeof d.Quota?.Value !== 'number') throw new Error('the quota has no value')
  return d.Quota.Value
}

async function ubuntuImage(s: AwsSession): Promise<string> {
  const r = await jsonCall<{ Parameter?: { Value?: string } }>(s, 'ssm', 'AmazonSSM.GetParameter', { Name: UBUNTU_AMI_PARAMETER })
  const id = r.Parameter?.Value
  if (!id || !id.startsWith('ami-')) throw new Error('the parameter held no image id')
  return id
}

const vcpusOf = (i: Instance): number => (i.CpuOptions?.CoreCount ?? 0) * (i.CpuOptions?.ThreadsPerCore ?? 1)

async function usedStandardVcpu(s: AwsSession): Promise<number> {
  let total = 0
  let next: string | undefined
  do {
    const page = await s.ec2.send(
      new DescribeInstancesCommand({
        Filters: [{ Name: 'instance-state-name', Values: ['pending', 'running'] }],
        MaxResults: 1000,
        NextToken: next,
      }),
    )
    for (const r of page.Reservations ?? []) {
      for (const i of r.Instances ?? []) if (i.InstanceType && isStandardFamily(i.InstanceType)) total += vcpusOf(i)
    }
    next = page.NextToken
  } while (next)
  return total
}

/** Read every fact the create depends on; each read fails on its own, never the whole set. */
export async function readPreflightFacts(s: AwsSession, instanceType: string): Promise<PreflightFacts> {
  const settle = async <T>(p: Promise<T>): Promise<{ v: T | null; e: string | null }> =>
    p.then((v) => ({ v, e: null })).catch((err: unknown) => ({ v: null, e: awsMessage(err) }))

  const [quota, used, type, offerings, vpcs, image] = await Promise.all([
    settle(standardVcpuQuota(s)),
    settle(usedStandardVcpu(s)),
    settle(s.ec2.send(new DescribeInstanceTypesCommand({ InstanceTypes: [instanceType as never] }))),
    settle(
      s.ec2.send(
        new DescribeInstanceTypeOfferingsCommand({
          LocationType: 'availability-zone',
          Filters: [{ Name: 'instance-type', Values: [instanceType] }],
        }),
      ),
    ),
    settle(s.ec2.send(new DescribeVpcsCommand({ Filters: [{ Name: 'isDefault', Values: ['true'] }] }))),
    settle(ubuntuImage(s)),
  ])

  const offeredZones = offerings.v ? (offerings.v.InstanceTypeOfferings ?? []).map((o) => o.Location ?? '').filter(Boolean).sort() : null
  const defaultVpcId = vpcs.v ? (vpcs.v.Vpcs?.[0]?.VpcId ?? null) : undefined
  let subnetIds: string[] = []
  if (defaultVpcId && offeredZones && offeredZones.length > 0) {
    const subnets = await settle(
      s.ec2.send(
        new DescribeSubnetsCommand({
          Filters: [
            { Name: 'vpc-id', Values: [defaultVpcId] },
            { Name: 'default-for-az', Values: ['true'] },
          ],
        }),
      ),
    )
    subnetIds = (subnets.v?.Subnets ?? [])
      .filter((sn) => sn.AvailabilityZone && offeredZones.includes(sn.AvailabilityZone) && sn.SubnetId)
      .sort((a, b) => (a.AvailabilityZone ?? '').localeCompare(b.AvailabilityZone ?? ''))
      .map((sn) => sn.SubnetId!)
  }

  return {
    region: s.region,
    instanceType,
    requestedVcpu: type.v?.InstanceTypes?.[0]?.VCpuInfo?.DefaultVCpus ?? null,
    quotaVcpu: quota.v,
    quotaError: quota.e,
    usedVcpu: used.v,
    usageError: used.e ?? (type.e ? `instance type: ${type.e}` : null),
    offeredZones,
    defaultVpcId,
    subnetIds,
    imageId: image.v,
    imageError: image.e,
  }
}

export async function preflight(s: AwsSession, instanceType: string): Promise<PreflightResult> {
  return judgePreflight(await readPreflightFacts(s, instanceType))
}

// ---- the grant test -------------------------------------------------------------------

export interface GrantCheck {
  id: string
  label: string
  ok: boolean
  detail: string
}

const managedTags = (workspaceId: string): Tag[] => [
  { Key: MANAGED_TAG, Value: 'true' },
  { Key: WORKSPACE_TAG, Value: workspaceId },
]

/**
 * What the Test button answers: can we assume the role, read, and — by DryRun, which
 * AWS answers with `DryRunOperation` exactly when the call would be allowed — create a
 * tagged security group and a tagged instance. Nothing is created.
 */
export async function testGrant(
  config: Record<string, string>,
  secrets: Record<string, string>,
  workspaceId: string,
): Promise<GrantCheck[]> {
  const checks: GrantCheck[] = []
  let s: AwsSession
  try {
    s = await awsSession(config, secrets)
    checks.push({ id: 'assume', label: 'Assume the role', ok: true, detail: `Signed in to ${config.roleArn ?? 'the account'} with the external id.` })
  } catch (err) {
    checks.push({
      id: 'assume',
      label: 'Assume the role',
      ok: false,
      detail: `${(err as Error).message} — check the Role ARN is the stack's RoleArn output, and that the stack was created with this account's external id.`,
    })
    return checks
  }

  const facts = await readPreflightFacts(s, 't3.micro')
  checks.push({
    id: 'quota',
    label: 'Read the vCPU quota',
    ok: facts.quotaVcpu !== null,
    detail: facts.quotaVcpu !== null ? `${facts.quotaVcpu} vCPUs allowed in ${s.region}.` : (facts.quotaError ?? 'no answer'),
  })
  checks.push({
    id: 'describe',
    label: 'Read servers and networks',
    ok: facts.usedVcpu !== null && facts.defaultVpcId !== undefined,
    detail:
      facts.usedVcpu !== null && facts.defaultVpcId !== undefined
        ? `${facts.usedVcpu} vCPUs in use; ${facts.defaultVpcId ? `default VPC ${facts.defaultVpcId}` : 'no default VPC in this region'}.`
        : (facts.usageError ?? 'could not describe the VPCs'),
  })
  checks.push({
    id: 'image',
    label: 'Find the Ubuntu image',
    ok: facts.imageId !== null,
    detail: facts.imageId ?? facts.imageError ?? 'no answer',
  })

  if (facts.defaultVpcId) {
    try {
      await s.ec2.send(
        new CreateSecurityGroupCommand({
          DryRun: true,
          GroupName: 'ibrahim-permission-check',
          Description: 'Ibrahim permission check (dry run)',
          VpcId: facts.defaultVpcId,
          TagSpecifications: [{ ResourceType: 'security-group', Tags: managedTags(workspaceId) }],
        }),
      )
      checks.push({ id: 'sg', label: 'Create a firewall (dry run)', ok: false, detail: 'AWS did not answer the dry run as expected.' })
    } catch (err) {
      checks.push({ id: 'sg', label: 'Create a firewall (dry run)', ok: isDryRunPass(err), detail: isDryRunPass(err) ? 'Allowed.' : awsMessage(err) })
    }
  }

  if (facts.imageId && facts.subnetIds[0]) {
    try {
      await s.ec2.send(
        new RunInstancesCommand({
          DryRun: true,
          ImageId: facts.imageId,
          InstanceType: 't3.micro',
          MinCount: 1,
          MaxCount: 1,
          SubnetId: facts.subnetIds[0],
          TagSpecifications: [{ ResourceType: 'instance', Tags: managedTags(workspaceId) }],
        }),
      )
      checks.push({ id: 'run', label: 'Create a server (dry run)', ok: false, detail: 'AWS did not answer the dry run as expected.' })
    } catch (err) {
      checks.push({ id: 'run', label: 'Create a server (dry run)', ok: isDryRunPass(err), detail: isDryRunPass(err) ? 'Allowed.' : awsMessage(err) })
    }
  } else {
    checks.push({
      id: 'run',
      label: 'Create a server (dry run)',
      ok: false,
      detail: facts.defaultVpcId === null ? `No default VPC in ${s.region}: aws ec2 create-default-vpc --region ${s.region}` : 'Skipped — the image or a subnet could not be read.',
    })
  }
  return checks
}

// ---- create / terminate ---------------------------------------------------------------

export const ROOT_DISK_GB = 30

export interface CreateArgs {
  name: string
  instanceType: string
  plan: { subnetId: string; imageId: string; vpcId: string }
  tags: Record<string, string>
  userData: string
  /** docs/BARE_HOST.md C1 — SSH from this one block only; absent = no SSH at all */
  sshCidr?: string | null
}

/**
 * Security group (80 + 443 in, plus 22 from one block only when the request asked for SSH), then the instance. If the instance
 * is refused, the group made for it is deleted again, so a failed create leaves nothing.
 */
export async function createServer(s: AwsSession, args: CreateArgs): Promise<{ instanceId: string; securityGroupId: string }> {
  const tags: Tag[] = Object.entries(args.tags).map(([Key, Value]) => ({ Key, Value }))
  const sg = await s.ec2.send(
    new CreateSecurityGroupCommand({
      GroupName: `ibrahim-${args.tags['ibrahim:server'] ?? Date.now()}`,
      Description: `Ibrahim: web traffic for ${args.name}`.slice(0, 255),
      VpcId: args.plan.vpcId,
      TagSpecifications: [{ ResourceType: 'security-group', Tags: [...tags, { Key: 'Name', Value: args.name }] }],
    }),
  )
  const securityGroupId = sg.GroupId
  if (!securityGroupId) throw new Error('AWS returned no security group id')
  try {
    const web = (port: number) => ({
      IpProtocol: 'tcp',
      FromPort: port,
      ToPort: port,
      IpRanges: [{ CidrIp: '0.0.0.0/0' }],
      Ipv6Ranges: [{ CidrIpv6: '::/0' }],
    })
    const ssh = args.sshCidr
      ? [
          {
            IpProtocol: 'tcp',
            FromPort: 22,
            ToPort: 22,
            ...(args.sshCidr.includes(':') ? { Ipv6Ranges: [{ CidrIpv6: args.sshCidr }] } : { IpRanges: [{ CidrIp: args.sshCidr }] }),
          },
        ]
      : []
    await s.ec2.send(new AuthorizeSecurityGroupIngressCommand({ GroupId: securityGroupId, IpPermissions: [web(80), web(443), ...ssh] }))
    const run = await s.ec2.send(
      new RunInstancesCommand({
        ImageId: args.plan.imageId,
        InstanceType: args.instanceType as never,
        MinCount: 1,
        MaxCount: 1,
        UserData: Buffer.from(args.userData, 'utf8').toString('base64'),
        NetworkInterfaces: [{ DeviceIndex: 0, SubnetId: args.plan.subnetId, AssociatePublicIpAddress: true, Groups: [securityGroupId] }],
        BlockDeviceMappings: [
          { DeviceName: '/dev/sda1', Ebs: { VolumeSize: ROOT_DISK_GB, VolumeType: 'gp3', DeleteOnTermination: true, Encrypted: true } },
        ],
        // IMDSv2 only: a request forged through the app cannot read the instance's metadata
        MetadataOptions: { HttpTokens: 'required', HttpEndpoint: 'enabled' },
        TagSpecifications: [
          { ResourceType: 'instance', Tags: [...tags, { Key: 'Name', Value: args.name }] },
          { ResourceType: 'volume', Tags: tags },
        ],
      }),
    )
    const instanceId = run.Instances?.[0]?.InstanceId
    if (!instanceId) throw new Error('AWS returned no instance id')
    return { instanceId, securityGroupId }
  } catch (err) {
    await s.ec2.send(new DeleteSecurityGroupCommand({ GroupId: securityGroupId })).catch(() => {})
    throw err
  }
}

export async function terminateInstance(s: AwsSession, instanceId: string): Promise<void> {
  await s.ec2.send(new TerminateInstancesCommand({ InstanceIds: [instanceId] }))
}

/** A group still attached to a terminating instance refuses deletion; false = try later. */
export async function deleteSecurityGroup(s: AwsSession, groupId: string): Promise<boolean> {
  try {
    await s.ec2.send(new DeleteSecurityGroupCommand({ GroupId: groupId }))
    return true
  } catch (err) {
    const name = (err as { name?: string }).name ?? ''
    if (name === 'InvalidGroup.NotFound') return true
    return false
  }
}

export interface ManagedInstance {
  instanceId: string
  state: string
  instanceType: string
  publicIp: string | null
  launchedAt: string | null
  tags: Record<string, string>
  /** docs/BARE_HOST.md C3 — the cloud refused the create after accepting it (an Azure deployment that failed) */
  failure?: string
}

const toManaged = (i: Instance): ManagedInstance => ({
  instanceId: i.InstanceId ?? '',
  state: i.State?.Name ?? 'unknown',
  instanceType: i.InstanceType ?? '',
  publicIp: i.PublicIpAddress ?? null,
  launchedAt: i.LaunchTime ? new Date(i.LaunchTime).toISOString() : null,
  tags: Object.fromEntries((i.Tags ?? []).filter((t) => t.Key).map((t) => [t.Key!, t.Value ?? ''])),
})

/**
 * Every instance in the region tagged managed for THIS workspace. Unnamed: the live ones;
 * named: those ids in any state AWS still reports (a terminated one lingers about an hour).
 */
export async function describeManaged(s: AwsSession, workspaceId: string, instanceIds?: string[]): Promise<ManagedInstance[]> {
  const out: ManagedInstance[] = []
  let next: string | undefined
  do {
    const page = await s.ec2.send(
      new DescribeInstancesCommand({
        Filters: [
          { Name: `tag:${MANAGED_TAG}`, Values: ['true'] },
          { Name: `tag:${WORKSPACE_TAG}`, Values: [workspaceId] },
          // a filter, not InstanceIds: an id AWS no longer knows is simply absent, not an error
          instanceIds
            ? { Name: 'instance-id', Values: instanceIds }
            : { Name: 'instance-state-name', Values: ['pending', 'running', 'stopping', 'stopped', 'shutting-down'] },
        ],
        MaxResults: 1000,
        NextToken: next,
      }),
    )
    for (const r of page.Reservations ?? []) for (const i of r.Instances ?? []) if (i.InstanceId) out.push(toManaged(i))
    next = page.NextToken
  } while (next)
  return out
}

// ---- docs/PLAN.md §7A N3 — resize + schedule ---------------------------------------------

export async function stopInstance(s: AwsSession, instanceId: string): Promise<void> {
  await s.ec2.send(new StopInstancesCommand({ InstanceIds: [instanceId] }))
}

export async function startInstance(s: AwsSession, instanceId: string): Promise<void> {
  await s.ec2.send(new StartInstancesCommand({ InstanceIds: [instanceId] }))
}

/** Only on a stopped instance; the role allows it on managed instances only. */
export async function changeInstanceType(s: AwsSession, instanceId: string, instanceType: string): Promise<void> {
  await s.ec2.send(new ModifyInstanceAttributeCommand({ InstanceId: instanceId, InstanceType: { Value: instanceType } }))
}

/** `pending` · `running` · `stopping` · `stopped` · … — null when AWS no longer lists it. */
export async function instanceState(s: AwsSession, workspaceId: string, instanceId: string): Promise<{ state: string; instanceType: string } | null> {
  const [i] = await describeManaged(s, workspaceId, [instanceId])
  return i ? { state: i.state, instanceType: i.instanceType } : null
}

/** A refusal that means "the stack predates this permission". */
export const isUnauthorized = (err: unknown): boolean => /UnauthorizedOperation|AccessDenied/i.test((err as { name?: string })?.name ?? '')
