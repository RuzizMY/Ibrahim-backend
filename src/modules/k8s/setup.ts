import { AuthorizationV1Api } from '@kubernetes/client-node'
import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { appDomainsExt, appEnvironments } from '../../db/schema/applications.js'
import { deployTargets } from '../../db/schema/deployments.js'
import { domains } from '../../db/schema/pipelines.js'
import { PULL_SECRET_NAME, registryView, type RegistryView } from '../applications/registry.js'
import { routingFromControllers } from '../deployments/drivers.js'
import { routingFor, type TargetRouting } from '../deployments/routing-config.js'
import { certificateCovers, DEFAULT_TLS_SECRET, readCertificate, type CertificateInfo, type NodeChoice } from './addons.js'
import { apisFor, type ClusterApis, type ClusterRow } from './client.js'

/**
 * KUBERNETES.md §28 CS0 — cluster readiness.
 *
 * Between "Test passes" and "an app answers on its domain" there are seven
 * things an operator does outside Ibrahim, and each one fails silently when
 * skipped. This turns each into a named line.
 *
 * Two halves, deliberately split: `gatherFacts` reads the cluster, and
 * `deriveChecks` is a pure function over what was read. Every read is wrapped —
 * a check whose read failed is `unknown`, never `ok`: claiming a state we could
 * not verify is the thing this panel exists to end.
 */

/** Bumped each release. Kubernetes supports the three newest minors. */
export const K8S_OLDEST_SUPPORTED_MINOR = 33

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'unknown'
export type FixId = 'namespace' | 'traefik' | 'https' | 'pull-secret' | 'entry'
export type CheckId =
  | 'api'
  | 'nodes'
  | 'schedulable'
  | 'namespace'
  | 'ingress'
  | 'default-class'
  | 'entry'
  | 'https'
  | 'pull-secret'
  | 'registry'
  | 'permissions'

export interface SetupCheck {
  id: CheckId
  title: string
  status: CheckStatus
  detail: string
  /** a named fix that runs through §4/§9 after its preview */
  fix?: { id: FixId; label: string; available: boolean; unavailableReason?: string }
  /** where the fix is outside the cluster: the exact steps, as text */
  manual?: string[]
  /** an in-app pointer instead of a fix (the registry lives in /settings) */
  link?: { href: string; label: string }
}

export type Read<T> = { ok: true; value: T } | { ok: false; error: string }

export interface NodeFact {
  name: string
  hostname: string
  ready: boolean
  /** the first condition that explains a NotReady node */
  notReadyReason: string | null
  /** carries a NoSchedule/NoExecute taint, or is cordoned */
  unschedulable: boolean
  controlPlane: boolean
  address: string
}

export interface IngressClassFact {
  name: string
  controller: string
  isDefault: boolean
}

export interface ControllerFact {
  kind: 'traefik' | 'ingress-nginx'
  namespace: string
  podsReady: number
  podsTotal: number
  usesHostPort: boolean
  services: Array<{ name: string; type: string; externalAddress: string | null }>
}

export interface CertManagerFact {
  crd: boolean
  webhookReady: boolean
  /** null = the issuer named by the target does not exist */
  issuer: { ready: boolean; message: string | null } | null
}

export interface SetupCan {
  createNamespace: boolean
  createCrd: boolean
  createClusterRole: boolean
  createDaemonSet: boolean
}

export interface SetupFacts {
  version: Read<{ gitVersion: string; minor: number | null }>
  nodes: Read<NodeFact[]>
  /** the deploy target this cluster record was adopted from, when there is one */
  target: { id: string; name: string; namespace: string } | null
  routing: TargetRouting
  namespaceExists: Read<boolean>
  ingressClasses: Read<IngressClassFact[]>
  controller: Read<ControllerFact | null>
  certManager: Read<CertManagerFact>
  /** `tls.mode: certificate` only — the uploaded default certificate */
  defaultCertificate: Read<CertificateInfo | null>
  /** hostnames of the apps deployed to this target */
  appDomains: string[]
  pullSecret: Read<boolean>
  registry: RegistryView
  can: Read<SetupCan>
}

const ok = <T>(value: T): Read<T> => ({ ok: true, value })
const errorOf = (err: unknown): string =>
  (err as { body?: { message?: string } }).body?.message ?? (err as Error).message ?? 'read failed'

async function attempt<T>(fn: () => Promise<T>): Promise<Read<T>> {
  try {
    return ok(await fn())
  } catch (err) {
    return { ok: false, error: errorOf(err) }
  }
}

const statusOf = (err: unknown): number | undefined => {
  const e = err as { code?: number; statusCode?: number; body?: { code?: number } }
  return (typeof e.body === 'object' ? e.body?.code : undefined) ?? e.statusCode ?? e.code
}

/** 404 is an ANSWER ("it is not there"); anything else is a failed read. */
async function exists(fn: () => Promise<unknown>): Promise<boolean> {
  try {
    await fn()
    return true
  } catch (err) {
    if (statusOf(err) === 404) return false
    throw err
  }
}

// ---- reading ----------------------------------------------------------------------------

const CONTROL_PLANE_LABELS = ['node-role.kubernetes.io/control-plane', 'node-role.kubernetes.io/master']

async function readNodes(apis: ClusterApis): Promise<NodeFact[]> {
  const list = await apis.core.listNode()
  return list.items.map((node) => {
    const labels = node.metadata?.labels ?? {}
    const conditions = node.status?.conditions ?? []
    const ready = conditions.find((c) => c.type === 'Ready')?.status === 'True'
    const bad = conditions.find((c) => c.type !== 'Ready' && c.status === 'True')
    const taints = node.spec?.taints ?? []
    const addresses = node.status?.addresses ?? []
    return {
      name: node.metadata?.name ?? '',
      hostname: labels['kubernetes.io/hostname'] ?? node.metadata?.name ?? '',
      ready,
      notReadyReason: ready ? null : (bad?.type ?? conditions.find((c) => c.type === 'Ready')?.reason ?? null),
      unschedulable:
        node.spec?.unschedulable === true || taints.some((t) => t.effect === 'NoSchedule' || t.effect === 'NoExecute'),
      controlPlane: CONTROL_PLANE_LABELS.some((l) => l in labels),
      address:
        addresses.find((a) => a.type === 'ExternalIP')?.address ?? addresses.find((a) => a.type === 'InternalIP')?.address ?? '',
    }
  })
}

const CONTROLLER_SELECTOR = 'app.kubernetes.io/name in (traefik,ingress-nginx)'

async function readController(apis: ClusterApis): Promise<ControllerFact | null> {
  const pods = await apis.core.listPodForAllNamespaces({ labelSelector: CONTROLLER_SELECTOR })
  // k3s ships Traefik with its own labels
  const items = pods.items.length
    ? pods.items
    : (await apis.core.listNamespacedPod({ namespace: 'kube-system', labelSelector: 'app.kubernetes.io/name=traefik' })).items
  // ingress-nginx's admission Jobs carry the same name label; only the controller serves traffic
  const serving = items.filter((p) => p.metadata?.labels?.['app.kubernetes.io/component'] !== 'admission-webhook')
  if (serving.length === 0) return null
  const first = serving[0]!
  const kind = first.metadata?.labels?.['app.kubernetes.io/name'] === 'ingress-nginx' ? 'ingress-nginx' : 'traefik'
  const namespace = first.metadata?.namespace ?? ''
  const mine = serving.filter((p) => p.metadata?.namespace === namespace)
  const services = await apis.core.listNamespacedService({ namespace, labelSelector: `app.kubernetes.io/name=${kind}` })
  return {
    kind,
    namespace,
    podsTotal: mine.length,
    podsReady: mine.filter((p) => (p.status?.conditions ?? []).some((c) => c.type === 'Ready' && c.status === 'True')).length,
    usesHostPort: mine.some((p) => (p.spec?.containers ?? []).some((c) => (c.ports ?? []).some((port) => port.hostPort))),
    services: services.items.map((s) => {
      const lb = s.status?.loadBalancer?.ingress?.[0]
      return { name: s.metadata?.name ?? '', type: s.spec?.type ?? 'ClusterIP', externalAddress: lb?.hostname ?? lb?.ip ?? null }
    }),
  }
}

async function readCertManager(apis: ClusterApis, issuerName: string): Promise<CertManagerFact> {
  const crd = await exists(() => apis.apiext.readCustomResourceDefinition({ name: 'clusterissuers.cert-manager.io' }))
  if (!crd) return { crd: false, webhookReady: false, issuer: null }
  const webhooks = await apis.apps.listDeploymentForAllNamespaces({
    // the instance label is the RELEASE name, which is the operator's to choose
    labelSelector: 'app.kubernetes.io/name=webhook,app.kubernetes.io/component=webhook',
  })
  const webhookReady = webhooks.items.some((d) => (d.status?.availableReplicas ?? 0) > 0)
  if (!issuerName) return { crd, webhookReady, issuer: null }
  try {
    const issuer = (await apis.custom.getClusterCustomObject({
      group: 'cert-manager.io',
      version: 'v1',
      plural: 'clusterissuers',
      name: issuerName,
    })) as { status?: { conditions?: Array<{ type: string; status: string; message?: string }> } }
    const ready = issuer.status?.conditions?.find((c) => c.type === 'Ready')
    return { crd, webhookReady, issuer: { ready: ready?.status === 'True', message: ready?.message ?? null } }
  } catch (err) {
    if (statusOf(err) === 404) return { crd, webhookReady, issuer: null }
    throw err
  }
}

async function readCan(apis: ClusterApis): Promise<SetupCan> {
  const authz = apis.kc.makeApiClient(AuthorizationV1Api)
  const can = async (group: string, resource: string): Promise<boolean> => {
    const res = await authz.createSelfSubjectAccessReview({
      body: { apiVersion: 'authorization.k8s.io/v1', kind: 'SelfSubjectAccessReview', spec: { resourceAttributes: { group, resource, verb: 'create' } } },
    })
    return res.status?.allowed === true
  }
  const [createNamespace, createCrd, createClusterRole, createDaemonSet] = await Promise.all([
    can('', 'namespaces'),
    can('apiextensions.k8s.io', 'customresourcedefinitions'),
    can('rbac.authorization.k8s.io', 'clusterroles'),
    can('apps', 'daemonsets'),
  ])
  return { createNamespace, createCrd, createClusterRole, createDaemonSet }
}

async function linkedTarget(cluster: ClusterRow): Promise<{ id: string; name: string; namespace: string; config: unknown } | null> {
  if (!cluster.deployTargetId) return null
  const [row] = await db
    .select()
    .from(deployTargets)
    .where(and(eq(deployTargets.id, cluster.deployTargetId), eq(deployTargets.workspaceId, cluster.workspaceId)))
    .limit(1)
  if (!row) return null
  const cfg = (row.config as Record<string, unknown> | null) ?? {}
  return {
    id: row.id,
    name: row.name,
    namespace: typeof cfg.namespace === 'string' && cfg.namespace ? cfg.namespace : 'default',
    config: row.config,
  }
}

async function domainsOnTarget(workspaceId: string, targetId: string): Promise<string[]> {
  const rows = await db
    .select({ domain: domains.domain })
    .from(appDomainsExt)
    .innerJoin(domains, eq(domains.id, appDomainsExt.domainId))
    .innerJoin(appEnvironments, eq(appEnvironments.id, appDomainsExt.environmentId))
    .where(and(eq(appDomainsExt.workspaceId, workspaceId), eq(appEnvironments.targetId, targetId)))
  // one hostname can carry several applications, each on its own path
  return [...new Set(rows.map((r) => r.domain))]
}

export async function gatherFacts(cluster: ClusterRow): Promise<SetupFacts> {
  const target = await linkedTarget(cluster)
  const routing = routingFor(target?.config ?? null)
  const registry = await registryView(cluster.workspaceId)
  const appDomains = target ? await domainsOnTarget(cluster.workspaceId, target.id).catch(() => []) : []

  let apis: ClusterApis
  try {
    apis = await apisFor(cluster)
  } catch (err) {
    // no client at all: every cluster read is unknown for the same reason
    const failed = { ok: false as const, error: errorOf(err) }
    return {
      version: failed,
      nodes: failed,
      target,
      routing,
      namespaceExists: failed,
      ingressClasses: failed,
      controller: failed,
      certManager: failed,
      defaultCertificate: failed,
      appDomains,
      pullSecret: failed,
      registry,
      can: failed,
    }
  }

  const version = await attempt(async () => {
    const code = await apis.version.getCode()
    const minor = Number.parseInt(String(code.minor ?? '').replace(/\D+$/, ''), 10)
    return { gitVersion: code.gitVersion ?? '', minor: Number.isFinite(minor) ? minor : null }
  })
  if (!version.ok) {
    // unreachable: do not spend ten timeouts proving it ten more times
    const failed = { ok: false as const, error: version.error }
    return {
      version,
      nodes: failed,
      target,
      routing,
      namespaceExists: failed,
      ingressClasses: failed,
      controller: failed,
      certManager: failed,
      defaultCertificate: failed,
      appDomains,
      pullSecret: failed,
      registry,
      can: failed,
    }
  }

  const namespace = target?.namespace ?? ''
  const [nodes, namespaceExists, ingressClasses, controller, certManager, pullSecret, can] = await Promise.all([
    attempt(() => readNodes(apis)),
    namespace ? attempt(() => exists(() => apis.core.readNamespace({ name: namespace }))) : Promise.resolve(ok(false)),
    attempt(async () =>
      (await apis.networking.listIngressClass()).items.map((c) => ({
        name: c.metadata?.name ?? '',
        controller: c.spec?.controller ?? '',
        isDefault: c.metadata?.annotations?.['ingressclass.kubernetes.io/is-default-class'] === 'true',
      })),
    ),
    attempt(() => readController(apis)),
    attempt(() => readCertManager(apis, routing.tlsMode === 'acme' ? routing.clusterIssuer : '')),
    namespace
      ? attempt(() => exists(() => apis.core.readNamespacedSecret({ name: PULL_SECRET_NAME, namespace })))
      : Promise.resolve(ok(false)),
    attempt(() => readCan(apis)),
  ])

  let defaultCertificate: Read<CertificateInfo | null> = ok(null)
  if (routing.tlsMode === 'certificate') {
    defaultCertificate =
      controller.ok && controller.value
        ? await attempt(async () => {
            const ns = controller.value!.namespace
            try {
              const secret = await apis.core.readNamespacedSecret({ name: DEFAULT_TLS_SECRET, namespace: ns })
              const crt = secret.data?.['tls.crt']
              // only the public half is decoded; the key is never read out of the object
              return crt ? readCertificate(Buffer.from(crt, 'base64').toString('utf8')) : null
            } catch (err) {
              if (statusOf(err) === 404) return null
              throw err
            }
          })
        : controller.ok
          ? ok(null)
          : { ok: false, error: controller.error }
  }

  return {
    version,
    nodes,
    target,
    routing,
    namespaceExists,
    ingressClasses,
    controller,
    certManager,
    defaultCertificate,
    appDomains,
    pullSecret,
    registry,
    can,
  }
}

// ---- deriving ---------------------------------------------------------------------------

const unknown = (id: CheckId, title: string, error: string): SetupCheck => ({
  id,
  title,
  status: 'unknown',
  detail: `Could not be read: ${error}`,
})

const NOT_READY_HINTS: Record<string, string> = {
  NetworkUnavailable: 'no pod network: install a CNI (Flannel, Calico, Cilium)',
  MemoryPressure: 'the node is out of memory',
  DiskPressure: 'the node is out of disk',
  PIDPressure: 'the node is out of process ids',
  KubeletNotReady: 'the kubelet is not ready — often a missing CNI',
}

const NO_TARGET = 'No deploy target uses this cluster yet, so there is no namespace to check.'

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

/** A Fix needing a verb the kubeconfig lacks is shown unavailable — never attempted and failed. */
function gate(can: Read<SetupCan>, needs: Array<keyof SetupCan>): { available: boolean; unavailableReason?: string } {
  if (!can.ok) return { available: false, unavailableReason: 'Could not read what this kubeconfig may do' }
  const labels: Record<keyof SetupCan, string> = {
    createNamespace: 'namespaces',
    createCrd: 'CustomResourceDefinitions',
    createClusterRole: 'ClusterRoles',
    createDaemonSet: 'DaemonSets',
  }
  const missing = needs.filter((n) => !can.value[n])
  return missing.length
    ? { available: false, unavailableReason: `This kubeconfig may not create ${missing.map((m) => labels[m]).join(', ')}` }
    : { available: true }
}

export function deriveChecks(f: SetupFacts): SetupCheck[] {
  const checks: SetupCheck[] = []
  const isK3s = f.version.ok && f.version.value.gitVersion.includes('+k3s')

  // ---- API
  if (!f.version.ok) {
    checks.push({ id: 'api', title: 'Cluster reachable', status: 'fail', detail: `The API server did not answer: ${f.version.error}` })
  } else {
    const { gitVersion, minor } = f.version.value
    const old = minor !== null && minor < K8S_OLDEST_SUPPORTED_MINOR
    checks.push({
      id: 'api',
      title: 'Cluster reachable',
      status: old ? 'warn' : 'ok',
      detail: old
        ? `${gitVersion} — below 1.${K8S_OLDEST_SUPPORTED_MINOR}, the oldest version Kubernetes still patches`
        : gitVersion,
    })
  }

  // ---- nodes
  if (!f.nodes.ok) {
    checks.push(unknown('nodes', 'Servers ready', f.nodes.error))
    checks.push(unknown('schedulable', 'Something can run apps', f.nodes.error))
  } else {
    const nodes = f.nodes.value
    const notReady = nodes.filter((n) => !n.ready)
    const ready = nodes.length - notReady.length
    checks.push({
      id: 'nodes',
      title: 'Servers ready',
      status: ready === 0 ? 'fail' : notReady.length ? 'warn' : 'ok',
      detail:
        notReady.length === 0
          ? `${plural(nodes.length, 'server')} ready`
          : `${ready} of ${nodes.length} ready. ${notReady
              .map((n) => `${n.name}: ${NOT_READY_HINTS[n.notReadyReason ?? ''] ?? n.notReadyReason ?? 'not ready'}`)
              .join('; ')}`,
    })

    const runnable = nodes.filter((n) => n.ready && !n.unschedulable)
    const tainted = nodes.filter((n) => n.ready && n.unschedulable && n.controlPlane)
    checks.push({
      id: 'schedulable',
      title: 'Something can run apps',
      status: runnable.length === 0 ? 'fail' : 'ok',
      detail:
        runnable.length > 0
          ? `${plural(runnable.length, 'server')} can run app workloads`
          : tainted.length
            ? 'Every server is a control-plane node that refuses app workloads, so nothing you deploy will ever start. On a one-server cluster, allow it:'
            : 'No server accepts app workloads (all are cordoned or tainted).',
      ...(runnable.length === 0 && tainted.length
        ? { manual: tainted.map((n) => `kubectl taint nodes ${n.name} node-role.kubernetes.io/control-plane:NoSchedule-`) }
        : {}),
    })
  }

  // ---- namespace
  if (!f.target) {
    checks.push({ id: 'namespace', title: 'Target namespace', status: 'unknown', detail: NO_TARGET })
  } else if (!f.namespaceExists.ok) {
    checks.push(unknown('namespace', 'Target namespace', f.namespaceExists.error))
  } else if (f.namespaceExists.value) {
    checks.push({ id: 'namespace', title: 'Target namespace', status: 'ok', detail: `Namespace ${f.target.namespace} exists` })
  } else {
    checks.push({
      id: 'namespace',
      title: 'Target namespace',
      status: 'fail',
      detail: `Namespace ${f.target.namespace} does not exist — every deploy to ${f.target.name} would fail`,
      fix: { id: 'namespace', label: 'Create namespace', ...gate(f.can, ['createNamespace']) },
    })
  }

  // ---- ingress controller
  const classes = f.ingressClasses.ok ? f.ingressClasses.value : []
  if (!f.ingressClasses.ok) {
    checks.push(unknown('ingress', 'Ingress controller', f.ingressClasses.error))
    checks.push(unknown('default-class', 'Default ingress class', f.ingressClasses.error))
  } else if (!f.controller.ok) {
    checks.push(unknown('ingress', 'Ingress controller', f.controller.error))
  } else {
    const controller = f.controller.value
    const routing = routingFromControllers(classes.map((c) => c.controller))
    if (classes.length === 0 || !controller) {
      checks.push({
        id: 'ingress',
        title: 'Ingress controller',
        status: 'fail',
        detail:
          classes.length === 0
            ? 'No ingress controller is installed, so no domain can reach an app'
            : `An IngressClass exists (${classes.map((c) => c.name).join(', ')}) but no controller pod was found serving it`,
        ...(classes.length === 0
          ? { fix: { id: 'traefik' as const, label: 'Install Traefik', ...gate(f.can, ['createCrd', 'createClusterRole', 'createDaemonSet']) } }
          : {}),
      })
    } else if (controller.podsReady === 0) {
      checks.push({
        id: 'ingress',
        title: 'Ingress controller',
        status: 'fail',
        detail: `${controller.kind} is installed in ${controller.namespace} but none of its ${plural(controller.podsTotal, 'pod')} is ready — often ports 80/443 are already taken on that server`,
      })
    } else {
      const retired = controller.kind === 'ingress-nginx'
      checks.push({
        id: 'ingress',
        title: 'Ingress controller',
        status: retired ? 'warn' : 'ok',
        detail: retired
          ? `ingress-nginx is running (${controller.podsReady}/${controller.podsTotal} ready). It works, but the project is retired upstream — plan a move to another controller.`
          : `${isK3s ? 'k3s ships Traefik' : 'Traefik'} — ${controller.podsReady}/${controller.podsTotal} ready in ${controller.namespace}${
              routing === 'traefik' ? '; weighted canaries available' : ''
            }`,
      })
    }

    if (classes.length > 0) {
      const defaults = classes.filter((c) => c.isDefault)
      const pinned = f.routing.ingressClass
      checks.push({
        id: 'default-class',
        title: 'Default ingress class',
        status: defaults.length === 1 || pinned ? 'ok' : 'warn',
        detail: pinned
          ? `This target uses class ${pinned}${f.routing.source.ingressClass === 'env' ? ' (deployment-wide default)' : ''}${
              classes.some((c) => c.name === pinned) ? '' : ' — which does not exist on this cluster'
            }`
          : defaults.length === 1
            ? `${defaults[0]!.name} is the default`
            : defaults.length === 0
              ? `No class is marked default and this target names none, so generated Ingresses match no controller. Set the target's ingress class to one of: ${classes.map((c) => c.name).join(', ')}`
              : `${defaults.map((c) => c.name).join(' and ')} are both marked default — which one answers is undefined`,
        ...(pinned && !classes.some((c) => c.name === pinned) ? { status: 'fail' as const } : {}),
      })
    }

    // ---- entry point
    if (controller && controller.podsReady > 0) {
      const lb = controller.services.find((s) => s.type === 'LoadBalancer')
      const stated = f.routing.entryAddress
      const services = controller.services.map((s) => `${s.name} is ${s.type}`).join(', ') || 'no Service'
      // the address is stored on the deploy target, so there has to be one
      const entryFix = (label: string) => ({
        fix: {
          id: 'entry' as const,
          label,
          available: !!f.target,
          ...(f.target ? {} : { unavailableReason: 'No deploy target uses this cluster yet' }),
        },
      })
      if (stated) {
        // somebody said where the front door is — that outranks what the cluster can see
        checks.push({
          id: 'entry',
          title: 'Entry point',
          status: 'ok',
          detail: `App domains point at ${stated}, set here. Controller: ${services}.${
            lb?.externalAddress && lb.externalAddress !== stated
              ? ` The cluster's own load balancer reports ${lb.externalAddress}, which is not used.`
              : ''
          } That it forwards ports 80 and 443 to this cluster cannot be checked from here.`,
          ...entryFix('Change'),
        })
      } else if (lb && !lb.externalAddress) {
        checks.push({
          id: 'entry',
          title: 'Entry point',
          status: 'warn',
          detail: `Service ${lb.name} is a LoadBalancer whose external address is still pending — nothing in this cluster provisions one`,
          manual: [
            'If you made a load balancer yourself (AWS console), enter its address with Set address',
            'On a cloud VM: attach an Elastic/reserved IP to the server and reinstall the controller with host ports',
            'On AWS: install the AWS Load Balancer Controller or the cloud controller, with an IAM role on the nodes — the cluster then creates one itself',
            'Do not install MetalLB on AWS — its L2 mode does not work inside a VPC',
          ],
          ...entryFix('Set address'),
        })
      } else if (lb?.externalAddress) {
        checks.push({
          id: 'entry',
          title: 'Entry point',
          status: 'ok',
          detail: `Load balancer at ${lb.externalAddress}, created by the cluster (${lb.name} is LoadBalancer)`,
          ...entryFix('Change'),
        })
      } else if (controller.usesHostPort) {
        checks.push({
          id: 'entry',
          title: 'Entry point',
          status: 'ok',
          detail: `The controller listens on ports 80 and 443 of its servers (${services}). Those ports must be open to the internet in your firewall or security group — that cannot be checked from here. If a load balancer sits in front, set its address so app domains point at it.`,
          ...entryFix('Set address'),
        })
      } else {
        checks.push({
          id: 'entry',
          title: 'Entry point',
          status: 'warn',
          detail: `The controller has no LoadBalancer Service and no host ports (${services}), so app domains have no address to point at. If a load balancer forwards to its node ports, set that address.`,
          ...entryFix('Set address'),
        })
      }
    }
  }

  // ---- HTTPS
  const httpsFix = { id: 'https' as const, label: 'Set up HTTPS' }
  const acmeGate = gate(f.can, ['createCrd', 'createClusterRole'])
  if (!f.target) {
    checks.push({ id: 'https', title: 'HTTPS', status: 'unknown', detail: 'No deploy target uses this cluster yet, so there is no HTTPS choice to read.' })
  } else if (f.routing.tlsMode === 'none') {
    checks.push({
      id: 'https',
      title: 'HTTPS',
      status: 'fail',
      detail: 'Nobody holds a certificate for this target: app domains are served over plain HTTP',
      // choosing "external" needs no cluster permission at all, so the dialog always opens
      fix: { ...httpsFix, available: true },
    })
  } else if (f.routing.tlsMode === 'external') {
    checks.push({
      id: 'https',
      title: 'HTTPS',
      status: 'ok',
      detail: 'Handled in front of the cluster (Cloudflare or a load balancer). App Ingresses carry no certificate.',
      fix: { ...httpsFix, label: 'Change', available: true },
    })
  } else if (f.routing.tlsMode === 'certificate') {
    if (!f.defaultCertificate.ok) {
      checks.push(unknown('https', 'HTTPS', f.defaultCertificate.error))
    } else if (!f.defaultCertificate.value) {
      checks.push({
        id: 'https',
        title: 'HTTPS',
        status: 'fail',
        detail: `This target expects an uploaded certificate, but Secret ${DEFAULT_TLS_SECRET} is not on the cluster`,
        fix: { ...httpsFix, available: true },
      })
    } else {
      const cert = f.defaultCertificate.value
      const days = Math.floor((new Date(cert.notAfter).getTime() - Date.now()) / 86_400_000)
      const uncovered = f.appDomains.filter((d) => !certificateCovers(cert.names, d))
      const problems = [
        days < 0 ? `it expired ${-days} days ago` : days <= 30 ? `it expires in ${plural(days, 'day')}` : '',
        uncovered.length ? `it does not cover ${uncovered.slice(0, 3).join(', ')}${uncovered.length > 3 ? ` and ${uncovered.length - 3} more` : ''}` : '',
      ].filter(Boolean)
      checks.push({
        id: 'https',
        title: 'HTTPS',
        status: days < 0 ? 'fail' : problems.length ? 'warn' : 'ok',
        detail: problems.length
          ? `Uploaded certificate for ${cert.names.join(', ')}: ${problems.join('; ')}`
          : `Uploaded certificate for ${cert.names.join(', ')}, valid until ${cert.notAfter.slice(0, 10)}`,
        fix: { ...httpsFix, label: 'Replace', available: true },
      })
    }
  } else if (!f.certManager.ok) {
    checks.push(unknown('https', 'HTTPS', f.certManager.error))
  } else {
    const cm = f.certManager.value
    const issuer = f.routing.clusterIssuer
    if (!cm.crd) {
      checks.push({
        id: 'https',
        title: 'HTTPS',
        status: 'fail',
        detail: `This target issues certificates through ${issuer}, but cert-manager is not installed — no certificate will ever arrive`,
        fix: { ...httpsFix, ...acmeGate },
      })
    } else if (!cm.webhookReady) {
      checks.push({ id: 'https', title: 'HTTPS', status: 'fail', detail: 'cert-manager is installed but its webhook is not ready yet, so no issuer can be created or used' })
    } else if (!cm.issuer) {
      checks.push({
        id: 'https',
        title: 'HTTPS',
        status: 'fail',
        detail: `ClusterIssuer ${issuer} does not exist on this cluster`,
        fix: { ...httpsFix, ...acmeGate },
      })
    } else if (!cm.issuer.ready) {
      checks.push({
        id: 'https',
        title: 'HTTPS',
        status: 'fail',
        detail: `ClusterIssuer ${issuer} is not ready${cm.issuer.message ? `: ${cm.issuer.message}` : ''}`,
        fix: { ...httpsFix, label: 'Change', ...acmeGate },
      })
    } else {
      checks.push({
        id: 'https',
        title: 'HTTPS',
        status: 'ok',
        detail: `Let's Encrypt certificates through ${issuer}${f.routing.source.tls === 'env' ? ' (deployment-wide default)' : ''}`,
        fix: { ...httpsFix, label: 'Change', available: true },
      })
    }
  }

  // ---- registry
  if (f.registry.source === 'none') {
    checks.push({
      id: 'registry',
      title: 'Container registry',
      status: 'fail',
      detail: 'No container registry is configured, so a built image has nowhere to be pushed to or pulled from',
      link: { href: '/settings?tab=registry', label: 'Add a registry' },
    })
  } else {
    checks.push({
      id: 'registry',
      title: 'Container registry',
      status: 'ok',
      detail: `${f.registry.server}${f.registry.source === 'env' ? ' (deployment-wide default)' : ''}`,
      link: { href: '/settings?tab=registry', label: 'Change' },
    })
  }

  // ---- pull secret
  if (!f.target) {
    checks.push({ id: 'pull-secret', title: 'Registry pull secret', status: 'unknown', detail: NO_TARGET })
  } else if (!f.pullSecret.ok) {
    checks.push(unknown('pull-secret', 'Registry pull secret', f.pullSecret.error))
  } else if (f.pullSecret.value) {
    checks.push({ id: 'pull-secret', title: 'Registry pull secret', status: 'ok', detail: `Secret ${PULL_SECRET_NAME} is in ${f.target.namespace}` })
  } else {
    const namespaceReady = f.namespaceExists.ok && f.namespaceExists.value
    const canFix = f.registry.source !== 'none' && namespaceReady
    checks.push({
      id: 'pull-secret',
      title: 'Registry pull secret',
      status: 'warn',
      detail: `Secret ${PULL_SECRET_NAME} is not in ${f.target.namespace}. It is created on the first deploy; without it a private image fails with ImagePullBackOff.`,
      fix: {
        id: 'pull-secret',
        label: 'Create it now',
        available: canFix,
        ...(canFix
          ? {}
          : { unavailableReason: f.registry.source === 'none' ? 'Add a container registry first' : 'Create the namespace first' }),
      },
    })
  }

  // ---- permissions
  if (!f.can.ok) {
    checks.push(unknown('permissions', 'What this kubeconfig may do', f.can.error))
  } else {
    const can = f.can.value
    const full = can.createNamespace && can.createCrd && can.createClusterRole && can.createDaemonSet
    checks.push({
      id: 'permissions',
      title: 'What this kubeconfig may do',
      status: full ? 'ok' : 'warn',
      detail: full
        ? 'Cluster-wide: it can install controllers and create namespaces'
        : `Limited: it may not create ${[
            !can.createNamespace && 'namespaces',
            !can.createCrd && 'CustomResourceDefinitions',
            !can.createClusterRole && 'ClusterRoles',
            !can.createDaemonSet && 'DaemonSets',
          ]
            .filter(Boolean)
            .join(', ')}. Deploys still work; the installs above are unavailable.`,
    })
  }

  return checks
}

// ---- the route's answer --------------------------------------------------------------------

export interface ClusterSetup {
  checks: SetupCheck[]
  summary: { ok: number; total: number }
  can: SetupCan | null
  target: { id: string; name: string; namespace: string } | null
  routing: TargetRouting
  /** what the Traefik form offers */
  nodes: NodeChoice[]
  ingressClasses: IngressClassFact[]
  controller: {
    kind: ControllerFact['kind']
    namespace: string
    /** how the controller is reachable — what the entry-point dialog shows before it changes anything */
    usesHostPort: boolean
    services: ControllerFact['services']
  } | null
  certManagerInstalled: boolean
}

export function setupFromFacts(facts: SetupFacts): ClusterSetup {
  const checks = deriveChecks(facts)
  return {
    checks,
    summary: { ok: checks.filter((c) => c.status === 'ok').length, total: checks.length },
    can: facts.can.ok ? facts.can.value : null,
    target: facts.target ? { id: facts.target.id, name: facts.target.name, namespace: facts.target.namespace } : null,
    routing: facts.routing,
    nodes: facts.nodes.ok
      ? facts.nodes.value
          .filter((n) => n.ready)
          .map((n) => ({ name: n.name, hostname: n.hostname, controlPlane: n.controlPlane, address: n.address }))
      : [],
    ingressClasses: facts.ingressClasses.ok ? facts.ingressClasses.value : [],
    controller:
      facts.controller.ok && facts.controller.value
        ? {
            kind: facts.controller.value.kind,
            namespace: facts.controller.value.namespace,
            usesHostPort: facts.controller.value.usesHostPort,
            services: facts.controller.value.services,
          }
        : null,
    certManagerInstalled: facts.certManager.ok ? facts.certManager.value.crd : false,
  }
}

export async function clusterSetup(cluster: ClusterRow): Promise<ClusterSetup> {
  return setupFromFacts(await gatherFacts(cluster))
}
