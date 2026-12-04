import { createSign } from 'node:crypto'
import { config } from '../../config.js'
import type { GrantCheck, ManagedInstance } from './aws-ec2.js'
import type { Capability, SizeOption } from './driver.js'
import type { PreflightResult } from './preflight.js'
import { TokenCloudError, judgeTokenPreflight, probeAll, rest, type RestSpec, type TokenOwnership } from './token-cloud.js'

/**
 * docs/BARE_HOST.md C3 — Google Compute Engine. A service-account key for one project; what
 * it may do is ASKED, not guessed: `projects.testIamPermissions` answers which of the
 * permissions below the key holds, so the capability is `ok` or `denied` with the missing
 * ones named — never `unknown`. The server is one instance in the project's `default`
 * network; its firewall rules target a network tag that only this server carries, and the
 * instance's labels (`ibrahim-managed`, `ibrahim-workspace`) are read before every delete.
 * GCP prices differ per region and are not in the dated catalog: not priced here.
 */

export interface GcpSession {
  projectId: string
  zone: string
  token: string
}

export const GCP_ZONES = [
  'us-central1-a', 'us-east1-b', 'us-east4-a', 'us-west1-a', 'us-west2-a', 'northamerica-northeast1-a',
  'europe-west1-b', 'europe-west2-a', 'europe-west3-a', 'europe-west4-a', 'europe-north1-a',
  'asia-southeast1-a', 'asia-northeast1-a', 'asia-south1-a', 'australia-southeast1-a', 'southamerica-east1-a',
] as const

/** Sizes offered, with their shape — confirmed live per zone. */
export const GCP_SIZES: ReadonlyArray<{ name: string; vcpu: number; memoryGb: number }> = [
  { name: 'e2-micro', vcpu: 2, memoryGb: 1 },
  { name: 'e2-small', vcpu: 2, memoryGb: 2 },
  { name: 'e2-medium', vcpu: 2, memoryGb: 4 },
  { name: 'e2-standard-2', vcpu: 2, memoryGb: 8 },
  { name: 'e2-standard-4', vcpu: 4, memoryGb: 16 },
  { name: 'e2-standard-8', vcpu: 8, memoryGb: 32 },
  { name: 'n2-standard-2', vcpu: 2, memoryGb: 8 },
  { name: 'n2-standard-4', vcpu: 4, memoryGb: 16 },
]
export const gcpSizeAllowed = (s: string): boolean => GCP_SIZES.some((x) => x.name === s)

/** Every permission a create, a refresh and a teardown use. */
export const GCP_PERMISSIONS = [
  'compute.instances.create',
  'compute.instances.delete',
  'compute.instances.get',
  'compute.instances.list',
  'compute.instances.setMetadata',
  'compute.instances.setLabels',
  'compute.instances.setTags',
  'compute.disks.create',
  'compute.subnetworks.use',
  'compute.subnetworks.useExternalIp',
  'compute.firewalls.create',
  'compute.firewalls.delete',
  'compute.firewalls.get',
  'compute.networks.updatePolicy',
  'compute.networks.get',
  'compute.machineTypes.get',
  'compute.images.useReadOnly',
] as const

export const GCP_IMAGE_FAMILY = 'projects/ubuntu-os-cloud/global/images/family/ubuntu-2404-lts-amd64'
/** The instance name is derived from the server id, so a refresh can never be pointed elsewhere. */
export const gcpInstanceName = (serverId: string) => `ibr-${serverId}`
export const GCP_INSTANCE = /^ibr-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const L_MANAGED = 'ibrahim-managed'
const L_WORKSPACE = 'ibrahim-workspace'

export const gcpLabels = (o: TokenOwnership): Record<string, string> => ({
  [L_MANAGED]: 'true',
  [L_WORKSPACE]: o.workspaceId,
  'ibrahim-server': o.serverId,
  ...(o.applicationId ? { 'ibrahim-app': o.applicationId } : {}),
  ...(o.environmentId ? { 'ibrahim-env': o.environmentId } : {}),
})
export const isOursOnGcp = (labels: Record<string, string> | undefined, workspaceId: string) => labels?.[L_MANAGED] === 'true' && labels?.[L_WORKSPACE] === workspaceId

const regionOf = (zone: string) => zone.replace(/-[a-z]$/, '')

const spec = (base: string): RestSpec => ({
  label: 'Google Cloud',
  base,
  errorText: (body, raw) => {
    const e = (body as { error?: { status?: string; message?: string } } | null)?.error
    return e ? `${e.status ? `${e.status}: ` : ''}${e.message ?? ''}` : raw
  },
  hint: (status) => (status === 403 ? ' — the service account lacks a permission this needs (run Test)' : status === 401 ? ' — the key was rejected' : ''),
})
const compute = (s: GcpSession) => spec(`${config.GCP_API_BASE}/compute/v1/projects/${encodeURIComponent(s.projectId)}`)
const cget = <T>(s: GcpSession, path: string) => rest<T>(compute(s), s.token, 'GET', path)

const b64url = (input: Buffer | string): string => Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

/** A write-capable access token from the service-account key (the read driver's is read-only). */
export async function gcpWriteToken(serviceAccountJson: string): Promise<string> {
  let sa: { client_email?: string; private_key?: string }
  try {
    sa = JSON.parse(serviceAccountJson)
  } catch {
    throw new Error('The service-account key is not valid JSON')
  }
  if (!sa.client_email || !sa.private_key) throw new Error('The service-account key has no client_email or private_key')
  const now = Math.floor(Date.now() / 1000)
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const claim = b64url(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/cloud-platform', aud: `${config.GCP_OAUTH_BASE}/token`, iat: now, exp: now + 3600 }))
  const sig = b64url(createSign('RSA-SHA256').update(`${head}.${claim}`).sign(sa.private_key))
  const res = await fetch(`${config.GCP_OAUTH_BASE}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claim}.${sig}` }).toString(),
    signal: AbortSignal.timeout(config.CLOUD_PROVIDER_TIMEOUT_MS),
  }).catch((err: unknown) => {
    throw new TokenCloudError(0, `Google Cloud unreachable: ${(err as Error).message}`)
  })
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; error_description?: string }
  if (!res.ok || !body.access_token) throw new TokenCloudError(res.status, `Google Cloud sign-in refused: ${body.error_description ?? res.status}`)
  return body.access_token
}

/** Which of GCP_PERMISSIONS the key holds in the project — Google's own answer. */
export async function grantedPermissions(s: GcpSession): Promise<string[]> {
  const r = await rest<{ permissions?: string[] }>(
    spec(config.GCP_RESOURCE_MANAGER_BASE),
    s.token,
    'POST',
    `/v1/projects/${encodeURIComponent(s.projectId)}:testIamPermissions`,
    { permissions: GCP_PERMISSIONS },
  )
  return r?.permissions ?? []
}

export async function testGcpGrant(s: GcpSession): Promise<GrantCheck[]> {
  return probeAll([
    ['project', 'Read the project', async () => {
      await cget(s, '')
      return `Project ${s.projectId}.`
    }],
    ['permissions', 'Permissions to create a server', async () => {
      const granted = new Set(await grantedPermissions(s))
      const missing = GCP_PERMISSIONS.filter((p) => !granted.has(p))
      if (missing.length) throw new Error(`missing ${missing.join(', ')}`)
      return `All ${GCP_PERMISSIONS.length} permissions are granted.`
    }],
    ['network', 'Find the default network', async () => {
      await cget(s, '/global/networks/default')
      return 'default.'
    }],
    ['image', 'Find the Ubuntu image', async () => {
      const i = await rest<{ name?: string }>(spec(`${config.GCP_API_BASE}/compute/v1`), s.token, 'GET', `/${GCP_IMAGE_FAMILY}`)
      return `${i.name ?? 'ubuntu-2404'}.`
    }],
  ])
}

export function gcpCapability(checks: GrantCheck[]): Capability {
  const failed = checks.find((c) => !c.ok)
  if (!failed) return { state: 'ok', missing: null, detail: 'Google confirmed every permission a create and a teardown need.' }
  const missing =
    failed.id === 'permissions'
      ? failed.detail.replace(/^missing /, '')
      : failed.id === 'network'
        ? 'a network named default (gcloud compute networks create default --subnet-mode=auto)'
        : failed.id === 'project'
          ? 'compute.projects.get — and the Compute Engine API enabled in the project'
          : failed.label
  return { state: 'denied', missing, detail: `${failed.label}: ${failed.detail}` }
}

export async function gcpPreflight(s: GcpSession, size: string): Promise<PreflightResult> {
  const settle = async <T>(p: Promise<T>) => p.then((v) => ({ v, e: null as string | null })).catch((err: unknown) => ({ v: null as T | null, e: (err as Error).message }))
  const region = regionOf(s.zone)
  const [project, region_, type, image, network] = await Promise.all([
    settle(cget<{ name?: string }>(s, '')),
    settle(cget<{ quotas?: Array<{ metric: string; limit: number; usage: number }> }>(s, `/regions/${region}`)),
    settle(cget<{ guestCpus?: number }>(s, `/zones/${s.zone}/machineTypes/${encodeURIComponent(size)}`)),
    settle(rest<{ selfLink?: string; name?: string }>(spec(`${config.GCP_API_BASE}/compute/v1`), s.token, 'GET', `/${GCP_IMAGE_FAMILY}`)),
    settle(cget<{ name?: string }>(s, '/global/networks/default')),
  ])
  const metric = size.startsWith('n2-') ? 'N2_CPUS' : 'CPUS'
  const q = region_.v?.quotas?.find((x) => x.metric === metric)
  const missingType = type.e?.includes(' 404') ? undefined : null
  const result = judgeTokenPreflight({
    cloud: 'Google Cloud',
    region: s.zone,
    size,
    account: project.v
      ? network.v
        ? { ok: true, detail: `Project ${s.projectId}, default network.` }
        : { ok: false, detail: `The project has no network named default (${network.e ?? 'none'}), and Ibrahim does not create networks.`, fix: 'gcloud compute networks create default --subnet-mode=auto' }
      : null,
    accountError: project.e,
    quota: q && type.v?.guestCpus ? { used: q.usage, limit: q.limit, needed: type.v.guestCpus, unit: 'vCPUs', scope: `${metric}, ${region}`, fix: `Request more ${metric} in ${region}: https://console.cloud.google.com/iam-admin/quotas?project=${s.projectId}` } : null,
    quotaError: region_.e ?? (q ? 'the machine type reported no vCPU count' : `no ${metric} quota in ${region}`),
    offered: type.v ? { inRegion: true, regions: [] } : missingType,
    sizeError: type.e,
    image: image.v?.selfLink ? { id: image.v.selfLink, label: `Ubuntu 24.04 LTS (${image.v.name ?? 'ubuntu-2404'})` } : null,
    imageError: image.e,
  })
  return result
}

export async function gcpSizes(s: GcpSession): Promise<SizeOption[]> {
  const live = await cget<{ items?: Array<{ name: string }> }>(s, `/zones/${s.zone}/machineTypes?maxResults=500`)
    .then((r) => new Set((r.items ?? []).map((t) => t.name)))
    .catch(() => null)
  return GCP_SIZES.map((x) => ({
    ...x,
    monthlyUsd: null,
    note: `Google Cloud prices differ per region and are not in the price catalog — compare it in Cloud → Compare & plan${live ? '' : ' · availability not read'}`,
    available: live ? live.has(x.name) : true,
  }))
}

/** Wait a short while for a zone/global operation; an operation that errored throws. */
async function settleOperation(s: GcpSession, op: { name?: string; status?: string; error?: { errors?: Array<{ message?: string }> } } | null, scope: string): Promise<void> {
  let cur = op
  for (let i = 0; i < 20 && cur?.name && cur.status !== 'DONE'; i += 1) {
    await new Promise((r) => setTimeout(r, 1500))
    cur = await cget(s, `${scope}/operations/${encodeURIComponent(cur.name)}`)
  }
  const err = cur?.error?.errors?.map((e) => e.message).join('; ')
  if (err) throw new Error(`Google Cloud refused: ${err}`)
}

/**
 * Firewall rules first — 80 + 443 from anywhere, and a SECOND rule for 22 from the one block
 * named (a GCP rule has one source list) — both targeting a network tag only this server
 * carries. Then the instance with that tag. Nothing is reachable before its rule exists; a
 * refused instance deletes the rules again.
 */
export async function createGcpInstance(
  s: GcpSession,
  args: { plan: Record<string, string>; owner: TokenOwnership; userData: string; sshCidr: string | null },
): Promise<{ instanceId: string; firewallId: string }> {
  const name = gcpInstanceName(args.owner.serverId)
  const netTag = name
  const marks = `ibrahim:managed ibrahim:workspace:${args.owner.workspaceId}`
  const rules = [
    { name: `${name}-web`, allowed: [{ IPProtocol: 'tcp', ports: ['80', '443'] }], sourceRanges: ['0.0.0.0/0'] },
    ...(args.sshCidr ? [{ name: `${name}-ssh`, allowed: [{ IPProtocol: 'tcp', ports: ['22'] }], sourceRanges: [args.sshCidr] }] : []),
  ]
  const made: string[] = []
  const dropRules = () => Promise.all(made.map((r) => rest(compute(s), s.token, 'DELETE', `/global/firewalls/${r}`).catch(() => {})))
  try {
    for (const r of rules) {
      const op = await rest<{ name?: string; status?: string }>(compute(s), s.token, 'POST', '/global/firewalls', {
        ...r,
        description: marks,
        network: 'global/networks/default',
        direction: 'INGRESS',
        targetTags: [netTag],
      })
      made.push(r.name)
      await settleOperation(s, op, '/global')
    }
    const op = await rest<{ name?: string; status?: string }>(compute(s), s.token, 'POST', `/zones/${s.zone}/instances`, {
      name,
      machineType: `zones/${s.zone}/machineTypes/${args.plan.size}`,
      labels: gcpLabels(args.owner),
      tags: { items: [netTag] },
      disks: [{ boot: true, autoDelete: true, initializeParams: { sourceImage: args.plan.image, diskSizeGb: '20', diskType: `zones/${s.zone}/diskTypes/pd-balanced` } }],
      networkInterfaces: [{ network: 'global/networks/default', accessConfigs: [{ type: 'ONE_TO_ONE_NAT', name: 'External NAT' }] }],
      // Ubuntu's cloud-init reads `user-data` once; `startup-script` would re-run the install every boot
      metadata: { items: [{ key: 'user-data', value: args.userData }] },
      serviceAccounts: [],
    })
    await settleOperation(s, op, `/zones/${s.zone}`)
    return { instanceId: name, firewallId: made.join(',') }
  } catch (err) {
    await dropRules()
    throw err
  }
}

interface GInstance {
  name: string
  status: string
  machineType?: string
  creationTimestamp?: string
  labels?: Record<string, string>
  networkInterfaces?: Array<{ accessConfigs?: Array<{ natIP?: string }> }>
}

const toManaged = (i: GInstance): ManagedInstance => {
  const tags: Record<string, string> = { Name: i.name }
  const keys: Record<string, string> = { 'ibrahim-managed': 'ibrahim:managed', 'ibrahim-workspace': 'ibrahim:workspace', 'ibrahim-server': 'ibrahim:server', 'ibrahim-app': 'ibrahim:app', 'ibrahim-env': 'ibrahim:env' }
  for (const [k, v] of Object.entries(i.labels ?? {})) if (keys[k]) tags[keys[k]!] = v
  return {
    instanceId: i.name,
    // GCP's TERMINATED is a STOPPED instance, not a deleted one
    state: i.status === 'PROVISIONING' || i.status === 'STAGING' ? 'pending' : i.status === 'RUNNING' ? 'running' : i.status === 'STOPPING' || i.status === 'SUSPENDING' ? 'stopping' : 'stopped',
    instanceType: (i.machineType ?? '').split('/').pop() ?? '',
    publicIp: i.networkInterfaces?.[0]?.accessConfigs?.[0]?.natIP ?? null,
    launchedAt: i.creationTimestamp ? new Date(i.creationTimestamp).toISOString() : null,
    tags,
  }
}

export async function describeGcp(s: GcpSession, workspaceId: string, ids?: string[]): Promise<ManagedInstance[]> {
  const filter = encodeURIComponent(`labels.${L_MANAGED}=true AND labels.${L_WORKSPACE}=${workspaceId}`)
  const out: ManagedInstance[] = []
  let page = ''
  for (let i = 0; i < 20; i += 1) {
    const r = await cget<{ items?: GInstance[]; nextPageToken?: string }>(s, `/zones/${s.zone}/instances?maxResults=500&filter=${filter}${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`)
    for (const x of r.items ?? []) if (isOursOnGcp(x.labels, workspaceId)) out.push(toManaged(x))
    page = r.nextPageToken ?? ''
    if (!page) break
  }
  return ids ? out.filter((d) => ids.includes(d.instanceId)) : out
}

export async function deleteGcpInstance(s: GcpSession, workspaceId: string, name: string): Promise<void> {
  let i: GInstance
  try {
    i = await cget<GInstance>(s, `/zones/${s.zone}/instances/${encodeURIComponent(name)}`)
  } catch (err) {
    if (err instanceof TokenCloudError && err.status === 404) return
    throw err
  }
  if (!isOursOnGcp(i.labels, workspaceId)) throw new Error(`Instance ${name} does not carry this workspace's Ibrahim labels — not deleted`)
  await rest(compute(s), s.token, 'DELETE', `/zones/${s.zone}/instances/${encodeURIComponent(name)}`)
}

/** Each rule is deleted only when its description carries the managed mark; a 404 is done. */
export async function deleteGcpFirewalls(s: GcpSession, firewallId: string): Promise<boolean> {
  let done = true
  for (const name of firewallId.split(',').filter(Boolean)) {
    try {
      const f = await cget<{ description?: string }>(s, `/global/firewalls/${encodeURIComponent(name)}`)
      if (!(f.description ?? '').split(' ').includes('ibrahim:managed')) continue
      await rest(compute(s), s.token, 'DELETE', `/global/firewalls/${encodeURIComponent(name)}`)
    } catch (err) {
      if (!(err instanceof TokenCloudError && err.status === 404)) done = false
    }
  }
  return done
}
