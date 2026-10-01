import { describe, expect, it } from 'vitest'
import type { RegistryView } from '../src/modules/applications/registry.js'
import type { TargetRouting } from '../src/modules/deployments/routing-config.js'
import { deriveChecks, setupFromFacts, type CheckId, type SetupCheck, type SetupFacts } from '../src/modules/k8s/setup.js'

/**
 * KUBERNETES.md §28 CS0 — the readiness checklist, derived from fixture facts.
 *
 * The reads need a cluster; the JUDGEMENT does not, and the judgement is the
 * part that can lie: `unknown` on a failed read (never `ok`), the one-server
 * taint trap, and a Fix that is shown unavailable instead of attempted.
 */

const ok = <T>(value: T) => ({ ok: true as const, value })
const failed = (error: string) => ({ ok: false as const, error })

const routing = (over: Partial<TargetRouting> = {}): TargetRouting => ({
  ingressClass: 'traefik',
  tlsMode: 'acme',
  clusterIssuer: 'le',
  source: { ingressClass: 'target', tls: 'target' },
  ...over,
})

const registry: RegistryView = {
  source: 'workspace',
  server: 'ghcr.io',
  pathPrefix: 'acme',
  username: 'bot',
  hasPassword: true,
  imageExample: 'ghcr.io/acme/my-app:<commit>',
}

const worker = (name: string, over: Record<string, unknown> = {}) => ({
  name,
  hostname: name,
  ready: true,
  notReadyReason: null,
  unschedulable: false,
  controlPlane: false,
  address: '10.0.0.5',
  ...over,
})

const healthy = (): SetupFacts => ({
  version: ok({ gitVersion: 'v1.34.1', minor: 34 }),
  nodes: ok([worker('w1')]),
  target: { id: 't1', name: 'prod', namespace: 'production' },
  routing: routing(),
  namespaceExists: ok(true),
  ingressClasses: ok([{ name: 'traefik', controller: 'traefik.io/ingress-controller', isDefault: true }]),
  controller: ok({
    kind: 'traefik',
    namespace: 'traefik',
    podsReady: 1,
    podsTotal: 1,
    usesHostPort: true,
    services: [{ name: 'traefik', type: 'ClusterIP', externalAddress: null }],
  }),
  certManager: ok({ crd: true, webhookReady: true, issuer: { ready: true, message: null } }),
  defaultCertificate: ok(null),
  appDomains: [],
  pullSecret: ok(true),
  registry,
  can: ok({ createNamespace: true, createCrd: true, createClusterRole: true, createDaemonSet: true }),
})

const byId = (checks: SetupCheck[], id: CheckId): SetupCheck => {
  const hit = checks.find((c) => c.id === id)
  if (!hit) throw new Error(`no check ${id}`)
  return hit
}

describe('a ready cluster', () => {
  it('is all ok, and the summary counts it', () => {
    const setup = setupFromFacts(healthy())
    expect(setup.checks.filter((c) => c.status !== 'ok')).toEqual([])
    expect(setup.summary).toEqual({ ok: setup.checks.length, total: setup.checks.length })
    expect(setup.nodes).toEqual([{ name: 'w1', hostname: 'w1', controlPlane: false, address: '10.0.0.5' }])
  })
})

describe('unknown is never ok', () => {
  it('an unreachable API server fails the first line', () => {
    const f = healthy()
    f.version = failed('connect ECONNREFUSED')
    expect(byId(deriveChecks(f), 'api')).toMatchObject({ status: 'fail' })
  })

  it.each([
    ['nodes', (f: SetupFacts) => (f.nodes = failed('forbidden'))],
    ['namespace', (f: SetupFacts) => (f.namespaceExists = failed('forbidden'))],
    ['ingress', (f: SetupFacts) => (f.ingressClasses = failed('forbidden'))],
    ['https', (f: SetupFacts) => (f.certManager = failed('forbidden'))],
    ['pull-secret', (f: SetupFacts) => (f.pullSecret = failed('forbidden'))],
    ['permissions', (f: SetupFacts) => (f.can = failed('forbidden'))],
  ] as const)('a failed read of %s is unknown and carries no fix', (id, breakIt) => {
    const f = healthy()
    breakIt(f)
    const check = byId(deriveChecks(f), id)
    expect(check.status).toBe('unknown')
    expect(check.detail).toContain('forbidden')
    expect(check.fix).toBeUndefined()
  })

  it('a cluster no deploy target uses has no namespace to judge', () => {
    const f = healthy()
    f.target = null
    const checks = deriveChecks(f)
    expect(byId(checks, 'namespace').status).toBe('unknown')
    expect(byId(checks, 'pull-secret').status).toBe('unknown')
    expect(byId(checks, 'https').status).toBe('unknown')
  })
})

describe('nodes', () => {
  it('the one-server kubeadm trap fails, with the exact taint command', () => {
    const f = healthy()
    f.nodes = ok([worker('cp1', { controlPlane: true, unschedulable: true })])
    const check = byId(deriveChecks(f), 'schedulable')
    expect(check.status).toBe('fail')
    expect(check.manual).toEqual(['kubectl taint nodes cp1 node-role.kubernetes.io/control-plane:NoSchedule-'])
    expect(check.fix).toBeUndefined()
  })

  it('a tainted control plane beside a worker is fine', () => {
    const f = healthy()
    f.nodes = ok([worker('cp1', { controlPlane: true, unschedulable: true }), worker('w1')])
    expect(byId(deriveChecks(f), 'schedulable').status).toBe('ok')
  })

  it('names why a node is NotReady', () => {
    const f = healthy()
    f.nodes = ok([worker('w1'), worker('w2', { ready: false, notReadyReason: 'NetworkUnavailable' })])
    const check = byId(deriveChecks(f), 'nodes')
    expect(check.status).toBe('warn')
    expect(check.detail).toContain('install a CNI')
  })

  it('warns below the oldest supported minor', () => {
    const f = healthy()
    f.version = ok({ gitVersion: 'v1.27.3', minor: 27 })
    expect(byId(deriveChecks(f), 'api').status).toBe('warn')
  })
})

describe('fixes and permission gating', () => {
  it('a missing namespace offers the fix', () => {
    const f = healthy()
    f.namespaceExists = ok(false)
    expect(byId(deriveChecks(f), 'namespace')).toMatchObject({
      status: 'fail',
      fix: { id: 'namespace', available: true },
    })
  })

  it('a fix needing a verb the kubeconfig lacks is unavailable, with the reason', () => {
    const f = healthy()
    f.namespaceExists = ok(false)
    f.ingressClasses = ok([])
    f.controller = ok(null)
    f.can = ok({ createNamespace: false, createCrd: false, createClusterRole: true, createDaemonSet: true })
    const checks = deriveChecks(f)
    expect(byId(checks, 'namespace').fix).toMatchObject({ available: false, unavailableReason: expect.stringContaining('namespaces') })
    expect(byId(checks, 'ingress').fix).toMatchObject({
      id: 'traefik',
      available: false,
      unavailableReason: expect.stringContaining('CustomResourceDefinitions'),
    })
    expect(byId(checks, 'permissions').status).toBe('warn')
  })

  it('unreadable permissions make every install unavailable rather than attempted', () => {
    const f = healthy()
    f.ingressClasses = ok([])
    f.controller = ok(null)
    f.can = failed('forbidden')
    expect(byId(deriveChecks(f), 'ingress').fix).toMatchObject({ available: false })
  })
})

describe('ingress', () => {
  it('no controller: fail, install Traefik', () => {
    const f = healthy()
    f.ingressClasses = ok([])
    f.controller = ok(null)
    expect(byId(deriveChecks(f), 'ingress')).toMatchObject({ status: 'fail', fix: { id: 'traefik', available: true } })
  })

  it('ingress-nginx is used but warned about, and never offered as an install', () => {
    const f = healthy()
    f.ingressClasses = ok([{ name: 'nginx', controller: 'k8s.io/ingress-nginx', isDefault: true }])
    f.controller = ok({ kind: 'ingress-nginx', namespace: 'ingress-nginx', podsReady: 2, podsTotal: 2, usesHostPort: false, services: [{ name: 'c', type: 'LoadBalancer', externalAddress: '1.2.3.4' }] })
    f.routing = routing({ ingressClass: 'nginx' })
    const check = byId(deriveChecks(f), 'ingress')
    expect(check.status).toBe('warn')
    expect(check.detail).toContain('retired')
    expect(check.fix).toBeUndefined()
  })

  it('k3s already runs Traefik: passes, no install offered', () => {
    const f = healthy()
    f.version = ok({ gitVersion: 'v1.34.1+k3s1', minor: 34 })
    f.controller = ok({ kind: 'traefik', namespace: 'kube-system', podsReady: 1, podsTotal: 1, usesHostPort: false, services: [{ name: 'traefik', type: 'LoadBalancer', externalAddress: '10.0.0.5' }] })
    const check = byId(deriveChecks(f), 'ingress')
    expect(check.status).toBe('ok')
    expect(check.detail).toContain('k3s')
    expect(check.fix).toBeUndefined()
  })

  it('a pending LoadBalancer is named, with manual options and no MetalLB-on-AWS advice', () => {
    const f = healthy()
    f.controller = ok({ kind: 'traefik', namespace: 'traefik', podsReady: 1, podsTotal: 1, usesHostPort: false, services: [{ name: 'traefik', type: 'LoadBalancer', externalAddress: null }] })
    const check = byId(deriveChecks(f), 'entry')
    expect(check.status).toBe('warn')
    expect(check.detail).toContain('pending')
    expect(check.manual?.join(' ')).toContain('Do not install MetalLB on AWS')
  })

  it('no default class and none pinned is a warning; a pinned class that does not exist is a failure', () => {
    const f = healthy()
    f.ingressClasses = ok([{ name: 'traefik', controller: 'traefik.io/ingress-controller', isDefault: false }])
    f.routing = routing({ ingressClass: '', source: { ingressClass: 'none', tls: 'target' } })
    expect(byId(deriveChecks(f), 'default-class').status).toBe('warn')
    f.routing = routing({ ingressClass: 'nginx' })
    expect(byId(deriveChecks(f), 'default-class').status).toBe('fail')
  })
})

describe('HTTPS', () => {
  it('none: fail, and the dialog always opens (external needs no cluster permission)', () => {
    const f = healthy()
    f.routing = routing({ tlsMode: 'none', clusterIssuer: '', source: { ingressClass: 'target', tls: 'none' } })
    f.can = ok({ createNamespace: false, createCrd: false, createClusterRole: false, createDaemonSet: false })
    expect(byId(deriveChecks(f), 'https')).toMatchObject({ status: 'fail', fix: { id: 'https', available: true } })
  })

  it('acme without cert-manager, without the issuer, and with an unready one all fail', () => {
    const f = healthy()
    f.certManager = ok({ crd: false, webhookReady: false, issuer: null })
    expect(byId(deriveChecks(f), 'https').detail).toContain('cert-manager is not installed')
    f.certManager = ok({ crd: true, webhookReady: true, issuer: null })
    expect(byId(deriveChecks(f), 'https').detail).toContain('does not exist')
    f.certManager = ok({ crd: true, webhookReady: true, issuer: { ready: false, message: 'bad account' } })
    expect(byId(deriveChecks(f), 'https')).toMatchObject({ status: 'fail', detail: expect.stringContaining('bad account') })
  })

  it('external is ok and installs nothing', () => {
    const f = healthy()
    f.routing = routing({ tlsMode: 'external', clusterIssuer: '' })
    f.certManager = ok({ crd: false, webhookReady: false, issuer: null })
    expect(byId(deriveChecks(f), 'https').status).toBe('ok')
  })

  it('an uploaded certificate warns 30 days before expiry and when an app domain is not covered', () => {
    const f = healthy()
    f.routing = routing({ tlsMode: 'certificate', clusterIssuer: '' })
    const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString()
    const cert = (notAfter: string) => ok({ subject: 'CN=*.example.com', names: ['*.example.com'], notBefore: inDays(-10), notAfter })

    f.defaultCertificate = cert(inDays(200))
    f.appDomains = ['shop.example.com']
    expect(byId(deriveChecks(f), 'https').status).toBe('ok')

    f.defaultCertificate = cert(inDays(12))
    expect(byId(deriveChecks(f), 'https')).toMatchObject({ status: 'warn', detail: expect.stringContaining('expires in') })

    f.defaultCertificate = cert(inDays(200))
    f.appDomains = ['shop.example.com', 'other.org']
    expect(byId(deriveChecks(f), 'https')).toMatchObject({ status: 'warn', detail: expect.stringContaining('other.org') })

    f.defaultCertificate = cert(inDays(-2))
    expect(byId(deriveChecks(f), 'https').status).toBe('fail')

    f.defaultCertificate = ok(null)
    expect(byId(deriveChecks(f), 'https')).toMatchObject({ status: 'fail', fix: { id: 'https' } })
  })
})

describe('registry', () => {
  it('none configured fails and points at settings, and the pull-secret fix waits for it', () => {
    const f = healthy()
    f.registry = { source: 'none', server: '', pathPrefix: '', username: '', hasPassword: false, imageExample: '' }
    f.pullSecret = ok(false)
    const checks = deriveChecks(f)
    expect(byId(checks, 'registry')).toMatchObject({ status: 'fail', link: { href: '/settings?tab=registry' } })
    expect(byId(checks, 'pull-secret').fix).toMatchObject({ available: false, unavailableReason: 'Add a container registry first' })
  })

  it('a missing pull secret is a warning with a fix once the namespace exists', () => {
    const f = healthy()
    f.pullSecret = ok(false)
    expect(byId(deriveChecks(f), 'pull-secret')).toMatchObject({ status: 'warn', fix: { id: 'pull-secret', available: true } })
    f.namespaceExists = ok(false)
    expect(byId(deriveChecks(f), 'pull-secret').fix).toMatchObject({ available: false, unavailableReason: 'Create the namespace first' })
  })
})
