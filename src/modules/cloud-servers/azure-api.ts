import { generateKeyPairSync } from 'node:crypto'
import { config } from '../../config.js'
import type { GrantCheck, ManagedInstance } from './aws-ec2.js'
import type { Capability, SizeOption } from './driver.js'
import type { PreflightResult } from './preflight.js'
import { TokenCloudError, judgeTokenPreflight, probeAll, rest, type RestSpec, type TokenOwnership } from './token-cloud.js'

/**
 * docs/BARE_HOST.md C3 — Azure Virtual Machines. A VM is six resources (resource group,
 * NSG, VNet + subnet, public IP, NIC, VM), so every server gets a RESOURCE GROUP OF ITS
 * OWN, `ibrahim-<server id>`, created by us and tagged `ibrahim:managed` +
 * `ibrahim:workspace`. Everything inside it is one ARM template deployment, and teardown
 * deletes that group — only after a fresh read shows both tags on it. Nothing outside a
 * group we made is ever deleted.
 *
 * What the service principal may do is ASKED: `Microsoft.Authorization/permissions` on the
 * subscription, matched against the actions below with Azure's own wildcard rules.
 */

export interface AzureSession {
  subscriptionId: string
  location: string
  token: string
}

export const AZURE_LOCATIONS = [
  'eastus', 'eastus2', 'centralus', 'westus2', 'westus3', 'canadacentral', 'brazilsouth',
  'northeurope', 'westeurope', 'uksouth', 'germanywestcentral', 'francecentral', 'swedencentral',
  'southeastasia', 'eastasia', 'japaneast', 'centralindia', 'australiaeast',
] as const

export const AZURE_SIZES: ReadonlyArray<{ name: string; vcpu: number; memoryGb: number }> = [
  { name: 'Standard_B1s', vcpu: 1, memoryGb: 1 },
  { name: 'Standard_B1ms', vcpu: 1, memoryGb: 2 },
  { name: 'Standard_B2s', vcpu: 2, memoryGb: 4 },
  { name: 'Standard_B2ms', vcpu: 2, memoryGb: 8 },
  { name: 'Standard_D2s_v5', vcpu: 2, memoryGb: 8 },
  { name: 'Standard_D4s_v5', vcpu: 4, memoryGb: 16 },
]
export const azureSizeAllowed = (s: string): boolean => AZURE_SIZES.some((x) => x.name === s)

/** Every action a create and a teardown take, checked at subscription scope. */
export const AZURE_ACTIONS = [
  'Microsoft.Resources/subscriptions/resourceGroups/read',
  'Microsoft.Resources/subscriptions/resourceGroups/write',
  'Microsoft.Resources/subscriptions/resourceGroups/delete',
  'Microsoft.Resources/deployments/read',
  'Microsoft.Resources/deployments/write',
  'Microsoft.Compute/virtualMachines/read',
  'Microsoft.Compute/virtualMachines/write',
  'Microsoft.Network/virtualNetworks/write',
  'Microsoft.Network/virtualNetworks/subnets/join/action',
  'Microsoft.Network/publicIPAddresses/read',
  'Microsoft.Network/publicIPAddresses/write',
  'Microsoft.Network/publicIPAddresses/join/action',
  'Microsoft.Network/networkInterfaces/write',
  'Microsoft.Network/networkInterfaces/join/action',
  'Microsoft.Network/networkSecurityGroups/write',
  'Microsoft.Network/networkSecurityGroups/join/action',
] as const

export const T_MANAGED = 'ibrahim:managed'
export const T_WORKSPACE = 'ibrahim:workspace'
export const azureGroupName = (serverId: string) => `ibrahim-${serverId}`
export const AZURE_GROUP = /^ibrahim-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const DEPLOYMENT = 'ibrahim-server'

export const azureTags = (o: TokenOwnership, name: string): Record<string, string> => ({
  [T_MANAGED]: 'true',
  [T_WORKSPACE]: o.workspaceId,
  'ibrahim:server': o.serverId,
  'ibrahim:name': name.slice(0, 256),
  ...(o.applicationId ? { 'ibrahim:app': o.applicationId } : {}),
  ...(o.environmentId ? { 'ibrahim:env': o.environmentId } : {}),
})
export const isOursOnAzure = (tags: Record<string, string> | undefined, workspaceId: string) => tags?.[T_MANAGED] === 'true' && tags?.[T_WORKSPACE] === workspaceId

// ---- permissions ------------------------------------------------------------------------

const globMatch = (pattern: string, action: string) =>
  new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i').test(action)

/** Azure's rule: an action is allowed when one entry's actions match it and that entry's notActions do not. */
export function allowedActions(perms: Array<{ actions?: string[]; notActions?: string[] }>, wanted: readonly string[]): { granted: string[]; missing: string[] } {
  const granted: string[] = []
  const missing: string[] = []
  for (const a of wanted) {
    const ok = perms.some((p) => (p.actions ?? []).some((x) => globMatch(x, a)) && !(p.notActions ?? []).some((x) => globMatch(x, a)))
    ;(ok ? granted : missing).push(a)
  }
  return { granted, missing }
}

// ---- calls ------------------------------------------------------------------------------

const spec = (): RestSpec => ({
  label: 'Azure',
  base: config.AZURE_API_BASE,
  errorText: (body, raw) => {
    const e = (body as { error?: { code?: string; message?: string } } | null)?.error
    return e ? `${e.code ? `${e.code}: ` : ''}${e.message ?? ''}` : raw
  },
  hint: (status) => (status === 403 ? ' — the service principal lacks a permission this needs (run Test)' : status === 401 ? ' — the credential was rejected' : ''),
})
const sub = (s: AzureSession) => `/subscriptions/${encodeURIComponent(s.subscriptionId)}`
const aget = <T>(s: AzureSession, path: string) => rest<T>(spec(), s.token, 'GET', path)
const v = (path: string, api: string) => `${path}${path.includes('?') ? '&' : '?'}api-version=${api}`
const RG_API = '2021-04-01'
const COMPUTE_API = '2023-07-01'
const NET_API = '2023-09-01'

export async function azureWriteToken(secrets: Record<string, string | undefined>): Promise<string> {
  const { tenantId, clientId, clientSecret } = secrets
  if (!tenantId || !clientId || !clientSecret) throw new Error('The Azure account is missing tenantId, clientId or clientSecret')
  const res = await fetch(`${config.AZURE_LOGIN_BASE}/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret, scope: `${config.AZURE_API_BASE}/.default` }).toString(),
    signal: AbortSignal.timeout(config.CLOUD_PROVIDER_TIMEOUT_MS),
  }).catch((err: unknown) => {
    throw new TokenCloudError(0, `Azure unreachable: ${(err as Error).message}`)
  })
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; error_description?: string }
  if (!res.ok || !body.access_token) throw new TokenCloudError(res.status, `Azure sign-in refused: ${(body.error_description ?? String(res.status)).split('\r\n')[0]}`)
  return body.access_token
}

export async function azurePermissions(s: AzureSession): Promise<{ granted: string[]; missing: string[] }> {
  const r = await aget<{ value?: Array<{ actions?: string[]; notActions?: string[] }> }>(s, v(`${sub(s)}/providers/Microsoft.Authorization/permissions`, '2022-04-01'))
  return allowedActions(r.value ?? [], AZURE_ACTIONS)
}

const IMAGE = { publisher: 'Canonical', offer: 'ubuntu-24_04-lts', sku: 'server', version: 'latest' }

export async function testAzureGrant(s: AzureSession): Promise<GrantCheck[]> {
  return probeAll([
    ['subscription', 'Read the subscription', async () => {
      const r = await aget<{ displayName?: string; state?: string }>(s, v(sub(s), '2022-12-01'))
      if (r.state && r.state !== 'Enabled') throw new Error(`the subscription is ${r.state}`)
      return `${r.displayName ?? s.subscriptionId} (${r.state ?? 'Enabled'}).`
    }],
    ['permissions', 'Permissions to create a server', async () => {
      const { missing } = await azurePermissions(s)
      if (missing.length) throw new Error(`missing ${missing.join(', ')}`)
      return `All ${AZURE_ACTIONS.length} actions are allowed on the subscription.`
    }],
    ['image', 'Find the Ubuntu image', async () => {
      const r = await aget<unknown[]>(s, v(`${sub(s)}/providers/Microsoft.Compute/locations/${s.location}/publishers/${IMAGE.publisher}/artifacttypes/vmimage/offers/${IMAGE.offer}/skus/${IMAGE.sku}/versions?$top=1`, COMPUTE_API))
      if (!Array.isArray(r) || r.length === 0) throw new Error(`Ubuntu 24.04 is not offered in ${s.location}`)
      return `Canonical ${IMAGE.offer} in ${s.location}.`
    }],
  ])
}

export function azureCapability(checks: GrantCheck[]): Capability {
  const failed = checks.find((c) => !c.ok)
  if (!failed) return { state: 'ok', missing: null, detail: 'Azure confirmed every action a create and a teardown need.' }
  const missing =
    failed.id === 'permissions'
      ? `${failed.detail.replace(/^missing /, '')} — the Contributor role on the subscription covers all of them`
      : failed.id === 'image'
        ? 'another region'
        : 'a service principal that can read the subscription'
  return { state: 'denied', missing, detail: `${failed.label}: ${failed.detail}` }
}

export async function azurePreflight(s: AzureSession, size: string): Promise<PreflightResult> {
  const settle = async <T>(p: Promise<T>) => p.then((x) => ({ v: x, e: null as string | null })).catch((err: unknown) => ({ v: null as T | null, e: (err as Error).message }))
  const [subscription, usages, sizes, image] = await Promise.all([
    settle(aget<{ state?: string }>(s, v(sub(s), '2022-12-01'))),
    settle(aget<{ value?: Array<{ name?: { value?: string }; currentValue: number; limit: number }> }>(s, v(`${sub(s)}/providers/Microsoft.Compute/locations/${s.location}/usages`, COMPUTE_API))),
    settle(aget<{ value?: Array<{ name: string; numberOfCores: number }> }>(s, v(`${sub(s)}/providers/Microsoft.Compute/locations/${s.location}/vmSizes`, COMPUTE_API))),
    settle(aget<unknown[]>(s, v(`${sub(s)}/providers/Microsoft.Compute/locations/${s.location}/publishers/${IMAGE.publisher}/artifacttypes/vmimage/offers/${IMAGE.offer}/skus/${IMAGE.sku}/versions?$top=1`, COMPUTE_API))),
  ])
  const found = sizes.v?.value?.find((x) => x.name.toLowerCase() === size.toLowerCase())
  const cores = usages.v?.value?.find((u) => u.name?.value === 'cores')
  return judgeTokenPreflight({
    cloud: 'Azure',
    region: s.location,
    size,
    account: subscription.v
      ? { ok: (subscription.v.state ?? 'Enabled') === 'Enabled', detail: `The subscription is ${subscription.v.state ?? 'Enabled'}.`, fix: 'Re-enable the subscription in the Azure portal → Subscriptions.' }
      : null,
    accountError: subscription.e,
    quota:
      cores && found
        ? { used: cores.currentValue, limit: cores.limit, needed: found.numberOfCores, unit: 'vCPUs', scope: `total regional vCPUs, ${s.location}`, fix: `Request more vCPUs for ${s.location}: Azure portal → Quotas → Compute.` }
        : null,
    quotaError: usages.e ?? (cores ? 'the size reported no vCPU count' : 'no regional vCPU quota in the answer'),
    offered: sizes.v ? (found ? { inRegion: true, regions: [] } : undefined) : null,
    sizeError: sizes.e,
    image: Array.isArray(image.v) && image.v.length > 0 ? { id: `${IMAGE.publisher}:${IMAGE.offer}:${IMAGE.sku}:latest`, label: 'Ubuntu 24.04 LTS (Canonical)' } : null,
    imageError: image.e ?? (image.v ? `Ubuntu 24.04 is not offered in ${s.location}` : null),
  })
}

export async function azureSizes(s: AzureSession): Promise<SizeOption[]> {
  const live = await aget<{ value?: Array<{ name: string }> }>(s, v(`${sub(s)}/providers/Microsoft.Compute/locations/${s.location}/vmSizes`, COMPUTE_API))
    .then((r) => new Set((r.value ?? []).map((x) => x.name.toLowerCase())))
    .catch(() => null)
  return AZURE_SIZES.map((x) => ({
    ...x,
    monthlyUsd: null,
    note: `Azure prices differ per region and are not in the price catalog — compare it in Cloud → Compare & plan${live ? '' : ' · availability not read'}`,
    available: live ? live.has(x.name.toLowerCase()) : true,
  }))
}

// ---- create -----------------------------------------------------------------------------

/** An OpenSSH `ssh-rsa` line for a key whose private half is thrown away: Azure refuses a Linux VM with no credential at all. */
export function throwawaySshKey(): string {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 3072 })
  const jwk = publicKey.export({ format: 'jwk' }) as { n: string; e: string }
  const mpint = (b64u: string) => {
    let b = Buffer.from(b64u, 'base64url')
    if (b[0]! & 0x80) b = Buffer.concat([Buffer.from([0]), b])
    const len = Buffer.alloc(4)
    len.writeUInt32BE(b.length)
    return Buffer.concat([len, b])
  }
  const str = (t: string) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(t.length)
    return Buffer.concat([len, Buffer.from(t)])
  }
  return `ssh-rsa ${Buffer.concat([str('ssh-rsa'), mpint(jwk.e), mpint(jwk.n)]).toString('base64')} ibrahim-unused`
}

/** The whole server as one template: NSG (80 + 443, 22 only from the named block), network, address, NIC, VM. */
export function azureTemplate(args: { location: string; size: string; computerName: string; userData: string; sshCidr: string | null; tags: Record<string, string> }) {
  const tags = args.tags
  const loc = args.location
  const rule = (name: string, port: string, priority: number, source: string) => ({
    name,
    properties: { protocol: 'Tcp', sourcePortRange: '*', destinationPortRange: port, sourceAddressPrefix: source, destinationAddressPrefix: '*', access: 'Allow', priority, direction: 'Inbound' },
  })
  return {
    $schema: 'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
    contentVersion: '1.0.0.0',
    resources: [
      {
        type: 'Microsoft.Network/networkSecurityGroups',
        apiVersion: NET_API,
        name: 'nsg',
        location: loc,
        tags,
        properties: {
          securityRules: [rule('http', '80', 100, '*'), rule('https', '443', 110, '*'), ...(args.sshCidr ? [rule('ssh', '22', 120, args.sshCidr)] : [])],
        },
      },
      {
        type: 'Microsoft.Network/virtualNetworks',
        apiVersion: NET_API,
        name: 'vnet',
        location: loc,
        tags,
        properties: { addressSpace: { addressPrefixes: ['10.10.0.0/16'] }, subnets: [{ name: 'default', properties: { addressPrefix: '10.10.0.0/24' } }] },
      },
      {
        type: 'Microsoft.Network/publicIPAddresses',
        apiVersion: NET_API,
        name: 'pip',
        location: loc,
        tags,
        sku: { name: 'Standard' },
        properties: { publicIPAllocationMethod: 'Static', publicIPAddressVersion: 'IPv4' },
      },
      {
        type: 'Microsoft.Network/networkInterfaces',
        apiVersion: NET_API,
        name: 'nic',
        location: loc,
        tags,
        dependsOn: ['[resourceId(\'Microsoft.Network/virtualNetworks\', \'vnet\')]', '[resourceId(\'Microsoft.Network/publicIPAddresses\', \'pip\')]', '[resourceId(\'Microsoft.Network/networkSecurityGroups\', \'nsg\')]'],
        properties: {
          networkSecurityGroup: { id: "[resourceId('Microsoft.Network/networkSecurityGroups', 'nsg')]" },
          ipConfigurations: [
            {
              name: 'ipconfig1',
              properties: {
                privateIPAllocationMethod: 'Dynamic',
                subnet: { id: "[resourceId('Microsoft.Network/virtualNetworks/subnets', 'vnet', 'default')]" },
                publicIPAddress: { id: "[resourceId('Microsoft.Network/publicIPAddresses', 'pip')]" },
              },
            },
          ],
        },
      },
      {
        type: 'Microsoft.Compute/virtualMachines',
        apiVersion: COMPUTE_API,
        name: 'vm',
        location: loc,
        tags,
        dependsOn: ["[resourceId('Microsoft.Network/networkInterfaces', 'nic')]"],
        properties: {
          hardwareProfile: { vmSize: args.size },
          storageProfile: {
            imageReference: IMAGE,
            osDisk: { createOption: 'FromImage', diskSizeGB: 30, deleteOption: 'Delete', managedDisk: { storageAccountType: 'StandardSSD_LRS' } },
          },
          osProfile: {
            computerName: args.computerName,
            adminUsername: 'ibrahim',
            // cloud-init runs this once; it locks root and installs the agent
            customData: Buffer.from(args.userData, 'utf8').toString('base64'),
            linuxConfiguration: { disablePasswordAuthentication: true, ssh: { publicKeys: [{ path: '/home/ibrahim/.ssh/authorized_keys', keyData: throwawaySshKey() }] } },
          },
          networkProfile: { networkInterfaces: [{ id: "[resourceId('Microsoft.Network/networkInterfaces', 'nic')]", properties: { deleteOption: 'Delete' } }] },
        },
      },
    ],
  }
}

/**
 * The resource group, tagged, then the deployment into it. The deployment runs on Azure's
 * side; a refusal at validation removes the group again, a failure later is read by
 * `describeAzure` and said on the row (`failure`) — Terminate removes the group either way.
 */
export async function createAzureServer(
  s: AzureSession,
  args: { name: string; plan: Record<string, string>; owner: TokenOwnership; userData: string; sshCidr: string | null },
): Promise<{ instanceId: string; firewallId: string }> {
  const group = azureGroupName(args.owner.serverId)
  const tags = azureTags(args.owner, args.name)
  const rg = `${sub(s)}/resourcegroups/${group}`
  await rest(spec(), s.token, 'PUT', v(rg, RG_API), { location: s.location, tags })
  try {
    await rest(spec(), s.token, 'PUT', v(`${rg}/providers/Microsoft.Resources/deployments/${DEPLOYMENT}`, RG_API), {
      tags,
      properties: {
        mode: 'Incremental',
        template: azureTemplate({
          location: s.location,
          size: args.plan.size!,
          computerName: args.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63) || 'ibrahim',
          userData: args.userData,
          sshCidr: args.sshCidr,
          tags,
        }),
      },
    })
  } catch (err) {
    await rest(spec(), s.token, 'DELETE', v(rg, RG_API)).catch(() => {})
    throw err
  }
  return { instanceId: group, firewallId: group }
}

interface AzGroup {
  name: string
  location: string
  tags?: Record<string, string>
  properties?: { provisioningState?: string }
}

async function readServer(s: AzureSession, g: AzGroup): Promise<ManagedInstance> {
  const rg = `${sub(s)}/resourcegroups/${g.name}`
  const tags: Record<string, string> = { Name: g.tags?.['ibrahim:name'] ?? g.name }
  for (const k of ['ibrahim:managed', 'ibrahim:workspace', 'ibrahim:server', 'ibrahim:app', 'ibrahim:env']) if (g.tags?.[k]) tags[k] = g.tags[k]!
  const base: ManagedInstance = { instanceId: g.name, state: 'pending', instanceType: '', publicIp: null, launchedAt: null, tags }
  if (g.properties?.provisioningState === 'Deleting') return { ...base, state: 'shutting-down' }
  let vm: { properties?: { hardwareProfile?: { vmSize?: string }; timeCreated?: string; instanceView?: { statuses?: Array<{ code?: string }> } } }
  try {
    vm = await aget(s, v(`${rg}/providers/Microsoft.Compute/virtualMachines/vm?$expand=instanceView`, COMPUTE_API))
  } catch (err) {
    if (!(err instanceof TokenCloudError && err.status === 404)) throw err
    const d = await aget<{ properties?: { provisioningState?: string; error?: { message?: string; details?: Array<{ message?: string }> } } }>(
      s,
      v(`${rg}/providers/Microsoft.Resources/deployments/${DEPLOYMENT}`, RG_API),
    ).catch(() => null)
    const st = d?.properties?.provisioningState
    if (st === 'Failed' || st === 'Canceled') {
      const e = d?.properties?.error
      return { ...base, failure: `Azure deployment ${st.toLowerCase()}: ${[e?.message, ...(e?.details ?? []).map((x) => x.message)].filter(Boolean).join(' ').slice(0, 500)}` }
    }
    return base
  }
  const power = vm.properties?.instanceView?.statuses?.find((x) => x.code?.startsWith('PowerState/'))?.code?.split('/')[1]
  const pip = await aget<{ properties?: { ipAddress?: string } }>(s, v(`${rg}/providers/Microsoft.Network/publicIPAddresses/pip`, NET_API)).catch(() => null)
  return {
    ...base,
    state: power === 'running' ? 'running' : power === 'starting' ? 'pending' : power === 'stopping' || power === 'deallocating' ? 'stopping' : power ? 'stopped' : 'pending',
    instanceType: vm.properties?.hardwareProfile?.vmSize ?? '',
    publicIp: pip?.properties?.ipAddress ?? null,
    launchedAt: vm.properties?.timeCreated ?? null,
  }
}

/** Groups tagged for this workspace AND managed, in the session's location. */
export async function describeAzure(s: AzureSession, workspaceId: string, ids?: string[]): Promise<ManagedInstance[]> {
  const filter = encodeURIComponent(`tagName eq '${T_WORKSPACE}' and tagValue eq '${workspaceId}'`)
  const r = await aget<{ value?: AzGroup[] }>(s, v(`${sub(s)}/resourcegroups?$filter=${filter}`, RG_API))
  const groups = (r.value ?? []).filter((g) => isOursOnAzure(g.tags, workspaceId) && AZURE_GROUP.test(g.name) && g.location === s.location && (!ids || ids.includes(g.name)))
  return Promise.all(groups.map((g) => readServer(s, g)))
}

/** The group goes, and with it everything the deployment made — only if it is ours. */
export async function deleteAzureServer(s: AzureSession, workspaceId: string, group: string): Promise<void> {
  if (!AZURE_GROUP.test(group)) throw new Error(`${group} is not a resource group Ibrahim made — not deleted`)
  const rg = `${sub(s)}/resourcegroups/${group}`
  let g: AzGroup
  try {
    g = await aget<AzGroup>(s, v(rg, RG_API))
  } catch (err) {
    if (err instanceof TokenCloudError && err.status === 404) return
    throw err
  }
  if (!isOursOnAzure(g.tags, workspaceId)) throw new Error(`Resource group ${group} does not carry this workspace's Ibrahim tags — not deleted`)
  await rest(spec(), s.token, 'DELETE', v(rg, RG_API))
}

/** The NSG lives in the group: done once the group is gone. */
export async function azureGroupGone(s: AzureSession, group: string): Promise<boolean> {
  try {
    await aget(s, v(`${sub(s)}/resourcegroups/${group}`, RG_API))
    return false
  } catch (err) {
    return err instanceof TokenCloudError && err.status === 404
  }
}
