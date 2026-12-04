import { errors } from '../../lib/errors.js'
import { PRICE_CATALOG_VERSION, lookupServerPrice, monthlyOf, serverPrices, type ServerPrice } from '../capacity/prices.js'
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
import { DO_MANAGED_TAG, DO_REGIONS, DO_TOKEN_SCOPES, DROPLET_ID, doAppTag, doEnvTag, doServerTag, doWorkspaceTag, dropletSizeAllowed } from './do-grant.js'
import { createDroplet, deleteDoFirewall, describeDroplets, destroyDroplet, doMessage, doPreflight, listSizes, testDoGrant, type DoSession } from './do-api.js'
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

/**
 * docs/BARE_HOST.md C1 — may this account create a server, answered before Create is offered.
 * `ok` = proven (a dry run, or a create that already worked); `denied` = Create is hidden and
 * `missing` names what to grant; `unknown` = nothing refused, but the writes cannot be proven
 * without making something — the first approved create confirms them.
 */
export interface Capability {
  state: 'ok' | 'denied' | 'unknown'
  /** the permission, scope or step to grant — set when denied */
  missing: string | null
  detail: string
}

/** One size the wizard offers, with its list price where the catalog has one. */
export interface SizeOption {
  name: string
  vcpu: number
  memoryGb: number
  monthlyUsd: number | null
  note: string
  /** false = the provider does not sell it in this region right now */
  available: boolean
}

/** A signed-in handle on one account — opened per call, never cached. */
export interface CloudSession {
  region: string
  preflight(size: string): Promise<PreflightResult>
  create(args: {
    name: string
    size: string
    plan: Record<string, string>
    owner: ServerOwnership
    userData: string
    /** SSH from this one block; null = the firewall opens no SSH at all */
    sshCidr: string | null
  }): Promise<{ instanceId: string; firewallId: string }>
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
  /** `region` = a region other than the account's default (validated against `regions`) */
  open(row: CloudAccountRow, region?: string): Promise<CloudSession>
  /** regions the wizard offers */
  regions: readonly string[]
  /** the account's default region */
  defaultRegion(row: CloudAccountRow): string
  /** the sizes the wizard offers in a region */
  sizes(row: CloudAccountRow, session: CloudSession): Promise<SizeOption[]>
  /** the Test's checks, read as one verdict; `proven` = a create in this account already worked */
  capability(checks: GrantCheck[], proven: boolean): Capability
  /** what the account's Test answers; a sign-in failure is a failed check, never a throw */
  test(row: CloudAccountRow): Promise<GrantCheck[]>
  sizeAllowed(size: string): boolean
  /** said when a size is refused */
  sizeRule: string
  instanceIdPattern: RegExp
  price(size: string, region: string): PriceQuote
  message(err: unknown): string
}

/** Regions the AWS wizard offers — the connect screen's list. */
export const AWS_REGIONS = [
  'us-east-1', 'us-east-2', 'us-west-1', 'us-west-2', 'ca-central-1',
  'eu-west-1', 'eu-west-2', 'eu-west-3', 'eu-central-1', 'eu-north-1',
  'ap-south-1', 'ap-southeast-1', 'ap-southeast-2', 'ap-northeast-1', 'ap-northeast-2', 'sa-east-1',
] as const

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
  regions: AWS_REGIONS,
  defaultRegion: (row) => config(row).region || 'us-east-1',
  async sizes(_row, session) {
    return serverPrices()
      .filter((p) => p.provider === 'aws-ec2' && instanceTypeAllowed(p.name))
      .map((p) => {
        const q = awsDriver.price(p.name, session.region)
        return { name: p.name, vcpu: p.vcpu, memoryGb: p.memoryGb, monthlyUsd: q.monthlyUsd, note: q.note, available: true }
      })
  },
  capability(checks) {
    const failed = checks.filter((c) => !c.ok)
    if (failed.length === 0) return { state: 'ok', missing: null, detail: 'AWS answered both dry runs: a firewall and a server may be created.' }
    const first = failed[0]!
    const missing: Record<string, string> = {
      assume: 'the provisioning role — re-run the CloudFormation stack and paste its RoleArn',
      quota: 'servicequotas:GetServiceQuota',
      describe: 'ec2:DescribeVpcs, ec2:DescribeSubnets, ec2:DescribeInstances',
      image: 'ssm:GetParameter on the Canonical Ubuntu parameter',
      sg: 'ec2:CreateSecurityGroup with the ibrahim:managed tag',
      run: 'ec2:RunInstances with the ibrahim:managed tag',
    }
    return { state: 'denied', missing: missing[first.id] ?? first.label, detail: first.detail }
  },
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
  async open(row, region) {
    const secrets = await loadAccountSecrets(row.id)
    const s = await awsSession({ ...config(row), ...(region ? { region } : {}) }, secrets)
    return {
      region: s.region,
      preflight: (size) => awsPreflight(s, size),
      create: ({ name, size, plan, owner, userData, sshCidr }) =>
        createServer(s, {
          name,
          sshCidr,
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
  regions: DO_REGIONS,
  defaultRegion: (row) => config(row).region || 'nyc3',
  async sizes(row, session) {
    // the catalog decides what may be asked for; the provider says where it is on sale today
    const token = (await loadAccountSecrets(row.id)).token
    const live = token ? await listSizes({ token, region: session.region }).catch(() => null) : null
    return serverPrices()
      .filter((p) => p.provider === 'digitalocean' && p.hourlyUsd !== null)
      .map((p) => {
        const q = doDriver.price(p.name, session.region)
        const offer = live?.find((x) => x.slug === p.name)
        return {
          name: p.name,
          vcpu: p.vcpu,
          memoryGb: p.memoryGb,
          monthlyUsd: q.monthlyUsd,
          note: live ? q.note : `${q.note} · availability not read`,
          available: live ? Boolean(offer?.available && offer.regions.includes(session.region)) : true,
        }
      })
  },
  capability(checks, proven) {
    const failed = checks.filter((c) => !c.ok)
    if (failed.length > 0) {
      const first = failed[0]!
      return { state: 'denied', missing: `a token with the scopes ${DO_TOKEN_SCOPES.read.join(', ')}`, detail: `${first.label}: ${first.detail}` }
    }
    return proven
      ? { state: 'ok', missing: null, detail: 'A server was already created with this token.' }
      : {
          state: 'unknown',
          missing: null,
          detail: `Every read works. DigitalOcean has no dry run, so ${DO_TOKEN_SCOPES.write.join(', ')} are confirmed on the first create.`,
        }
  },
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
  async open(row, region) {
    const token = (await loadAccountSecrets(row.id)).token
    if (!token) throw new Error('The DigitalOcean account has no token stored')
    const s: DoSession = { token, region: region || config(row).region || 'nyc3' }
    return {
      region: s.region,
      preflight: (size) => doPreflight(s, size),
      create: ({ name, plan, owner, userData, sshCidr }) =>
        createDroplet(s, {
          name,
          plan,
          sshCidr,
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
