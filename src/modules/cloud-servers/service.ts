import { and, eq, inArray, sql } from 'drizzle-orm'
import { forWorkspace } from '../../db/scoped.js'
import { cloudAccounts, cloudServers } from '../../db/schema/cloud-accounts.js'
import { infraNodes } from '../../db/schema/infra.js'
import { assertApprover } from '../../lib/approvals.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { loadAccount, loadAccountSecrets, type CloudAccountRow } from '../cloud-accounts/service.js'
import { PRICE_CATALOG_VERSION } from '../capacity/prices.js'
import { revokeNodeCredentials } from '../infra/credentials.js'
import type { OnboardingState } from '../infra/onboarding.js'
import { mintJoinToken } from '../infra/service.js'
import { APP_TAG } from './aws-grant.js'
import { awsSession, type AwsSession, type ManagedInstance } from './aws-ec2.js'
import { driverFor, isServerCloud, type CloudSession, type PriceQuote, type ServerDriver } from './driver.js'
import type { PreflightResult } from './preflight.js'
import { DEFAULT_SETUP, PRESET_LABEL, readSetup, setupSteps, sshCidrOf, userDataFor, type ServerSetup, type SetupState } from './setup.js'

export { GP3_GB_MONTH_USD } from './driver.js'
export { userDataFor } from './setup.js'

/**
 * docs/PLAN.md §7A N2 — the first cloud WRITE path. A server in the customer's account
 * is a REQUEST first: nothing in their cloud changes until an admin approves it, and the
 * same holds for tearing it down. The approver is someone other than the requester,
 * except in a workspace of one (§3.4 — `assertApprover`), whose approval is void the
 * moment a second member joins.
 *
 * Every transition is a conditional UPDATE on the status it leaves, so two admins
 * pressing Approve make one server, and an approved request cannot be approved again.
 *
 * N4: nothing here names a cloud. What differs per cloud — sign-in, preflight, tags,
 * the firewall, the create and the delete — is a driver (`driver.ts`); the row's
 * `instanceId` is an EC2 instance or a Droplet id, `securityGroupId` the firewall made
 * for it, whichever the cloud calls it.
 */

export type CloudServerRow = typeof cloudServers.$inferSelect

export type ServerStatus =
  | 'pending_create'
  | 'creating'
  | 'running'
  | 'failed'
  | 'rejected'
  | 'pending_terminate'
  | 'terminating'
  | 'terminated'

/** Rows whose instance may exist — the ones an orphan is compared against. */
export const LIVE_STATUSES: ServerStatus[] = ['creating', 'running', 'pending_terminate', 'terminating']

export interface Approval {
  action: 'create' | 'terminate'
  requestedBy: string
  requestedAt: string
  decidedBy?: string
  decidedAt?: string
  decision?: 'approved' | 'rejected'
  solo?: boolean
  note?: string
}

export interface Actor {
  workspaceId: string
  userId: string
  ip?: string
}

const audit = (a: Actor, action: string, id: string, metadata?: Record<string, unknown>) =>
  writeAudit({ workspaceId: a.workspaceId, actorId: a.userId, action, resourceType: 'cloud_server', resourceId: id, metadata, ip: a.ip })

// ---- accounts ---------------------------------------------------------------------------

export const accountConfig = (row: CloudAccountRow) => (row.config ?? {}) as Record<string, string>

/** Connected for provisioning on a cloud Ibrahim can create in (a role on AWS, an acknowledged token on DigitalOcean). */
export const provisioningReady = (row: CloudAccountRow): boolean => isServerCloud(row.provider) && driverFor(row.provider).ready(row)

const NOT_READY: Record<string, string> = {
  aws: 'This AWS account has no provisioning role yet — finish Connect AWS and press Test',
  digitalocean: 'This DigitalOcean account was not connected for creating servers — connect it from "Create in my DigitalOcean"',
  linode: 'This Linode account was not connected for creating servers — connect it from "Create in my Linode"',
  hetzner: 'This Hetzner account was not connected for creating servers — connect it from "Create in my Hetzner"',
  vultr: 'This Vultr account was not connected for creating servers — connect it from "Create in my Vultr"',
  gcp: 'This Google Cloud account was not connected for creating servers — connect it from "Create in my Google Cloud"',
  azure: 'This Azure account was not connected for creating servers — connect it from "Create in my Azure"',
}

export async function loadProvisioningAccount(workspaceId: string, id: string): Promise<CloudAccountRow> {
  const row = await loadAccount(workspaceId, id)
  const driver = driverFor(row.provider)
  if (!driver.ready(row)) throw errors.conflict('account_not_ready', NOT_READY[driver.cloud] ?? 'This account is not connected for creating servers')
  return row
}

/** A signed-in session on the account's own cloud. */
export async function openSession(row: CloudAccountRow, region?: string): Promise<{ driver: ServerDriver; session: CloudSession }> {
  const driver = driverFor(row.provider)
  return { driver, session: await driver.open(row, region) }
}

/** A region the wizard may name for this account's cloud — refused by name otherwise. */
export function assertRegion(driver: ServerDriver, region: string): void {
  if (!driver.regions.includes(region)) {
    throw errors.badRequest('region_not_offered', `${region} is not a ${driver.label} region Ibrahim creates in (${driver.regions.join(', ')})`)
  }
}

/** The AWS session itself — for N3's resize and schedule, which are AWS-only. */
export async function sessionFor(row: CloudAccountRow): Promise<AwsSession> {
  if (row.provider !== 'aws') throw errors.badRequest('provider_unsupported', 'Only a server in AWS can be resized or scheduled for now')
  return awsSession(accountConfig(row), await loadAccountSecrets(row.id))
}

// ---- price ------------------------------------------------------------------------------

export function priceFor(instanceType: string, region: string, provider: string = 'aws'): PriceQuote {
  return driverFor(provider).price(instanceType, region)
}

// ---- serialize --------------------------------------------------------------------------

export interface ServerNodeInfo {
  id: string
  name: string
  status: string
  /** the preset's steps, as the node runs them */
  setup: SetupState | null
}

export function serializeServer(row: CloudServerRow, extra?: { node?: ServerNodeInfo | null }) {
  const setup = row.setup ? readSetup(row.setup) : null
  return {
    id: row.id,
    cloudAccountId: row.cloudAccountId,
    applicationId: row.applicationId,
    environmentId: row.environmentId,
    reportId: row.reportId,
    provider: row.provider,
    region: row.region,
    instanceType: row.instanceType,
    name: row.name,
    status: row.status as ServerStatus,
    priceId: row.priceId,
    monthlyUsd: row.monthlyUsd,
    instanceId: row.instanceId,
    publicIp: row.publicIp,
    nodeId: row.nodeId,
    node: extra?.node ? { id: extra.node.id, name: extra.node.name, status: extra.node.status } : null,
    // what was asked for (never the key itself — only whether one was given)
    setup: setup
      ? {
          preset: setup.preset,
          presetLabel: PRESET_LABEL[setup.preset],
          harden: setup.harden,
          ssh: { mode: setup.ssh.mode, cidr: setup.ssh.cidr ?? null, hasKey: Boolean(setup.ssh.publicKey) },
        }
      : null,
    progress: extra?.node?.setup ?? null,
    preflight: row.preflight as PreflightResult | null,
    approval: row.approval as Approval | null,
    error: row.error,
    requestedBy: row.requestedBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

// ---- request ----------------------------------------------------------------------------

export interface CreateRequest {
  cloudAccountId: string
  /** docs/BARE_HOST.md C1 — a server may be asked for on its own, not only for an app environment */
  applicationId?: string | null
  environmentId?: string | null
  instanceType: string
  reportId?: string
  /** the server's name; derived from the app + environment when created for one */
  name: string
  /** a region other than the account's default */
  region?: string
  setup?: ServerSetup
}

export async function requestCreate(actor: Actor, req: CreateRequest): Promise<CloudServerRow> {
  const account = await loadProvisioningAccount(actor.workspaceId, req.cloudAccountId)
  const driver = driverFor(account.provider)
  if (!driver.sizeAllowed(req.instanceType)) {
    throw errors.badRequest('instance_type_not_allowed', `${req.instanceType} is not a size Ibrahim creates in ${driver.label} (${driver.sizeRule})`)
  }
  if (req.region) assertRegion(driver, req.region)
  let session: CloudSession
  let pre: PreflightResult
  try {
    session = await driver.open(account, req.region)
    pre = await session.preflight(req.instanceType)
  } catch (err) {
    throw errors.conflict('account_unreachable', `Could not sign in to the ${driver.label} account: ${driver.message(err)}`)
  }
  if (!pre.ok) {
    throw errors.conflict('preflight_failed', pre.checks.filter((c) => !c.ok).map((c) => c.detail).join(' '), { preflight: pre })
  }
  const { price, monthlyUsd } = driver.price(req.instanceType, session.region)
  const approval: Approval = { action: 'create', requestedBy: actor.userId, requestedAt: new Date().toISOString() }
  const [row] = await forWorkspace(actor.workspaceId)
    .insert(cloudServers, {
      cloudAccountId: account.id,
      applicationId: req.applicationId ?? null,
      environmentId: req.environmentId ?? null,
      reportId: req.reportId ?? null,
      provider: driver.cloud,
      region: session.region,
      instanceType: req.instanceType,
      name: serverName(req.name),
      setup: req.setup ?? DEFAULT_SETUP,
      status: 'pending_create',
      priceId: price?.id ?? null,
      monthlyUsd,
      preflight: pre,
      approval,
      requestedBy: actor.userId,
    })
    .returning()
  if (!row) throw errors.internal('cloud server insert failed')
  await audit(actor, 'cloud_server.request_create', row.id, {
    cloudAccountId: account.id,
    instanceType: req.instanceType,
    region: session.region,
    monthlyUsd,
    applicationId: req.applicationId ?? null,
    environmentId: req.environmentId ?? null,
    preset: (req.setup ?? DEFAULT_SETUP).preset,
    harden: (req.setup ?? DEFAULT_SETUP).harden,
    ssh: (req.setup ?? DEFAULT_SETUP).ssh.mode,
  })
  return row
}

/** A hostname-safe server name: lower case, letters, digits and dashes, at most 60. */
export const serverName = (raw: string): string =>
  raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'server'

export async function requestTerminate(actor: Actor, id: string, confirm?: string): Promise<CloudServerRow> {
  const s = forWorkspace(actor.workspaceId)
  // docs/BARE_HOST.md C1 — the name typed back, before anything is even asked
  if (confirm !== undefined) {
    const current = await s.get(cloudServers, eq(cloudServers.id, id), 'cloud_server', id)
    if (confirm !== current.name) throw errors.badRequest('confirm_mismatch', `Type ${current.name} to tear this server down`)
  }
  const approval: Approval = { action: 'terminate', requestedBy: actor.userId, requestedAt: new Date().toISOString() }
  const [row] = await s
    .update(cloudServers, { status: 'pending_terminate', approval, error: null }, and(eq(cloudServers.id, id), inArray(cloudServers.status, ['running', 'failed']))!)
    .returning()
  if (!row) {
    await s.get(cloudServers, eq(cloudServers.id, id), 'cloud_server', id)
    throw errors.conflict('not_running', 'Only a running server can be torn down')
  }
  if (!row.instanceId) {
    // a failed create left nothing in the cloud: there is nothing to approve
    const [done] = await s.update(cloudServers, { status: 'terminated' }, eq(cloudServers.id, id)).returning()
    await audit(actor, 'cloud_server.close', id, { reason: 'nothing was created' })
    return done ?? row
  }
  await audit(actor, 'cloud_server.request_terminate', id, { instanceId: row.instanceId })
  return row
}

/** An instance tagged for this workspace that no row knows: adopted only to be torn down. */
export async function adoptOrphan(actor: Actor, cloudAccountId: string, instanceId: string): Promise<CloudServerRow> {
  const account = await loadProvisioningAccount(actor.workspaceId, cloudAccountId)
  const s = forWorkspace(actor.workspaceId)
  const [known] = await s
    .pick({ id: cloudServers.id }, cloudServers, and(eq(cloudServers.cloudAccountId, account.id), eq(cloudServers.instanceId, instanceId), inArray(cloudServers.status, LIVE_STATUSES))!)
    .limit(1)
  if (known) throw errors.conflict('not_orphan', 'Ibrahim already tracks this server')
  const driver = driverFor(account.provider)
  if (!driver.instanceIdPattern.test(instanceId)) throw errors.badRequest('invalid_instance_id', `${instanceId} is not a ${driver.label} server id`)
  let session: CloudSession
  let instance: ManagedInstance | undefined
  try {
    session = await driver.open(account)
    ;[instance] = await session.describeManaged(actor.workspaceId, [instanceId])
  } catch (err) {
    throw errors.conflict('account_unreachable', `Could not read the server from ${driver.label}: ${driver.message(err)}`)
  }
  if (!instance || instance.state === 'terminated') throw errors.notFound('managed instance', instanceId)
  const approval: Approval = { action: 'terminate', requestedBy: actor.userId, requestedAt: new Date().toISOString(), note: 'orphan' }
  const [row] = await s
    .insert(cloudServers, {
      cloudAccountId: account.id,
      applicationId: instance.tags[APP_TAG] && /^[0-9a-f-]{36}$/.test(instance.tags[APP_TAG]) ? instance.tags[APP_TAG] : null,
      provider: driver.cloud,
      region: session.region,
      instanceType: instance.instanceType,
      name: instance.tags.Name || instance.instanceId,
      status: 'pending_terminate',
      instanceId: instance.instanceId,
      publicIp: instance.publicIp,
      approval,
      requestedBy: actor.userId,
    })
    .returning()
  if (!row) throw errors.internal('cloud server insert failed')
  await audit(actor, 'cloud_server.adopt_orphan', row.id, { cloudAccountId: account.id, instanceId })
  return row
}

// ---- decide -----------------------------------------------------------------------------

/** Settings the create needs from the caller (the plane's URL, kept out of this file's imports). */
export interface CreateContext {
  installUrl: string
  tokenTtlMinutes: number
}

export async function decide(
  actor: Actor,
  id: string,
  decision: 'approved' | 'rejected',
  ctx: CreateContext,
): Promise<CloudServerRow> {
  const s = forWorkspace(actor.workspaceId)
  const row = await s.get(cloudServers, eq(cloudServers.id, id), 'cloud_server', id)
  const approval = row.approval as Approval | null
  if (!approval || (row.status !== 'pending_create' && row.status !== 'pending_terminate')) {
    throw errors.conflict('nothing_to_decide', 'This server has no request waiting for a decision')
  }
  const { solo } = await assertApprover({
    workspaceId: actor.workspaceId,
    approverId: actor.userId,
    creatorId: approval.requestedBy,
    what: 'this request',
  })
  const decided: Approval = { ...approval, decidedBy: actor.userId, decidedAt: new Date().toISOString(), decision, ...(solo ? { solo } : {}) }

  const leaving = row.status
  const next =
    decision === 'rejected' ? (leaving === 'pending_create' ? 'rejected' : 'running') : leaving === 'pending_create' ? 'creating' : 'terminating'
  const [claimed] = await s
    .update(cloudServers, { status: next, approval: decided }, and(eq(cloudServers.id, id), eq(cloudServers.status, leaving))!)
    .returning()
  if (!claimed) throw errors.conflict('already_decided', 'Somebody decided this request a moment ago')
  await audit(actor, `cloud_server.${approval.action}_${decision}`, id, { solo: Boolean(solo) })
  if (decision === 'rejected') return claimed

  return approval.action === 'create' ? executeCreate(actor, claimed, ctx) : executeTerminate(actor, claimed)
}

const fail = async (actor: Actor, row: CloudServerRow, status: ServerStatus, error: string): Promise<CloudServerRow> => {
  const [updated] = await forWorkspace(actor.workspaceId).update(cloudServers, { status, error: error.slice(0, 1000) }, eq(cloudServers.id, row.id)).returning()
  await audit(actor, 'cloud_server.failed', row.id, { error: error.slice(0, 300) })
  return updated ?? row
}

async function executeCreate(actor: Actor, row: CloudServerRow, ctx: CreateContext): Promise<CloudServerRow> {
  const s = forWorkspace(actor.workspaceId)
  let nodeId: string | null = null
  let driver: ServerDriver = driverFor(row.provider)
  let session: CloudSession
  try {
    const account = await loadProvisioningAccount(actor.workspaceId, row.cloudAccountId)
    ;({ driver, session } = await openSession(account, row.region))
    // the quota may have moved since the request: read it again, refuse before anything exists
    const pre = await session.preflight(row.instanceType)
    if (!pre.ok || !pre.plan) {
      await s.update(cloudServers, { preflight: pre }, eq(cloudServers.id, row.id))
      return fail(actor, row, 'failed', `Preflight refused at approval: ${pre.checks.filter((c) => !c.ok).map((c) => c.detail).join(' ')}`)
    }

    const join = mintJoinToken()
    const price = driver.price(row.instanceType, session.region)
    const setup = row.setup ? readSetup(row.setup) : DEFAULT_SETUP
    const steps = setupSteps(setup)
    const onboarding: OnboardingState = {
      startedBy: row.requestedBy ?? actor.userId,
      startedAt: new Date().toISOString(),
      makeDefaultTarget: true,
      environmentId: row.environmentId,
      cloudServerId: row.id,
      ...(steps.length ? { setup: { preset: setup.preset, harden: setup.harden, approvedBy: actor.userId, steps } } : {}),
    }
    const [node] = await s
      .insert(infraNodes, {
        name: row.name,
        joinTokenHash: join.hash,
        joinTokenExpiresAt: new Date(Date.now() + ctx.tokenTtlMinutes * 60_000).toISOString(),
        onboarding,
        cloud: {
          provider: driver.cloud,
          region: session.region,
          instanceType: row.instanceType,
          ...(price.price?.hourlyUsd != null
            ? { hourlyCostUsd: price.price.hourlyUsd, priceSource: `list price · catalog ${PRICE_CATALOG_VERSION} · as of ${price.price.asOf}` }
            : {}),
        },
        createdBy: row.requestedBy ?? actor.userId,
      })
      .returning({ id: infraNodes.id })
    if (!node) throw new Error('node insert failed')
    nodeId = node.id

    const made = await session.create({
      name: row.name,
      size: row.instanceType,
      plan: pre.plan,
      owner: { workspaceId: actor.workspaceId, serverId: row.id, applicationId: row.applicationId, environmentId: row.environmentId },
      userData: userDataFor(ctx.installUrl, join.token, setup),
      sshCidr: sshCidrOf(setup),
    })
    const [updated] = await s
      .update(
        cloudServers,
        { status: 'running', instanceId: made.instanceId, securityGroupId: made.firewallId, nodeId, preflight: pre, error: null },
        eq(cloudServers.id, row.id),
      )
      .returning()
    await audit(actor, 'cloud_server.created', row.id, { provider: driver.cloud, instanceId: made.instanceId, firewallId: made.firewallId, nodeId })
    return updated ?? row
  } catch (err) {
    // nothing half-made survives: the node slot goes, and createServer removed its group
    if (nodeId) await s.delete(infraNodes, eq(infraNodes.id, nodeId)).catch(() => {})
    return fail(actor, row, 'failed', driver.message(err))
  }
}

async function executeTerminate(actor: Actor, row: CloudServerRow): Promise<CloudServerRow> {
  let driver: ServerDriver = driverFor(row.provider)
  try {
    const account = await loadProvisioningAccount(actor.workspaceId, row.cloudAccountId)
    const opened = await openSession(account, row.region)
    driver = opened.driver
    if (row.instanceId) await opened.session.terminate(actor.workspaceId, row.instanceId)
    // the host is going away: its agent credential must not outlive it
    if (row.nodeId) await revokeNodeCredentials(row.nodeId).catch(() => 0)
    await audit(actor, 'cloud_server.terminated', row.id, { instanceId: row.instanceId })
    return row
  } catch (err) {
    const [back] = await forWorkspace(actor.workspaceId)
      .update(cloudServers, { status: 'running', error: `Teardown refused: ${driver.message(err)}`.slice(0, 1000) }, eq(cloudServers.id, row.id))
      .returning()
    await audit(actor, 'cloud_server.failed', row.id, { error: driver.message(err).slice(0, 300), action: 'terminate' })
    return back ?? row
  }
}

// ---- refresh + orphans ------------------------------------------------------------------

/**
 * Bring rows that may have an instance up to what their cloud says: the public address once it
 * has one, `terminated` once the instance is gone (and its security group deleted). An
 * instance deleted in the console is noticed here and said so. Best effort per account:
 * an unreachable account leaves its rows as they were.
 */
export async function refreshServers(workspaceId: string, rows: CloudServerRow[]): Promise<CloudServerRow[]> {
  const live = rows.filter((r) => r.instanceId && ['creating', 'running', 'pending_terminate', 'terminating'].includes(r.status))
  if (live.length === 0) return rows
  const s = forWorkspace(workspaceId)
  const byAccount = new Map<string, CloudServerRow[]>()
  // a session is one region: rows are read per account AND region
  const key = (r: CloudServerRow) => `${r.cloudAccountId}|${r.region}`
  for (const r of live) byAccount.set(key(r), [...(byAccount.get(key(r)) ?? []), r])
  const updated = new Map<string, CloudServerRow>()

  await Promise.all(
    [...byAccount.values()].map(async (group) => {
      const { cloudAccountId: accountId, region } = group[0]!
      let session: CloudSession
      let found: ManagedInstance[]
      try {
        const [account] = await s.select(cloudAccounts, eq(cloudAccounts.id, accountId))
        if (!account || !provisioningReady(account)) return
        ;({ session } = await openSession(account, region))
        found = await session.describeManaged(workspaceId, group.map((r) => r.instanceId!))
      } catch {
        return
      }
      const byId = new Map(found.map((i) => [i.instanceId, i]))
      for (const r of group) {
        const inst = byId.get(r.instanceId!)
        const gone = !inst || inst.state === 'terminated'
        const patch: Partial<typeof cloudServers.$inferInsert> = {}
        if (inst?.publicIp && inst.publicIp !== r.publicIp) patch.publicIp = inst.publicIp
        // accepted, then refused by the cloud: said on the row; Terminate removes what is left
        if (inst?.failure && r.error !== inst.failure) patch.error = inst.failure
        if (gone) {
          const groupGone = r.securityGroupId ? await session.deleteFirewall(r.securityGroupId, r.id) : true
          if (r.status === 'terminating') {
            if (groupGone) patch.status = 'terminated'
          } else {
            patch.status = 'terminated'
            patch.error = 'The server was deleted outside Ibrahim.'
            if (r.nodeId) await revokeNodeCredentials(r.nodeId).catch(() => 0)
          }
        }
        if (Object.keys(patch).length === 0) continue
        const [row] = await s.update(cloudServers, patch, eq(cloudServers.id, r.id)).returning()
        if (row) updated.set(row.id, row)
      }
    }),
  )
  return rows.map((r) => updated.get(r.id) ?? r)
}

/** Instances tagged managed for this workspace that no live row accounts for. */
export async function findOrphans(workspaceId: string, cloudAccountId: string, region?: string): Promise<ManagedInstance[]> {
  const account = await loadProvisioningAccount(workspaceId, cloudAccountId)
  if (region) assertRegion(driverFor(account.provider), region)
  const { session } = await openSession(account, region)
  const found = await session.describeManaged(workspaceId)
  const known = await forWorkspace(workspaceId).pick(
    { instanceId: cloudServers.instanceId },
    cloudServers,
    and(eq(cloudServers.cloudAccountId, account.id), inArray(cloudServers.status, LIVE_STATUSES), sql`${cloudServers.instanceId} is not null`)!,
  )
  const ids = new Set(known.map((k) => k.instanceId))
  return found.filter((i) => !ids.has(i.instanceId))
}

/** Node names + statuses for a page of rows, in one read. */
export async function nodesFor(workspaceId: string, rows: CloudServerRow[]): Promise<Map<string, ServerNodeInfo>> {
  const ids = [...new Set(rows.map((r) => r.nodeId).filter((x): x is string => Boolean(x)))]
  if (ids.length === 0) return new Map()
  const nodes = await forWorkspace(workspaceId).pick(
    { id: infraNodes.id, name: infraNodes.name, status: infraNodes.status, onboarding: infraNodes.onboarding },
    infraNodes,
    inArray(infraNodes.id, ids),
  )
  return new Map(
    nodes.map((n) => [
      n.id,
      { id: n.id, name: n.name, status: String(n.status), setup: ((n.onboarding as OnboardingState | null)?.setup ?? null) as SetupState | null },
    ]),
  )
}
