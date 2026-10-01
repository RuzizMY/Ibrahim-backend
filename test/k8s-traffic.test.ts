import type { V1EndpointSlice, V1Ingress, V1IngressClass, V1NetworkPolicy, V1Node, V1Pod, V1Service } from '@kubernetes/client-node'
import { describe, expect, it } from 'vitest'
import {
  deriveTraffic,
  matchesSelector,
  podProblem,
  type IngressHop,
  type ServiceHop,
  type TrafficFacts,
  type TrafficFinding,
} from '../src/modules/k8s/traffic.js'

/**
 * KUBERNETES.md §7 · §8 · §20 — the traffic path, derived from fixture objects.
 *
 * The reads need a cluster; the JUDGEMENT does not, and the judgement is what
 * can lie: a path called healthy over a list that failed to load, a selector
 * mismatch reported as "no pods", a conflict missed because the namespace
 * filter hid the other half.
 */

const ok = <T>(value: T) => ({ ok: true as const, value })
const failed = (error: string) => ({ ok: false as const, error })

const pod = (name: string, labels: Record<string, string>, over: Partial<{ ready: boolean; node: string; ns: string; ports: Array<{ name?: string; containerPort: number }>; status: V1Pod['status'] }> = {}): V1Pod => {
  const ready = over.ready ?? true
  return {
    metadata: { name, namespace: over.ns ?? 'shop', labels },
    spec: { nodeName: over.node ?? 'n1', containers: [{ name: 'app', image: 'web:1', ports: over.ports ?? [{ name: 'http', containerPort: 8080 }] }] },
    status: over.status ?? {
      phase: 'Running',
      podIP: '10.1.0.4',
      conditions: [
        { type: 'PodScheduled', status: 'True' },
        { type: 'Ready', status: ready ? 'True' : 'False' },
      ],
      containerStatuses: [{ name: 'app', image: 'web:1', imageID: '', ready, restartCount: 0, state: { running: {} } }],
    },
  } as V1Pod
}

const svc = (name: string, selector: Record<string, string> | undefined, over: Partial<V1Service['spec']> & { ns?: string } = {}): V1Service => {
  const { ns, ...spec } = over
  return {
    metadata: { name, namespace: ns ?? 'shop' },
    spec: { type: 'ClusterIP', clusterIP: '10.96.0.10', selector, ports: [{ name: 'http', port: 80, targetPort: 8080 as never, protocol: 'TCP' }], ...spec },
  } as V1Service
}

const slice = (service: string, ready: number, ns = 'shop'): V1EndpointSlice =>
  ({
    metadata: { name: `${service}-abc`, namespace: ns, labels: { 'kubernetes.io/service-name': service } },
    addressType: 'IPv4',
    endpoints: Array.from({ length: ready }, (_, i) => ({ addresses: [`10.1.0.${i}`], conditions: { ready: true } })),
  }) as V1EndpointSlice

const ingress = (
  name: string,
  rules: Array<{ host?: string; path?: string; service: string; port: number | string }>,
  over: { ns?: string; className?: string | null; tls?: V1Ingress['spec'] extends infer S ? (S extends { tls?: infer T } ? T : never) : never; address?: boolean; annotations?: Record<string, string> } = {},
): V1Ingress =>
  ({
    metadata: { name, namespace: over.ns ?? 'shop', annotations: over.annotations ?? {} },
    spec: {
      ...(over.className === null ? {} : { ingressClassName: over.className ?? 'traefik' }),
      ...(over.tls ? { tls: over.tls } : {}),
      rules: rules.map((r) => ({
        host: r.host,
        http: {
          paths: [
            {
              path: r.path ?? '/',
              pathType: 'Prefix',
              backend: { service: { name: r.service, port: typeof r.port === 'number' ? { number: r.port } : { name: r.port } } },
            },
          ],
        },
      })),
    },
    status: { loadBalancer: { ingress: over.address === false ? [] : [{ ip: '203.0.113.9' }] } },
  }) as V1Ingress

const cls = (name: string, isDefault = false): V1IngressClass =>
  ({
    metadata: { name, annotations: isDefault ? { 'ingressclass.kubernetes.io/is-default-class': 'true' } : {} },
    spec: { controller: `${name}.io/ingress-controller` },
  }) as V1IngressClass

const node = (name: string, ready = true): V1Node =>
  ({ metadata: { name }, status: { conditions: [{ type: 'Ready', status: ready ? 'True' : 'False' }] } }) as V1Node

const dnsPod = pod('coredns-1', { 'k8s-app': 'kube-dns' }, { ns: 'kube-system' })

const facts = (over: Partial<TrafficFacts> = {}): TrafficFacts => ({
  namespace: null,
  ingresses: ok([ingress('web', [{ host: 'shop.example.com', service: 'web', port: 80 }])]),
  ingressClasses: ok([cls('traefik', true)]),
  services: ok([svc('web', { app: 'web' })]),
  slices: ok([slice('web', 1)]),
  pods: ok([pod('web-1', { app: 'web' })]),
  nodes: ok([node('n1')]),
  policies: ok([]),
  certificates: ok([]),
  tlsSecrets: {},
  dns: ok({ pods: [dnsPod], clusterIP: '10.96.0.10' }),
  truncated: [],
  ...over,
})

const codes = (findings: TrafficFinding[]) => findings.map((f) => f.code)
const service = (view: ReturnType<typeof deriveTraffic>, name: string): ServiceHop => {
  const hit = view.services.find((s) => s.name === name)
  if (!hit) throw new Error(`no service ${name}`)
  return hit
}
const ing = (view: ReturnType<typeof deriveTraffic>, name: string): IngressHop => {
  const hit = view.ingresses.find((i) => i.name === name)
  if (!hit) throw new Error(`no ingress ${name}`)
  return hit
}

describe('a healthy path', () => {
  it('joins ingress → service → endpoints → pod → node with nothing to say', () => {
    const view = deriveTraffic(facts())
    expect(view.summary).toEqual({ ingresses: 1, services: 1, broken: 0, warnings: 0, conflicts: 0 })
    const web = service(view, 'web')
    expect(web.status).toBe('ok')
    expect(web.endpoints).toEqual({ ready: 1, notReady: 0 })
    expect(web.pods.map((p) => p.name)).toEqual(['web-1'])
    expect(web.nodes).toEqual([{ name: 'n1', ready: true }])
    expect(web.routedBy).toEqual([{ namespace: 'shop', name: 'web' }])
    expect(web.ports[0]).toMatchObject({ port: 80, targetPort: 8080, resolves: true })
    expect(web.dnsNames).toEqual(['web.shop.svc.cluster.local', '_http._tcp.web.shop.svc.cluster.local'])
    const route = ing(view, 'web')
    expect(route.rules[0]).toMatchObject({ host: 'shop.example.com', serviceKey: 'shop/web', status: 'ok' })
    expect(route).toMatchObject({ className: 'traefik', classSource: 'spec', controller: 'traefik.io/ingress-controller' })
    expect(view.dns).toMatchObject({ status: 'ok', podsReady: 1 })
    expect(view.unread).toEqual([])
  })
})

describe('service → pod breaks', () => {
  it('names the label that does not match rather than just "no pods"', () => {
    const view = deriveTraffic(
      facts({ services: ok([svc('web', { app: 'web', tier: 'frontend' })]), pods: ok([pod('web-1', { app: 'web', tier: 'front' })]), slices: ok([]) }),
    )
    const web = service(view, 'web')
    expect(web.status).toBe('error')
    const finding = web.findings.find((f) => f.code === 'selector-mismatch')!
    expect(finding.message).toContain('tier=frontend (they carry tier=front)')
    // the broken Service drags the route that points at it
    expect(ing(view, 'web').rules[0]!.status).toBe('error')
  })

  it('says why matched pods are not ready', () => {
    const crashing = pod('web-1', { app: 'web' }, {
      status: {
        phase: 'Running',
        conditions: [{ type: 'PodScheduled', status: 'True' }, { type: 'Ready', status: 'False' }],
        containerStatuses: [
          { name: 'app', image: 'web:1', imageID: '', ready: false, restartCount: 7, state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: { terminated: { exitCode: 137 } } },
        ],
      } as V1Pod['status'],
    })
    const web = service(deriveTraffic(facts({ pods: ok([crashing]), slices: ok([]) })), 'web')
    expect(codes(web.findings)).toContain('no-ready-pods')
    expect(web.findings[0]!.message).toContain('container app is crash-looping (last exit 137)')
    expect(web.pods[0]).toMatchObject({ ready: false, restarts: 7 })
  })

  it('reads scheduling, image-pull and readiness failures in cause order', () => {
    const base = pod('p', {})
    expect(podProblem(base, true)).toBeNull()
    expect(podProblem(base, false)).toBe('its node n1 is NotReady')
    const unscheduled = { ...base, status: { phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'False', message: '0/3 nodes are available: insufficient cpu' }] } } as V1Pod
    expect(podProblem(unscheduled, null)).toBe('not scheduled: 0/3 nodes are available: insufficient cpu')
    const pull = {
      ...base,
      status: { phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'True' }], containerStatuses: [{ name: 'app', image: 'web:nope', state: { waiting: { reason: 'ImagePullBackOff' } } }] },
    } as V1Pod
    expect(podProblem(pull, true)).toBe('image pull failing for app (web:nope)')
    expect(podProblem(pod('p', {}, { ready: false }), true)).toBe('readiness probe failing on app')
  })

  it('fails a named target port no pod declares, and only warns on an undeclared number', () => {
    const named = service(deriveTraffic(facts({ services: ok([svc('web', { app: 'web' }, { ports: [{ port: 80, targetPort: 'metrics' as never }] })]) })), 'web')
    expect(named.status).toBe('error')
    expect(codes(named.findings)).toEqual(['target-port-unnamed'])
    const numbered = service(deriveTraffic(facts({ services: ok([svc('web', { app: 'web' }, { ports: [{ port: 80, targetPort: 9000 as never }] })]) })), 'web')
    expect(numbered.status).toBe('warn')
    // pods that declare no port at all give nothing to compare against
    const silent = service(
      deriveTraffic(facts({ services: ok([svc('web', { app: 'web' }, { ports: [{ port: 80, targetPort: 9000 as never }] })]), pods: ok([pod('web-1', { app: 'web' }, { ports: [] })]) })),
      'web',
    )
    expect(silent.findings).toEqual([])
    expect(silent.ports[0]!.resolves).toBeNull()
  })

  it('flags a default-deny NetworkPolicy, and only informs when another policy allows', () => {
    const deny: V1NetworkPolicy = { metadata: { name: 'deny-all', namespace: 'shop' }, spec: { podSelector: {}, policyTypes: ['Ingress'] } }
    const allow: V1NetworkPolicy = { metadata: { name: 'allow-web', namespace: 'shop' }, spec: { podSelector: { matchLabels: { app: 'web' } }, ingress: [{}] } }
    const denied = service(deriveTraffic(facts({ policies: ok([deny]) })), 'web')
    expect(codes(denied.findings)).toEqual(['network-policy-deny'])
    const allowed = service(deriveTraffic(facts({ policies: ok([deny, allow]) })), 'web')
    expect(codes(allowed.findings)).toEqual(['network-policy'])
    expect(allowed.status).toBe('ok')
    expect(allowed.policies).toEqual(['deny-all', 'allow-web'])
  })

  it('matches label selectors with expressions', () => {
    expect(matchesSelector({ app: 'web' }, { matchExpressions: [{ key: 'app', operator: 'In', values: ['web', 'api'] }] })).toBe(true)
    expect(matchesSelector({ app: 'web' }, { matchExpressions: [{ key: 'tier', operator: 'Exists' }] })).toBe(false)
    expect(matchesSelector({ app: 'web' }, { matchExpressions: [{ key: 'tier', operator: 'DoesNotExist' }] })).toBe(true)
    expect(matchesSelector({}, {})).toBe(true)
  })

  it('leaves an ExternalName Service alone and reports a pending LoadBalancer', () => {
    const view = deriveTraffic(
      facts({
        services: ok([
          svc('db', undefined, { type: 'ExternalName', externalName: 'db.internal' }),
          svc('edge', { app: 'web' }, { type: 'LoadBalancer' }),
        ]),
        ingresses: ok([]),
        slices: ok([slice('edge', 1)]),
      }),
    )
    expect(service(view, 'db')).toMatchObject({ status: 'ok', externalName: 'db.internal' })
    expect(codes(service(view, 'edge').findings)).toEqual(['load-balancer-pending'])
  })
})

describe('ingress → service breaks', () => {
  it('fails a backend Service that does not exist and a port it does not expose', () => {
    const view = deriveTraffic(
      facts({
        ingresses: ok([
          ingress('web', [
            { host: 'a.example.com', service: 'missing', port: 80 },
            { host: 'b.example.com', service: 'web', port: 8443 },
            { host: 'c.example.com', service: 'web', port: 'http' },
          ]),
        ]),
      }),
    )
    const route = ing(view, 'web')
    expect(codes(route.findings)).toEqual(['backend-missing', 'backend-port'])
    expect(route.rules.map((r) => r.status)).toEqual(['error', 'error', 'ok'])
    expect(route.rules.map((r) => r.problem)).toEqual(['backend-missing', 'backend-port', null])
  })

  it('resolves the class from spec, the legacy annotation, the default, or nothing', () => {
    const view = deriveTraffic(
      facts({
        ingressClasses: ok([cls('traefik'), cls('nginx')]),
        ingresses: ok([
          ingress('typo', [{ service: 'web', port: 80 }], { className: 'trafik' }),
          ingress('legacy', [{ host: 'l.example.com', service: 'web', port: 80 }], { className: null, annotations: { 'kubernetes.io/ingress.class': 'nginx' } }),
          ingress('bare', [{ host: 'b.example.com', service: 'web', port: 80 }], { className: null }),
        ]),
      }),
    )
    expect(codes(ing(view, 'typo').findings)).toEqual(['class-missing'])
    expect(ing(view, 'legacy')).toMatchObject({ className: 'nginx', classSource: 'annotation', status: 'ok' })
    expect(ing(view, 'bare')).toMatchObject({ className: null, classSource: 'none', status: 'warn' })
    expect(codes(ing(view, 'bare').findings)).toEqual(['no-class'])
    const withDefault = deriveTraffic(facts({ ingresses: ok([ingress('bare', [{ service: 'web', port: 80 }], { className: null })]) }))
    expect(ing(withDefault, 'bare')).toMatchObject({ className: 'traefik', classSource: 'default', status: 'ok' })
  })

  it('warns when no controller has published an address', () => {
    const view = deriveTraffic(facts({ ingresses: ok([ingress('web', [{ service: 'web', port: 80 }], { address: false })]) }))
    expect(codes(ing(view, 'web').findings)).toEqual(['no-address'])
  })

  it('finds a host+path claimed twice, across namespaces, even under a namespace filter', () => {
    const view = deriveTraffic(
      facts({
        namespace: 'shop',
        ingresses: ok([
          ingress('web', [{ host: 'shop.example.com', service: 'web', port: 80 }]),
          ingress('other', [{ host: 'shop.example.com', service: 'api', port: 80 }], { ns: 'staging' }),
          // a different class is a different controller: not a conflict
          ingress('nginx-side', [{ host: 'shop.example.com', service: 'web', port: 80 }], { ns: 'staging', className: 'nginx' }),
        ]),
      }),
    )
    expect(view.ingresses.map((i) => i.name)).toEqual(['web'])
    expect(view.conflicts).toHaveLength(1)
    expect(view.conflicts[0]!.ingresses.map((i) => `${i.namespace}/${i.name}`)).toEqual(['shop/web', 'staging/other'])
    expect(codes(ing(view, 'web').findings)).toContain('route-conflict')
  })
})

describe('tls', () => {
  const tls = [{ hosts: ['shop.example.com'], secretName: 'shop-tls' }]
  const cert = (daysLeft: number, names = ['shop.example.com']) => ({
    state: 'ok' as const,
    certificate: { subject: 'CN=shop', names, notBefore: new Date(0).toISOString(), notAfter: new Date(Date.now() + daysLeft * 86_400_000 + 3_600_000).toISOString() },
  })
  const withTls = (over: Partial<TrafficFacts>, annotations: Record<string, string> = {}) =>
    ing(deriveTraffic(facts({ ingresses: ok([ingress('web', [{ host: 'shop.example.com', service: 'web', port: 80 }], { tls, annotations })]), ...over })), 'web')

  it('is ok with a valid certificate that covers the host', () => {
    const route = withTls({ tlsSecrets: { 'shop/shop-tls': cert(60) } })
    expect(route.status).toBe('ok')
    expect(route.tls[0]).toMatchObject({ state: 'ok', names: ['shop.example.com'] })
  })

  it('warns before expiry, fails after, and warns on a name mismatch', () => {
    expect(withTls({ tlsSecrets: { 'shop/shop-tls': cert(10) } }).tls[0]!.state).toBe('expiring')
    const expired = withTls({ tlsSecrets: { 'shop/shop-tls': cert(-3) } })
    expect(expired.status).toBe('error')
    expect(codes(expired.findings)).toEqual(['tls-expired'])
    expect(codes(withTls({ tlsSecrets: { 'shop/shop-tls': cert(60, ['*.other.com']) } }).findings)).toEqual(['tls-host-uncovered'])
  })

  it('a missing secret is pending under cert-manager and an error without it', () => {
    const bare = withTls({ tlsSecrets: { 'shop/shop-tls': { state: 'missing' } } })
    expect(bare.status).toBe('error')
    expect(codes(bare.findings)).toEqual(['tls-secret-missing'])
    const issuing = withTls({ tlsSecrets: { 'shop/shop-tls': { state: 'missing' } } }, { 'cert-manager.io/cluster-issuer': 'letsencrypt' })
    expect(issuing).toMatchObject({ status: 'warn', issuer: 'letsencrypt' })
    expect(issuing.tls[0]!.state).toBe('pending')
    const waiting = withTls({
      tlsSecrets: { 'shop/shop-tls': { state: 'missing' } },
      certificates: ok([{ namespace: 'shop', name: 'shop', secretName: 'shop-tls', ready: false, message: 'Waiting for HTTP-01 challenge' }]),
    })
    expect(waiting.findings[0]!.message).toContain('Waiting for HTTP-01 challenge')
  })

  it('never calls an unread secret valid', () => {
    const route = withTls({ tlsSecrets: { 'shop/shop-tls': { state: 'unreadable', error: 'forbidden' } } })
    expect(route.tls[0]).toMatchObject({ state: 'unknown', message: 'Secret could not be read: forbidden' })
  })
})

describe('a read that failed', () => {
  it('skips the checks that needed it and names it, instead of passing them', () => {
    const view = deriveTraffic(facts({ pods: failed('pods is forbidden'), slices: failed('timeout'), dns: failed('forbidden') }))
    const web = service(view, 'web')
    // no pods were read, so "no pod matches the selector" must NOT be claimed
    expect(web.findings).toEqual([])
    expect(web.endpoints).toBeNull()
    expect(view.dns).toBeNull()
    expect(view.unread.map((u) => u.what)).toEqual(['endpoint slices', 'pods', 'cluster DNS'])
  })

  it('does not report a backend as missing when services could not be listed', () => {
    const view = deriveTraffic(facts({ services: failed('forbidden') }))
    expect(ing(view, 'web').findings).toEqual([])
    expect(ing(view, 'web').rules[0]!.serviceKey).toBeNull()
  })
})

describe('cluster dns', () => {
  it('fails when no DNS pod is ready', () => {
    const down = pod('coredns-1', { 'k8s-app': 'kube-dns' }, { ns: 'kube-system', ready: false })
    expect(deriveTraffic(facts({ dns: ok({ pods: [down], clusterIP: '10.96.0.10' }) })).dns).toMatchObject({ status: 'error', podsReady: 0 })
    expect(deriveTraffic(facts({ dns: ok({ pods: [], clusterIP: null }) })).dns!.findings.map((f) => f.code)).toEqual(['dns-absent'])
  })
})
