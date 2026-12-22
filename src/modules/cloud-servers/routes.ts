import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, desc, eq, isNotNull } from 'drizzle-orm'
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
import { AWS_REGIONS, TOKEN_CLOUDS, driverFor, type Capability, type TokenCloud } from './driver.js'
import { serverSetupSchema } from './setup.js'
import { AZURE_ACTIONS, AZURE_LOCATIONS } from './azure-api.js'
import { GCP_PERMISSIONS, GCP_ZONES } from './gcp-api.js'
import {
  accountConfig,
  adoptOrphan,
  decide,
  findOrphans,
  loadProvisioningAccount,
  nodesFor,
  openSession,
  assertRegion,
  serverName,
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

const connectSchema = z.object({
  name: z.string().min(1).max(200),
  region: z.enum(AWS_REGIONS),
})
const roleSchema = z.object({ roleArn: z.string().min(20).max(2048) })
const preflightQuery = z.object({
  cloudAccountId: z.string().uuid(),
  instanceType: z.string().min(2).max(40),
  region: z.string().min(2).max(40).optional(),
})
const createSchema = z
  .object({
    cloudAccountId: z.string().uuid(),
    // docs/BARE_HOST.md C1: both or neither — a server on its own, or one for an app environment
    applicationId: z.string().uuid().optional(),
    environmentId: z.string().uuid().optional(),
    instanceType: z.string().min(2).max(40),
    reportId: z.string().uuid().optional(),
    name: z.string().trim().min(1).max(60).optional(),
    region: z.string().min(2).max(40).optional(),
    setup: serverSetupSchema.optional(),
  })
  .refine((b) => Boolean(b.applicationId) === Boolean(b.environmentId), { message: 'applicationId and environmentId go together', path: ['environmentId'] })
  .refine((b) => Boolean(b.applicationId) || Boolean(b.name), { message: 'a server on its own needs a name', path: ['name'] })
const sizesQuery = z.object({ cloudAccountId: z.string().uuid(), region: z.string().min(2).max(40).optional() })
const terminateSchema = z.object({ confirm: z.string().max(80).optional() })
const listQuery = z.object({ applicationId: z.string().uuid().optional() })
const orphanQuery = z.object({ cloudAccountId: z.string().uuid(), region: z.string().min(2).max(40).optional() })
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
// docs/BARE_HOST.md C3 — a service-account key (GCP) or a service principal (Azure)
const gcpKeySchema = z
  .string()
  .min(50)
  .max(20_000)
  .refine((v) => {
    try {
      const k = JSON.parse(v) as { client_email?: unknown; private_key?: unknown }
      return typeof k.client_email === 'string' && typeof k.private_key === 'string'
    } catch {
      return false
    }
  }, 'paste the whole JSON key file (it has client_email and private_key)')
const gcpConnectSchema = z.object({
  name: z.string().min(1).max(200),
  projectId: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/, 'a GCP project id'),
  region: z.enum(GCP_ZONES),
  serviceAccountJson: gcpKeySchema,
})
const azureCredential = {
  tenantId: z.string().uuid(),
  clientId: z.string().uuid(),
  clientSecret: z.string().min(8).max(300),
}
const azureConnectSchema = z.object({
  name: z.string().min(1).max(200),
  subscriptionId: z.string().uuid(),
  region: z.enum(AZURE_LOCATIONS),
  ...azureCredential,
})
// docs/BARE_HOST.md C2 — Linode, Hetzner, Vultr connect the same way, region checked per cloud
const tokenConnectSchema = z.object({
  name: z.string().min(1).max(200),
  region: z.string().min(2).max(40),
  token: z.string().min(20).max(300),
  acknowledgeTokenReach: z.literal(true),
})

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
      provider: row.provider as 'aws' | 'digitalocean' | TokenCloud | 'gcp' | 'azure',
      name: row.name,
      region: c.region ?? (row.provider === 'aws' ? 'us-east-1' : ''),
      // docs/BARE_HOST.md C1 — the wizard's region list
      regions: [...driverFor(row.provider).regions],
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
    // a new Test is a new answer for the wizard too
    await app.redis.del(`cloud-server-cap:${row.id}`).catch(() => 0)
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
    if (row.provider !== 'aws' || !c.externalId || c.connectedVia === 'cloudformation') {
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
      return r.provider === 'aws' ? Boolean(c.externalId) && c.connectedVia !== 'cloudformation' : c.provisioning === 'true'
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

  // ---- Linode · Hetzner · Vultr (docs/BARE_HOST.md C2) ----------------------------------

  const tokenCloudOf = (raw: string): TokenCloud => {
    if (!(TOKEN_CLOUDS as readonly string[]).includes(raw)) throw errors.notFound('token cloud', raw)
    return raw as TokenCloud
  }

  /** What each token cloud's connect form shows: regions, the token to create and its reach. */
  app.get('/cloud-servers/token-clouds', { preHandler: read }, async () => ({
    items: TOKEN_CLOUDS.filter((c) => (provisionableClouds() as string[]).includes(c)).map((cloud) => {
      const d = driverFor(cloud)
      return { cloud, label: d.label, regions: [...d.regions], ...d.tokenHelp! }
    }),
  }))

  app.post('/cloud-servers/token/:cloud/accounts', { preHandler: connect }, async (req, reply) => {
    const cloud = tokenCloudOf((req.params as { cloud: string }).cloud)
    const body = tokenConnectSchema.parse(req.body)
    const driver = driverFor(cloud)
    assertRegion(driver, body.region)
    const [row] = await scopedDb(req)
      .insert(cloudAccounts, {
        name: body.name,
        provider: cloud,
        config: { region: body.region, provisioning: 'true' },
        status: 'unknown',
        statusMessage: 'Not tested yet',
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('cloud account insert failed')
    await vault.put(req.workspaceId!, 'cloud', row.id, 'token', body.token.trim())
    await auditAccount(req, 'cloud_account.create', row.id, { provider: cloud, purpose: 'provisioning', region: body.region, acknowledgedTokenReach: true })
    return reply.status(201).send(await runTest(row))
  })

  app.put('/cloud-servers/token/:cloud/accounts/:id/token', { preHandler: connect }, async (req) => {
    const { cloud: raw, id } = req.params as { cloud: string; id: string }
    const cloud = tokenCloudOf(raw)
    const { token } = doTokenSchema.parse(req.body)
    const row = await loadAccount(req.workspaceId!, id)
    if (row.provider !== cloud || accountConfig(row).provisioning !== 'true') {
      throw errors.conflict('not_a_provisioning_account', `Only an account connected from "Create in my ${driverFor(cloud).label}" takes a token here`)
    }
    await vault.put(req.workspaceId!, 'cloud', id, 'token', token.trim())
    await auditAccount(req, 'cloud_account.update', id, { fields: ['token'] })
    return runTest(row)
  })

  // ---- Google Cloud · Azure (docs/BARE_HOST.md C3) ---------------------------------------

  /** What the two connect forms ask for: zones/locations and the permissions to grant. */
  app.get('/cloud-servers/key-clouds', { preHandler: read }, async () => ({
    gcp: { regions: [...GCP_ZONES], permissions: [...GCP_PERMISSIONS] },
    azure: { regions: [...AZURE_LOCATIONS], actions: [...AZURE_ACTIONS] },
  }))

  const insertProvisioningAccount = async (workspaceId: string, userId: string, provider: 'gcp' | 'azure', name: string, cfg: Record<string, string>) => {
    const [row] = await forWorkspace(workspaceId)
      .insert(cloudAccounts, { name, provider, config: { ...cfg, provisioning: 'true' }, status: 'unknown', statusMessage: 'Not tested yet', createdBy: userId })
      .returning()
    if (!row) throw errors.internal('cloud account insert failed')
    return row
  }
  const loadKeyAccount = async (workspaceId: string, id: string, provider: 'gcp' | 'azure') => {
    const row = await loadAccount(workspaceId, id)
    if (row.provider !== provider || accountConfig(row).provisioning !== 'true') {
      throw errors.conflict('not_a_provisioning_account', `Only an account connected from "Create in my ${driverFor(provider).label}" takes a credential here`)
    }
    return row
  }

  app.post('/cloud-servers/gcp/accounts', { preHandler: connect }, async (req, reply) => {
    const body = gcpConnectSchema.parse(req.body)
    const row = await insertProvisioningAccount(req.workspaceId!, req.auth!.userId, 'gcp', body.name, { projectId: body.projectId, region: body.region })
    await vault.put(req.workspaceId!, 'cloud', row.id, 'serviceAccountJson', body.serviceAccountJson.trim())
    await auditAccount(req, 'cloud_account.create', row.id, { provider: 'gcp', purpose: 'provisioning', projectId: body.projectId, region: body.region })
    return reply.status(201).send(await runTest(row))
  })

  app.put('/cloud-servers/gcp/accounts/:id/key', { preHandler: connect }, async (req) => {
    const { id } = req.params as { id: string }
    const { serviceAccountJson } = z.object({ serviceAccountJson: gcpKeySchema }).parse(req.body)
    const row = await loadKeyAccount(req.workspaceId!, id, 'gcp')
    await vault.put(req.workspaceId!, 'cloud', id, 'serviceAccountJson', serviceAccountJson.trim())
    await auditAccount(req, 'cloud_account.update', id, { fields: ['serviceAccountJson'] })
    return runTest(row)
  })

  app.post('/cloud-servers/azure/accounts', { preHandler: connect }, async (req, reply) => {
    const body = azureConnectSchema.parse(req.body)
    const row = await insertProvisioningAccount(req.workspaceId!, req.auth!.userId, 'azure', body.name, { subscriptionId: body.subscriptionId, region: body.region })
    for (const k of ['tenantId', 'clientId', 'clientSecret'] as const) await vault.put(req.workspaceId!, 'cloud', row.id, k, body[k].trim())
    await auditAccount(req, 'cloud_account.create', row.id, { provider: 'azure', purpose: 'provisioning', subscriptionId: body.subscriptionId, region: body.region })
    return reply.status(201).send(await runTest(row))
  })

  app.put('/cloud-servers/azure/accounts/:id/credential', { preHandler: connect }, async (req) => {
    const { id } = req.params as { id: string }
    const body = z.object(azureCredential).parse(req.body)
    const row = await loadKeyAccount(req.workspaceId!, id, 'azure')
    for (const k of ['tenantId', 'clientId', 'clientSecret'] as const) await vault.put(req.workspaceId!, 'cloud', id, k, body[k].trim())
    await auditAccount(req, 'cloud_account.update', id, { fields: ['tenantId', 'clientId', 'clientSecret'] })
    return runTest(row)
  })

  // ---- C1: the wizard's reads ------------------------------------------------------------

  /**
   * "From my IP": the address the plane sees this request come from, as a one-address block.
   * Behind a proxy that is not trusted it is the proxy's — the wizard shows it editable.
   */
  app.get('/cloud-servers/my-ip', { preHandler: read }, async (req) => {
    const ip = req.ip.replace(/^::ffff:/, '')
    return { ip, cidr: ip.includes(':') ? `${ip}/128` : `${ip}/32` }
  })

  /** Sizes offered in a region, with list prices. Read-only, but it signs in: editor, like preflight. */
  app.get('/cloud-servers/sizes', { preHandler: write }, async (req) => {
    const q = sizesQuery.parse(req.query)
    const account = await loadProvisioningAccount(req.workspaceId!, q.cloudAccountId)
    const driver = driverFor(account.provider)
    if (q.region) assertRegion(driver, q.region)
    try {
      const { session } = await openSession(account, q.region)
      return { region: session.region, regions: [...driver.regions], sizes: await driver.sizes(account, session) }
    } catch (err) {
      if (err instanceof AppError) throw err
      throw errors.conflict('account_unreachable', `Could not sign in to the ${driver.label} account: ${driver.message(err)}`)
    }
  })

  /**
   * May this account create a server — `ok · denied · unknown`, with the permission to grant
   * when denied. Read before Create is offered; cached 10 minutes like the Cloudflare probes
   * (an AWS dry run is two API calls), `?refresh=1` reads again.
   */
  app.get('/cloud-servers/accounts/:id/capability', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const refresh = ['1', 'true'].includes(String((req.query as { refresh?: unknown }).refresh ?? ''))
    const row = await loadAccount(req.workspaceId!, id)
    const driver = driverFor(row.provider)
    const key = `cloud-server-cap:${row.id}`
    if (!refresh) {
      const cached = await app.redis.get(key).catch(() => null)
      if (cached) return JSON.parse(cached) as { capability: Capability; checkedAt: string }
    }
    let capability: Capability
    if (!driver.ready(row)) {
      capability = { state: 'denied', missing: 'finishing the account connection', detail: 'This account was not connected for creating servers yet.' }
    } else {
      const checks = await driver.test(row)
      const [made] = await scopedDb(req)
        .pick({ id: cloudServers.id }, cloudServers, and(eq(cloudServers.cloudAccountId, row.id), isNotNull(cloudServers.instanceId))!)
        .limit(1)
      capability = driver.capability(checks, Boolean(made))
    }
    const out = { capability, checkedAt: new Date().toISOString() }
    await app.redis.set(key, JSON.stringify(out), 'EX', 600).catch(() => {})
    return out
  })

  // ---- preflight + requests -------------------------------------------------------------

  app.get('/cloud-servers/preflight', { preHandler: write }, async (req) => {
    const q = preflightQuery.parse(req.query)
    const account = await loadProvisioningAccount(req.workspaceId!, q.cloudAccountId)
    const driver = driverFor(account.provider)
    if (!driver.sizeAllowed(q.instanceType)) {
      throw errors.badRequest('instance_type_not_allowed', `${q.instanceType} is not a size Ibrahim creates in ${driver.label} (${driver.sizeRule})`)
    }
    if (q.region) assertRegion(driver, q.region)
    try {
      const { session } = await openSession(account, q.region)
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
    // docs/BARE_HOST.md B0: the private edition has no Capacity Reports, so a `reportId`
    // is refused rather than stored unchecked (the column stays, always null here).
    if (body.reportId) throw errors.badRequest('report_unsupported', 'Capacity reports are not available in this edition')
    let name = body.name ?? ''
    if (body.applicationId && body.environmentId) {
      const app_ = await loadApplication(req.workspaceId!, body.applicationId)
      const env = await loadEnvironment(req.workspaceId!, app_.id, body.environmentId)
      name ||= `${app_.slug}-${env.name}`
    }
    const row = await requestCreate(actorOf(req), { ...body, name: serverName(name) })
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
    const { confirm } = terminateSchema.parse(req.body ?? {})
    const row = await requestTerminate(actorOf(req), id, confirm)
    const [out] = await withNodes(req.workspaceId!, [row])
    return out
  })

  // ---- orphans ----------------------------------------------------------------------------

  app.get('/cloud-servers/orphans', { preHandler: read }, async (req) => {
    const q = orphanQuery.parse(req.query)
    try {
      return { items: await findOrphans(req.workspaceId!, q.cloudAccountId, q.region) }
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
