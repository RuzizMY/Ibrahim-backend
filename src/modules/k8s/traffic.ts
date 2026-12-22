import {
  DiscoveryV1Api,
  type V1EndpointSlice,
  type V1Ingress,
  type V1IngressClass,
  type V1LabelSelector,
  type V1NetworkPolicy,
  type V1Node,
  type V1Pod,
  type V1Service,
} from '@kubernetes/client-node'
import { and, desc, eq, gte, sql } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { alertRules, alerts } from '../../db/schema/alerts.js'
import { deployTargets, deployments, servicesDeploy } from '../../db/schema/deployments.js'
import { k8sOperations } from '../../db/schema/k8s.js'
import { certificateCovers, readCertificate, type CertificateInfo } from './addons.js'
import { apisFor, type ClusterApis, type ClusterRow } from './client.js'
import { podStatus } from './reader.js'
import type { TrafficTimelineQuery } from './schemas.js'

/**
 * KUBERNETES.md §7 · §8 · §20 — the traffic path.
 *
 * A request reaches a pod through five objects that each live on a different
 * tab: Ingress → Service → EndpointSlice → Pod → Node. Every one of them can be
 * individually "fine" while the path between them is broken — a selector that
 * matches nothing, a backend port the Service does not expose, a certificate
 * for the wrong host — and none of those has a status field that says so. This
 * file joins the five and names the break.
 *
 * Same split as `setup.ts`: `gatherTrafficFacts` reads the cluster, and
 * `deriveTraffic` is a pure function over what was read. A read that failed is
 * reported in `unread` and the checks depending on it are SKIPPED — a path is
 * never called healthy on the strength of a list we could not fetch.
 *
 * Nothing here writes. Fixing a path is the §4 apply engine's job.
 */

const LIST_LIMIT = 2000
/** TLS secrets read per request — one GET each, so it is capped and the cap is named */
const TLS_SECRET_LIMIT = 60
/** pods listed per Service in the answer; the counts are always complete */
const PODS_PER_SERVICE = 30
const EXPIRY_WARN_DAYS = 30
const CLUSTER_DOMAIN = 'cluster.local'

export type Read<T> = { ok: true; value: T } | { ok: false; error: string }
export type Severity = 'error' | 'warn' | 'info'
export type HopStatus = 'ok' | 'warn' | 'error'

export interface ObjectRef {
  /** reader-registry kind, so the UI can open the object */
  kind: string
  namespace: string
  name: string
}

export interface TrafficFinding {
  severity: Severity
  code: string
  message: string
  hint?: string
  ref?: ObjectRef
}

export interface CertManagerCertificate {
  namespace: string
  name: string
  secretName: string
  ready: boolean
  message: string | null
}

export type TlsSecretFact =
  | { state: 'ok'; certificate: CertificateInfo }
  | { state: 'missing' }
  | { state: 'wrong-type'; type: string }
  | { state: 'unreadable'; error: string }

export interface TrafficFacts {
  /** the namespace the answer is scoped to; null = every namespace */
  namespace: string | null
  /** always cluster-wide: a route conflict is by definition between namespaces too */
  ingresses: Read<V1Ingress[]>
  ingressClasses: Read<V1IngressClass[]>
  services: Read<V1Service[]>
  slices: Read<V1EndpointSlice[]>
  pods: Read<V1Pod[]>
  nodes: Read<V1Node[]>
  policies: Read<V1NetworkPolicy[]>
  /** cert-manager Certificates; `ok([])` when cert-manager is not installed */
  certificates: Read<CertManagerCertificate[]>
  /** keyed `namespace/secretName`, only for secrets an in-scope Ingress names */
  tlsSecrets: Record<string, TlsSecretFact>
  dns: Read<{ pods: V1Pod[]; clusterIP: string | null }>
  /** lists that hit the item cap — the answer is partial for these, and says so */
  truncated: string[]
}

export interface PodHop {
  namespace: string
  name: string
  status: string
  ready: boolean
  ip: string | null
  node: string | null
  /** null = the node list could not be read */
  nodeReady: boolean | null
  restarts: number
  /** why this pod is not taking traffic, in one sentence; null when it is */
  problem: string | null
}

export interface ServicePortHop {
  name: string | null
  port: number
  protocol: string
  targetPort: string | number
  nodePort: number | null
  /** does a matched pod expose the target port; null = nothing to check against */
  resolves: boolean | null
}

export interface ServiceHop {
  key: string
  namespace: string
  name: string
  type: string
  clusterIP: string | null
  headless: boolean
  externalName: string | null
  externalAddresses: string[]
  /** null = the Service has no selector */
  selector: Record<string, string> | null
  ports: ServicePortHop[]
  /** from EndpointSlices; null = they could not be read */
  endpoints: { ready: number; notReady: number } | null
  pods: PodHop[]
  podsTotal: number
  podsReady: number
  nodes: Array<{ name: string; ready: boolean | null }>
  /** NetworkPolicies that restrict ingress to the matched pods */
  policies: string[]
  dnsNames: string[]
  /** Ingresses routing to this Service */
  routedBy: Array<{ namespace: string; name: string }>
  status: HopStatus
  findings: TrafficFinding[]
}

export interface IngressRuleHop {
  host: string
  path: string
  pathType: string
  service: string | null
  port: string | number | null
  /** key of the backend ServiceHop when it exists */
  serviceKey: string | null
  /** this rule's own break, as opposed to one inherited from the Service behind it */
  problem: 'backend-missing' | 'backend-port' | null
  /** worst of this rule's own findings and its backend Service */
  status: HopStatus
}

export type TlsState = 'ok' | 'expiring' | 'expired' | 'missing' | 'pending' | 'wrong-type' | 'default' | 'unknown'

export interface IngressTlsHop {
  hosts: string[]
  secretName: string | null
  state: TlsState
  notAfter: string | null
  names: string[]
  message: string
}

export interface IngressHop {
  key: string
  namespace: string
  name: string
  className: string | null
  classSource: 'spec' | 'annotation' | 'default' | 'none'
  controller: string | null
  addresses: string[]
  hosts: string[]
  /** `cert-manager.io/cluster-issuer` or `cert-manager.io/issuer`, when annotated */
  issuer: string | null
  tls: IngressTlsHop[]
  rules: IngressRuleHop[]
  defaultBackend: { service: string | null; port: string | number | null } | null
  status: HopStatus
  findings: TrafficFinding[]
}

export interface RouteConflict {
  className: string | null
  host: string
  path: string
  pathType: string
  ingresses: Array<{ namespace: string; name: string; service: string | null }>
}

export interface DnsHealth {
  status: HopStatus
  podsReady: number
  podsTotal: number
  clusterIP: string | null
  /** assumed, not read: the kubelet's `--cluster-domain` is not visible through the API */
  clusterDomain: string
  findings: TrafficFinding[]
}

export interface TrafficView {
  namespace: string | null
  ingresses: IngressHop[]
  services: ServiceHop[]
  conflicts: RouteConflict[]
  ingressClasses: Array<{ name: string; controller: string; isDefault: boolean }>
  /** null = cluster DNS could not be read */
  dns: DnsHealth | null
  summary: { ingresses: number; services: number; broken: number; warnings: number; conflicts: number }
  /** reads that failed; every check that needed one was skipped, not passed */
  unread: Array<{ what: string; error: string }>
  truncated: string[]
}

// ---- reading ----------------------------------------------------------------------------

const ok = <T>(value: T): Read<T> => ({ ok: true, value })
const errorOf = (err: unknown): string =>
  (err as { body?: { message?: string } }).body?.message ?? (err as Error).message ?? 'read failed'
const statusOf = (err: unknown): number | undefined => {
  const e = err as { code?: number; statusCode?: number; body?: { code?: number } }
  return (typeof e.body === 'object' ? e.body?.code : undefined) ?? e.statusCode ?? e.code
}

async function attempt<T>(fn: () => Promise<T>): Promise<Read<T>> {
  try {
    return ok(await fn())
  } catch (err) {
    return { ok: false, error: errorOf(err) }
  }
}

type Listed<T> = { items: T[]; metadata?: { _continue?: string } }

async function readCertificates(apis: ClusterApis, namespace: string | null): Promise<CertManagerCertificate[]> {
  try {
    const res = (namespace
      ? await apis.custom.listNamespacedCustomObject({ group: 'cert-manager.io', version: 'v1', namespace, plural: 'certificates', limit: LIST_LIMIT })
      : await apis.custom.listClusterCustomObject({ group: 'cert-manager.io', version: 'v1', plural: 'certificates', limit: LIST_LIMIT })) as {
      items?: Array<{
        metadata?: { name?: string; namespace?: string }
        spec?: { secretName?: string }
        status?: { conditions?: Array<{ type: string; status: string; message?: string }> }
      }>
    }
    return (res.items ?? []).map((c) => {
      const ready = c.status?.conditions?.find((x) => x.type === 'Ready')
      return {
        namespace: c.metadata?.namespace ?? '',
        name: c.metadata?.name ?? '',
        secretName: c.spec?.secretName ?? '',
        ready: ready?.status === 'True',
        message: ready?.message ?? null,
      }
    })
  } catch (err) {
    // no cert-manager is an ANSWER ("there are no Certificates"), not a failed read
    if (statusOf(err) === 404) return []
    throw err
  }
}

async function readTlsSecret(apis: ClusterApis, namespace: string, name: string): Promise<TlsSecretFact> {
  try {
    const secret = await apis.core.readNamespacedSecret({ name, namespace })
    if (secret.type !== 'kubernetes.io/tls') return { state: 'wrong-type', type: secret.type ?? 'Opaque' }
    const crt = secret.data?.['tls.crt']
    if (!crt) return { state: 'wrong-type', type: 'kubernetes.io/tls without tls.crt' }
    // only the public half is decoded; tls.key is never read out of the object
    return { state: 'ok', certificate: readCertificate(Buffer.from(crt, 'base64').toString('utf8')) }
  } catch (err) {
    if (statusOf(err) === 404) return { state: 'missing' }
    return { state: 'unreadable', error: errorOf(err) }
  }
}

export async function gatherTrafficFacts(cluster: ClusterRow, namespace: string | null): Promise<TrafficFacts> {
  const apis = await apisFor(cluster)
  const discovery = apis.kc.makeApiClient(DiscoveryV1Api)
  const truncated: string[] = []
  const args = { limit: LIST_LIMIT }

  const listed = async <T>(what: string, fn: () => Promise<Listed<T>>): Promise<Read<T[]>> =>
    attempt(async () => {
      const res = await fn()
      if (res.metadata?._continue) truncated.push(what)
      return res.items
    })

  const [ingresses, ingressClasses, services, slices, pods, nodes, policies, certificates, dns] = await Promise.all([
    listed<V1Ingress>('ingresses', () => apis.networking.listIngressForAllNamespaces(args)),
    listed<V1IngressClass>('ingress classes', () => apis.networking.listIngressClass(args)),
    listed<V1Service>('services', () =>
      namespace ? apis.core.listNamespacedService({ namespace, ...args }) : apis.core.listServiceForAllNamespaces(args),
    ),
    listed<V1EndpointSlice>('endpoint slices', () =>
      namespace ? discovery.listNamespacedEndpointSlice({ namespace, ...args }) : discovery.listEndpointSliceForAllNamespaces(args),
    ),
    listed<V1Pod>('pods', () =>
      namespace ? apis.core.listNamespacedPod({ namespace, ...args }) : apis.core.listPodForAllNamespaces(args),
    ),
    listed<V1Node>('nodes', () => apis.core.listNode(args)),
    listed<V1NetworkPolicy>('network policies', () =>
      namespace
        ? apis.networking.listNamespacedNetworkPolicy({ namespace, ...args })
        : apis.networking.listNetworkPolicyForAllNamespaces(args),
    ),
    attempt(() => readCertificates(apis, namespace)),
    attempt(async () => {
      // CoreDNS and the older kube-dns both carry this label
      const [dnsPods, svc] = await Promise.all([
        apis.core.listNamespacedPod({ namespace: 'kube-system', labelSelector: 'k8s-app=kube-dns' }),
        apis.core.readNamespacedService({ name: 'kube-dns', namespace: 'kube-system' }).catch((err) => {
          if (statusOf(err) === 404) return null
          throw err
        }),
      ])
      return { pods: dnsPods.items, clusterIP: svc?.spec?.clusterIP ?? null }
    }),
  ])

  const tlsSecrets: Record<string, TlsSecretFact> = {}
  if (ingresses.ok) {
    const wanted = new Set<string>()
    for (const ing of ingresses.value) {
      const ns = ing.metadata?.namespace ?? ''
      if (namespace && ns !== namespace) continue
      for (const t of ing.spec?.tls ?? []) if (t.secretName) wanted.add(`${ns}/${t.secretName}`)
    }
    const keys = [...wanted]
    if (keys.length > TLS_SECRET_LIMIT) truncated.push('tls secrets')
    await Promise.all(
      keys.slice(0, TLS_SECRET_LIMIT).map(async (key) => {
        const [ns, name] = key.split('/') as [string, string]
        tlsSecrets[key] = await readTlsSecret(apis, ns, name)
      }),
    )
  }

  return { namespace, ingresses, ingressClasses, services, slices, pods, nodes, policies, certificates, tlsSecrets, dns, truncated }
}

// ---- deriving ---------------------------------------------------------------------------

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`
const keyOf = (namespace: string, name: string): string => `${namespace}/${name}`
const worst = (findings: TrafficFinding[]): HopStatus =>
  findings.some((f) => f.severity === 'error') ? 'error' : findings.some((f) => f.severity === 'warn') ? 'warn' : 'ok'
const worse = (a: HopStatus, b: HopStatus): HopStatus => (a === 'error' || b === 'error' ? 'error' : a === 'warn' || b === 'warn' ? 'warn' : 'ok')
const selectorText = (sel: Record<string, string>): string =>
  Object.entries(sel)
    .map(([k, v]) => `${k}=${v}`)
    .join(',')

const matchesLabels = (labels: Record<string, string>, want: Record<string, string>): boolean =>
  Object.entries(want).every(([k, v]) => labels[k] === v)

/** A full LabelSelector — NetworkPolicy uses matchExpressions, a Service never does. */
export function matchesSelector(labels: Record<string, string>, selector: V1LabelSelector | undefined): boolean {
  if (!selector) return true
  if (!matchesLabels(labels, selector.matchLabels ?? {})) return false
  return (selector.matchExpressions ?? []).every((e) => {
    const has = e.key in labels
    const value = labels[e.key]
    switch (e.operator) {
      case 'In':
        return has && (e.values ?? []).includes(value!)
      case 'NotIn':
        return !has || !(e.values ?? []).includes(value!)
      case 'Exists':
        return has
      case 'DoesNotExist':
        return !has
      default:
        return false
    }
  })
}

const podReady = (pod: V1Pod): boolean =>
  !pod.metadata?.deletionTimestamp && (pod.status?.conditions ?? []).some((c) => c.type === 'Ready' && c.status === 'True')

/**
 * Why a pod is not taking traffic. Ordered by cause, not by symptom: a pod that
 * was never scheduled also has no ready containers, and "not scheduled" is the
 * line that tells somebody what to do.
 */
export function podProblem(pod: V1Pod, nodeReady: boolean | null): string | null {
  if (pod.metadata?.deletionTimestamp) return 'terminating'
  if (podReady(pod)) return nodeReady === false ? `its node ${pod.spec?.nodeName ?? ''} is NotReady` : null
  const conditions = pod.status?.conditions ?? []
  const scheduled = conditions.find((c) => c.type === 'PodScheduled')
  if (scheduled?.status === 'False') return `not scheduled: ${scheduled.message ?? scheduled.reason ?? 'no node fits'}`
  const statuses = [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])]
  for (const s of statuses) {
    const reason = s.state?.waiting?.reason
    if (reason === 'ImagePullBackOff' || reason === 'ErrImagePull') return `image pull failing for ${s.name} (${s.image})`
    if (reason === 'CrashLoopBackOff') {
      const exit = s.lastState?.terminated?.exitCode
      return `container ${s.name} is crash-looping${exit !== undefined ? ` (last exit ${exit})` : ''}`
    }
    if (reason === 'CreateContainerConfigError') return `container ${s.name} cannot start: ${s.state?.waiting?.message ?? reason}`
  }
  if (nodeReady === false) return `its node ${pod.spec?.nodeName ?? ''} is NotReady`
  if (pod.status?.phase === 'Running') {
    const notReady = (pod.status?.containerStatuses ?? []).filter((s) => !s.ready).map((s) => s.name)
    return notReady.length ? `readiness probe failing on ${notReady.join(', ')}` : 'a readiness gate is not satisfied'
  }
  const waiting = statuses.map((s) => s.state?.waiting?.reason).find(Boolean)
  return waiting ?? `phase ${pod.status?.phase ?? 'Unknown'}`
}

/** "3 pods carry app=web, but tier=frontend does not match — they carry tier=front." */
function nearMiss(pods: V1Pod[], selector: Record<string, string>): string | null {
  const entries = Object.entries(selector)
  let best: { pod: V1Pod; matched: number } | null = null
  let sharing = 0
  for (const pod of pods) {
    const labels = pod.metadata?.labels ?? {}
    const matched = entries.filter(([k, v]) => labels[k] === v).length
    if (matched === 0) continue
    sharing += 1
    if (!best || matched > best.matched) best = { pod, matched }
  }
  if (!best) return null
  const labels = best.pod.metadata?.labels ?? {}
  const off = entries
    .filter(([k, v]) => labels[k] !== v)
    .map(([k, v]) => (k in labels ? `${k}=${v} (they carry ${k}=${labels[k]})` : `${k}=${v} (they have no ${k} label)`))
  return `${plural(sharing, 'pod')} match part of the selector, but not ${off.join(' and ')}`
}

function toPodHop(pod: V1Pod, nodeReady: Map<string, boolean> | null): PodHop {
  const node = pod.spec?.nodeName ?? null
  const ready = node && nodeReady ? (nodeReady.get(node) ?? null) : null
  return {
    namespace: pod.metadata?.namespace ?? '',
    name: pod.metadata?.name ?? '',
    status: podStatus(pod),
    ready: podReady(pod),
    ip: pod.status?.podIP ?? null,
    node,
    nodeReady: ready,
    restarts: (pod.status?.containerStatuses ?? []).reduce((n, c) => n + (c.restartCount ?? 0), 0),
    problem: podProblem(pod, ready),
  }
}

function dnsNamesFor(svc: V1Service): string[] {
  const ns = svc.metadata?.namespace ?? ''
  const name = svc.metadata?.name ?? ''
  const fqdn = `${name}.${ns}.svc.${CLUSTER_DOMAIN}`
  const names = [fqdn]
  for (const p of svc.spec?.ports ?? []) {
    if (p.name) names.push(`_${p.name}._${(p.protocol ?? 'TCP').toLowerCase()}.${fqdn}`)
  }
  return names
}

function deriveService(
  svc: V1Service,
  ctx: {
    pods: Read<V1Pod[]>
    slices: Read<V1EndpointSlice[]>
    policies: Read<V1NetworkPolicy[]>
    nodeReady: Map<string, boolean> | null
  },
): ServiceHop {
  const namespace = svc.metadata?.namespace ?? ''
  const name = svc.metadata?.name ?? ''
  const ref: ObjectRef = { kind: 'services', namespace, name }
  const findings: TrafficFinding[] = []
  const type = svc.spec?.type ?? 'ClusterIP'
  const externalName = type === 'ExternalName' ? (svc.spec?.externalName ?? '') : null
  const selector = svc.spec?.selector && Object.keys(svc.spec.selector).length ? svc.spec.selector : null
  const headless = svc.spec?.clusterIP === 'None'

  const nsPods = ctx.pods.ok ? ctx.pods.value.filter((p) => p.metadata?.namespace === namespace) : []
  const matched = selector && ctx.pods.ok ? nsPods.filter((p) => matchesLabels(p.metadata?.labels ?? {}, selector)) : []
  const hops = matched.map((p) => toPodHop(p, ctx.nodeReady))
  const podsReady = hops.filter((p) => p.ready).length

  let endpoints: ServiceHop['endpoints'] = null
  if (ctx.slices.ok) {
    endpoints = { ready: 0, notReady: 0 }
    for (const slice of ctx.slices.value) {
      if (slice.metadata?.namespace !== namespace || slice.metadata?.labels?.['kubernetes.io/service-name'] !== name) continue
      for (const ep of slice.endpoints ?? []) {
        // an absent `ready` means ready — the API's own rule
        if (ep.conditions?.ready === false) endpoints.notReady += 1
        else endpoints.ready += 1
      }
    }
  }

  // ---- does anything stand behind this Service
  if (externalName !== null) {
    // a CNAME: nothing in the cluster to match
  } else if (!selector) {
    if (endpoints && endpoints.ready === 0) {
      findings.push({
        severity: 'warn',
        code: 'no-selector-no-endpoints',
        message: 'This Service has no selector and no endpoints, so nothing answers on it',
        hint: 'A selector-less Service needs an EndpointSlice somebody maintains by hand — or add a selector.',
        ref,
      })
    }
  } else if (ctx.pods.ok) {
    if (matched.length === 0) {
      const near = nearMiss(nsPods, selector)
      findings.push({
        severity: 'error',
        code: 'selector-mismatch',
        message: `No pod in ${namespace} carries ${selectorText(selector)}${near ? `. ${near}` : ''}`,
        hint: near
          ? 'Change the Service selector to the labels the pods actually carry, or relabel the pod template.'
          : 'Either the workload is scaled to zero or was never created, or its pods carry different labels.',
        ref,
      })
    } else if (podsReady === 0) {
      const problems = [...new Set(hops.map((p) => p.problem).filter((p): p is string => Boolean(p)))].slice(0, 3)
      findings.push({
        severity: 'error',
        code: 'no-ready-pods',
        message: `${plural(matched.length, 'pod')} match the selector but none is ready${problems.length ? `: ${problems.join('; ')}` : ''}`,
        ref,
      })
    } else {
      const down = hops.filter((p) => !p.ready)
      if (down.length) {
        const problems = [...new Set(down.map((p) => p.problem).filter((p): p is string => Boolean(p)))].slice(0, 3)
        findings.push({
          severity: 'warn',
          code: 'some-pods-not-ready',
          message: `${podsReady} of ${matched.length} pods are ready${problems.length ? `: ${problems.join('; ')}` : ''}`,
          ref,
        })
      }
      if (endpoints && endpoints.ready === 0) {
        findings.push({
          severity: 'warn',
          code: 'endpoints-empty',
          message: `${plural(podsReady, 'pod')} are ready but the Service has no ready endpoint`,
          hint: 'The endpoint controller may be behind, or a named target port matches no container port.',
          ref,
        })
      }
    }
  }

  // ---- ports
  const declared = matched.flatMap((p) => (p.spec?.containers ?? []).flatMap((c) => c.ports ?? []))
  const ports: ServicePortHop[] = (svc.spec?.ports ?? []).map((p) => {
    const targetPort = (p.targetPort as string | number | undefined) ?? p.port
    let resolves: boolean | null = null
    if (matched.length > 0) {
      if (typeof targetPort === 'string' && !/^\d+$/.test(targetPort)) {
        resolves = declared.some((d) => d.name === targetPort)
        if (!resolves) {
          findings.push({
            severity: 'error',
            code: 'target-port-unnamed',
            message: `Port ${p.port} targets the container port named "${targetPort}", and no matching pod declares a port with that name`,
            hint: 'Name the containerPort in the pod template, or point targetPort at the port number.',
            ref,
          })
        }
      } else if (declared.length > 0) {
        // containerPort is informational: only speak when the pods declare OTHER ports and not this one
        resolves = declared.some((d) => d.containerPort === Number(targetPort))
        if (!resolves) {
          findings.push({
            severity: 'warn',
            code: 'target-port-undeclared',
            message: `Port ${p.port} forwards to ${targetPort}, but the matching pods declare ${[...new Set(declared.map((d) => d.containerPort))].join(', ')}`,
            hint: 'A declared containerPort is not required, so this may still work — check which port the app listens on.',
            ref,
          })
        }
      }
    }
    return {
      name: p.name ?? null,
      port: p.port,
      protocol: p.protocol ?? 'TCP',
      targetPort,
      nodePort: p.nodePort ?? null,
      resolves,
    }
  })

  // ---- outside address
  const externalAddresses = [
    ...(svc.spec?.externalIPs ?? []),
    ...(svc.status?.loadBalancer?.ingress ?? []).map((i) => i.ip ?? i.hostname ?? '').filter(Boolean),
  ]
  if (type === 'LoadBalancer' && (svc.status?.loadBalancer?.ingress ?? []).length === 0) {
    findings.push({
      severity: 'warn',
      code: 'load-balancer-pending',
      message: 'The LoadBalancer has no external address yet',
      hint: 'Nothing in this cluster may provision load balancers — a bare-metal or kubeadm cluster needs a cloud controller, ServiceLB or MetalLB.',
      ref,
    })
  }

  // ---- NetworkPolicy
  const policies: string[] = []
  if (ctx.policies.ok && matched.length > 0) {
    const selecting = ctx.policies.value.filter((np) => {
      if (np.metadata?.namespace !== namespace) return false
      const types = np.spec?.policyTypes ?? ['Ingress']
      if (!types.includes('Ingress')) return false
      return matched.some((p) => matchesSelector(p.metadata?.labels ?? {}, np.spec?.podSelector))
    })
    for (const np of selecting) policies.push(np.metadata?.name ?? '')
    // policies are additive: traffic is denied only when NO selecting policy allows anything
    if (selecting.length > 0 && selecting.every((np) => (np.spec?.ingress ?? []).length === 0)) {
      findings.push({
        severity: 'warn',
        code: 'network-policy-deny',
        message: `NetworkPolicy ${policies.join(', ')} denies all traffic into these pods and no other policy allows any`,
        hint: 'Add a policy that allows the ingress controller (and any caller) to reach these pods. This only applies when the cluster network plugin enforces NetworkPolicy.',
        ref: { kind: 'networkpolicies', namespace, name: policies[0]! },
      })
    } else if (selecting.length > 0) {
      findings.push({
        severity: 'info',
        code: 'network-policy',
        message: `Traffic into these pods is restricted by NetworkPolicy ${policies.join(', ')}`,
      })
    }
  }

  const nodeNames = [...new Set(hops.map((p) => p.node).filter((n): n is string => Boolean(n)))]
  return {
    key: keyOf(namespace, name),
    namespace,
    name,
    type,
    clusterIP: svc.spec?.clusterIP ?? null,
    headless,
    externalName,
    externalAddresses,
    selector,
    ports,
    endpoints,
    pods: hops
      // the broken ones first — they are what somebody opened this to find
      .sort((a, b) => Number(a.ready) - Number(b.ready) || a.name.localeCompare(b.name))
      .slice(0, PODS_PER_SERVICE),
    podsTotal: matched.length,
    podsReady,
    nodes: nodeNames.map((n) => ({ name: n, ready: ctx.nodeReady ? (ctx.nodeReady.get(n) ?? null) : null })),
    policies,
    dnsNames: externalName !== null ? [`${name}.${namespace}.svc.${CLUSTER_DOMAIN} → CNAME ${externalName}`] : dnsNamesFor(svc),
    routedBy: [],
    status: worst(findings),
    findings,
  }
}

const LEGACY_CLASS_ANNOTATION = 'kubernetes.io/ingress.class'

function resolveClass(
  ing: V1Ingress,
  classes: Read<V1IngressClass[]>,
): { className: string | null; classSource: IngressHop['classSource']; controller: string | null; findings: TrafficFinding[] } {
  const namespace = ing.metadata?.namespace ?? ''
  const name = ing.metadata?.name ?? ''
  const ref: ObjectRef = { kind: 'ingresses', namespace, name }
  const findings: TrafficFinding[] = []
  const spec = ing.spec?.ingressClassName ?? null
  const annotated = ing.metadata?.annotations?.[LEGACY_CLASS_ANNOTATION] ?? null
  const known = classes.ok ? classes.value : null
  const controllerOf = (cls: string): string | null => known?.find((c) => c.metadata?.name === cls)?.spec?.controller ?? null

  if (spec) {
    if (known && !known.some((c) => c.metadata?.name === spec)) {
      findings.push({
        severity: 'error',
        code: 'class-missing',
        message: `Ingress class "${spec}" does not exist on this cluster, so no controller serves this Ingress`,
        hint: known.length ? `Classes here: ${known.map((c) => c.metadata?.name).join(', ')}` : 'No ingress controller is installed.',
        ref,
      })
    }
    return { className: spec, classSource: 'spec', controller: controllerOf(spec), findings }
  }
  if (annotated) {
    findings.push({
      severity: 'info',
      code: 'class-annotation',
      message: `The class comes from the deprecated ${LEGACY_CLASS_ANNOTATION} annotation`,
      hint: 'Set spec.ingressClassName instead; newer controllers may ignore the annotation.',
    })
    return { className: annotated, classSource: 'annotation', controller: controllerOf(annotated), findings }
  }
  if (!known) return { className: null, classSource: 'none', controller: null, findings }
  const defaults = known.filter((c) => c.metadata?.annotations?.['ingressclass.kubernetes.io/is-default-class'] === 'true')
  if (defaults.length === 1) {
    const cls = defaults[0]!.metadata?.name ?? ''
    return { className: cls, classSource: 'default', controller: defaults[0]!.spec?.controller ?? null, findings }
  }
  findings.push({
    severity: 'warn',
    code: defaults.length === 0 ? 'no-class' : 'ambiguous-default-class',
    message:
      defaults.length === 0
        ? 'This Ingress names no class and the cluster has no default class, so no controller picks it up'
        : `This Ingress names no class and ${defaults.map((c) => c.metadata?.name).join(' and ')} are both marked default`,
    hint: known.length ? `Set the ingress class to one of: ${known.map((c) => c.metadata?.name).join(', ')}` : 'No ingress controller is installed.',
    ref,
  })
  return { className: null, classSource: 'none', controller: null, findings }
}

function deriveTls(
  ing: V1Ingress,
  f: TrafficFacts,
  issuer: string | null,
  findings: TrafficFinding[],
): IngressTlsHop[] {
  const namespace = ing.metadata?.namespace ?? ''
  const name = ing.metadata?.name ?? ''
  const ref: ObjectRef = { kind: 'ingresses', namespace, name }
  const ruleHosts = new Set((ing.spec?.rules ?? []).map((r) => r.host).filter((h): h is string => Boolean(h)))
  const certs = f.certificates.ok ? f.certificates.value : []

  return (ing.spec?.tls ?? []).map((t) => {
    const hosts = t.hosts ?? []
    const stray = hosts.filter((h) => !ruleHosts.has(h))
    if (stray.length) {
      findings.push({
        severity: 'info',
        code: 'tls-host-unrouted',
        message: `TLS lists ${stray.join(', ')}, which no rule routes`,
      })
    }
    if (!t.secretName) {
      return { hosts, secretName: null, state: 'default', notAfter: null, names: [], message: "Served with the controller's default certificate" }
    }
    const fact = f.tlsSecrets[keyOf(namespace, t.secretName)]
    const secretRef: ObjectRef = { kind: 'secrets', namespace, name: t.secretName }
    const certificate = certs.find((c) => c.namespace === namespace && c.secretName === t.secretName)

    if (!fact || fact.state === 'unreadable') {
      return {
        hosts,
        secretName: t.secretName,
        state: 'unknown',
        notAfter: null,
        names: [],
        message: fact ? `Secret could not be read: ${fact.error}` : 'Secret was not read',
      }
    }
    if (fact.state === 'missing') {
      if (issuer || certificate) {
        const why = certificate?.message ?? `waiting for cert-manager (${issuer ?? certificate?.name})`
        findings.push({
          severity: 'warn',
          code: 'tls-pending',
          message: `Certificate for ${hosts.join(', ') || t.secretName} has not been issued yet: ${why}`,
          hint: 'Until it arrives the controller serves its default certificate and browsers warn. An HTTP-01 challenge needs the host to resolve to this cluster and port 80 to be reachable.',
          ref,
        })
        return { hosts, secretName: t.secretName, state: 'pending', notAfter: null, names: [], message: why }
      }
      findings.push({
        severity: 'error',
        code: 'tls-secret-missing',
        message: `TLS secret ${t.secretName} does not exist in ${namespace}`,
        hint: 'Create a kubernetes.io/tls Secret with that name, or annotate the Ingress with a cert-manager issuer.',
        ref,
      })
      return { hosts, secretName: t.secretName, state: 'missing', notAfter: null, names: [], message: 'Secret does not exist' }
    }
    if (fact.state === 'wrong-type') {
      findings.push({
        severity: 'error',
        code: 'tls-secret-wrong-type',
        message: `Secret ${t.secretName} is ${fact.type}, not a kubernetes.io/tls Secret with tls.crt and tls.key`,
        ref: secretRef,
      })
      return { hosts, secretName: t.secretName, state: 'wrong-type', notAfter: null, names: [], message: `Secret is ${fact.type}` }
    }

    const cert = fact.certificate
    const days = Math.floor((new Date(cert.notAfter).getTime() - Date.now()) / 86_400_000)
    const uncovered = hosts.filter((h) => !certificateCovers(cert.names, h))
    if (uncovered.length) {
      findings.push({
        severity: 'warn',
        code: 'tls-host-uncovered',
        message: `The certificate in ${t.secretName} covers ${cert.names.join(', ') || 'no names'}, not ${uncovered.join(', ')}`,
        ref: secretRef,
      })
    }
    if (days < 0) {
      findings.push({ severity: 'error', code: 'tls-expired', message: `The certificate in ${t.secretName} expired ${plural(-days, 'day')} ago`, ref: secretRef })
      return { hosts, secretName: t.secretName, state: 'expired', notAfter: cert.notAfter, names: cert.names, message: `Expired ${plural(-days, 'day')} ago` }
    }
    if (days <= EXPIRY_WARN_DAYS) {
      findings.push({
        severity: 'warn',
        code: 'tls-expiring',
        message: `The certificate in ${t.secretName} expires in ${plural(days, 'day')}`,
        ...(certificate && !certificate.ready ? { hint: `cert-manager has not renewed it: ${certificate.message ?? 'Certificate is not ready'}` } : {}),
        ref: secretRef,
      })
      return { hosts, secretName: t.secretName, state: 'expiring', notAfter: cert.notAfter, names: cert.names, message: `Expires in ${plural(days, 'day')}` }
    }
    return {
      hosts,
      secretName: t.secretName,
      state: 'ok',
      notAfter: cert.notAfter,
      names: cert.names,
      message: `Valid until ${cert.notAfter.slice(0, 10)}`,
    }
  })
}

function deriveDns(f: TrafficFacts): DnsHealth | null {
  if (!f.dns.ok) return null
  const { pods, clusterIP } = f.dns.value
  const ready = pods.filter(podReady).length
  const findings: TrafficFinding[] = []
  if (pods.length === 0) {
    findings.push({
      severity: 'error',
      code: 'dns-absent',
      message: 'No cluster DNS pod was found in kube-system, so Service names do not resolve inside the cluster',
      hint: 'Looked for pods labelled k8s-app=kube-dns (CoreDNS and kube-dns both carry it).',
    })
  } else if (ready === 0) {
    const problems = [...new Set(pods.map((p) => podProblem(p, null)).filter((p): p is string => Boolean(p)))].slice(0, 3)
    findings.push({
      severity: 'error',
      code: 'dns-down',
      message: `None of the ${plural(pods.length, 'cluster DNS pod')} is ready, so Service names do not resolve${problems.length ? `: ${problems.join('; ')}` : ''}`,
    })
  } else if (ready < pods.length) {
    findings.push({ severity: 'warn', code: 'dns-degraded', message: `${ready} of ${pods.length} cluster DNS pods are ready` })
  }
  if (pods.length > 0 && !clusterIP) {
    findings.push({
      severity: 'warn',
      code: 'dns-service-missing',
      message: 'Service kube-system/kube-dns does not exist, so pods have no resolver address',
    })
  }
  return { status: worst(findings), podsReady: ready, podsTotal: pods.length, clusterIP, clusterDomain: CLUSTER_DOMAIN, findings }
}

export function deriveTraffic(f: TrafficFacts): TrafficView {
  const unread: TrafficView['unread'] = []
  const note = (what: string, r: Read<unknown>) => {
    if (!r.ok) unread.push({ what, error: r.error })
  }
  note('ingresses', f.ingresses)
  note('ingress classes', f.ingressClasses)
  note('services', f.services)
  note('endpoint slices', f.slices)
  note('pods', f.pods)
  note('nodes', f.nodes)
  note('network policies', f.policies)
  note('cert-manager certificates', f.certificates)
  note('cluster DNS', f.dns)

  const nodeReady = f.nodes.ok
    ? new Map(
        f.nodes.value.map((n) => [
          n.metadata?.name ?? '',
          (n.status?.conditions ?? []).some((c) => c.type === 'Ready' && c.status === 'True'),
        ]),
      )
    : null

  // ---- services
  const services = (f.services.ok ? f.services.value : []).map((svc) =>
    deriveService(svc, { pods: f.pods, slices: f.slices, policies: f.policies, nodeReady }),
  )
  const serviceByKey = new Map(services.map((s) => [s.key, s]))

  // ---- route conflicts: cluster-wide, whatever the namespace filter
  const allIngresses = f.ingresses.ok ? f.ingresses.value : []
  const resolved = new Map(allIngresses.map((ing) => [ing, resolveClass(ing, f.ingressClasses)] as const))
  const claims = new Map<string, RouteConflict>()
  for (const ing of allIngresses) {
    const cls = resolved.get(ing)!.className
    for (const rule of ing.spec?.rules ?? []) {
      for (const p of rule.http?.paths ?? []) {
        const host = rule.host ?? ''
        const path = p.path ?? '/'
        const pathType = p.pathType ?? 'ImplementationSpecific'
        const key = `${cls ?? ''}\u0000${host}\u0000${pathType}\u0000${path}`
        const claim = claims.get(key) ?? { className: cls, host, path, pathType, ingresses: [] }
        const mine = { namespace: ing.metadata?.namespace ?? '', name: ing.metadata?.name ?? '', service: p.backend.service?.name ?? null }
        // the same Ingress listing a path twice is its own problem, not a conflict between two
        if (!claim.ingresses.some((i) => i.namespace === mine.namespace && i.name === mine.name)) claim.ingresses.push(mine)
        claims.set(key, claim)
      }
    }
  }
  const inScope = (ns: string): boolean => !f.namespace || ns === f.namespace
  const conflicts = [...claims.values()].filter((c) => c.ingresses.length > 1 && c.ingresses.some((i) => inScope(i.namespace)))

  // ---- ingresses
  const ingresses: IngressHop[] = allIngresses
    .filter((ing) => inScope(ing.metadata?.namespace ?? ''))
    .map((ing) => {
      const namespace = ing.metadata?.namespace ?? ''
      const name = ing.metadata?.name ?? ''
      const ref: ObjectRef = { kind: 'ingresses', namespace, name }
      const cls = resolved.get(ing)!
      const findings: TrafficFinding[] = [...cls.findings]
      const annotations = ing.metadata?.annotations ?? {}
      const issuer = annotations['cert-manager.io/cluster-issuer'] ?? annotations['cert-manager.io/issuer'] ?? null
      const addresses = (ing.status?.loadBalancer?.ingress ?? []).map((i) => i.ip ?? i.hostname ?? '').filter(Boolean)

      if (addresses.length === 0 && !cls.findings.some((x) => x.severity !== 'info')) {
        findings.push({
          severity: 'warn',
          code: 'no-address',
          message: 'No controller has published an address for this Ingress',
          hint: 'The controller may not be running, may not watch this class, or has no LoadBalancer address of its own to publish.',
          ref,
        })
      }

      const rules: IngressRuleHop[] = (ing.spec?.rules ?? []).flatMap((rule) =>
        (rule.http?.paths ?? []).map((p) => {
          const service = p.backend.service?.name ?? null
          const port = p.backend.service?.port?.number ?? p.backend.service?.port?.name ?? null
          const host = rule.host ?? ''
          const path = p.path ?? '/'
          const where = `${host || '*'}${path}`
          let own: HopStatus = 'ok'
          let serviceKey: string | null = null
          let problem: IngressRuleHop['problem'] = null
          if (!service) {
            // a resource backend (an object-storage bucket, say) — nothing in the cluster to follow
          } else if (f.services.ok) {
            const hop = serviceByKey.get(keyOf(namespace, service))
            if (!hop) {
              own = 'error'
              problem = 'backend-missing'
              findings.push({
                severity: 'error',
                code: 'backend-missing',
                message: `${where} routes to Service ${service}, which does not exist in ${namespace}`,
                hint: 'An Ingress can only route to a Service in its own namespace.',
                ref,
              })
            } else {
              serviceKey = hop.key
              if (!hop.routedBy.some((r) => r.namespace === namespace && r.name === name)) hop.routedBy.push({ namespace, name })
              const exposed = hop.ports.some((sp) => (typeof port === 'number' ? sp.port === port : sp.name === port))
              if (port !== null && !exposed) {
                own = 'error'
                problem = 'backend-port'
                findings.push({
                  severity: 'error',
                  code: 'backend-port',
                  message: `${where} routes to ${service}:${port}, but the Service exposes ${
                    hop.ports.map((sp) => (sp.name ? `${sp.port} (${sp.name})` : String(sp.port))).join(', ') || 'no port'
                  }`,
                  ref,
                })
              }
              own = worse(own, hop.status)
            }
          }
          return { host, path, pathType: p.pathType ?? 'ImplementationSpecific', service, port, serviceKey, problem, status: own }
        }),
      )

      const backend = ing.spec?.defaultBackend?.service
      if (rules.length === 0 && !ing.spec?.defaultBackend) {
        findings.push({ severity: 'warn', code: 'no-rules', message: 'This Ingress has no rule and no default backend, so it routes nothing', ref })
      }

      const tls = deriveTls(ing, f, issuer, findings)

      const mine = conflicts.filter((c) => c.ingresses.some((i) => i.namespace === namespace && i.name === name))
      for (const c of mine) {
        const others = c.ingresses.filter((i) => !(i.namespace === namespace && i.name === name))
        findings.push({
          severity: 'warn',
          code: 'route-conflict',
          message: `${c.host || '*'}${c.path} is also claimed by ${others.map((o) => `${o.namespace}/${o.name}`).join(', ')}`,
          hint: 'Which Ingress wins is up to the controller — usually the oldest. Give each a distinct host or path.',
          ref,
        })
      }

      return {
        key: keyOf(namespace, name),
        namespace,
        name,
        className: cls.className,
        classSource: cls.classSource,
        controller: cls.controller,
        addresses,
        hosts: [...new Set((ing.spec?.rules ?? []).map((r) => r.host).filter((h): h is string => Boolean(h)))],
        issuer,
        tls,
        rules,
        defaultBackend: ing.spec?.defaultBackend
          ? { service: backend?.name ?? null, port: backend?.port?.number ?? backend?.port?.name ?? null }
          : null,
        status: worst(findings),
        findings,
      }
    })

  const dns = deriveDns(f)
  const hops = [...ingresses, ...services]
  return {
    namespace: f.namespace,
    ingresses: ingresses.sort((a, b) => a.key.localeCompare(b.key)),
    services: services.sort((a, b) => a.key.localeCompare(b.key)),
    conflicts,
    ingressClasses: (f.ingressClasses.ok ? f.ingressClasses.value : []).map((c) => ({
      name: c.metadata?.name ?? '',
      controller: c.spec?.controller ?? '',
      isDefault: c.metadata?.annotations?.['ingressclass.kubernetes.io/is-default-class'] === 'true',
    })),
    dns,
    summary: {
      ingresses: ingresses.length,
      services: services.length,
      broken: hops.filter((h) => h.status === 'error').length,
      warnings: hops.filter((h) => h.status === 'warn').length,
      conflicts: conflicts.length,
    },
    unread,
    truncated: f.truncated,
  }
}

export async function clusterTraffic(cluster: ClusterRow, namespace: string | null): Promise<TrafficView> {
  return deriveTraffic(await gatherTrafficFacts(cluster, namespace))
}

// ---- timeline (§20) -----------------------------------------------------------------------

export type TimelineSource = 'event' | 'operation' | 'deployment' | 'alert'

export interface TimelineEntry {
  at: string
  source: TimelineSource
  tone: 'ok' | 'info' | 'warn' | 'error'
  title: string
  detail: string
  ref?: ObjectRef
}

const EVENT_KIND_TO_READER: Record<string, string> = {
  Pod: 'pods',
  Service: 'services',
  Ingress: 'ingresses',
  Deployment: 'deployments',
  ReplicaSet: 'replicasets',
  StatefulSet: 'statefulsets',
  DaemonSet: 'daemonsets',
}

/**
 * One timeline for one Service's path: what the cluster said (events on the
 * Service, its Ingresses, its pods and the workloads that own them), what people
 * did here (`k8s_operations` in the namespace), what was deployed onto this
 * cluster's target, and which Kubernetes alerts fired. Each source is read
 * independently — one failing costs its own rows and is named in `unread`.
 *
 * Log lines are not merged in: a pod's logs are one click away on the pod, and
 * interleaving thousands of lines would bury the dozen entries that explain a
 * break. Kubernetes keeps events for about an hour, so the cluster's half of an
 * older window is simply absent.
 */
export async function trafficTimeline(
  cluster: ClusterRow,
  query: TrafficTimelineQuery,
): Promise<{ items: TimelineEntry[]; unread: Array<{ what: string; error: string }>; since: string }> {
  const since = new Date(Date.now() - query.hours * 3_600_000).toISOString()
  const unread: Array<{ what: string; error: string }> = []
  const items: TimelineEntry[] = []
  const { namespace, service } = query

  // ---- cluster events for the objects on the path
  const events = await attempt(async () => {
    const apis = await apisFor(cluster)
    const [svc, pods, ingresses, list] = await Promise.all([
      apis.core.readNamespacedService({ name: service, namespace }),
      apis.core.listNamespacedPod({ namespace, limit: LIST_LIMIT }),
      apis.networking.listNamespacedIngress({ namespace, limit: LIST_LIMIT }),
      apis.core.listNamespacedEvent({ namespace, limit: 1000 }),
    ])
    const selector = svc.spec?.selector ?? {}
    const names = new Set<string>([service])
    if (Object.keys(selector).length) {
      for (const pod of pods.items) {
        if (!matchesLabels(pod.metadata?.labels ?? {}, selector)) continue
        names.add(pod.metadata?.name ?? '')
        for (const owner of pod.metadata?.ownerReferences ?? []) {
          names.add(owner.name)
          // a ReplicaSet is `<deployment>-<hash>`: the Deployment's events are the rollout's story
          if (owner.kind === 'ReplicaSet') names.add(owner.name.replace(/-[a-z0-9]+$/, ''))
        }
      }
    }
    for (const ing of ingresses.items) {
      const routes = (ing.spec?.rules ?? []).some((r) => (r.http?.paths ?? []).some((p) => p.backend.service?.name === service))
      if (routes || ing.spec?.defaultBackend?.service?.name === service) names.add(ing.metadata?.name ?? '')
    }
    return list.items.filter((ev) => names.has(ev.involvedObject?.name ?? ''))
  })
  if (!events.ok) unread.push({ what: 'cluster events', error: events.error })
  else {
    for (const ev of events.value) {
      const stamp = ev.lastTimestamp ?? ev.eventTime ?? ev.firstTimestamp ?? ev.metadata?.creationTimestamp
      if (!stamp) continue
      const at = new Date(stamp).toISOString()
      if (at < since) continue
      const kind = ev.involvedObject?.kind ?? ''
      const reader = EVENT_KIND_TO_READER[kind]
      items.push({
        at,
        source: 'event',
        tone: ev.type === 'Warning' ? 'warn' : 'info',
        title: `${ev.reason ?? 'Event'} · ${kind}/${ev.involvedObject?.name ?? ''}`,
        detail: `${ev.message ?? ''}${(ev.count ?? 1) > 1 ? ` (×${ev.count})` : ''}`,
        ...(reader ? { ref: { kind: reader, namespace, name: ev.involvedObject?.name ?? '' } } : {}),
      })
    }
  }

  // ---- what people did in this namespace
  const ops = await attempt(() =>
    db
      .select()
      .from(k8sOperations)
      .where(and(eq(k8sOperations.clusterId, cluster.id), eq(k8sOperations.namespace, namespace), gte(k8sOperations.createdAt, since)))
      .orderBy(desc(k8sOperations.createdAt))
      .limit(100),
  )
  if (!ops.ok) unread.push({ what: 'operations', error: ops.error })
  else {
    for (const op of ops.value) {
      items.push({
        at: new Date(op.createdAt).toISOString(),
        source: 'operation',
        tone: op.status === 'ok' ? 'info' : 'error',
        title: `${op.verb} · ${op.kind}/${op.name}`,
        detail: op.status === 'ok' ? `by ${op.actorType}` : (op.error ?? 'failed'),
      })
    }
  }

  // ---- deployments onto the target this cluster was adopted from
  if (cluster.deployTargetId) {
    const deploys = await attempt(async () => {
      const [target] = await db
        .select({ config: deployTargets.config })
        .from(deployTargets)
        .where(and(eq(deployTargets.id, cluster.deployTargetId!), eq(deployTargets.workspaceId, cluster.workspaceId)))
        .limit(1)
      const cfg = (target?.config as Record<string, unknown> | null) ?? {}
      const targetNamespace = typeof cfg.namespace === 'string' && cfg.namespace ? cfg.namespace : 'default'
      // the target deploys into ONE namespace; anywhere else its deployments are somebody else's story
      if (!target || targetNamespace !== namespace) return []
      return db
        .select({
          name: servicesDeploy.name,
          version: deployments.version,
          status: deployments.status,
          environment: deployments.environment,
          error: deployments.error,
          at: deployments.createdAt,
        })
        .from(deployments)
        .innerJoin(servicesDeploy, eq(servicesDeploy.id, deployments.serviceId))
        .where(
          and(
            eq(deployments.workspaceId, cluster.workspaceId),
            eq(servicesDeploy.targetId, cluster.deployTargetId!),
            gte(deployments.createdAt, since),
          ),
        )
        .orderBy(desc(deployments.createdAt))
        .limit(50)
    })
    if (!deploys.ok) unread.push({ what: 'deployments', error: deploys.error })
    else {
      for (const d of deploys.value) {
        const failed = d.status === 'failed' || d.status === 'unhealthy' || d.status === 'rolled_back'
        items.push({
          at: new Date(d.at).toISOString(),
          source: 'deployment',
          tone: failed ? 'error' : d.status === 'healthy' ? 'ok' : 'info',
          title: `Deploy ${d.name} ${d.version}`,
          detail: `${d.environment} · ${d.status}${d.error ? ` — ${d.error}` : ''}`,
        })
      }
    }
  }

  // ---- Kubernetes alert rules that fired for this cluster
  const fired = await attempt(() =>
    db
      .select({ name: alertRules.name, severity: alerts.severity, status: alerts.status, at: alerts.triggeredAt, resolvedAt: alerts.resolvedAt })
      .from(alerts)
      .innerJoin(alertRules, eq(alertRules.id, alerts.ruleId))
      .where(
        and(
          eq(alerts.workspaceId, cluster.workspaceId),
          gte(alerts.triggeredAt, since),
          sql`${alertRules.condition}->'query'->>'kind' = 'k8s'`,
          // a rule with no clusterId covers every cluster in the workspace
          sql`coalesce(${alertRules.condition}->'query'->>'clusterId', ${cluster.id}) = ${cluster.id}`,
        ),
      )
      .orderBy(desc(alerts.triggeredAt))
      .limit(50),
  )
  if (!fired.ok) unread.push({ what: 'alerts', error: fired.error })
  else {
    for (const a of fired.value) {
      items.push({
        at: new Date(a.at).toISOString(),
        source: 'alert',
        tone: a.resolvedAt ? 'info' : a.severity === 'critical' ? 'error' : 'warn',
        title: `Alert · ${a.name}`,
        detail: a.resolvedAt ? `${a.severity}, resolved` : `${a.severity}, ${a.status}`,
      })
    }
  }

  items.sort((a, b) => b.at.localeCompare(a.at))
  return { items: items.slice(0, 300), unread, since }
}
