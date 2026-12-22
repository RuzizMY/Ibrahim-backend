import { createHash, randomBytes } from 'node:crypto'
import type { Redis } from 'ioredis'
import { and, eq, sql } from 'drizzle-orm'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { cloudAccounts } from '../../db/schema/cloud-accounts.js'
import { writeAudit } from '../../lib/audit.js'
import { AppError } from '../../lib/errors.js'
import { resolveAwsCreds } from '../cloud-accounts/aws-deep.js'
import { isRoleArn, mintExternalId } from '../cloud-servers/aws-grant.js'
import { requireCloudModule } from './cloud-account-target.js'

/**
 * docs/CONNECT_APPS.md §4.7 — "Connect AWS". AWS has no OAuth for this, so the
 * standard is a CloudFormation stack in the customer's account that makes ONE
 * read-only IAM role trusting our principal with an external id minted here. The
 * account row is then the ordinary `cloud_accounts` AWS row in role mode
 * (`roleArn` + `externalId`, no keys), so inventory, cost and metrics read it through
 * the shipped `resolveAwsCreds` unchanged.
 *
 * The role ARN comes back one of two ways:
 *   - the stack's custom resource POSTs it to `/connect/aws/callback` with a one-time
 *     token (only when PUBLIC_URL is a public address AWS can reach), or
 *   - the person pastes the stack's `RoleArn` output.
 * Either way nothing is stored until we have assumed the role ourselves, so a pasted
 * ARN of a role that does not trust us with THIS external id is refused.
 *
 * This role is NOT the provisioning role (cloud-servers/aws-grant.ts): it can create
 * nothing, and an account connected here is never offered for creating servers.
 */

export const CONNECTED_VIA = 'cloudformation'
const PENDING_TTL = 24 * 3600
const pendingKey = (id: string) => `connect:aws:pending:${id}`
const tokenKey = (hash: string) => `connect:aws:token:${hash}`
const sha = (v: string) => createHash('sha256').update(v).digest('hex')

export interface AwsPending {
  id: string
  workspaceId: string
  userId: string
  name: string
  region: string
  externalId: string
  stackName: string
  state: 'waiting' | 'connected' | 'failed'
  accountId: string | null
  awsAccountId: string | null
  error: string | null
  createdAt: string
}

export const awsPrincipalArn = (): string => config.AWS_CONNECT_PRINCIPAL_ARN || config.AWS_PROVISIONING_PRINCIPAL_ARN

/**
 * Where the stack's custom resource reports back — only when AWS could reach it. A
 * localhost or private PUBLIC_URL gets no callback: the Lambda would only time out.
 */
export function awsCallbackUrl(): string | null {
  let url: URL
  try {
    url = new URL(config.PUBLIC_URL)
  } catch {
    return null
  }
  if (url.protocol !== 'https:') return null
  const h = url.hostname.toLowerCase()
  const isPrivate =
    h === 'localhost' ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    /^127\./.test(h) ||
    /^10\./.test(h) ||
    /^192\.168\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
    !h.includes('.')
  if (isPrivate) return null
  return `${config.PUBLIC_URL.replace(/\/+$/, '')}/api/v1/connect/aws/callback`
}

/** What the role may do: read what the cloud pages, cost and metrics read, and nothing else. */
export function readPolicy(): Record<string, unknown> {
  return {
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'Inventory',
        Effect: 'Allow',
        Action: [
          'ec2:Describe*',
          'elasticloadbalancing:Describe*',
          'autoscaling:Describe*',
          'rds:Describe*',
          'elasticache:Describe*',
          's3:ListAllMyBuckets',
          's3:GetBucketLocation',
          's3:GetBucketVersioning',
          's3:GetEncryptionConfiguration',
          'lambda:ListFunctions',
          'ecs:List*',
          'ecs:Describe*',
          'eks:ListClusters',
          'eks:DescribeCluster',
          'dynamodb:ListTables',
          'dynamodb:DescribeTable',
          'cloudfront:ListDistributions',
        ],
        Resource: '*',
      },
      {
        Sid: 'Metrics',
        Effect: 'Allow',
        Action: ['cloudwatch:GetMetricStatistics', 'cloudwatch:GetMetricData', 'cloudwatch:ListMetrics'],
        Resource: '*',
      },
      {
        Sid: 'Cost',
        Effect: 'Allow',
        Action: ['ce:Get*', 'budgets:ViewBudget'],
        Resource: '*',
      },
    ],
  }
}

/**
 * Inline so no bucket of ours is involved. Always answers SUCCESS to CloudFormation:
 * if our callback is down the stack still finishes and the person pastes the ARN,
 * instead of a rollback that deletes the role they just made.
 */
const CALLBACK_LAMBDA = `import json, urllib.request

def respond(event, context):
    body = json.dumps({
        'Status': 'SUCCESS',
        'Reason': 'See CloudWatch log stream ' + context.log_stream_name,
        'PhysicalResourceId': event.get('PhysicalResourceId') or 'ibrahim-connect',
        'StackId': event['StackId'],
        'RequestId': event['RequestId'],
        'LogicalResourceId': event['LogicalResourceId'],
        'Data': {},
    }).encode()
    req = urllib.request.Request(event['ResponseURL'], data=body, method='PUT',
                                 headers={'content-type': '', 'content-length': str(len(body))})
    urllib.request.urlopen(req, timeout=10)

def handler(event, context):
    try:
        if event['RequestType'] in ('Create', 'Update'):
            p = event['ResourceProperties']
            data = json.dumps({'token': p['ConnectToken'], 'roleArn': p['RoleArn']}).encode()
            req = urllib.request.Request(p['CallbackUrl'], data=data, method='POST',
                                         headers={'content-type': 'application/json'})
            urllib.request.urlopen(req, timeout=45)
    except Exception as e:
        print('Ibrahim callback failed: %s' % e)
    respond(event, context)
`

/** The CloudFormation template (JSON is valid YAML, and needs no serializer). Holds no secret. */
export function readTemplate(): string {
  const template = {
    AWSTemplateFormatVersion: '2010-09-09',
    Description: 'Ibrahim: a read-only role for one Ibrahim workspace (inventory, cost, metrics). Delete this stack to revoke.',
    Parameters: {
      PlatformPrincipalArn: { Type: 'String', Description: 'The Ibrahim identity allowed to assume this role' },
      ExternalId: { Type: 'String', NoEcho: true, Description: 'Unique to your Ibrahim connection' },
      CallbackUrl: { Type: 'String', Default: '', Description: 'Where the stack reports the role to Ibrahim (blank = paste it)' },
      ConnectToken: { Type: 'String', Default: '', NoEcho: true, Description: 'One-time token for that report' },
    },
    Conditions: {
      HasCallback: { 'Fn::Not': [{ 'Fn::Equals': [{ Ref: 'CallbackUrl' }, ''] }] },
    },
    Resources: {
      ReadRole: {
        Type: 'AWS::IAM::Role',
        Properties: {
          Description: 'Ibrahim read-only access',
          MaxSessionDuration: 3600,
          AssumeRolePolicyDocument: {
            Version: '2012-10-17',
            Statement: [
              {
                Effect: 'Allow',
                Principal: { AWS: { Ref: 'PlatformPrincipalArn' } },
                Action: 'sts:AssumeRole',
                Condition: { StringEquals: { 'sts:ExternalId': { Ref: 'ExternalId' } } },
              },
            ],
          },
          Policies: [{ PolicyName: 'ibrahim-read', PolicyDocument: readPolicy() }],
          Tags: [{ Key: 'ibrahim:purpose', Value: 'read' }],
        },
      },
      CallbackFunctionRole: {
        Type: 'AWS::IAM::Role',
        Condition: 'HasCallback',
        Properties: {
          AssumeRolePolicyDocument: {
            Version: '2012-10-17',
            Statement: [{ Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' }],
          },
          ManagedPolicyArns: [{ 'Fn::Sub': 'arn:${AWS::Partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole' }],
        },
      },
      CallbackFunction: {
        Type: 'AWS::Lambda::Function',
        Condition: 'HasCallback',
        Properties: {
          Runtime: 'python3.12',
          Handler: 'index.handler',
          Timeout: 60,
          Role: { 'Fn::GetAtt': ['CallbackFunctionRole', 'Arn'] },
          Code: { ZipFile: CALLBACK_LAMBDA },
        },
      },
      ReportRole: {
        Type: 'Custom::IbrahimConnect',
        Condition: 'HasCallback',
        Properties: {
          ServiceToken: { 'Fn::GetAtt': ['CallbackFunction', 'Arn'] },
          CallbackUrl: { Ref: 'CallbackUrl' },
          ConnectToken: { Ref: 'ConnectToken' },
          RoleArn: { 'Fn::GetAtt': ['ReadRole', 'Arn'] },
        },
      },
    },
    Outputs: {
      RoleArn: { Description: 'Paste this into Ibrahim if it did not connect on its own', Value: { 'Fn::GetAtt': ['ReadRole', 'Arn'] } },
    },
  }
  return `${JSON.stringify(template, null, 2)}\n`
}

export function quickCreateLink(args: { region: string; stackName: string; parameters: Record<string, string> }): string | null {
  if (!config.AWS_CONNECT_TEMPLATE_URL) return null
  const q = new URLSearchParams({ templateURL: config.AWS_CONNECT_TEMPLATE_URL, stackName: args.stackName })
  for (const [k, v] of Object.entries(args.parameters)) if (v) q.set(`param_${k}`, v)
  const r = encodeURIComponent(args.region)
  return `https://${r}.console.aws.amazon.com/cloudformation/home?region=${r}#/stacks/quickcreate?${q.toString()}`
}

export async function startAwsConnect(
  redis: Redis,
  input: { workspaceId: string; userId: string; name: string; region: string },
): Promise<{ pending: AwsPending; parameters: Record<string, string>; quickCreateUrl: string | null }> {
  const principal = awsPrincipalArn()
  if (!principal) throw new AppError('connect_not_configured', 'Connect AWS is not set up on this deployment (AWS_CONNECT_PRINCIPAL_ARN)', 409)
  await requireCloudModule(input.workspaceId, input.userId)

  const id = randomBytes(12).toString('hex')
  const token = randomBytes(24).toString('base64url')
  const pending: AwsPending = {
    id,
    workspaceId: input.workspaceId,
    userId: input.userId,
    name: input.name,
    region: input.region,
    externalId: mintExternalId(),
    // stack names are unique per account + region; two workspaces may connect one account
    stackName: `ibrahim-read-${id.slice(0, 8)}`,
    state: 'waiting',
    accountId: null,
    awsAccountId: null,
    error: null,
    createdAt: new Date().toISOString(),
  }
  const callback = awsCallbackUrl()
  await redis.set(pendingKey(id), JSON.stringify(pending), 'EX', PENDING_TTL)
  if (callback) await redis.set(tokenKey(sha(token)), id, 'EX', PENDING_TTL)

  const parameters: Record<string, string> = {
    PlatformPrincipalArn: principal,
    ExternalId: pending.externalId,
    CallbackUrl: callback ?? '',
    ConnectToken: callback ? token : '',
  }
  return { pending, parameters, quickCreateUrl: quickCreateLink({ region: input.region, stackName: pending.stackName, parameters }) }
}

export async function readPending(redis: Redis, id: string): Promise<AwsPending | null> {
  if (!/^[0-9a-f]{24}$/.test(id)) return null
  const raw = await redis.get(pendingKey(id))
  return raw ? (JSON.parse(raw) as AwsPending) : null
}

export async function pendingForToken(redis: Redis, token: string): Promise<AwsPending | null> {
  const id = await redis.get(tokenKey(sha(token)))
  return id ? readPending(redis, id) : null
}

async function savePending(redis: Redis, p: AwsPending): Promise<void> {
  const ttl = await redis.ttl(pendingKey(p.id))
  await redis.set(pendingKey(p.id), JSON.stringify(p), 'EX', ttl > 0 ? ttl : PENDING_TTL)
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** A new role takes a few seconds to become assumable everywhere (IAM is eventually consistent). */
export const ASSUME_ATTEMPTS = { count: 5, delayMs: 3000 }

async function proveRole(roleArn: string, externalId: string, region: string): Promise<void> {
  let last: unknown
  for (let i = 0; i < ASSUME_ATTEMPTS.count; i++) {
    try {
      await resolveAwsCreds({ region, roleArn, externalId }, {}, region)
      return
    } catch (err) {
      last = err
      if (i < ASSUME_ATTEMPTS.count - 1) await sleep(ASSUME_ATTEMPTS.delayMs)
    }
  }
  const why = last instanceof Error ? last.message : String(last)
  throw new AppError(
    'aws_role_not_assumable',
    `Ibrahim could not assume that role with this connection's external id (${why}). Use the RoleArn output of the stack made from this screen.`,
    424,
  )
}

/**
 * Assume the role, then create (or update) the account row. Same AWS account id in the
 * same workspace, connected this way = the same row, so running the stack again
 * reconnects rather than duplicating; an account added with keys is never touched.
 */
export async function finishAwsConnect(
  redis: Redis,
  pending: AwsPending,
  roleArnRaw: string,
  ip: string,
): Promise<AwsPending> {
  const roleArn = roleArnRaw.trim()
  if (!isRoleArn(roleArn)) throw new AppError('invalid_role_arn', 'That is not an IAM role ARN (arn:aws:iam::<account>:role/<name>)', 400)
  if (pending.state === 'connected') return pending

  try {
    await requireCloudModule(pending.workspaceId, pending.userId)
    await proveRole(roleArn, pending.externalId, pending.region)
  } catch (err) {
    const failed = { ...pending, state: 'failed' as const, error: err instanceof Error ? err.message : String(err) }
    await savePending(redis, failed)
    throw err
  }

  const awsAccountId = roleArn.split(':')[4]!
  const cfg = { region: pending.region, roleArn, externalId: pending.externalId, awsAccountId, connectedVia: CONNECTED_VIA }
  const health = { status: 'connected' as const, statusMessage: `AWS account ${awsAccountId}`, lastCheckedAt: new Date().toISOString() }
  const [existing] = await db
    .select({ id: cloudAccounts.id, config: cloudAccounts.config })
    .from(cloudAccounts)
    .where(
      and(
        eq(cloudAccounts.workspaceId, pending.workspaceId),
        eq(cloudAccounts.provider, 'aws'),
        sql`${cloudAccounts.config}->>'awsAccountId' = ${awsAccountId}`,
        sql`${cloudAccounts.config}->>'connectedVia' = ${CONNECTED_VIA}`,
      ),
    )
    .limit(1)

  let accountId: string
  if (existing) {
    accountId = existing.id
    // the region the person chose earlier stays theirs
    const region = String((existing.config as Record<string, unknown>).region ?? pending.region)
    await db.update(cloudAccounts).set({ config: { ...cfg, region }, ...health }).where(eq(cloudAccounts.id, accountId))
  } else {
    const [row] = await db
      .insert(cloudAccounts)
      .values({ workspaceId: pending.workspaceId, name: pending.name, provider: 'aws', config: cfg, createdBy: pending.userId, ...health })
      .returning({ id: cloudAccounts.id })
    accountId = row!.id
  }
  await writeAudit({
    workspaceId: pending.workspaceId,
    actorId: pending.userId,
    action: existing ? 'cloud_account.reconnect' : 'cloud_account.create',
    resourceType: 'cloud_account',
    resourceId: accountId,
    metadata: { provider: 'aws', via: 'cloudformation', awsAccountId, roleArn },
    ip,
  })
  const done: AwsPending = { ...pending, state: 'connected', accountId, awsAccountId, error: null }
  await savePending(redis, done)
  return done
}
