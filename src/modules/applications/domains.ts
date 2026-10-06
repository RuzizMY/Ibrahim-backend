import { promises as dns } from 'node:dns'
import {
  AppsV1Api,
  CoreV1Api,
  CustomObjectsApi,
  NetworkingV1Api,
  type V1Ingress,
  type V1Service,
} from '@kubernetes/client-node'
import { and, asc, eq, inArray } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { appDomainsExt, appEnvironments, applications } from '../../db/schema/applications.js'
import { domains } from '../../db/schema/pipelines.js'
import { config } from '../../config.js'
import { AppError, errors } from '../../lib/errors.js'
import { vault } from '../../lib/vault.js'
import { cfFetch, invalidateAccountCache } from '../cloudflare/client.js'
import {
  listCloudflareAccounts,
  resolveCloudflareAccount,
  zoneForHostname,
  type CloudflareAccountRef,
} from '../cloudflare/service.js'
import { kubeClientFor } from '../deployments/drivers.js'
import { routingFor } from '../deployments/routing-config.js'
import type { TargetSecrets } from '../deployments/schemas.js'
import { resolveAppTarget, type AppDeployContext, type ApplicationRow, type AppEnvironmentRow } from './service.js'

/**
 * PLAN_6 A5 — domains and SSL (§17).
 *
 * Three jobs, in the order a user experiences them:
 *
 *   1. **Route it.** A hostname is worthless until something answers on it, so
 *      adding a domain ensures the Kubernetes Service + Ingress for this app
 *      (the deploy driver patches an image; it never created either). Non-k8s
 *      targets are told plainly that routing is theirs to wire.
 *   2. **Point it.** `manual` shows the record to publish; `cloudflare` publishes
 *      it through the workspace's own cloud account. A background check
 *      (`scheduling.ts`) polls DNS until it resolves at our address and flips the
 *      shipped `domains.status` to `active` — the user does not press anything.
 *   3. **Secure it.** cert-manager's ingress-shim issues the certificate from the
 *      annotation we set; we read the `Certificate` back for state and expiry.
 *      Without cert-manager the state is `unsupported` and says so, instead of
 *      claiming a certificate that will never arrive.
 *
 * The shipped `domains` table stays the record of the hostname; `app_domains_ext`
 * carries everything above it, 1:1.
 */

export type DomainRow = typeof domains.$inferSelect
export type DomainExtRow = typeof appDomainsExt.$inferSelect

/** RFC-1123 hostname, at least one dot — `localhost` is not a domain to certify. */
const HOSTNAME_RE = /^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/

export const normalizeDomain = (input: string): string => input.trim().toLowerCase().replace(/\.$/, '')

export function assertValidDomain(domain: string): void {
  if (!HOSTNAME_RE.test(domain)) {
    throw errors.badRequest('invalid_domain', `"${domain}" is not a valid domain name`)
  }
}

export interface DnsRecord {
  type: 'CNAME' | 'A'
  name: string
  value: string
}

export interface DomainView {
  id: string
  appId: string
  environmentId: string | null
  domain: string
  status: DomainRow['status']
  sslStatus: DomainRow['sslStatus']
  provider: DomainExtRow['provider']
  cloudAccountId: string | null
  /**
   * CLOUDFLARE C5 — the binding, exposed so the app screen can render the
   * Cloudflare strip (zone, proxy state, certificate, edge traffic, host purge)
   * without a second lookup or a second place to bind a domain to a zone.
   * Both are null until we publish the record for the user.
   */
  zoneId: string | null
  recordId: string | null
  /** the record the owner must publish — null once we published it for them */
  record: DnsRecord | null
  /** where the record must point: ingress hostname or load-balancer IP */
  target: string
  routing: Record<string, unknown>
  acmeState: DomainExtRow['acmeState']
  certExpiresAt: string | null
  lastCheckAt: string | null
  lastError: string | null
  createdAt: string
}

const view = (row: DomainRow, ext: DomainExtRow): DomainView => ({
  id: row.id,
  appId: ext.appId,
  environmentId: ext.environmentId,
  domain: row.domain,
  status: row.status,
  sslStatus: row.sslStatus,
  provider: ext.provider,
  cloudAccountId: ext.cloudAccountId,
  zoneId: ext.zoneId,
  recordId: ext.recordId,
  // once we published the record ourselves there is nothing for the user to do
  record: ext.provider === 'manual' ? ((row.verificationRecord as DnsRecord | null) ?? null) : null,
  target: ext.target,
  routing: (ext.routing ?? {}) as Record<string, unknown>,
  acmeState: ext.acmeState,
  certExpiresAt: ext.certExpiresAt,
  lastCheckAt: ext.lastCheckAt,
  lastError: ext.lastError,
  createdAt: row.createdAt,
})

// ---- reading -------------------------------------------------------------------------------

export async function listDomains(app: ApplicationRow): Promise<DomainView[]> {
  const rows = await db
    .select({ domain: domains, ext: appDomainsExt })
    .from(appDomainsExt)
    .innerJoin(domains, eq(domains.id, appDomainsExt.domainId))
    .where(and(eq(appDomainsExt.appId, app.id), eq(appDomainsExt.workspaceId, app.workspaceId)))
    .orderBy(asc(domains.domain))
  return rows.map((r) => view(r.domain, r.ext))
}

export async function loadDomain(app: ApplicationRow, domainId: string): Promise<{ row: DomainRow; ext: DomainExtRow }> {
  const [hit] = await db
    .select({ domain: domains, ext: appDomainsExt })
    .from(appDomainsExt)
    .innerJoin(domains, eq(domains.id, appDomainsExt.domainId))
    .where(
      and(
        eq(appDomainsExt.domainId, domainId),
        eq(appDomainsExt.appId, app.id),
        eq(appDomainsExt.workspaceId, app.workspaceId),
      ),
    )
    .limit(1)
  if (!hit) throw errors.notFound('domain', domainId)
  return { row: hit.domain, ext: hit.ext }
}

// ---- routing (Service + Ingress) -------------------------------------------------------------

export interface RoutingResult {
  kind: 'ingress' | 'manual'
  namespace?: string
  name?: string
  service?: string
  port?: number
  /** load-balancer hostname or IP the DNS record must point at */
  address: string
  /** cert-manager is expected to fill this secret */
  tlsSecret?: string
  error?: string
}

const kubeFor = async (ctx: AppDeployContext) =>
  kubeClientFor(ctx.target, (await vault.getAll('deployment', ctx.target.id)) as TargetSecrets)

export const tlsSecretFor = (name: string): string => `${name}-tls`

/**
 * The backend the Ingress points at. The deploy driver patches an existing
 * Deployment, so its labels are the only selector we can trust — inventing one
 * would produce an Ingress that resolves to no endpoints.
 */
async function ensureService(kc: Awaited<ReturnType<typeof kubeFor>>, ctx: AppDeployContext): Promise<string> {
  const core = kc.makeApiClient(CoreV1Api)
  const name = ctx.deploymentName
  const existing = await core.readNamespacedService({ name, namespace: ctx.namespace }).catch(() => null)
  if (existing) return name

  const deployment = await kc
    .makeApiClient(AppsV1Api)
    .readNamespacedDeployment({ name: ctx.deploymentName, namespace: ctx.namespace })
  const selector = deployment.spec?.selector?.matchLabels
  if (!selector || Object.keys(selector).length === 0) {
    throw errors.conflict('no_selector', `Deployment ${name} has no label selector to route traffic with`)
  }
  const body: V1Service = {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: { name, namespace: ctx.namespace, labels: { 'app.kubernetes.io/managed-by': 'ibrahim' } },
    spec: {
      type: 'ClusterIP',
      selector,
      ports: [{ name: 'http', port: ctx.port, targetPort: ctx.port, protocol: 'TCP' }],
    },
  }
  await core.createNamespacedService({ namespace: ctx.namespace, body })
  return name
}

/**
 * KUBERNETES.md §28 CS1 — class and TLS come from the TARGET (env as the
 * default), so two clusters with different controllers can both be expressed.
 * Only `acme` writes a `tls` block: with `external` something in front of the
 * cluster terminates HTTPS, and with `certificate` the controller's default
 * certificate answers — a `tls` entry naming a Secret nobody fills would make
 * the controller serve its self-signed fallback instead.
 */
export function ingressManifest(ctx: AppDeployContext, hosts: string[], serviceName: string): V1Ingress {
  const secretName = tlsSecretFor(ctx.deploymentName)
  const routing = routingFor(ctx.target.config)
  const issuer = routing.tlsMode === 'acme' ? routing.clusterIssuer : ''
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'Ingress',
    metadata: {
      name: ctx.deploymentName,
      namespace: ctx.namespace,
      labels: { 'app.kubernetes.io/managed-by': 'ibrahim' },
      // ingress-shim: cert-manager watches this annotation and issues for the
      // hosts in `tls`. No Certificate CR is written by hand — one owner.
      annotations: issuer ? { 'cert-manager.io/cluster-issuer': issuer } : {},
    },
    spec: {
      ...(routing.ingressClass ? { ingressClassName: routing.ingressClass } : {}),
      ...(issuer ? { tls: [{ hosts, secretName }] } : {}),
      rules: hosts.map((host) => ({
        host,
        http: {
          paths: [
            {
              path: '/',
              pathType: 'Prefix',
              backend: { service: { name: serviceName, port: { number: ctx.port } } },
            },
          ],
        },
      })),
    },
  }
}

/**
 * Create or update the Ingress carrying every hostname this app owns on this
 * target. Called with the FULL host list, never a delta: an Ingress rewritten
 * from one host would silently drop the others.
 */
/**
 * Where DNS should point. A stated address on the target wins: a load balancer
 * made outside the cluster is invisible to it, so the Ingress would report
 * nothing, or a node's private address. Otherwise the Ingress's own status.
 */
function entryAddressOf(ctx: AppDeployContext, ingress: V1Ingress | null | undefined): string {
  const stated = routingFor(ctx.target.config).entryAddress
  if (stated) return stated
  const lb = ingress?.status?.loadBalancer?.ingress?.[0]
  return lb?.hostname ?? lb?.ip ?? ''
}

export async function ensureRouting(ctx: AppDeployContext, hosts: string[]): Promise<RoutingResult> {
  if (ctx.target.type !== 'kubernetes') {
    return {
      kind: 'manual',
      address: '',
      error: `Routing for a ${ctx.target.type} target is configured on the host — point the domain at it yourself.`,
    }
  }
  const kc = await kubeFor(ctx)
  const serviceName = await ensureService(kc, ctx)
  const networking = kc.makeApiClient(NetworkingV1Api)
  const body = ingressManifest(ctx, hosts, serviceName)

  let ingress: V1Ingress
  try {
    ingress = await networking.createNamespacedIngress({ namespace: ctx.namespace, body })
  } catch (err) {
    // only "already exists" means replace. Anything else (forbidden, a rejected
    // spec) is the real answer, and replacing would bury it under a 404.
    const code = (err as { code?: number; statusCode?: number }).code ?? (err as { statusCode?: number }).statusCode
    if (code !== 409) throw new Error(k8sMessage(err))
    ingress = await networking.replaceNamespacedIngress({
      name: ctx.deploymentName,
      namespace: ctx.namespace,
      body,
    })
  }

  return {
    kind: 'ingress',
    namespace: ctx.namespace,
    name: ctx.deploymentName,
    service: serviceName,
    port: ctx.port,
    // an IP takes a moment to be assigned; the check job reads it again later
    address: entryAddressOf(ctx, ingress),
    tlsSecret: tlsSecretFor(ctx.deploymentName),
  }
}

const k8sMessage = (err: unknown): string => {
  const e = err as { body?: unknown; message?: string }
  if (typeof e?.body === 'string') {
    try {
      const parsed = JSON.parse(e.body) as { message?: string }
      if (parsed.message) return parsed.message
    } catch {
      return e.body.slice(0, 300)
    }
  }
  if (e?.body && typeof e.body === 'object' && 'message' in e.body) return String((e.body as { message: unknown }).message)
  return e?.message ?? 'unknown error'
}

/**
 * Make the cluster agree with the domain list, and say so when it cannot.
 *
 * Adding a domain writes the Ingress once, and that write can fail — the
 * workload is not there yet, the kubeconfig may not create Ingresses — while the
 * domain row is kept so it can be retried. Nothing retried it: the check loop
 * only RE-READ the address, so such a domain sat in the application reading
 * "waiting for DNS" with no route on the cluster for DNS to ever lead to. The
 * loop now compares the Ingress's hosts with the ones the application owns and
 * rewrites it when they differ, and a failure is returned instead of swallowed.
 */
async function syncRouting(ctx: AppDeployContext, hosts: string[]): Promise<{ address: string; error: string | null }> {
  if (ctx.target.type !== 'kubernetes') return { address: '', error: null }
  try {
    const kc = await kubeFor(ctx)
    const ingress = await kc
      .makeApiClient(NetworkingV1Api)
      .readNamespacedIngress({ name: ctx.deploymentName, namespace: ctx.namespace })
      .catch(() => null)
    const routed = new Set((ingress?.spec?.rules ?? []).map((r) => r.host).filter(Boolean))
    const inSync = ingress !== null && hosts.length === routed.size && hosts.every((h) => routed.has(h))
    if (!inSync) {
      const result = await ensureRouting(ctx, hosts)
      return { address: result.address, error: result.error ?? null }
    }
    return { address: entryAddressOf(ctx, ingress), error: null }
  } catch (err) {
    return { address: '', error: k8sMessage(err) }
  }
}

// ---- DNS -------------------------------------------------------------------------------------

const isIpv4 = (value: string): boolean => /^\d{1,3}(\.\d{1,3}){3}$/.test(value)

export function recordFor(domain: string, target: string): DnsRecord {
  return isIpv4(target)
    ? { type: 'A', name: domain, value: target }
    : { type: 'CNAME', name: domain, value: target || 'pending' }
}

export interface DnsCheck {
  ok: boolean
  message: string
  observed: string[]
}

/**
 * Does the hostname resolve to us? Two ways count, because both are correct in
 * the wild: a CNAME straight at our address, or A records that match the ones
 * our address resolves to (what a flattened apex CNAME looks like from outside).
 */
export async function checkDns(domain: string, target: string): Promise<DnsCheck> {
  if (!target) {
    return { ok: false, message: 'Waiting for the load balancer to get an address', observed: [] }
  }
  const observed: string[] = []
  try {
    const cnames = await dns.resolveCname(domain).catch(() => [] as string[])
    observed.push(...cnames)
    if (cnames.some((c) => normalizeDomain(c) === normalizeDomain(target))) {
      return { ok: true, message: 'CNAME points here', observed }
    }

    const [addresses, targetAddresses] = await Promise.all([
      dns.resolve4(domain).catch(() => [] as string[]),
      isIpv4(target) ? Promise.resolve([target]) : dns.resolve4(target).catch(() => [] as string[]),
    ])
    observed.push(...addresses)
    if (addresses.length > 0 && targetAddresses.some((ip) => addresses.includes(ip))) {
      return { ok: true, message: 'Address record points here', observed }
    }
    if (observed.length === 0) {
      return { ok: false, message: 'No DNS record found yet', observed }
    }
    return { ok: false, message: `Resolves to ${observed.slice(0, 3).join(', ')}, not ${target}`, observed }
  } catch (err) {
    return { ok: false, message: (err as Error).message, observed }
  }
}

// ---- cloudflare -------------------------------------------------------------------------------
//
// CLOUDFLARE C1 moved the transport into `modules/cloudflare/client.ts`, which is
// now the single Cloudflare fetch path in the codebase (retry budget, read cache
// and error mapping all live there). What stays here is only what is specific to
// publishing an app's record. The error CODES this path used to raise are
// preserved deliberately — `/apps/[id]/domains` is written against them.

/** Resolve the account, keeping this path's own error codes on the way. */
async function cloudflareRef(workspaceId: string, cloudAccountId: string): Promise<CloudflareAccountRef> {
  return resolveCloudflareAccount(workspaceId, cloudAccountId)
}

/** Cloudflare transport failures surface here as `dns_provider_error`, as before. */
async function asDnsProviderError<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call()
  } catch (err) {
    if (err instanceof AppError && err.code.startsWith('cloudflare_')) {
      throw errors.badRequest('dns_provider_error', err.message)
    }
    throw err
  }
}

/** Idempotent: an existing record for the same name is updated, never duplicated. */
async function publishCloudflareRecord(
  workspaceId: string,
  cloudAccountId: string,
  record: DnsRecord,
): Promise<{ zoneId: string; recordId: string }> {
  const ref = await cloudflareRef(workspaceId, cloudAccountId)

  const zone = await asDnsProviderError(() => zoneForHostname(ref, record.name))
  if (!zone) {
    throw errors.badRequest(
      'zone_not_found',
      `This Cloudflare account has no zone covering ${record.name}. Add the zone, or publish the record yourself.`,
    )
  }

  return asDnsProviderError(async () => {
    const existing = await cfFetch<{ id: string }[]>(
      ref.ctx,
      `/zones/${zone.id}/dns_records?name=${encodeURIComponent(record.name)}&type=${record.type}`,
    )
    // proxied=false: an orange-cloud record terminates TLS at Cloudflare, and the
    // ACME HTTP-01 challenge we just asked cert-manager for would never arrive.
    // The DNS screen refuses to flip this on for exactly this reason (dns.ts).
    const body = { type: record.type, name: record.name, content: record.value, ttl: 60, proxied: false }
    const hit = existing.result?.[0]
    const result = hit
      ? await cfFetch<{ id: string }>(ref.ctx, `/zones/${zone.id}/dns_records/${hit.id}`, { method: 'PUT', body })
      : await cfFetch<{ id: string }>(ref.ctx, `/zones/${zone.id}/dns_records`, { method: 'POST', body })
    await invalidateAccountCache(ref.ctx.accountId)
    return { zoneId: zone.id, recordId: result.result.id }
  })
}

async function deleteCloudflareRecord(workspaceId: string, ext: DomainExtRow): Promise<void> {
  if (!ext.cloudAccountId || !ext.zoneId || !ext.recordId) return
  const ref = await cloudflareRef(workspaceId, ext.cloudAccountId)
  await asDnsProviderError(async () => {
    await cfFetch(ref.ctx, `/zones/${ext.zoneId}/dns_records/${ext.recordId}`, { method: 'DELETE' })
    await invalidateAccountCache(ref.ctx.accountId)
  })
}

// ---- certificates -----------------------------------------------------------------------------

interface CertificateStatus {
  state: DomainExtRow['acmeState']
  expiresAt: string | null
  message: string | null
}

/**
 * Read cert-manager's own answer. We never write the `Certificate` — ingress-shim
 * owns it — so a missing CRD means "no cert-manager here", which is a supported
 * state with an honest label, not an error.
 */
export async function readCertificate(ctx: AppDeployContext): Promise<CertificateStatus> {
  if (ctx.target.type !== 'kubernetes') {
    return { state: 'unsupported', expiresAt: null, message: 'No ACME issuer is configured for this platform' }
  }
  const routing = routingFor(ctx.target.config)
  if (routing.tlsMode !== 'acme') {
    const message =
      routing.tlsMode === 'external'
        ? 'HTTPS is handled in front of the cluster (Cloudflare or a load balancer)'
        : routing.tlsMode === 'certificate'
          ? "HTTPS uses the ingress controller's default certificate"
          : 'No ACME issuer is configured for this target'
    return { state: 'unsupported', expiresAt: null, message }
  }
  try {
    const kc = await kubeFor(ctx)
    const custom = kc.makeApiClient(CustomObjectsApi)
    const cert = (await custom.getNamespacedCustomObject({
      group: 'cert-manager.io',
      version: 'v1',
      namespace: ctx.namespace,
      plural: 'certificates',
      name: tlsSecretFor(ctx.deploymentName),
    })) as {
      status?: { notAfter?: string; conditions?: { type: string; status: string; message?: string }[] }
    }
    const ready = cert.status?.conditions?.find((c) => c.type === 'Ready')
    const failed = cert.status?.conditions?.find((c) => c.type === 'Issuing' && c.status === 'False')
    if (ready?.status === 'True') {
      return { state: 'issued', expiresAt: cert.status?.notAfter ?? null, message: null }
    }
    return {
      state: failed ? 'failed' : 'pending',
      expiresAt: cert.status?.notAfter ?? null,
      message: ready?.message ?? failed?.message ?? null,
    }
  } catch {
    // 404 on the CRD or the object: cert-manager is not managing this host
    return { state: 'unsupported', expiresAt: null, message: 'cert-manager is not installed on this cluster' }
  }
}

// ---- which provider holds this name ------------------------------------------------------------

export interface DnsDetection {
  /** `cloudflare` only when a connected account really has a zone covering the name */
  provider: DomainExtRow['provider']
  cloudAccountId: string | null
  accountName: string | null
  zone: string | null
  /** connected accounts that could not be asked — "not found" must not hide "could not look" */
  unreadable: Array<{ name: string; reason: string }>
}

/**
 * Find the connected Cloudflare account whose zone covers a hostname, so nobody
 * has to answer "manual or Cloudflare, and which account" for a fact the server
 * can look up. The longest matching zone wins across accounts.
 */
export async function detectDnsProvider(workspaceId: string, input: string): Promise<DnsDetection> {
  const domain = normalizeDomain(input)
  assertValidDomain(domain)
  const none: DnsDetection = { provider: 'manual', cloudAccountId: null, accountName: null, zone: null, unreadable: [] }
  let best: { account: { id: string; name: string }; zone: string } | null = null
  for (const account of await listCloudflareAccounts(workspaceId)) {
    try {
      const ref = await resolveCloudflareAccount(workspaceId, account.id)
      const zone = await zoneForHostname(ref, domain)
      if (zone && (!best || zone.name.length > best.zone.length)) best = { account, zone: zone.name }
    } catch (err) {
      none.unreadable.push({ name: account.name, reason: (err as Error).message })
    }
  }
  if (!best) return none
  return { ...none, provider: 'cloudflare', cloudAccountId: best.account.id, accountName: best.account.name, zone: best.zone }
}

// ---- mutations ---------------------------------------------------------------------------------

export interface AddDomainInput {
  app: ApplicationRow
  environment: AppEnvironmentRow
  domain: string
  provider: DomainExtRow['provider']
  cloudAccountId?: string | null
  actorId: string | null
}

/**
 * Add a hostname: route it, publish (or print) its record, then hand it to the
 * check loop. Nothing here waits for DNS — propagation is minutes to hours, and
 * a request that blocks on it is a request that times out.
 */
export async function addDomain(input: AddDomainInput): Promise<DomainView> {
  const domain = normalizeDomain(input.domain)
  assertValidDomain(domain)
  if (input.provider === 'cloudflare' && !input.cloudAccountId) {
    throw errors.badRequest('account_required', 'Pick the Cloudflare account that owns this zone')
  }

  const [taken] = await db.select({ id: domains.id }).from(domains).where(eq(domains.domain, domain)).limit(1)
  if (taken) throw errors.conflict('domain_taken', `${domain} is already registered on this platform`)

  const ctx = await resolveAppTarget(input.app, input.environment)
  const existing = await listDomains(input.app)
  const routing = await ensureRouting(ctx, [...existing.map((d) => d.domain), domain]).catch((err: Error) => ({
    kind: 'manual' as const,
    address: '',
    error: err.message,
  }))
  const record = recordFor(domain, routing.address)

  const [row] = await db
    .insert(domains)
    .values({
      workspaceId: input.app.workspaceId,
      projectId: input.app.projectId,
      domain,
      branch: input.environment.branchPattern,
      status: 'pending',
      sslStatus: 'pending',
      verificationRecord: record,
      createdBy: input.actorId,
    })
    .returning()
  if (!row) throw errors.internal('domain insert failed')

  let published: { zoneId: string; recordId: string } | null = null
  let lastError = routing.error ?? null
  if (input.provider === 'cloudflare' && routing.address) {
    try {
      published = await publishCloudflareRecord(input.app.workspaceId, input.cloudAccountId!, record)
    } catch (err) {
      // the domain row stays — the user can retry or publish it by hand
      lastError = (err as Error).message
    }
  }

  const [ext] = await db
    .insert(appDomainsExt)
    .values({
      workspaceId: input.app.workspaceId,
      domainId: row.id,
      appId: input.app.id,
      environmentId: input.environment.id,
      provider: input.provider,
      cloudAccountId: input.cloudAccountId ?? null,
      zoneId: published?.zoneId ?? null,
      recordId: published?.recordId ?? null,
      target: routing.address,
      routing: routing as unknown as Record<string, unknown>,
      acmeState: 'none',
      lastError,
    })
    .returning()
  if (!ext) throw errors.internal('domain extension insert failed')

  // first check immediately: a record we just published often resolves at once
  return verifyDomain(input.app, row.id).catch(() => view(row, ext))
}

/**
 * One DNS + certificate check. Called by the "Check now" button and by the
 * scheduled sweep — same code, so the button can never report something the
 * background loop would not.
 */
export async function verifyDomain(app: ApplicationRow, domainId: string): Promise<DomainView> {
  const { row, ext } = await loadDomain(app, domainId)
  const environment = ext.environmentId ? await environmentOf(app, ext.environmentId) : null
  let target = ext.target
  let routing = (ext.routing ?? {}) as Record<string, unknown>
  let cert: CertificateStatus = { state: ext.acmeState, expiresAt: ext.certExpiresAt, message: null }
  let ctx: AppDeployContext | null = null
  let routingError: string | null = null

  if (environment) {
    ctx = await resolveAppTarget(app, environment).catch(() => null)
    if (ctx) {
      // re-assert the route, then read its address: the load balancer may only
      // have got one after the domain was added, and the Ingress may never have
      // been written at all
      const hosts = (await listDomains(app)).map((d) => d.domain)
      const synced = await syncRouting(ctx, hosts)
      routingError = synced.error
      if (synced.address && synced.address !== target) {
        target = synced.address
        routing = { ...routing, address: synced.address }
      }
      if (routing.error && !synced.error) {
        const { error: _cleared, ...rest } = routing
        routing = rest
      }
    }
  }

  // the record could not be published when the domain was added (no address
  // yet, or the provider refused), or the address has moved since: publish it
  // now, so "add it for me" does not quietly depend on timing
  let published: { zoneId: string; recordId: string } | null = null
  let publishError: string | null = null
  if (ext.provider === 'cloudflare' && ext.cloudAccountId && target && (!ext.recordId || target !== ext.target)) {
    try {
      published = await publishCloudflareRecord(app.workspaceId, ext.cloudAccountId, recordFor(row.domain, target))
    } catch (err) {
      publishError = (err as Error).message
    }
  }

  const check = await checkDns(row.domain, target)
  // a domain that resolved once and stopped is an error, not a fresh "pending"
  const status: DomainRow['status'] = check.ok ? 'active' : row.status === 'active' ? 'error' : 'pending'

  if (check.ok && ctx) cert = await readCertificate(ctx)

  const sslStatus: DomainRow['sslStatus'] =
    cert.state === 'issued' ? 'issued' : cert.state === 'failed' ? 'failed' : 'pending'

  const [updatedRow] = await db
    .update(domains)
    .set({ status, sslStatus, verificationRecord: recordFor(row.domain, target) })
    .where(eq(domains.id, row.id))
    .returning()

  const [updatedExt] = await db
    .update(appDomainsExt)
    .set({
      target,
      routing,
      ...(published ? { zoneId: published.zoneId, recordId: published.recordId } : {}),
      acmeState: cert.state,
      certExpiresAt: cert.expiresAt,
      lastCheckAt: new Date().toISOString(),
      // a route that could not be written outranks the DNS message: until it
      // exists, publishing the record leads nowhere
      lastError: routingError
        ? `The route could not be written to the cluster: ${routingError}`
        : check.ok
          ? (cert.message ?? null)
          : publishError
            ? `The DNS record could not be published: ${publishError}`
            : check.message,
      attempts: check.ok ? 0 : ext.attempts + 1,
    })
    .where(eq(appDomainsExt.id, ext.id))
    .returning()

  return view(updatedRow ?? row, updatedExt ?? ext)
}

async function environmentOf(app: ApplicationRow, environmentId: string): Promise<AppEnvironmentRow | null> {
  const [row] = await db
    .select()
    .from(appEnvironments)
    .where(and(eq(appEnvironments.id, environmentId), eq(appEnvironments.appId, app.id)))
    .limit(1)
  return row ?? null
}

/**
 * Remove a hostname: drop the record we published, take the host off the
 * Ingress, then delete the rows. A record the user wrote by hand is left alone —
 * we only clean up what we created.
 */
export async function removeDomain(app: ApplicationRow, domainId: string): Promise<void> {
  const { row, ext } = await loadDomain(app, domainId)
  if (ext.provider === 'cloudflare') {
    await deleteCloudflareRecord(app.workspaceId, ext).catch(() => undefined)
  }

  const environment = ext.environmentId ? await environmentOf(app, ext.environmentId) : null
  if (environment) {
    const ctx = await resolveAppTarget(app, environment).catch(() => null)
    if (ctx) {
      const remaining = (await listDomains(app)).filter((d) => d.id !== row.id).map((d) => d.domain)
      if (remaining.length > 0) await ensureRouting(ctx, remaining).catch(() => undefined)
      else await deleteIngress(ctx).catch(() => undefined)
    }
  }

  await db.delete(appDomainsExt).where(eq(appDomainsExt.id, ext.id))
  await db.delete(domains).where(eq(domains.id, row.id))
}

async function deleteIngress(ctx: AppDeployContext): Promise<void> {
  if (ctx.target.type !== 'kubernetes') return
  const kc = await kubeFor(ctx)
  await kc.makeApiClient(NetworkingV1Api).deleteNamespacedIngress({ name: ctx.deploymentName, namespace: ctx.namespace })
}

// ---- the sweep ---------------------------------------------------------------------------------

/**
 * One pass of the background check (§17: "goes green on its own").
 *
 * Backoff is by attempt count rather than a per-domain schedule: the tick runs
 * on a fixed interval and skips rows it checked too recently, so one queue job
 * covers the whole fleet and a slow provider cannot starve the rest.
 */
export async function runDomainCheckTick(now = Date.now()): Promise<{ checked: number; active: number }> {
  const rows = await db
    .select({ ext: appDomainsExt, domain: domains })
    .from(appDomainsExt)
    .innerJoin(domains, eq(domains.id, appDomainsExt.domainId))
    .orderBy(asc(appDomainsExt.lastCheckAt))
    .limit(200)

  const due = rows.filter(({ ext, domain }) => {
    if (!ext.lastCheckAt) return true
    const since = now - new Date(ext.lastCheckAt).getTime()
    // active domains are re-checked hourly (certificate expiry, a pulled record);
    // pending ones back off from the base interval up to an hour
    if (domain.status === 'active') return since > 3_600_000
    const backoff = Math.min(config.APP_DOMAIN_CHECK_INTERVAL_MS * 2 ** Math.min(ext.attempts, 5), 3_600_000)
    return since > backoff
  })
  if (due.length === 0) return { checked: 0, active: 0 }

  const appRows = await db
    .select()
    .from(applications)
    .where(inArray(applications.id, [...new Set(due.map((r) => r.ext.appId))]))
  const appById = new Map(appRows.map((a) => [a.id, a]))

  let active = 0
  for (const { ext } of due) {
    const app = appById.get(ext.appId)
    if (!app) continue
    const result = await verifyDomain(app, ext.domainId).catch(() => null)
    if (result?.status === 'active') active += 1
  }
  return { checked: due.length, active }
}
