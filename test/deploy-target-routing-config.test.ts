import { afterEach, describe, expect, it } from 'vitest'
import { config } from '../src/config.js'
import { ingressManifest, proxyByDefault } from '../src/modules/applications/domains.js'
import type { AppDeployContext } from '../src/modules/applications/service.js'
import { routingFor, validateRoutingConfig } from '../src/modules/deployments/routing-config.js'
import { validateTargetInput } from '../src/modules/deployments/schemas.js'
import { loadBalancerValues } from '../src/modules/k8s/setup-fix.js'

/**
 * KUBERNETES.md §28 CS1 — per-target routing.
 *
 * The env values became DEFAULTS. What must hold: the target wins, the env is
 * the fallback, and a target carrying neither key renders the Ingress exactly as
 * it did before this existed — that last one is every stored target.
 */

const env = { cls: config.APP_INGRESS_CLASS, issuer: config.APP_ACME_CLUSTER_ISSUER }
const setEnv = (cls: string, issuer: string) => {
  ;(config as { APP_INGRESS_CLASS: string }).APP_INGRESS_CLASS = cls
  ;(config as { APP_ACME_CLUSTER_ISSUER: string }).APP_ACME_CLUSTER_ISSUER = issuer
}
afterEach(() => setEnv(env.cls, env.issuer))

const ctxFor = (targetConfig: Record<string, unknown>): AppDeployContext =>
  ({
    target: { id: 't', type: 'kubernetes', config: targetConfig },
    namespace: 'production',
    deploymentName: 'shop',
    port: 3000,
  }) as unknown as AppDeployContext

describe('routingFor — resolution order', () => {
  it('target config beats env', () => {
    setEnv('nginx', 'env-issuer')
    const r = routingFor({ ingressClass: 'traefik', tls: { mode: 'acme', clusterIssuer: 'mine' } })
    expect(r).toMatchObject({ ingressClass: 'traefik', tlsMode: 'acme', clusterIssuer: 'mine' })
    expect(r.source).toEqual({ ingressClass: 'target', tls: 'target' })
  })

  it('env is the fallback, and says so', () => {
    setEnv('nginx', 'env-issuer')
    const r = routingFor({ namespace: 'production' })
    expect(r).toMatchObject({ ingressClass: 'nginx', tlsMode: 'acme', clusterIssuer: 'env-issuer' })
    expect(r.source).toEqual({ ingressClass: 'env', tls: 'env' })
  })

  it('neither answers: blank class, no TLS', () => {
    setEnv('', '')
    expect(routingFor(null)).toMatchObject({ ingressClass: '', tlsMode: 'none', clusterIssuer: '' })
  })

  it('an acme target naming no issuer borrows the env one — and with neither is plain HTTP, not a promise', () => {
    setEnv('', 'env-issuer')
    expect(routingFor({ tls: { mode: 'acme' } })).toMatchObject({ tlsMode: 'acme', clusterIssuer: 'env-issuer' })
    setEnv('', '')
    expect(routingFor({ tls: { mode: 'acme' } })).toMatchObject({ tlsMode: 'none', clusterIssuer: '' })
  })

  it('a target can turn the env issuer OFF', () => {
    setEnv('', 'env-issuer')
    expect(routingFor({ tls: { mode: 'external' } })).toMatchObject({ tlsMode: 'external', clusterIssuer: '' })
  })
})

describe('ingressManifest — each tls.mode', () => {
  it('acme: tls block + cluster-issuer annotation', () => {
    setEnv('', '')
    const ing = ingressManifest(ctxFor({ ingressClass: 'traefik', tls: { mode: 'acme', clusterIssuer: 'le' } }), ['a.example.com'], 'shop')
    expect(ing.spec?.ingressClassName).toBe('traefik')
    expect(ing.metadata?.annotations).toEqual({ 'cert-manager.io/cluster-issuer': 'le' })
    expect(ing.spec?.tls).toEqual([{ hosts: ['a.example.com'], secretName: 'shop-tls' }])
  })

  it.each(['external', 'certificate', 'none'] as const)('%s: no tls block, no annotation', (mode) => {
    setEnv('', 'env-issuer')
    const ing = ingressManifest(ctxFor({ tls: { mode } }), ['a.example.com'], 'shop')
    expect(ing.spec?.tls).toBeUndefined()
    expect(ing.metadata?.annotations).toEqual({})
    expect(ing.spec?.rules?.[0]?.host).toBe('a.example.com')
  })

  it('a stored target with neither key renders exactly as before', () => {
    setEnv('nginx', 'letsencrypt-prod')
    const withEnv = ingressManifest(ctxFor({ namespace: 'production' }), ['a.example.com'], 'shop')
    expect(withEnv.spec?.ingressClassName).toBe('nginx')
    expect(withEnv.metadata?.annotations).toEqual({ 'cert-manager.io/cluster-issuer': 'letsencrypt-prod' })
    expect(withEnv.spec?.tls).toEqual([{ hosts: ['a.example.com'], secretName: 'shop-tls' }])

    setEnv('', '')
    const bare = ingressManifest(ctxFor({ namespace: 'production' }), ['a.example.com'], 'shop')
    expect(bare.spec).not.toHaveProperty('ingressClassName')
    expect(bare.spec).not.toHaveProperty('tls')
    expect(bare.metadata?.annotations).toEqual({})
  })
})

describe('Cloudflare proxy on a record we create', () => {
  it('is on, except where an ACME challenge has to get past it', () => {
    setEnv('', '')
    const k8s = (config: Record<string, unknown>) => ({ type: 'kubernetes', config })
    for (const mode of ['external', 'certificate', 'none']) expect(proxyByDefault(k8s({ tls: { mode } })), mode).toBe(true)
    expect(proxyByDefault(k8s({}))).toBe(true)
    expect(proxyByDefault(k8s({ tls: { mode: 'acme', clusterIssuer: 'le' } }))).toBe(false)
    // the env issuer makes every target without its own answer an ACME target
    setEnv('', 'env-issuer')
    expect(proxyByDefault(k8s({}))).toBe(false)
  })

  it('is off for a target with no cluster: the host or its load balancer owns TLS', () => {
    setEnv('', '')
    for (const type of ['ssh', 'agent', 'docker_swarm']) {
      expect(proxyByDefault({ type, config: { entryAddress: 'my-lb.elb.amazonaws.com' } }), type).toBe(false)
    }
  })
})

describe('validation', () => {
  it('accepts the documented shapes and absent keys', () => {
    expect(() => validateRoutingConfig({})).not.toThrow()
    expect(() => validateRoutingConfig({ ingressClass: 'traefik', tls: { mode: 'acme', clusterIssuer: 'le-prod' } })).not.toThrow()
    expect(() => validateRoutingConfig({ tls: { mode: 'external' } })).not.toThrow()
  })

  it('refuses an unknown mode, a bad name, and an issuer on a mode that cannot use one', () => {
    expect(() => validateRoutingConfig({ tls: { mode: 'magic' } })).toThrow(/tls\.mode/)
    expect(() => validateRoutingConfig({ ingressClass: 'Not A Class' })).toThrow(/ingressClass/)
    expect(() => validateRoutingConfig({ tls: { mode: 'external', clusterIssuer: 'le' } })).toThrow(/only applies/)
  })

  it('runs for kubernetes targets on patch too, and not for other types', () => {
    expect(() => validateTargetInput('kubernetes', { tls: { mode: 'magic' } }, {}, false)).toThrow()
    expect(() => validateTargetInput('vercel', { tls: { mode: 'magic' } }, {}, false)).not.toThrow()
  })

  it('checks the entry address on every target type', () => {
    const ssh = { host: 'h', user: 'u' }
    expect(() => validateTargetInput('ssh', { ...ssh, entryAddress: 'my-lb.elb.amazonaws.com' }, {}, false)).not.toThrow()
    expect(() => validateTargetInput('ssh', { ...ssh, entryAddress: 'https://my-lb' }, {}, false)).toThrow(/public address/)
    expect(() => validateTargetInput('vercel', { entryAddress: 'lb:443' }, {}, false)).toThrow(/public address/)
  })
})

describe('stated entry address', () => {
  it('is read off the target, lower-cased, and blank when nobody set one', () => {
    expect(routingFor({}).entryAddress).toBe('')
    expect(routingFor({ entryAddress: ' My-LB.elb.amazonaws.com. ' }).entryAddress).toBe('my-lb.elb.amazonaws.com')
  })

  it('accepts an IP or a hostname and refuses anything a DNS record cannot hold', () => {
    expect(() => validateRoutingConfig({ entryAddress: '203.0.113.7' })).not.toThrow()
    expect(() => validateRoutingConfig({ entryAddress: 'my-lb.elb.amazonaws.com' })).not.toThrow()
    expect(() => validateRoutingConfig({ entryAddress: '' })).not.toThrow()
    for (const bad of ['https://my-lb.elb.amazonaws.com', 'my-lb.elb.amazonaws.com:443', 'lb/path', 'localhost']) {
      expect(() => validateRoutingConfig({ entryAddress: bad }), bad).toThrow()
    }
  })
})

describe('switching Traefik to a cloud load balancer', () => {
  it('keeps what somebody set and removes only what contradicts a LoadBalancer', () => {
    const live = {
      deployment: { kind: 'DaemonSet' },
      affinity: { nodeAffinity: { marker: true } },
      ports: { web: { hostPort: 80, port: 8000 }, websecure: { hostPort: 443 } },
      service: { type: 'ClusterIP' },
      providers: { kubernetesIngress: { publishedService: { enabled: false } } },
      additionalArguments: ['--providers.kubernetesingress.ingressendpoint.ip=10.0.0.5', '--log.level=INFO'],
    }
    const next = loadBalancerValues(live)
    expect(next.service).toEqual({ type: 'LoadBalancer' })
    expect(next.providers).toEqual({ kubernetesIngress: { publishedService: { enabled: true } } })
    expect(next.ports).toEqual({ web: { port: 8000 }, websecure: {} })
    expect(next.additionalArguments).toEqual(['--log.level=INFO'])
    expect(next.affinity).toEqual(live.affinity)
    // the release's own record must not be edited in place
    expect(live.ports.web.hostPort).toBe(80)
  })
})
