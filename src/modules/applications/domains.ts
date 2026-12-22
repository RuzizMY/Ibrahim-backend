import { createHash } from 'node:crypto'
import { promises as dns } from 'node:dns'
import {
  AppsV1Api,
  CoreV1Api,
  CustomObjectsApi,
  DiscoveryV1Api,
  NetworkingV1Api,
  type V1Ingress,
  type V1Service,
} from '@kubernetes/client-node'
import { and, asc, eq, inArray, ne } from 'drizzle-orm'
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
import { albEntryAddress } from '../deployments/traffic-router.js'
import { kubeClientFor } from '../deployments/drivers.js'
import { routingFor } from '../deployments/routing-config.js'
import type { TargetSecrets } from '../deployments/schemas.js'
import { resolveAppTarget, type AppDeployContext, type ApplicationRow, type AppEnvironmentRow } from './service.js'
import { PRIMARY_SLOT } from './env-workload.js'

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
 *
 * **Shared hostnames.** A domain may carry a path prefix: `api.example.com` +
 * `/service-a` for one application, `/service-b` for the next. Each row is still
 * one application's; what is unique is the pair. Whole-hostname domains keep
 * the one Ingress they always had; every distinct prefix gets an Ingress of its
 * own, because stripping the prefix is per-Ingress on both controllers we know.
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

/** One or more `/segment`s of URL-safe characters: nothing a controller could read as a pattern. */
const PATH_PREFIX_RE = /^(\/[A-Za-z0-9._~-]+)+$/

/** `''` is the whole hostname. `service-a/`, `/service-a` and `/service-a/` are all `/service-a`. */
export function normalizePathPrefix(input: string | null | undefined): string {
  const trimmed = (input ?? '').trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

export function assertValidPathPrefix(prefix: string): void {
  if (!prefix) return
  const dots = prefix.split('/').some((segment) => segment === '.' || segment === '..')
  if (prefix.length > 200 || dots || !PATH_PREFIX_RE.test(prefix)) {
    throw errors.badRequest(
      'invalid_path_prefix',
      `"${prefix}" is not a usable path: write it like /service-a, with letters, digits, ".", "_", "~" and "-" only`,
    )
  }
}

/** `api.example.com/service-a` typed into the domain box means the same as filling both. */
export function splitDomainInput(domain: string, pathPrefix?: string | null): { domain: string; pathPrefix: string } {
  const raw = domain.trim()
  const slash = raw.indexOf('/')
  const host = slash === -1 ? raw : raw.slice(0, slash)
  const typed = slash === -1 ? '' : raw.slice(slash)
  return { domain: normalizeDomain(host), pathPrefix: normalizePathPrefix(pathPrefix?.trim() ? pathPrefix : typed) }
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
  /** `''` = the whole hostname; otherwise the path this application answers on */
  pathPrefix: string
  stripPrefix: boolean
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
  /** DNS → Ingress → Service → App as of the last check; empty until there has been one */
  steps: RouteStep[]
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
  pathPrefix: row.pathPrefix,
  stripPrefix: ext.stripPrefix,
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
  steps: stepsOf(ext.routing),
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
    .orderBy(asc(domains.domain), asc(domains.pathPrefix))
  return rows.map((r) => view(r.domain, r.ext))
}

/** What one Ingress answers for: a workload on a target. Two environments share one only when they share the workload. */
export const workloadKeyOf = (ctx: Pick<AppDeployContext, 'target' | 'namespace' | 'deploymentName'>): string =>
  `${ctx.target.id}\u0000${ctx.namespace}\u0000${ctx.deploymentName}`

/**
 * The domains whose traffic belongs to ONE workload. Every environment of an
 * application has its own workload (env-workload.ts), so writing every domain
 * of the app into the Ingress being synced put the staging hostname on the
 * production Ingress (and, once staging had an Ingress of its own, the
 * production hostname on both). A domain with no environment is production's,
 * which is what it meant before domains were bound to one.
 */
export function domainsOnWorkload(
  all: DomainView[],
  keyOfEnvironment: ReadonlyMap<string, string>,
  primaryEnvironmentId: string | null,
  key: string,
): DomainView[] {
  return all.filter((d) => {
    const envId = d.environmentId ?? primaryEnvironmentId
    return envId !== null && keyOfEnvironment.get(envId) === key
  })
}

interface AppWorkloads {
  all: DomainView[]
  /** environment id → workload key */
  keys: Map<string, string>
  /** one resolved context per distinct workload */
  contexts: Map<string, AppDeployContext>
  primary: string | null
}

async function appWorkloads(app: ApplicationRow): Promise<AppWorkloads> {
  const [all, envs] = await Promise.all([
    listDomains(app),
    db.select().from(appEnvironments).where(eq(appEnvironments.appId, app.id)),
  ])
  const keys = new Map<string, string>()
  const contexts = new Map<string, AppDeployContext>()
  for (const env of envs) {
    const envCtx = await resolveAppTarget(app, env).catch(() => null)
    if (!envCtx) continue
    const key = workloadKeyOf(envCtx)
    keys.set(env.id, key)
    if (!contexts.has(key)) contexts.set(key, envCtx)
  }
  return { all, keys, contexts, primary: envs.find((e) => e.slot === PRIMARY_SLOT)?.id ?? null }
}

async function routesForWorkload(app: ApplicationRow, ctx: AppDeployContext, exclude?: string): Promise<AppRoute[]> {
  const w = await appWorkloads(app)
  return domainsOnWorkload(w.all, w.keys, w.primary, workloadKeyOf(ctx))
    .filter((d) => d.id !== exclude)
    .map(routeOf)
}

/**
 * Make EVERY environment's Ingress agree with the domains bound to it. Syncing
 * only the workload a domain belongs to is not enough: an environment that no
 * longer owns a domain is never visited, so a hostname it claimed before (the
 * pre-split shared Ingress, or a domain moved between environments) would stay
 * on its Ingress forever and the controller would keep picking between two
 * backends. Called by the domain check and after every healthy deploy.
 */
export async function syncAppRouting(app: ApplicationRow): Promise<Map<string, { address: string; error: string | null }>> {
  const w = await appWorkloads(app)
  const out = new Map<string, { address: string; error: string | null }>()
  for (const [key, ctx] of w.contexts) {
    const routes = domainsOnWorkload(w.all, w.keys, w.primary, key).map(routeOf)
    out.set(key, await syncRouting(ctx, routes))
  }
  return out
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

/** One thing the cluster must answer for an app: a hostname, optionally narrowed to a path. */
export interface AppRoute {
  host: string
  /** `''` = the whole hostname */
  pathPrefix: string
  stripPrefix: boolean
}

export const routeOf = (d: Pick<DomainView, 'domain' | 'pathPrefix' | 'stripPrefix'>): AppRoute => ({
  host: d.domain,
  pathPrefix: d.pathPrefix,
  stripPrefix: d.pathPrefix ? d.stripPrefix : false,
})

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
 * The certificate of a hostname applications share by path. Named after the
 * HOST, so ten applications in one namespace ask for one certificate between
 * them: ten Secrets named after ten apps would be ten identical orders, and
 * Let's Encrypt stops issuing the same name set after five in a week.
 * ingress-shim creates the Certificate for the first Ingress naming the Secret
 * and leaves it alone for the rest.
 */
export const hostTlsSecretFor = (host: string): string => `${host}-tls`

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

export type IngressController = 'traefik' | 'ingress-nginx' | 'other'

/**
 * Read off the IngressClass's `spec.controller`, falling back to the class name
 * when the cluster would not list its classes. `nginx.org` (NGINX Inc.) is
 * `other` on purpose: it does not read the community controller's annotations.
 */
export function controllerKind(controller: string, className: string): IngressController {
  const c = controller.toLowerCase()
  if (c.includes('traefik')) return 'traefik'
  if (c.includes('k8s.io/ingress-nginx')) return 'ingress-nginx'
  if (c) return 'other'
  const name = className.toLowerCase()
  return name.includes('traefik') ? 'traefik' : name.includes('nginx') ? 'ingress-nginx' : 'other'
}

async function ingressControllerOf(kc: Awaited<ReturnType<typeof kubeFor>>, className: string): Promise<IngressController> {
  const classes = await kc
    .makeApiClient(NetworkingV1Api)
    .listIngressClass()
    .then((r) => r.items)
    .catch(() => [])
  const used = className
    ? classes.find((c) => c.metadata?.name === className)
    : (classes.find((c) => c.metadata?.annotations?.['ingressclass.kubernetes.io/is-default-class'] === 'true') ??
      (classes.length === 1 ? classes[0] : undefined))
  return controllerKind(used?.spec?.controller ?? '', className || (used?.metadata?.name ?? ''))
}

/** on every per-path Ingress, so the ones a removed domain leaves behind can be found */
const ROUTE_OF_LABEL = 'ibrahim.io/route-of'

/** Stable per (prefix, strip): the name alone says whether an Ingress is still wanted. */
export const pathIngressName = (deploymentName: string, pathPrefix: string, stripPrefix: boolean): string =>
  `${deploymentName}-path-${createHash('sha256').update(`${pathPrefix}\n${stripPrefix}`).digest('hex').slice(0, 8)}`

export interface TraefikMiddleware {
  apiVersion: 'traefik.io/v1alpha1'
  kind: 'Middleware'
  metadata: { name: string; namespace: string; labels: Record<string, string> }
  spec: { stripPrefix: { prefixes: string[] } }
}

/**
 * The Ingresses for an app's path-prefixed routes — one per distinct prefix.
 *
 * Not folded into the app's main Ingress because stripping is an annotation,
 * and an annotation covers every rule of its Ingress: the whole-hostname
 * domains beside it would be rewritten too.
 *
 * - Traefik strips with a `Middleware` the Ingress names.
 * - ingress-nginx strips with `rewrite-target`, which needs the path as a regex
 *   with the remainder captured. `(/|$)` keeps `/service-a` from also answering
 *   `/service-abc`.
 * - anything else cannot strip, and says so rather than route the app requests
 *   it has no handler for.
 */
export function pathRouteManifests(
  ctx: AppDeployContext,
  routes: AppRoute[],
  serviceName: string,
  controller: IngressController,
): { ingresses: V1Ingress[]; middlewares: TraefikMiddleware[] } {
  const routing = routingFor(ctx.target.config)
  const issuer = routing.tlsMode === 'acme' ? routing.clusterIssuer : ''
  const labels = { 'app.kubernetes.io/managed-by': 'ibrahim', [ROUTE_OF_LABEL]: ctx.deploymentName }

  const groups = new Map<string, { pathPrefix: string; stripPrefix: boolean; hosts: string[] }>()
  for (const route of routes) {
    if (!route.pathPrefix) continue
    const name = pathIngressName(ctx.deploymentName, route.pathPrefix, route.stripPrefix)
    const group = groups.get(name) ?? { pathPrefix: route.pathPrefix, stripPrefix: route.stripPrefix, hosts: [] }
    if (!group.hosts.includes(route.host)) group.hosts.push(route.host)
    groups.set(name, group)
  }

  const ingresses: V1Ingress[] = []
  const middlewares: TraefikMiddleware[] = []
  for (const [name, group] of groups) {
    if (group.stripPrefix && controller === 'other') {
      throw errors.conflict(
        'strip_unsupported',
        `Removing ${group.pathPrefix} before the request reaches the app needs Traefik or ingress-nginx, and this target's ingress controller is neither. Add the domain without stripping and serve the app under ${group.pathPrefix}.`,
      )
    }
    const rewrite = group.stripPrefix && controller === 'ingress-nginx'
    if (group.stripPrefix && controller === 'traefik') {
      middlewares.push({
        apiVersion: 'traefik.io/v1alpha1',
        kind: 'Middleware',
        metadata: { name, namespace: ctx.namespace, labels },
        spec: { stripPrefix: { prefixes: [group.pathPrefix] } },
      })
    }
    ingresses.push({
      apiVersion: 'networking.k8s.io/v1',
      kind: 'Ingress',
      metadata: {
        name,
        namespace: ctx.namespace,
        labels,
        annotations: {
          ...(issuer ? { 'cert-manager.io/cluster-issuer': issuer } : {}),
          ...(group.stripPrefix && controller === 'traefik'
            ? { 'traefik.ingress.kubernetes.io/router.middlewares': `${ctx.namespace}-${name}@kubernetescrd` }
            : {}),
          ...(rewrite
            ? {
                'nginx.ingress.kubernetes.io/use-regex': 'true',
                'nginx.ingress.kubernetes.io/rewrite-target': '/$2',
              }
            : {}),
        },
      },
      spec: {
        ...(routing.ingressClass ? { ingressClassName: routing.ingressClass } : {}),
        ...(issuer ? { tls: group.hosts.map((host) => ({ hosts: [host], secretName: hostTlsSecretFor(host) })) } : {}),
        rules: group.hosts.map((host) => ({
          host,
          http: {
            paths: [
              {
                path: rewrite ? `${group.pathPrefix.replace(/\./g, '\\.')}(/|$)(.*)` : group.pathPrefix,
                pathType: rewrite ? 'ImplementationSpecific' : 'Prefix',
                backend: { service: { name: serviceName, port: { number: ctx.port } } },
              },
            ],
          },
        })),
      },
    })
  }
  return { ingresses, middlewares }
}

/**
 * Where DNS should point, in order of who knows best:
 *   1. the address stated on the target — somebody typed it, so it wins;
 *   2. the environment's `aws_alb` router — the ALB the deploy already shifts
 *      traffic on, its DNS name read through the router's AWS account;
 *   3. on a cluster, the Ingress's own load-balancer status.
 * A load balancer made outside the cluster is invisible to it, so without 1 or
 * 2 the Ingress would report nothing, or a node's private address.
 */
async function statedOrAlbAddress(ctx: AppDeployContext): Promise<{ address: string; error: string | null }> {
  const stated = routingFor(ctx.target.config).entryAddress
  if (stated) return { address: stated, error: null }
  if (!ctx.workspaceId) return { address: '', error: null }
  const alb = await albEntryAddress(ctx.workspaceId, ctx.trafficRouter)
  return alb ?? { address: '', error: null }
}

/**
 * Off a cluster there is no Ingress to read, so the address is the one the
 * target states or the ALB its router names. With it, DNS (and a Cloudflare
 * record) is published exactly as on a cluster; routing the hostname on the
 * host or the load balancer stays the operator's, because nothing here writes
 * a listener rule or a server block.
 */
async function manualRouting(ctx: AppDeployContext): Promise<RoutingResult> {
  const { address, error } = await statedOrAlbAddress(ctx)
  if (address) return { kind: 'manual', address }
  return {
    kind: 'manual',
    address: '',
    error:
      error ??
      `Routing for a ${ctx.target.type} target is configured on the host. Set the target's public address (Settings → Deploy targets) or an AWS load balancer router on the environment to have DNS published, or point the domain at it yourself.`,
  }
}

const albError = (ctx: AppDeployContext, error: string | undefined): string | null =>
  (ctx.trafficRouter as { type?: string } | null | undefined)?.type === 'aws_alb' ? (error ?? null) : null

async function entryAddressOf(ctx: AppDeployContext, ingress: V1Ingress | null | undefined): Promise<string> {
  // an ALB that cannot be read falls back to what the cluster reports, which is
  // the address this domain had before the router existed
  const { address } = await statedOrAlbAddress(ctx)
  if (address) return address
  const lb = ingress?.status?.loadBalancer?.ingress?.[0]
  return lb?.hostname ?? lb?.ip ?? ''
}

const statusOf = (err: unknown): number | undefined =>
  (err as { code?: number; statusCode?: number }).code ?? (err as { statusCode?: number }).statusCode

async function applyIngress(networking: NetworkingV1Api, body: V1Ingress): Promise<V1Ingress> {
  const namespace = body.metadata!.namespace!
  try {
    return await networking.createNamespacedIngress({ namespace, body })
  } catch (err) {
    // only "already exists" means replace. Anything else (forbidden, a rejected
    // spec) is the real answer, and replacing would bury it under a 404.
    if (statusOf(err) !== 409) throw new Error(k8sMessage(err))
    return networking.replaceNamespacedIngress({ name: body.metadata!.name!, namespace, body })
  }
}

const MIDDLEWARES = { group: 'traefik.io', version: 'v1alpha1', plural: 'middlewares' } as const

/** A name is a hash of its content, so "already exists" is "already right". */
async function ensureMiddleware(custom: CustomObjectsApi, body: TraefikMiddleware): Promise<void> {
  try {
    await custom.createNamespacedCustomObject({ ...MIDDLEWARES, namespace: body.metadata.namespace, body })
  } catch (err) {
    const status = statusOf(err)
    if (status === 409) return
    if (status === 404) {
      throw new Error(
        "Traefik's Middleware resource is not available on this cluster (traefik.io/v1alpha1), so the path prefix cannot be stripped",
      )
    }
    throw new Error(k8sMessage(err))
  }
}

/**
 * Create or update the Ingresses carrying everything this app answers on this
 * target, and remove the ones nothing asks for any more. Called with the FULL
 * route list, never a delta: an Ingress rewritten from one host would silently
 * drop the others.
 */
export async function ensureRouting(ctx: AppDeployContext, routes: AppRoute[]): Promise<RoutingResult> {
  if (ctx.target.type !== 'kubernetes') return manualRouting(ctx)
  const kc = await kubeFor(ctx)
  const networking = kc.makeApiClient(NetworkingV1Api)
  const custom = kc.makeApiClient(CustomObjectsApi)
  const serviceName = routes.length > 0 ? await ensureService(kc, ctx) : ctx.deploymentName
  const rootHosts = routes.filter((r) => !r.pathPrefix).map((r) => r.host)
  const controller = routes.some((r) => r.pathPrefix && r.stripPrefix)
    ? await ingressControllerOf(kc, routingFor(ctx.target.config).ingressClass)
    : 'other'
  const byPath = pathRouteManifests(ctx, routes, serviceName, controller)

  const written: V1Ingress[] = []
  if (rootHosts.length > 0) {
    written.push(await applyIngress(networking, ingressManifest(ctx, rootHosts, serviceName)))
  } else {
    // the last whole-hostname domain is gone. Only an Ingress we wrote goes with
    // it: one somebody made by hand under the app's name is not ours to remove.
    const main = await networking
      .readNamespacedIngress({ name: ctx.deploymentName, namespace: ctx.namespace })
      .catch(() => null)
    if (main?.metadata?.labels?.['app.kubernetes.io/managed-by'] === 'ibrahim') {
      await networking.deleteNamespacedIngress({ name: ctx.deploymentName, namespace: ctx.namespace })
    }
  }
  // the Middleware first: an Ingress naming one that does not exist yet is a
  // router Traefik refuses to build
  for (const middleware of byPath.middlewares) await ensureMiddleware(custom, middleware)
  for (const body of byPath.ingresses) written.push(await applyIngress(networking, body))

  const wanted = new Set(byPath.ingresses.map((i) => i.metadata!.name))
  const labelled = await networking.listNamespacedIngress({
    namespace: ctx.namespace,
    labelSelector: `${ROUTE_OF_LABEL}=${ctx.deploymentName}`,
  })
  for (const stale of labelled.items) {
    const name = stale.metadata?.name
    if (!name || wanted.has(name)) continue
    await networking.deleteNamespacedIngress({ name, namespace: ctx.namespace })
    await custom.deleteNamespacedCustomObject({ ...MIDDLEWARES, namespace: ctx.namespace, name }).catch(() => undefined)
  }

  return {
    kind: 'ingress',
    namespace: ctx.namespace,
    name: written[0]?.metadata?.name ?? ctx.deploymentName,
    service: serviceName,
    port: ctx.port,
    // an IP takes a moment to be assigned; the check job reads it again later
    address: await entryAddressOf(ctx, written.find((i) => i.status?.loadBalancer?.ingress?.length) ?? written[0]),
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
async function syncRouting(ctx: AppDeployContext, routes: AppRoute[]): Promise<{ address: string; error: string | null }> {
  if (ctx.target.type !== 'kubernetes') {
    const manual = await manualRouting(ctx)
    // with no address the "set one" hint is advice, not a routing failure; an ALB that could not be read is
    return { address: manual.address, error: manual.address ? null : albError(ctx, manual.error) }
  }
  try {
    const kc = await kubeFor(ctx)
    const networking = kc.makeApiClient(NetworkingV1Api)
    const [main, byPath] = await Promise.all([
      networking.readNamespacedIngress({ name: ctx.deploymentName, namespace: ctx.namespace }).catch(() => null),
      networking
        .listNamespacedIngress({ namespace: ctx.namespace, labelSelector: `${ROUTE_OF_LABEL}=${ctx.deploymentName}` })
        .then((r) => r.items)
        .catch(() => [] as V1Ingress[]),
    ])
    const live = [...(main ? [main] : []), ...byPath]
    // a per-path Ingress's name is its prefix and strip setting, so (name, host)
    // is the whole route
    const key = (name: string, host: string) => `${name}\u0000${host}`
    const routed = new Set(
      live.flatMap((i) => (i.spec?.rules ?? []).flatMap((r) => (r.host ? [key(i.metadata?.name ?? '', r.host)] : []))),
    )
    const owned = new Set(
      routes.map((r) =>
        key(r.pathPrefix ? pathIngressName(ctx.deploymentName, r.pathPrefix, r.stripPrefix) : ctx.deploymentName, r.host),
      ),
    )
    const inSync = owned.size === routed.size && [...owned].every((k) => routed.has(k))
    if (!inSync) {
      const result = await ensureRouting(ctx, routes)
      return { address: result.address, error: result.error ?? null }
    }
    return { address: await entryAddressOf(ctx, live.find((i) => i.status?.loadBalancer?.ingress?.length) ?? live[0]), error: null }
  } catch (err) {
    return { address: '', error: k8sMessage(err) }
  }
}

// ---- the hops of one request -------------------------------------------------------------------

/**
 * One hop on the way from a browser to the app. `unknown` is its own answer:
 * a hop we were not allowed to read is not a broken hop, and saying "failed"
 * would send somebody to fix what works.
 */
export interface RouteStep {
  name: 'dns' | 'ingress' | 'service' | 'app'
  state: 'ok' | 'fail' | 'unknown'
  message: string
}

const STEP_NAMES: ReadonlySet<string> = new Set(['dns', 'ingress', 'service', 'app'])

/** Steps are kept inside `routing` (jsonb), so a row checked before they existed reads as "none yet". */
function stepsOf(routing: unknown): RouteStep[] {
  const steps = (routing as { steps?: unknown } | null)?.steps
  if (!Array.isArray(steps)) return []
  return steps.filter(
    (s): s is RouteStep =>
      !!s && typeof s === 'object' && STEP_NAMES.has((s as RouteStep).name) && typeof (s as RouteStep).message === 'string',
  )
}

/** `null` = could not be read (forbidden, API unreachable); `found: false` = read, and it is not there. */
export interface RouteFacts {
  ingress: { name: string; found: boolean; routesHost: boolean } | null
  service: { name: string; found: boolean; readyEndpoints: number | null } | null
  workload: { name: string; found: boolean; ready: number; desired: number } | null
  /** why a hop could not be read, when one could not */
  unreadable?: string
}

/**
 * Each hop is judged on its own facts, never on the one before it: the point
 * is to name the broken hop, and "DNS is not there yet" says nothing about
 * whether the pods are up.
 */
export function routeSteps(route: AppRoute, dns: DnsCheck, facts: RouteFacts, routingError: string | null): RouteStep[] {
  const address = `${route.host}${route.pathPrefix}`
  const cannot = (what: string): RouteStep['message'] =>
    `Could not read the ${what} from the cluster${facts.unreadable ? `: ${facts.unreadable}` : ''}`

  const ingress: RouteStep = routingError
    ? { name: 'ingress', state: 'fail', message: `The route could not be written to the cluster: ${routingError}` }
    : !facts.ingress
      ? { name: 'ingress', state: 'unknown', message: cannot('Ingress') }
      : !facts.ingress.found
        ? { name: 'ingress', state: 'fail', message: `No Ingress named ${facts.ingress.name} exists, so nothing routes ${address}` }
        : !facts.ingress.routesHost
          ? { name: 'ingress', state: 'fail', message: `Ingress ${facts.ingress.name} has no rule for ${route.host}` }
          : { name: 'ingress', state: 'ok', message: `Ingress ${facts.ingress.name} routes ${address}` }

  const service: RouteStep = !facts.service
    ? { name: 'service', state: 'unknown', message: cannot('Service') }
    : !facts.service.found
      ? { name: 'service', state: 'fail', message: `Service ${facts.service.name} does not exist` }
      : facts.service.readyEndpoints === null
        ? { name: 'service', state: 'unknown', message: `Service ${facts.service.name} exists, but the pods behind it could not be read` }
        : facts.service.readyEndpoints === 0
          ? {
              name: 'service',
              state: 'fail',
              message: `Service ${facts.service.name} has no ready pod behind it — its selector matches nothing that is running and ready`,
            }
          : {
              name: 'service',
              state: 'ok',
              message: `Service ${facts.service.name} sends to ${facts.service.readyEndpoints} ready pod${facts.service.readyEndpoints === 1 ? '' : 's'}`,
            }

  const app: RouteStep = !facts.workload
    ? { name: 'app', state: 'unknown', message: cannot('Deployment') }
    : !facts.workload.found
      ? { name: 'app', state: 'fail', message: `Deployment ${facts.workload.name} does not exist. Deploy the application first` }
      : facts.workload.ready === 0
        ? {
            name: 'app',
            state: 'fail',
            message:
              facts.workload.desired === 0
                ? `Deployment ${facts.workload.name} is scaled to zero`
                : `None of ${facts.workload.desired} pod${facts.workload.desired === 1 ? ' is' : 's are'} ready. Look at the app's logs`,
          }
        : { name: 'app', state: 'ok', message: `${facts.workload.ready} of ${facts.workload.desired} pods ready` }

  return [{ name: 'dns', state: dns.ok ? 'ok' : 'fail', message: dns.message }, ingress, service, app]
}

/** 404 is an answer ("not there"); anything else is "could not look". */
async function readOrMissing<T>(call: () => Promise<T>, onUnreadable: (reason: string) => void): Promise<T | 'missing' | null> {
  try {
    return await call()
  } catch (err) {
    if (statusOf(err) === 404) return 'missing'
    onUnreadable(k8sMessage(err))
    return null
  }
}

async function gatherRouteFacts(ctx: AppDeployContext, route: AppRoute): Promise<RouteFacts> {
  const facts: RouteFacts = { ingress: null, service: null, workload: null }
  const unreadable = (reason: string) => {
    facts.unreadable ??= reason
  }
  let kc: Awaited<ReturnType<typeof kubeFor>>
  try {
    kc = await kubeFor(ctx)
  } catch (err) {
    unreadable((err as Error).message)
    return facts
  }
  const namespace = ctx.namespace
  const ingressName = route.pathPrefix
    ? pathIngressName(ctx.deploymentName, route.pathPrefix, route.stripPrefix)
    : ctx.deploymentName
  const serviceName = ctx.deploymentName

  const [ingress, service, slices, deployment] = await Promise.all([
    readOrMissing(() => kc.makeApiClient(NetworkingV1Api).readNamespacedIngress({ name: ingressName, namespace }), unreadable),
    readOrMissing(() => kc.makeApiClient(CoreV1Api).readNamespacedService({ name: serviceName, namespace }), unreadable),
    readOrMissing(
      () =>
        kc
          .makeApiClient(DiscoveryV1Api)
          .listNamespacedEndpointSlice({ namespace, labelSelector: `kubernetes.io/service-name=${serviceName}` }),
      unreadable,
    ),
    readOrMissing(() => kc.makeApiClient(AppsV1Api).readNamespacedDeployment({ name: ctx.deploymentName, namespace }), unreadable),
  ])

  if (ingress === 'missing') facts.ingress = { name: ingressName, found: false, routesHost: false }
  else if (ingress) {
    facts.ingress = {
      name: ingressName,
      found: true,
      routesHost: (ingress.spec?.rules ?? []).some((r) => r.host === route.host),
    }
  }
  if (service === 'missing') facts.service = { name: serviceName, found: false, readyEndpoints: null }
  else if (service) {
    facts.service = {
      name: serviceName,
      found: true,
      readyEndpoints:
        slices && slices !== 'missing'
          ? slices.items.reduce((n, slice) => n + (slice.endpoints ?? []).filter((e) => e.conditions?.ready !== false).length, 0)
          : null,
    }
  }
  if (deployment === 'missing') facts.workload = { name: ctx.deploymentName, found: false, ready: 0, desired: 0 }
  else if (deployment) {
    facts.workload = {
      name: ctx.deploymentName,
      found: true,
      ready: deployment.status?.readyReplicas ?? 0,
      desired: deployment.spec?.replicas ?? 1,
    }
  }
  return facts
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

/**
 * Whether a record we CREATE goes through Cloudflare's proxy (orange cloud).
 *
 * On by default — the proxy is most of why a zone is on Cloudflare — except on
 * an `acme` target: an orange-cloud record terminates TLS at Cloudflare, and
 * the HTTP-01 challenge cert-manager was just asked for may never arrive. The
 * DNS screen asks before flipping it on there for the same reason (dns.ts).
 */
/**
 * Orange cloud unless the certificate is issued over HTTP-01 behind it. Off a
 * cluster the host or its load balancer owns TLS and we cannot see how, so the
 * record starts DNS-only — a proxy in front changes what the host sees, and
 * turning it on is one click in the Cloudflare strip.
 */
export const proxyByDefault = (target: { type: string; config: unknown }): boolean =>
  target.type === 'kubernetes' && routingFor(target.config).tlsMode !== 'acme'

/** Idempotent: an existing record for the same name is updated, never duplicated. */
async function publishCloudflareRecord(
  workspaceId: string,
  cloudAccountId: string,
  record: DnsRecord,
  proxied: boolean,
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
    const existing = await cfFetch<{ id: string; proxied?: boolean }[]>(
      ref.ctx,
      `/zones/${zone.id}/dns_records?name=${encodeURIComponent(record.name)}&type=${record.type}`,
    )
    const hit = existing.result?.[0]
    // The default is for a record we create. One that is already there keeps
    // what it has: somebody chose it (the proxy toggle on the domain card), and
    // re-publishing because the address moved must not quietly undo that.
    const orange = hit ? (hit.proxied ?? false) : proxied
    // a proxied record's TTL is Cloudflare's to set: 1 means "automatic"
    const body = { type: record.type, name: record.name, content: record.value, ttl: orange ? 1 : 60, proxied: orange }
    const result = hit
      ? await cfFetch<{ id: string }>(ref.ctx, `/zones/${zone.id}/dns_records/${hit.id}`, { method: 'PUT', body })
      : await cfFetch<{ id: string }>(ref.ctx, `/zones/${zone.id}/dns_records`, { method: 'POST', body })
    await invalidateAccountCache(ref.ctx.accountId)
    return { zoneId: zone.id, recordId: result.result.id }
  })
}

/**
 * A proxied (orange-cloud) record never resolves to our address from outside:
 * Cloudflare answers with its own edge IPs and hides the CNAME. Public DNS can
 * only say "this is Cloudflare", so the record itself is asked where it sends
 * traffic. Only for a record we published — its id is the proof it is ours.
 */
async function proxiedRecordPointsHere(
  workspaceId: string,
  binding: { cloudAccountId: string; zoneId: string; recordId: string },
  domain: string,
  target: string,
): Promise<boolean> {
  try {
    const ref = await cloudflareRef(workspaceId, binding.cloudAccountId)
    const record = await cfFetch<{ name: string; content: string; proxied?: boolean }>(
      ref.ctx,
      `/zones/${binding.zoneId}/dns_records/${binding.recordId}`,
    )
    const { name, content, proxied } = record.result
    return proxied === true && normalizeDomain(name) === domain && normalizeDomain(content) === normalizeDomain(target)
  } catch {
    // could not ask: the public answer stands
    return false
  }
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
export async function readCertificate(
  ctx: AppDeployContext,
  secretName = tlsSecretFor(ctx.deploymentName),
): Promise<CertificateStatus> {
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
      // ingress-shim names the Certificate after the Secret it fills
      name: secretName,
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
  /** `/service-a` — blank takes the whole hostname */
  pathPrefix?: string | null
  /** defaults to true when there is a prefix: most apps serve `/users`, not `/service-a/users` */
  stripPrefix?: boolean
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
  const { domain, pathPrefix } = splitDomainInput(input.domain, input.pathPrefix)
  assertValidDomain(domain)
  assertValidPathPrefix(pathPrefix)
  const stripPrefix = pathPrefix ? (input.stripPrefix ?? true) : false
  if (input.provider === 'cloudflare' && !input.cloudAccountId) {
    throw errors.badRequest('account_required', 'Pick the Cloudflare account that owns this zone')
  }

  // A hostname is shared by path only inside the workspace that holds it:
  // anybody else claiming `/x` on it would be taking traffic that is not theirs.
  const holders = await db
    .select({ workspaceId: domains.workspaceId, pathPrefix: domains.pathPrefix })
    .from(domains)
    .where(eq(domains.domain, domain))
  if (holders.some((h) => h.workspaceId !== input.app.workspaceId)) {
    throw errors.conflict('domain_taken', `${domain} is already registered on this platform`)
  }
  if (holders.some((h) => h.pathPrefix === pathPrefix)) {
    throw errors.conflict(
      'domain_taken',
      pathPrefix
        ? `${domain}${pathPrefix} already belongs to an application. Pick another path.`
        : `${domain} is already registered on this platform. To share it between applications, give each one a path.`,
    )
  }

  const ctx = await resolveAppTarget(input.app, input.environment)
  const existing = await routesForWorkload(input.app, ctx)
  const routes = [...existing, { host: domain, pathPrefix, stripPrefix }]
  const routing = await ensureRouting(ctx, routes).catch((err: Error) => ({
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
      pathPrefix,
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
      published = await publishCloudflareRecord(
        input.app.workspaceId,
        input.cloudAccountId!,
        record,
        proxyByDefault(ctx.target),
      )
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
      stripPrefix,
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
      const synced =
        (await syncAppRouting(app).catch(() => null))?.get(workloadKeyOf(ctx)) ??
        (await syncRouting(ctx, await routesForWorkload(app, ctx)))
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
      published = await publishCloudflareRecord(
        app.workspaceId,
        ext.cloudAccountId,
        recordFor(row.domain, target),
        // no target to read means nothing says ACME is off: stay on the side that cannot break a certificate
        ctx ? proxyByDefault(ctx.target) : false,
      )
    } catch (err) {
      publishError = (err as Error).message
    }
  }

  let check = await checkDns(row.domain, target)
  const zoneId = published?.zoneId ?? ext.zoneId
  const recordId = published?.recordId ?? ext.recordId
  if (!check.ok && check.observed.length > 0 && ext.provider === 'cloudflare' && ext.cloudAccountId && zoneId && recordId) {
    const binding = { cloudAccountId: ext.cloudAccountId, zoneId, recordId }
    if (await proxiedRecordPointsHere(app.workspaceId, binding, row.domain, target)) {
      check = { ok: true, message: 'Proxied through Cloudflare, and the record points here', observed: check.observed }
    }
  }
  // every hop, each on its own facts — on a target with no cluster only DNS is ours to check
  const route = routeOf({ domain: row.domain, pathPrefix: row.pathPrefix, stripPrefix: ext.stripPrefix })
  const steps: RouteStep[] =
    ctx && ctx.target.type === 'kubernetes'
      ? routeSteps(route, check, await gatherRouteFacts(ctx, route), routingError)
      : [{ name: 'dns', state: check.ok ? 'ok' : 'fail', message: check.message }]
  routing = { ...routing, steps }

  // a domain that resolved once and stopped is an error, not a fresh "pending"
  const status: DomainRow['status'] = check.ok ? 'active' : row.status === 'active' ? 'error' : 'pending'

  if (check.ok && ctx) {
    cert = await readCertificate(ctx, row.pathPrefix ? hostTlsSecretFor(row.domain) : tlsSecretFor(ctx.deploymentName))
  }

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
 * Remove a hostname: drop the record we published, take the route off the
 * cluster, then delete the rows. A record the user wrote by hand is left alone —
 * we only clean up what we created.
 */
export async function removeDomain(app: ApplicationRow, domainId: string): Promise<void> {
  const { row, ext } = await loadDomain(app, domainId)
  if (ext.provider === 'cloudflare') {
    // the record is the hostname's, and other applications may still answer on it
    const [shared] = await db
      .select({ id: domains.id })
      .from(domains)
      .where(and(eq(domains.domain, row.domain), ne(domains.id, row.id)))
      .limit(1)
    if (!shared) await deleteCloudflareRecord(app.workspaceId, ext).catch(() => undefined)
  }

  const environment = ext.environmentId ? await environmentOf(app, ext.environmentId) : null
  if (environment) {
    const ctx = await resolveAppTarget(app, environment).catch(() => null)
    if (ctx) {
      const remaining = await routesForWorkload(app, ctx, row.id)
      await ensureRouting(ctx, remaining).catch(() => undefined)
    }
  }

  await db.delete(appDomainsExt).where(eq(appDomainsExt.id, ext.id))
  await db.delete(domains).where(eq(domains.id, row.id))
}

/**
 * Move a domain to another environment of the same application. Removing and
 * re-adding the hostname is not a way to do this: the add is refused while the
 * old row still holds the hostname (`domain_taken`). The row's DNS record and
 * Cloudflare binding are kept — every environment of an app sits behind the
 * same ingress controller, so only the Ingress it lands on changes, and the
 * app-wide sync takes the host off the old environment's Ingress in the same
 * pass that puts it on the new one.
 */
export async function moveDomain(app: ApplicationRow, domainId: string, environmentId: string): Promise<DomainView> {
  const { row, ext } = await loadDomain(app, domainId)
  const environment = await environmentOf(app, environmentId)
  if (!environment) throw errors.notFound('environment', environmentId)
  if (ext.environmentId === environment.id) return view(row, ext)
  await db.update(appDomainsExt).set({ environmentId: environment.id, attempts: 0 }).where(eq(appDomainsExt.id, ext.id))
  await db.update(domains).set({ branch: environment.branchPattern }).where(eq(domains.id, row.id))
  return verifyDomain(app, domainId)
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
