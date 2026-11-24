import { errors } from '../../lib/errors.js'
import { PRICE_CATALOG_VERSION, lookupServerPrice, monthlyOf, type ServerPrice } from '../capacity/prices.js'
import { provisionableClouds } from '../capacity/equivalence.js'
import { loadAccountSecrets, type CloudAccountRow } from '../cloud-accounts/service.js'
import { APP_TAG, ENV_TAG, MANAGED_TAG, SERVER_TAG, WORKSPACE_TAG, instanceTypeAllowed } from './aws-grant.js'
import {
  ROOT_DISK_GB,
  awsMessage,
  awsSession,
  createServer,
  deleteSecurityGroup,
  describeManaged,
  preflight as awsPreflight,
  terminateInstance,
  testGrant,
  type GrantCheck,
  type ManagedInstance,
} from './aws-ec2.js'
import { DO_MANAGED_TAG, DROPLET_ID, doAppTag, doEnvTag, doServerTag, doWorkspaceTag, dropletSizeAllowed } from './do-grant.js'
import { createDroplet, deleteDoFirewall, describeDroplets, destroyDroplet, doMessage, doPreflight, testDoGrant, type DoSession } from './do-api.js'
import type { PreflightResult } from './preflight.js'

/**
 * docs/PLAN.md §7A N4 — one seam per cloud under the N2 write path. Everything that is
 * the SAME on every cloud — the request, the approval, the onboarding node, the audit,
 * the teardown, the orphan check — stays in `service.ts`; a driver only answers "how is
 * this done HERE". A cloud gets a driver only once the equivalence table marks its VM
 * provisionable, so the two can never disagree (`driverFor` refuses otherwise).
 */

export type ServerCloud = 'aws' | 'digitalocean'

/** Who and what a server belongs to — each driver spells it as its cloud's tags. */
export interface ServerOwnership {
  workspaceId: string
  serverId: string
  applicationId: string | null
  environmentId: string | null
}

export interface PriceQuote {
  price: ServerPrice | null
  monthlyUsd: number | null
  note: string
}

/** A signed-in handle on one account — opened per call, never cached. */
export interface CloudSession {
  region: string
  preflight(size: string): Promise<PreflightResult>
  create(args: { name: string; size: string; plan: Record<string, string>; owner: ServerOwnership; userData: string }): Promise<{ instanceId: string; firewallId: string }>
  terminate(workspaceId: string, instanceId: string): Promise<void>
  /** the firewall made for the server; false = still attached, try on the next read */
  deleteFirewall(firewallId: string, serverId: string): Promise<boolean>
  describeManaged(workspaceId: string, instanceIds?: string[]): Promise<ManagedInstance[]>
}

export interface ServerDriver {
  cloud: ServerCloud
  /** "AWS", "DigitalOcean" — used in refusals */
  label: string
  /** the account was connected for provisioning (a role on AWS, an acknowledged token on DO) */
  ready(row: CloudAccountRow): boolean
  open(row: CloudAccountRow): Promise<CloudSession>
  /** what the account's Test answers; a sign-in failure is a failed check, never a throw */
  test(row: CloudAccountRow): Promise<GrantCheck[]>
  sizeAllowed(size: string): boolean
  /** said when a size is refused */
  sizeRule: string
  instanceIdPattern: RegExp
  price(size: string, region: string): PriceQuote
  message(err: unknown): string
}

const config = (row: CloudAccountRow) => (row.config ?? {}) as Record<string, string>

/** gp3 list price, us-east-1, per GB-month — dated with the EC2 entries of the catalog. */
export const GP3_GB_MONTH_USD = 0.08

const awsDriver: ServerDriver = {
  cloud: 'aws',
  label: 'AWS',
  ready: (row) => row.provider === 'aws' && Boolean(config(row).roleArn && config(row).externalId),
  sizeAllowed: instanceTypeAllowed,
  sizeRule: 't3, c6i or m6i — what the provisioning role may create',
  instanceIdPattern: /^i-[0-9a-f]{8,17}$/,
  message: awsMessage,
  price(instanceType, region) {
    const price = lookupServerPrice({ provider: 'aws', instanceType, region })
    const instance = price ? monthlyOf(price.hourlyUsd) : null
    if (instance === null) return { price, monthlyUsd: null, note: `${instanceType} in ${region} is not in the price catalog — not priced` }
    const disk = Math.round(ROOT_DISK_GB * GP3_GB_MONTH_USD * 100) / 100
    return {
      price,
      monthlyUsd: Math.round((instance + disk) * 100) / 100,
      note: `list price · catalog ${PRICE_CATALOG_VERSION} · as of ${price!.asOf} · includes a ${ROOT_DISK_GB} GB gp3 disk ($${disk.toFixed(2)})`,
    }
  },
  test: async (row) => testGrant(config(row), await loadAccountSecrets(row.id), row.workspaceId),
  async open(row) {
    const secrets = await loadAccountSecrets(row.id)
    const s = await awsSession(config(row), secrets)
    return {
      region: s.region,
      preflight: (size) => awsPreflight(s, size),
      create: ({ name, size, plan, owner, userData }) =>
        createServer(s, {
          name,
          instanceType: size,
          plan: plan as { subnetId: string; imageId: string; vpcId: string },
          userData,
          tags: {
            [MANAGED_TAG]: 'true',
            [WORKSPACE_TAG]: owner.workspaceId,
            [SERVER_TAG]: owner.serverId,
            ...(owner.applicationId ? { [APP_TAG]: owner.applicationId } : {}),
            ...(owner.environmentId ? { [ENV_TAG]: owner.environmentId } : {}),
          },
        }).then((r) => ({ instanceId: r.instanceId, firewallId: r.securityGroupId })),
      terminate: (_ws, id) => terminateInstance(s, id),
      deleteFirewall: (id) => deleteSecurityGroup(s, id),
      describeManaged: (ws, ids) => describeManaged(s, ws, ids),
    }
  },
}

/** The catalog prices a Droplet the same in every region and its disk is part of the size. */
const doDriver: ServerDriver = {
  cloud: 'digitalocean',
  label: 'DigitalOcean',
  ready: (row) => row.provider === 'digitalocean' && config(row).provisioning === 'true' && Boolean(config(row).region),
  sizeAllowed: dropletSizeAllowed,
  sizeRule: 'a basic Droplet size the price catalog lists',
  instanceIdPattern: DROPLET_ID,
  message: doMessage,
  price(size, region) {
    const price = lookupServerPrice({ provider: 'digitalocean', instanceType: size, region })
    const monthly = price ? monthlyOf(price.hourlyUsd) : null
    if (monthly === null) return { price, monthlyUsd: null, note: `${size} is not in the price catalog — not priced` }
    return { price, monthlyUsd: monthly, note: `list price · catalog ${PRICE_CATALOG_VERSION} · as of ${price!.asOf} · disk included in the size` }
  },
  async test(row) {
    const token = (await loadAccountSecrets(row.id)).token
    if (!token) return [{ id: 'token', label: 'Token', ok: false, detail: 'No token is stored for this account — paste one again.' }]
    return testDoGrant({ token, region: config(row).region || 'nyc3' })
  },
  async open(row) {
    const token = (await loadAccountSecrets(row.id)).token
    if (!token) throw new Error('The DigitalOcean account has no token stored')
    const s: DoSession = { token, region: config(row).region || 'nyc3' }
    return {
      region: s.region,
      preflight: (size) => doPreflight(s, size),
      create: ({ name, plan, owner, userData }) =>
        createDroplet(s, {
          name,
          plan,
          userData,
          serverTag: doServerTag(owner.serverId),
          tags: [
            DO_MANAGED_TAG,
            doWorkspaceTag(owner.workspaceId),
            doServerTag(owner.serverId),
            ...(owner.applicationId ? [doAppTag(owner.applicationId)] : []),
            ...(owner.environmentId ? [doEnvTag(owner.environmentId)] : []),
          ],
        }),
      terminate: (ws, id) => destroyDroplet(s, ws, id),
      deleteFirewall: (id, serverId) => deleteDoFirewall(s, id, doServerTag(serverId)),
      describeManaged: (ws, ids) => describeDroplets(s, ws, ids),
    }
  },
}

const DRIVERS: Record<ServerCloud, ServerDriver> = { aws: awsDriver, digitalocean: doDriver }

/** The driver for an account's provider — refused unless the equivalence table makes it provisionable. */
export function driverFor(provider: string): ServerDriver {
  const d = DRIVERS[provider as ServerCloud]
  if (!d || !provisionableClouds().includes(d.cloud)) {
    throw errors.badRequest('provider_unsupported', `Servers can be created in ${provisionableClouds().map((c) => DRIVERS[c as ServerCloud]?.label ?? c).join(' and ')} accounts only for now`)
  }
  return d
}

export const isServerCloud = (provider: string): provider is ServerCloud => provider in DRIVERS && provisionableClouds().includes(provider as ServerCloud)
