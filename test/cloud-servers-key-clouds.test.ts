import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AZURE_ACTIONS,
  allowedActions,
  azureCapability,
  azureTemplate,
  createAzureServer,
  deleteAzureServer,
  describeAzure,
  throwawaySshKey,
  type AzureSession,
} from '../src/modules/cloud-servers/azure-api.js'
import { driverFor } from '../src/modules/cloud-servers/driver.js'
import {
  GCP_PERMISSIONS,
  createGcpInstance,
  deleteGcpFirewalls,
  deleteGcpInstance,
  describeGcp,
  gcpCapability,
  gcpInstanceName,
  testGcpGrant,
  type GcpSession,
} from '../src/modules/cloud-servers/gcp-api.js'

/**
 * docs/BARE_HOST.md C3 — Google Cloud and Azure, against a stubbed fetch. What is pinned:
 * both clouds are ASKED what the credential may do (so the capability is ok or denied,
 * never unknown); the firewall exists before the server; a GCP instance and an Azure
 * resource group are deleted only with both marks on a fresh read; and Azure never
 * deletes anything but a group it named. Not run against a real project or subscription.
 */

const WS = '11111111-2222-4333-8444-555555555555'
const SRV = '99999999-8888-4777-8666-555555555555'
const owner = { workspaceId: WS, serverId: SRV, applicationId: null, environmentId: null }
const json = (status: number, body: unknown) => new Response(status === 204 ? null : JSON.stringify(body), { status })
type Call = { method: string; url: URL; body: Record<string, unknown> | null }
function record(handler: (c: Call) => Response): Call[] {
  const calls: Call[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const c = { method: init.method ?? 'GET', url: new URL(url), body: init.body && typeof init.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) : null }
    calls.push(c)
    return handler(c)
  })
  return calls
}

describe('wired', () => {
  it('both have drivers, refuse sizes outside their list, and are never priced in USD here', () => {
    expect(driverFor('gcp').sizeAllowed('e2-medium')).toBe(true)
    expect(driverFor('gcp').sizeAllowed('a2-highgpu-1g')).toBe(false)
    expect(driverFor('azure').sizeAllowed('Standard_B2s')).toBe(true)
    expect(driverFor('azure').price('Standard_B2s', 'eastus').monthlyUsd).toBeNull()
    expect(driverFor('azure').instanceIdPattern.test(`ibrahim-${SRV}`)).toBe(true)
    expect(driverFor('gcp').instanceIdPattern.test(gcpInstanceName(SRV))).toBe(true)
  })
})

describe('Google Cloud (stubbed)', () => {
  afterEach(() => vi.unstubAllGlobals())
  const s: GcpSession = { projectId: 'shop-prod-1', zone: 'europe-west1-b', token: 't' }

  it('asks testIamPermissions and names exactly what is missing', async () => {
    record((c) =>
      c.url.pathname.endsWith(':testIamPermissions')
        ? json(200, { permissions: GCP_PERMISSIONS.filter((p) => p !== 'compute.firewalls.create') })
        : json(200, { name: 'x', selfLink: 'l' }),
    )
    const checks = await testGcpGrant(s)
    const cap = gcpCapability(checks)
    expect(cap.state).toBe('denied')
    expect(cap.missing).toBe('compute.firewalls.create')
  })

  it('every permission granted → ok, not unknown', async () => {
    record((c) => (c.url.pathname.endsWith(':testIamPermissions') ? json(200, { permissions: [...GCP_PERMISSIONS] }) : json(200, { name: 'x' })))
    expect(gcpCapability(await testGcpGrant(s)).state).toBe('ok')
  })

  it('rules before the instance, a tag only this server carries, user-data once (not startup-script)', async () => {
    const calls = record(() => json(200, { name: 'op', status: 'DONE' }))
    const made = await createGcpInstance(s, { plan: { size: 'e2-small', image: 'img' }, owner, userData: '#!/bin/sh', sshCidr: '203.0.113.0/24' })
    const posts = calls.filter((c) => c.method === 'POST')
    expect(posts.map((c) => c.url.pathname.split('/').slice(-1)[0])).toEqual(['firewalls', 'firewalls', 'instances'])
    const name = gcpInstanceName(SRV)
    expect(made).toEqual({ instanceId: name, firewallId: `${name}-web,${name}-ssh` })
    expect(posts[1]!.body).toMatchObject({ sourceRanges: ['203.0.113.0/24'], targetTags: [name] })
    const inst = posts[2]!.body!
    expect(inst.tags).toEqual({ items: [name] })
    expect((inst.metadata as { items: Array<{ key: string }> }).items.map((i) => i.key)).toEqual(['user-data'])
    expect(inst.labels).toMatchObject({ 'ibrahim-managed': 'true', 'ibrahim-workspace': WS })
  })

  it('an instance operation that errors removes the rules again', async () => {
    const calls = record((c) =>
      c.method === 'DELETE'
        ? json(200, {})
        : c.url.pathname.endsWith('/instances')
          ? json(200, { name: 'op2', status: 'DONE', error: { errors: [{ message: 'Quota CPUS exceeded' }] } })
          : json(200, { name: 'op', status: 'DONE' }),
    )
    await expect(createGcpInstance(s, { plan: { size: 'e2-small', image: 'img' }, owner, userData: '', sshCidr: null })).rejects.toThrow(/Quota CPUS/)
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.url.pathname.split('/').pop())).toEqual([`${gcpInstanceName(SRV)}-web`])
  })

  it('never deletes an instance without both labels; TERMINATED reads as stopped', async () => {
    const calls = record(() => json(200, { name: 'x', status: 'RUNNING', labels: { 'ibrahim-managed': 'true' } }))
    await expect(deleteGcpInstance(s, WS, 'x')).rejects.toThrow(/not deleted/)
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false)
    record(() => json(200, { items: [{ name: 'ibr-a', status: 'TERMINATED', labels: { 'ibrahim-managed': 'true', 'ibrahim-workspace': WS } }] }))
    expect((await describeGcp(s, WS))[0]).toMatchObject({ instanceId: 'ibr-a', state: 'stopped' })
  })

  it('a firewall rule without the managed mark is left alone', async () => {
    const calls = record(() => json(200, { description: 'somebody else' }))
    await expect(deleteGcpFirewalls(s, 'a,b')).resolves.toBe(true)
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false)
  })
})

describe('Azure', () => {
  afterEach(() => vi.unstubAllGlobals())
  const s: AzureSession = { subscriptionId: '00000000-0000-4000-8000-000000000000', location: 'westeurope', token: 't' }

  it('permissions follow Azure’s wildcard + notActions rules', () => {
    expect(allowedActions([{ actions: ['*'] }], AZURE_ACTIONS).missing).toEqual([])
    const r = allowedActions([{ actions: ['*'], notActions: ['Microsoft.Authorization/*/Write', 'Microsoft.Network/networkSecurityGroups/*'] }], AZURE_ACTIONS)
    expect(r.missing).toEqual(['Microsoft.Network/networkSecurityGroups/write', 'Microsoft.Network/networkSecurityGroups/join/action'])
    expect(allowedActions([{ actions: ['microsoft.compute/*'] }], ['Microsoft.Compute/virtualMachines/write']).missing).toEqual([])
    expect(azureCapability([{ id: 'permissions', label: 'p', ok: false, detail: 'missing X' }]).missing).toMatch(/^X — the Contributor role/)
  })

  it('the template opens 80 + 443, SSH only from the named block, and no password', () => {
    const t = azureTemplate({ location: 'westeurope', size: 'Standard_B2s', computerName: 'web', userData: 'x', sshCidr: null, tags: {} })
    const nsg = t.resources.find((r) => r.type === 'Microsoft.Network/networkSecurityGroups') as { properties: { securityRules: Array<{ properties: { destinationPortRange: string } }> } }
    expect(nsg.properties.securityRules.map((r) => r.properties.destinationPortRange)).toEqual(['80', '443'])
    const vm = t.resources.find((r) => r.type === 'Microsoft.Compute/virtualMachines') as { properties: { osProfile: { linuxConfiguration: { disablePasswordAuthentication: boolean }; adminPassword?: string } } }
    expect(vm.properties.osProfile.linuxConfiguration.disablePasswordAuthentication).toBe(true)
    expect(vm.properties.osProfile.adminPassword).toBeUndefined()
    expect(throwawaySshKey()).toMatch(/^ssh-rsa AAAAB3NzaC1yc2E[A-Za-z0-9+/=]+ ibrahim-unused$/)
  })

  it('one group per server, tagged; a refused deployment deletes the group', async () => {
    const calls = record((c) => (c.url.pathname.includes('/deployments/') ? json(400, { error: { code: 'InvalidTemplate', message: 'bad' } }) : json(201, {})))
    await expect(createAzureServer(s, { name: 'web', plan: { size: 'Standard_B2s' }, owner, userData: '', sshCidr: null })).rejects.toThrow(/InvalidTemplate/)
    expect(calls[0]).toMatchObject({ method: 'PUT' })
    expect(calls[0]!.url.pathname).toMatch(new RegExp(`/resourcegroups/ibrahim-${SRV}$`))
    expect(calls[0]!.body!.tags).toMatchObject({ 'ibrahim:managed': 'true', 'ibrahim:workspace': WS })
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE' })
  })

  it('deletes only a group it named AND that carries both tags', async () => {
    let called = false
    record((c) => {
      if (c.method === 'DELETE') called = true
      return json(200, { name: `ibrahim-${SRV}`, location: 'westeurope', tags: { 'ibrahim:managed': 'true', 'ibrahim:workspace': 'another' } })
    })
    await expect(deleteAzureServer(s, WS, 'production-rg')).rejects.toThrow(/not a resource group Ibrahim made/)
    await expect(deleteAzureServer(s, WS, `ibrahim-${SRV}`)).rejects.toThrow(/not deleted/)
    expect(called).toBe(false)
  })

  it('a deployment that failed on Azure’s side is reported, not read as deleted', async () => {
    record((c) => {
      const p = c.url.pathname
      if (p.endsWith('/resourcegroups')) return json(200, { value: [{ name: `ibrahim-${SRV}`, location: 'westeurope', tags: { 'ibrahim:managed': 'true', 'ibrahim:workspace': WS, 'ibrahim:name': 'web' } }] })
      if (p.endsWith('/virtualMachines/vm')) return json(404, { error: { code: 'ResourceNotFound', message: 'no' } })
      if (p.includes('/deployments/')) return json(200, { properties: { provisioningState: 'Failed', error: { message: 'At least one resource deployment operation failed.', details: [{ message: 'SkuNotAvailable' }] } } })
      return json(404, {})
    })
    const [found] = await describeAzure(s, WS)
    expect(found).toMatchObject({ instanceId: `ibrahim-${SRV}`, state: 'pending', tags: { Name: 'web' } })
    expect(found!.failure).toMatch(/SkuNotAvailable/)
  })
})
