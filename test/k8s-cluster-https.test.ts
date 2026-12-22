import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import {
  assertKeyMatches,
  certificateCovers,
  clusterIssuerManifest,
  DEFAULT_CLUSTER_ISSUER,
  DEFAULT_TLS_SECRET,
  defaultCertificateManifest,
  readCertificate,
} from '../src/modules/k8s/addons.js'
import { maskSecretPair, parseManifest } from '../src/modules/k8s/apply.js'
import { setupRoutingSchema } from '../src/modules/k8s/setup-fix.js'

/**
 * KUBERNETES.md §28 CS3 — who holds the certificate.
 *
 * (a) the issuer body, whose solver must use the TARGET's ingress class;
 * (b) external stores a mode and installs nothing;
 * (c) an uploaded certificate: PEM validation, key/cert match, and the key
 *     appearing in the manifest for the cluster and nowhere a reader could see.
 */

const hasOpenssl = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

describe('ClusterIssuer (a)', () => {
  it('is built from one field, with the solver on the given class', () => {
    const issuer = parse(clusterIssuerManifest({ email: 'ops@example.com', ingressClass: 'traefik' }))
    expect(issuer).toMatchObject({
      apiVersion: 'cert-manager.io/v1',
      kind: 'ClusterIssuer',
      metadata: { name: DEFAULT_CLUSTER_ISSUER },
      spec: {
        acme: {
          email: 'ops@example.com',
          server: 'https://acme-v02.api.letsencrypt.org/directory',
          privateKeySecretRef: { name: `${DEFAULT_CLUSTER_ISSUER}-account-key` },
          solvers: [{ http01: { ingress: { ingressClassName: 'traefik' } } }],
        },
      },
    })
  })

  it('follows the class: nginx gets an nginx solver', () => {
    const issuer = parse(clusterIssuerManifest({ email: 'ops@example.com', ingressClass: 'nginx' }))
    expect(issuer.spec.acme.solvers[0].http01.ingress.ingressClassName).toBe('nginx')
  })

  it('staging points at the staging directory', () => {
    const issuer = parse(clusterIssuerManifest({ email: 'ops@example.com', ingressClass: 'traefik', staging: true }))
    expect(issuer.spec.acme.server).toContain('staging')
  })

  it('refuses a bad email, and a target with no ingress class to answer the challenge', () => {
    expect(() => clusterIssuerManifest({ email: 'nope', ingressClass: 'traefik' })).toThrow(/email/)
    expect(() => clusterIssuerManifest({ email: 'ops@example.com', ingressClass: '' })).toThrow(/ingress class/)
  })
})

describe('routing store (b)', () => {
  it('external is a mode and nothing else', () => {
    expect(setupRoutingSchema.parse({ tls: { mode: 'external' } })).toEqual({ tls: { mode: 'external' } })
    expect(() => setupRoutingSchema.parse({ tls: { mode: 'cloudflare' } })).toThrow()
  })
})

describe('certificateCovers', () => {
  it('matches exact names and one-label wildcards only', () => {
    expect(certificateCovers(['example.com', '*.example.com'], 'example.com')).toBe(true)
    expect(certificateCovers(['*.example.com'], 'shop.example.com')).toBe(true)
    expect(certificateCovers(['*.example.com'], 'SHOP.example.com')).toBe(true)
    expect(certificateCovers(['*.example.com'], 'example.com')).toBe(false)
    expect(certificateCovers(['*.example.com'], 'a.b.example.com')).toBe(false)
    expect(certificateCovers(['*.example.com'], 'shop.example.org')).toBe(false)
  })
})

describe('PEM validation', () => {
  it('refuses text that is not a certificate, without echoing it', () => {
    expect(() => readCertificate('hello')).toThrow(/not PEM/)
    try {
      readCertificate('-----BEGIN CERTIFICATE-----\nbm9wZQ==\n-----END CERTIFICATE-----')
      throw new Error('should have thrown')
    } catch (err) {
      expect((err as Error).message).toBe('The certificate could not be read')
    }
  })
})

describe.runIf(hasOpenssl)('uploaded certificate (c)', () => {
  let dir: string
  let cert: string
  let key: string
  let otherKey: string

  beforeAll(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'ibrahim-cert-'))
    const gen = (name: string) =>
      execFileSync(
        'openssl',
        ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '90', '-subj', '/CN=example.com',
          '-addext', 'subjectAltName=DNS:example.com,DNS:*.example.com',
          '-keyout', path.join(dir, `${name}.key`), '-out', path.join(dir, `${name}.crt`)],
        { stdio: 'ignore' },
      )
    gen('a')
    gen('b')
    cert = readFileSync(path.join(dir, 'a.crt'), 'utf8')
    key = readFileSync(path.join(dir, 'a.key'), 'utf8')
    otherKey = readFileSync(path.join(dir, 'b.key'), 'utf8')
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('reads names and expiry off the leaf', () => {
    const info = readCertificate(cert)
    expect(info.names).toEqual(['example.com', '*.example.com'])
    const days = (new Date(info.notAfter).getTime() - Date.now()) / 86_400_000
    expect(days).toBeGreaterThan(88)
    expect(days).toBeLessThan(91)
  })

  it('accepts the matching key, refuses another one and a non-key', () => {
    expect(() => assertKeyMatches(cert, key)).not.toThrow()
    expect(() => assertKeyMatches(cert, otherKey)).toThrow(/does not belong/)
    expect(() => assertKeyMatches(cert, 'not a key')).toThrow(/could not be read/)
  })

  it('on Traefik: a tls Secret plus the default TLSStore, both in the controller namespace', () => {
    const objects = parseManifest(defaultCertificateManifest({ certPem: cert, keyPem: key, namespace: 'traefik', controller: 'traefik' }))
    expect(objects.map((o) => o.kind)).toEqual(['Secret', 'TLSStore'])
    expect(objects[0]).toMatchObject({ type: 'kubernetes.io/tls', metadata: { name: DEFAULT_TLS_SECRET, namespace: 'traefik' } })
    expect(objects[1]).toMatchObject({
      apiVersion: 'traefik.io/v1alpha1',
      metadata: { name: 'default', namespace: 'traefik' },
      spec: { defaultCertificate: { secretName: DEFAULT_TLS_SECRET } },
    })
  })

  it('on another controller: the Secret only', () => {
    const objects = parseManifest(defaultCertificateManifest({ certPem: cert, keyPem: key, namespace: 'ingress-nginx', controller: 'other' }))
    expect(objects.map((o) => o.kind)).toEqual(['Secret'])
  })

  it('the key never survives the preview masking', () => {
    const [secret] = parseManifest(defaultCertificateManifest({ certPem: cert, keyPem: key, namespace: 'traefik', controller: 'traefik' }))
    const [, after] = maskSecretPair(null, secret as unknown as Record<string, unknown>)
    const shown = JSON.stringify(after)
    expect(shown).not.toContain('PRIVATE KEY')
    expect(shown).not.toContain(key.split('\n')[1])
  })
})
