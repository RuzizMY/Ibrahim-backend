import { afterEach, describe, expect, it } from 'vitest'
import { config } from '../src/config.js'
import {
  assertValidPathPrefix,
  controllerKind,
  hostTlsSecretFor,
  normalizePathPrefix,
  pathIngressName,
  pathRouteManifests,
  splitDomainInput,
  type AppRoute,
} from '../src/modules/applications/domains.js'
import type { AppDeployContext } from '../src/modules/applications/service.js'

/**
 * Applications sharing one hostname by path (api.example.com/service-a, /service-b).
 *
 * What must hold: each prefix is its own Ingress so stripping never leaks onto
 * a neighbour, the two controllers strip in their own dialect, a controller
 * that cannot strip says so, and one hostname asks for ONE certificate however
 * many applications answer on it.
 */

const env = { cls: config.APP_INGRESS_CLASS, issuer: config.APP_ACME_CLUSTER_ISSUER }
afterEach(() => {
  ;(config as { APP_INGRESS_CLASS: string }).APP_INGRESS_CLASS = env.cls
  ;(config as { APP_ACME_CLUSTER_ISSUER: string }).APP_ACME_CLUSTER_ISSUER = env.issuer
})

const ctxFor = (deploymentName: string, targetConfig: Record<string, unknown> = {}): AppDeployContext =>
  ({
    target: { id: 't', type: 'kubernetes', config: targetConfig },
    namespace: 'production',
    deploymentName,
    port: 3000,
  }) as unknown as AppDeployContext

const route = (pathPrefix: string, stripPrefix = true, host = 'api.example.com'): AppRoute => ({ host, pathPrefix, stripPrefix })

describe('path prefix input', () => {
  it('normalizes the spellings of one prefix to one value', () => {
    for (const input of ['/service-a', 'service-a', '/service-a/', ' /service-a// ']) {
      expect(normalizePathPrefix(input), input).toBe('/service-a')
    }
    for (const input of ['', '/', '  ', null, undefined]) expect(normalizePathPrefix(input)).toBe('')
  })

  it('accepts plain segments and refuses anything a controller could read as a pattern', () => {
    for (const prefix of ['', '/service-a', '/v1/billing', '/a.b_c~d']) {
      expect(() => assertValidPathPrefix(prefix), prefix).not.toThrow()
    }
    for (const prefix of ['/a b', '/a*', '/a(/|$)(.*)', '/a//b', '/..', '/a/./b', '/a?x=1', '/' + 'a'.repeat(200)]) {
      expect(() => assertValidPathPrefix(prefix), prefix).toThrow()
    }
  })

  it('reads host/path typed into the domain box, and lets the explicit field win', () => {
    expect(splitDomainInput('API.Example.com/Service-A/')).toEqual({ domain: 'api.example.com', pathPrefix: '/Service-A' })
    expect(splitDomainInput('api.example.com')).toEqual({ domain: 'api.example.com', pathPrefix: '' })
    expect(splitDomainInput('api.example.com/x', 'service-b')).toEqual({ domain: 'api.example.com', pathPrefix: '/service-b' })
  })
})

describe('controllerKind', () => {
  it('reads the controller, and only guesses from the class name when there is none', () => {
    expect(controllerKind('traefik.io/ingress-controller', 'whatever')).toBe('traefik')
    expect(controllerKind('k8s.io/ingress-nginx', 'public')).toBe('ingress-nginx')
    // NGINX Inc. does not read the community controller's rewrite annotations
    expect(controllerKind('nginx.org/ingress-controller', 'nginx')).toBe('other')
    expect(controllerKind('', 'traefik')).toBe('traefik')
    expect(controllerKind('', 'nginx')).toBe('ingress-nginx')
    expect(controllerKind('', '')).toBe('other')
  })
})

describe('pathRouteManifests', () => {
  it('writes nothing for whole-hostname domains — those stay on the main Ingress', () => {
    expect(pathRouteManifests(ctxFor('shop'), [route('')], 'shop', 'traefik')).toEqual({ ingresses: [], middlewares: [] })
  })

  it('traefik: a Middleware strips, and the Ingress names it', () => {
    const { ingresses, middlewares } = pathRouteManifests(ctxFor('svc-a', { ingressClass: 'traefik' }), [route('/service-a')], 'svc-a', 'traefik')
    const name = pathIngressName('svc-a', '/service-a', true)
    expect(middlewares).toHaveLength(1)
    expect(middlewares[0]).toMatchObject({
      apiVersion: 'traefik.io/v1alpha1',
      kind: 'Middleware',
      metadata: { name, namespace: 'production' },
      spec: { stripPrefix: { prefixes: ['/service-a'] } },
    })
    expect(ingresses).toHaveLength(1)
    const ing = ingresses[0]!
    expect(ing.metadata).toMatchObject({ name, namespace: 'production' })
    expect(ing.metadata?.labels).toMatchObject({ 'app.kubernetes.io/managed-by': 'ibrahim', 'ibrahim.io/route-of': 'svc-a' })
    expect(ing.metadata?.annotations).toEqual({
      'traefik.ingress.kubernetes.io/router.middlewares': `production-${name}@kubernetescrd`,
    })
    expect(ing.spec?.ingressClassName).toBe('traefik')
    expect(ing.spec?.rules).toEqual([
      {
        host: 'api.example.com',
        http: { paths: [{ path: '/service-a', pathType: 'Prefix', backend: { service: { name: 'svc-a', port: { number: 3000 } } } }] },
      },
    ])
  })

  it('ingress-nginx: rewrite-target over a captured remainder, and no Middleware', () => {
    const { ingresses, middlewares } = pathRouteManifests(ctxFor('svc-a'), [route('/v1.2/api')], 'svc-a', 'ingress-nginx')
    expect(middlewares).toEqual([])
    expect(ingresses[0]!.metadata?.annotations).toEqual({
      'nginx.ingress.kubernetes.io/use-regex': 'true',
      'nginx.ingress.kubernetes.io/rewrite-target': '/$2',
    })
    const path = ingresses[0]!.spec!.rules![0]!.http!.paths[0]!
    expect(path.pathType).toBe('ImplementationSpecific')
    // the dot is literal, and /v1.2/api must not also answer /v1.2/apix
    expect(path.path).toBe('/v1\\.2/api(/|$)(.*)')
    const re = new RegExp(`^${path.path}`)
    expect('/v1.2/api/users'.replace(re, '/$2')).toBe('/users')
    expect('/v1.2/api'.replace(re, '/$2')).toBe('/')
    expect(re.test('/v1.2/apix')).toBe(false)
    expect(re.test('/v1x2/api')).toBe(false)
  })

  it('without stripping: a plain Prefix path on any controller, nothing rewritten', () => {
    for (const controller of ['traefik', 'ingress-nginx', 'other'] as const) {
      const { ingresses, middlewares } = pathRouteManifests(ctxFor('svc-a'), [route('/service-a', false)], 'svc-a', controller)
      expect(middlewares).toEqual([])
      expect(ingresses[0]!.metadata?.annotations).toEqual({})
      expect(ingresses[0]!.spec!.rules![0]!.http!.paths[0]).toMatchObject({ path: '/service-a', pathType: 'Prefix' })
    }
  })

  it('refuses to strip on a controller it cannot strip on', () => {
    expect(() => pathRouteManifests(ctxFor('svc-a'), [route('/service-a')], 'svc-a', 'other')).toThrow(/Traefik or ingress-nginx/)
  })

  it('one Ingress per distinct prefix and strip setting; hosts sharing both share one', () => {
    const routes = [
      route('/a'),
      route('/a', true, 'api.example.org'),
      route('/a', false, 'raw.example.com'),
      route('/b'),
      route('', false, 'shop.example.com'),
    ]
    const { ingresses, middlewares } = pathRouteManifests(ctxFor('svc'), routes, 'svc', 'traefik')
    expect(ingresses.map((i) => i.metadata?.name)).toEqual([
      pathIngressName('svc', '/a', true),
      pathIngressName('svc', '/a', false),
      pathIngressName('svc', '/b', true),
    ])
    expect(new Set(ingresses.map((i) => i.metadata?.name)).size).toBe(3)
    expect(ingresses[0]!.spec?.rules?.map((r) => r.host)).toEqual(['api.example.com', 'api.example.org'])
    expect(middlewares.map((m) => m.spec.stripPrefix.prefixes)).toEqual([['/a'], ['/b']])
  })

  it('acme: ten applications on one hostname name ONE secret, so one certificate is ordered', () => {
    const cfg = { tls: { mode: 'acme', clusterIssuer: 'le' } }
    const secrets = new Set<string>()
    const names = new Set<string>()
    for (let n = 0; n < 10; n += 1) {
      const app = `service-${n}`
      const { ingresses } = pathRouteManifests(ctxFor(app, cfg), [route(`/service-${n}`)], app, 'traefik')
      const ing = ingresses[0]!
      names.add(ing.metadata!.name!)
      expect(ing.metadata?.annotations?.['cert-manager.io/cluster-issuer']).toBe('le')
      expect(ing.spec?.tls).toEqual([{ hosts: ['api.example.com'], secretName: hostTlsSecretFor('api.example.com') }])
      secrets.add(ing.spec!.tls![0]!.secretName!)
    }
    expect(names.size).toBe(10)
    expect([...secrets]).toEqual(['api.example.com-tls'])
  })

  it('every other tls.mode writes no tls block — nobody would fill the secret', () => {
    ;(config as { APP_ACME_CLUSTER_ISSUER: string }).APP_ACME_CLUSTER_ISSUER = 'env-issuer'
    for (const mode of ['external', 'certificate', 'none']) {
      const { ingresses } = pathRouteManifests(ctxFor('svc', { tls: { mode } }), [route('/a')], 'svc', 'traefik')
      expect(ingresses[0]!.spec?.tls, mode).toBeUndefined()
      expect(ingresses[0]!.metadata?.annotations?.['cert-manager.io/cluster-issuer'], mode).toBeUndefined()
    }
  })
})
