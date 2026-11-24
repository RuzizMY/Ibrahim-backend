import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, desc, eq } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../../config.js'
import { forWorkspace, scopedDb } from '../../db/scoped.js'
import { cloudAccounts, cloudServers } from '../../db/schema/cloud-accounts.js'
import { writeAudit } from '../../lib/audit.js'
import { AppError, errors } from '../../lib/errors.js'
import { vault } from '../../lib/vault.js'
import { loadApplication, loadEnvironment } from '../applications/service.js'
import { loadAccount, type CloudAccountRow } from '../cloud-accounts/service.js'
import { EQUIVALENCE, EQUIVALENCE_VERSION, provisionableClouds } from '../capacity/equivalence.js'
import { isRoleArn, mintExternalId, provisioningPolicy, provisioningTemplate, quickCreateUrl, STACK_NAME } from './aws-grant.js'
import { DO_REGIONS, DO_TOKEN_SCOPES } from './do-grant.js'
import { driverFor } from './driver.js'
import {
  accountConfig,
  adoptOrphan,
  decide,
  findOrphans,
  loadProvisioningAccount,
  nodesFor,
  openSession,
  provisioningReady,
  refreshServers,
  requestCreate,
  requestTerminate,
  serializeServer,
  type Actor,
  type CloudServerRow,
} from './service.js'

/**
 * docs/PLAN.md §7A N2 — "Run it where we recommended": connect an AWS account with a
 * scoped role, then create the server a Capacity Report recommended in it, behind an
 * approval, and tear it down the same way.
 *
 * Lives beside `capacity` in every edition (feature `prove`), so it does NOT go through
 * the `/cloud-accounts` routes — those are Ops. It writes the same `cloud_accounts` rows
 * (provider `aws`, `roleArn` + `externalId`), so an Ops workspace sees the account there.
 *
 * N4 adds DigitalOcean beside it: a token (stored in the vault like any cloud credential)
 * plus an acknowledgement that it reaches every Droplet in the team. Preflight, requests,
 * approvals, teardown and orphans are the same routes for both — the account says which
 * cloud, and `driver.ts` does the rest.
 */

const AWS_REGIONS = [
  'us-east-1', 'us-east-2', 'us-west-1', 'us-west-2', 'ca-central-1',
  'eu-west-1', 'eu-west-2', 'eu-west-3', 'eu-central-1', 'eu-north-1',
  'ap-south-1', 'ap-southeast-1', 'ap-southeast-2', 'ap-northeast-1', 'ap-northeast-2', 'sa-east-1',
] as const

const connectSchema = z.object({
  name: z.string().min(1).max(200),
  region: z.enum(AWS_REGIONS),
})
const roleSchema = z.object({ roleArn: z.string().min(20).max(2048) })
const preflightQuery = z.object({ cloudAccountId: z.string().uuid(), instanceType: z.string().min(2).max(40) })
const createSchema = z.object({
  cloudAccountId: z.string().uuid(),
  applicationId: z.string().uuid(),
  environmentId: z.string().uuid(),
  instanceType: z.string().min(2).max(40),
  reportId: z.string().uuid().optional(),
})
const listQuery = z.object({ applicationId: z.string().uuid().optional() })
const orphanQuery = z.object({ cloudAccountId: z.string().uuid() })
// the account's driver checks the id's shape (an EC2 instance id, a Droplet number)
const adoptSchema = z.object({ cloudAccountId: z.string().uuid(), instanceId: z.string().min(1).max(40) })
const doConnectSchema = z.object({
  name: z.string().min(1).max(200),
  region: z.enum(DO_REGIONS),
  token: z.string().min(20).max(200),
  // the token reaches every Droplet in the team; connecting is saying you know that
  acknowledgeTokenReach: z.literal(true),
})
const doTokenSchema = z.object({ token: z.string().min(20).max(200) })

export async function cloudServerRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:infra')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:infra')]
  // spending somebody's money: an admin, signed in — never an API token
  const approve: preHandlerHookHandler[] = [
    app.requireRole('admin'),
    async (req) => {
      if (req.auth?.kind !== 'session') throw errors.forbidden('Cloud changes are approved from a signed-in session')
    },
  ]
  const connect: preHandlerHookHandler[] = [app.requireRole('admin'), app.requireScope('write:infra')]

  const actorOf = (req: { workspaceId?: string | null; auth: { userId: string } | null; ip: string }): Actor => ({
    workspaceId: req.workspaceId!,
    userId: req.auth!.userId,
    ip: req.ip,
  })
  const auditAccount = (req: Parameters<typeof actorOf>[0], action: string, id: string, metadata?: Record<string, unknown>) =>
    writeAudit({ workspaceId: req.workspaceId!, actorId: req.auth?.userId ?? null, action, resourceType: 'cloud_account', resourceId: id, metadata, ip: req.ip })

  const createContext = () => ({
    installUrl: `${config.PUBLIC_URL.replace(/\/+$/, '')}/api/v1`,
    tokenTtlMinutes: config.INFRA_ONBOARDING_TOKEN_TTL_MINUTES,
  })

  const serializeAccount = (row: CloudAccountRow) => {
    const c = accountConfig(row)
    const ready = provisioningReady(row)
    return {
      id: row.id,
      provider: row.provider as 'aws' | 'digitalocean',
      name: row.name,
      region: c.region ?? (row.provider === 'aws' ? 'us-east-1' : ''),
      roleArn: c.roleArn ?? null,
      externalId: c.externalId ?? null,
      provisioningReady: ready,
      status: row.status,
      statusMessage: row.statusMessage,
      lastCheckedAt: row.lastCheckedAt,
      // the next step while there is no role yet
      connect: c.externalId && !c.roleArn ? connectInstructions(c.region ?? 'us-east-1', c.externalId) : null,
    }
  }

  const connectInstructions = (region: string, externalId: string) => ({
    stackName: STACK_NAME,
    principalArn: config.AWS_PROVISIONING_PRINCIPAL_ARN,
    externalId,
    quickCreateUrl: quickCreateUrl({
      region,
      templateUrl: config.AWS_PROVISIONING_TEMPLATE_URL,
      principalArn: config.AWS_PROVISIONING_PRINCIPAL_ARN,
      externalId,
    }),
    templatePath: '/cloud-servers/aws/template',
  })

  // ---- the grant ------------------------------------------------------------------------

  app.get('/cloud-servers/aws/template', { preHandler: read }, async (_req, reply) => {
    reply.header('content-type', 'application/json; charset=utf-8')
    reply.header('content-disposition', `attachment; filename="${STACK_NAME}.json"`)
    return reply.send(provisioningTemplate())
  })

  app.get('/cloud-servers/aws/policy', { preHandler: read }, async () => ({
    policy: provisioningPolicy(),
    configured: Boolean(config.AWS_PROVISIONING_PRINCIPAL_ARN),
  }))

  app.get('/cloud-servers/aws/accounts', { preHandler: read }, async (req) => {
    const rows = await scopedDb(req).select(cloudAccounts, eq(cloudAccounts.provider, 'aws')).orderBy(desc(cloudAccounts.createdAt))
    return { configured: Boolean(config.AWS_PROVISIONING_PRINCIPAL_ARN), items: rows.map(serializeAccount) }
  })

  app.post('/cloud-servers/aws/accounts', { preHandler: connect }, async (req, reply) => {
    const body = connectSchema.parse(req.body)
    if (!config.AWS_PROVISIONING_PRINCIPAL_ARN) {
      throw errors.conflict(
        'provisioning_not_configured',
        'Creating servers in AWS is not set up on this Ibrahim: the operator sets AWS_PROVISIONING_PRINCIPAL_ARN to the identity that assumes customer roles',
      )
    }
    const externalId = mintExternalId()
    const [row] = await scopedDb(req)
      .insert(cloudAccounts, {
        name: body.name,
        provider: 'aws',
        config: { region: body.region, externalId },
        status: 'unknown',
        statusMessage: 'Waiting for the CloudFormation stack',
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('cloud account insert failed')
    await auditAccount(req, 'cloud_account.create', row.id, { provider: 'aws', purpose: 'provisioning', region: body.region })
    return reply.status(201).send(serializeAccount(row))
  })

  const runTest = async (row: CloudAccountRow) => {
    const checks = await driverFor(row.provider).test(row)
    const missing = checks.filter((c) => !c.ok)
    const [updated] = await forWorkspace(row.workspaceId)
      .update(
        cloudAccounts,
        {
          status: missing.length === 0 ? 'connected' : 'error',
          statusMessage: missing.length === 0 ? null : `Still missing: ${missing.map((c) => c.label.toLowerCase()).join(', ')}`,
          lastCheckedAt: new Date().toISOString(),
        },
        eq(cloudAccounts.id, row.id),
      )
      .returning()
    return { account: serializeAccount(updated ?? row), checks, ok: missing.length === 0 }
  }

  app.put('/cloud-servers/aws/accounts/:id/role', { preHandler: connect }, async (req) => {
    const { id } = req.params as { id: string }
    const { roleArn } = roleSchema.parse(req.body)
    const row = await loadAccount(req.workspaceId!, id)
    const c = accountConfig(row)
    if (row.provider !== 'aws' || !c.externalId) {
      throw errors.conflict('not_a_provisioning_account', 'Only an account started from Connect AWS takes a provisioning role')
    }
    if (!isRoleArn(roleArn.trim())) throw errors.badRequest('invalid_role_arn', 'That is not an IAM role ARN (arn:aws:iam::<account>:role/<name>)')
    const [updated] = await scopedDb(req)
      .update(cloudAccounts, { config: { ...c, roleArn: roleArn.trim() } }, eq(cloudAccounts.id, id))
      .returning()
    await auditAccount(req, 'cloud_account.update', id, { fields: ['roleArn'] })
    return runTest(updated ?? row)
  })

  app.post('/cloud-servers/aws/accounts/:id/test', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadAccount(req.workspaceId!, id)
    if (row.provider !== 'aws') throw errors.badRequest('provider_unsupported', 'Only AWS accounts are tested here')
    return runTest(row)
  })

  // ---- every cloud (N4) -----------------------------------------------------------------

  /** Accounts on every cloud Ibrahim can create in — connected for it or not yet finished. */
  app.get('/cloud-servers/accounts', { preHandler: read }, async (req) => {
    const clouds = provisionableClouds()
    const rows = (await scopedDb(req).select(cloudAccounts).orderBy(desc(cloudAccounts.createdAt))).filter((r) => {
      if (!(clouds as string[]).includes(r.provider)) return false
      const c = accountConfig(r)
      // an AWS row is ours once it has an external id; a DO row once it was connected here
      return r.provider === 'aws' ? Boolean(c.externalId) : c.provisioning === 'true'
    })
    return {
      clouds: clouds.map((cloud) => ({
        cloud,
        configured: cloud === 'aws' ? Boolean(config.AWS_PROVISIONING_PRINCIPAL_ARN) : true,
      })),
      items: rows.map(serializeAccount),
    }
  })

  app.post('/cloud-servers/accounts/:id/test', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    return runTest(await loadAccount(req.workspaceId!, id))
  })

  /** The equivalence table (docs/PLAN.md §7A N4) — what each cloud calls each runtime, and what Ibrahim does there. */
  app.get('/cloud-servers/equivalence', { preHandler: read }, async () => ({
    version: EQUIVALENCE_VERSION,
    clouds: EQUIVALENCE,
    provisionable: provisionableClouds(),
  }))

  // ---- DigitalOcean (N4) ----------------------------------------------------------------

  app.get('/cloud-servers/digitalocean/scopes', { preHandler: read }, async () => ({ scopes: DO_TOKEN_SCOPES, regions: DO_REGIONS }))

  app.post('/cloud-servers/digitalocean/accounts', { preHandler: connect }, async (req, reply) => {
    const body = doConnectSchema.parse(req.body)
    const [row] = await scopedDb(req)
      .insert(cloudAccounts, {
        name: body.name,
        provider: 'digitalocean',
        config: { region: body.region, provisioning: 'true' },
        status: 'unknown',
        statusMessage: 'Not tested yet',
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('cloud account insert failed')
    await vault.put(req.workspaceId!, 'cloud', row.id, 'token', body.token.trim())
    await auditAccount(req, 'cloud_account.create', row.id, { provider: 'digitalocean', purpose: 'provisioning', region: body.region, acknowledgedTokenReach: true })
    return reply.status(201).send(await runTest(row))
  })

  app.put('/cloud-servers/digitalocean/accounts/:id/token', { preHandler: connect }, async (req) => {
    const { id } = req.params as { id: string }
    const { token } = doTokenSchema.parse(req.body)
    const row = await loadAccount(req.workspaceId!, id)
    if (row.provider !== 'digitalocean' || accountConfig(row).provisioning !== 'true') {
      throw errors.conflict('not_a_provisioning_account', 'Only an account connected from "Create in my DigitalOcean" takes a token here')
    }
    await vault.put(req.workspaceId!, 'cloud', id, 'token', token.trim())
    await auditAccount(req, 'cloud_account.update', id, { fields: ['token'] })
    return runTest(row)
  })

  // ---- preflight + requests -------------------------------------------------------------

  app.get('/cloud-servers/preflight', { preHandler: write }, async (req) => {
    const q = preflightQuery.parse(req.query)
    const account = await loadProvisioningAccount(req.workspaceId!, q.cloudAccountId)
    const driver = driverFor(account.provider)
    if (!driver.sizeAllowed(q.instanceType)) {
      throw errors.badRequest('instance_type_not_allowed', `${q.instanceType} is not a size Ibrahim creates in ${driver.label} (${driver.sizeRule})`)
    }
    try {
      const { session } = await openSession(account)
      return { preflight: await session.preflight(q.instanceType), price: driver.price(q.instanceType, session.region) }
    } catch (err) {
      if (err instanceof AppError) throw err
      throw errors.conflict('account_unreachable', `Could not sign in to the ${driver.label} account: ${driver.message(err)}`)
    }
  })

  const withNodes = async (workspaceId: string, rows: CloudServerRow[]) => {
    const nodes = await nodesFor(workspaceId, rows)
    return rows.map((r) => serializeServer(r, { node: r.nodeId ? (nodes.get(r.nodeId) ?? null) : null }))
  }

  app.get('/cloud-servers', { preHandler: read }, async (req) => {
    const q = listQuery.parse(req.query)
    const rows = await scopedDb(req)
      .select(cloudServers, q.applicationId ? eq(cloudServers.applicationId, q.applicationId) : undefined)
      .orderBy(desc(cloudServers.createdAt))
      .limit(100)
    const fresh = await refreshServers(req.workspaceId!, rows)
    return { items: await withNodes(req.workspaceId!, fresh) }
  })

  app.post('/cloud-servers', { preHandler: write }, async (req, reply) => {
    const body = createSchema.parse(req.body)
    const app_ = await loadApplication(req.workspaceId!, body.applicationId)
    const env = await loadEnvironment(req.workspaceId!, app_.id, body.environmentId)
    // docs/BARE_HOST.md B0: the private edition has no Capacity Reports, so a `reportId`
    // is refused rather than stored unchecked (the column stays, always null here).
    if (body.reportId) throw errors.badRequest('report_unsupported', 'Capacity reports are not available in this edition')
    const row = await requestCreate(actorOf(req), {
      ...body,
      appSlug: app_.slug,
      envName: env.name,
    })
    const [out] = await withNodes(req.workspaceId!, [row])
    return reply.status(201).send(out)
  })

  app.post('/cloud-servers/:id/approve', { preHandler: approve }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await decide(actorOf(req), id, 'approved', createContext())
    const [out] = await withNodes(req.workspaceId!, [row])
    return out
  })

  app.post('/cloud-servers/:id/reject', { preHandler: approve }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await decide(actorOf(req), id, 'rejected', createContext())
    const [out] = await withNodes(req.workspaceId!, [row])
    return out
  })

  app.post('/cloud-servers/:id/terminate', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await requestTerminate(actorOf(req), id)
    const [out] = await withNodes(req.workspaceId!, [row])
    return out
  })

  // ---- orphans ----------------------------------------------------------------------------

  app.get('/cloud-servers/orphans', { preHandler: read }, async (req) => {
    const q = orphanQuery.parse(req.query)
    try {
      return { items: await findOrphans(req.workspaceId!, q.cloudAccountId) }
    } catch (err) {
      if (err instanceof AppError) throw err
      const account = await loadAccount(req.workspaceId!, q.cloudAccountId)
      const driver = driverFor(account.provider)
      throw errors.conflict('account_unreachable', `Could not list servers in the ${driver.label} account: ${driver.message(err)}`)
    }
  })

  app.post('/cloud-servers/orphans/adopt', { preHandler: write }, async (req, reply) => {
    const body = adoptSchema.parse(req.body)
    const row = await adoptOrphan(actorOf(req), body.cloudAccountId, body.instanceId)
    const [out] = await withNodes(req.workspaceId!, [row])
    return reply.status(201).send(out)
  })
}
