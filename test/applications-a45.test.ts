import { describe, expect, it } from 'vitest'
import { assertEnvironmentConfirmed, ENV_KEY_RE } from '../src/modules/applications/environments.js'
import { assertValidDomain, normalizeDomain, recordFor } from '../src/modules/applications/domains.js'
import { hpaManifest, hpaNameFor, intentOf, validateIntent } from '../src/modules/applications/scaling.js'
import type { AppDeployContext } from '../src/modules/applications/service.js'

/**
 * PLAN_6 A4 + A5 acceptance for the parts that must be right without a cluster:
 * the production guard, the hostname rules, the DNS record shape and the HPA the
 * stepper renders to. Route behaviour (vault round-trips, promotion, the DNS
 * sweep) needs the DB harness in `applications.test.ts`.
 */

const production = { name: 'Production', slot: 'production' as const }
const staging = { name: 'Staging', slot: 'staging' as const }

describe('production guard (§38 Rule 8)', () => {
  it('lets non-production writes through without confirmation', () => {
    expect(() => assertEnvironmentConfirmed(staging, undefined)).not.toThrow()
  })

  it('refuses a production write with no confirmation', () => {
    expect(() => assertEnvironmentConfirmed(production, undefined)).toThrow(/Type "Production" to confirm/)
  })

  it('refuses a production write confirming the wrong environment', () => {
    expect(() => assertEnvironmentConfirmed(production, 'Staging')).toThrow(/confirm/)
  })

  it('accepts the environment name, case and padding insensitive', () => {
    expect(() => assertEnvironmentConfirmed(production, '  production ')).not.toThrow()
  })
})

describe('variable keys', () => {
  it('accepts shell-legal names and rejects the rest', () => {
    for (const key of ['DATABASE_URL', '_private', 'PORT2']) expect(ENV_KEY_RE.test(key)).toBe(true)
    for (const key of ['2FA', 'my-var', 'has space', '']) expect(ENV_KEY_RE.test(key)).toBe(false)
  })
})

describe('domains', () => {
  it('normalizes case and the trailing root dot', () => {
    expect(normalizeDomain(' API.MyCompany.com. ')).toBe('api.mycompany.com')
  })

  it('accepts real hostnames and rejects the ones that cannot be certified', () => {
    for (const domain of ['api.mycompany.com', 'a.co', 'deep.sub.domain.example.org']) {
      expect(() => assertValidDomain(domain)).not.toThrow()
    }
    // no dot, leading/trailing dash, scheme, path — each would produce an
    // Ingress rule that silently matches nothing
    for (const domain of ['localhost', '-api.example.com', 'api-.example.com', 'https://x.com', 'x.com/p']) {
      expect(() => assertValidDomain(domain), domain).toThrow()
    }
  })

  it('asks for a CNAME at a hostname and an A record at an IP', () => {
    expect(recordFor('api.example.com', 'lb.eu-west-1.elb.amazonaws.com')).toEqual({
      type: 'CNAME',
      name: 'api.example.com',
      value: 'lb.eu-west-1.elb.amazonaws.com',
    })
    expect(recordFor('api.example.com', '203.0.113.10')).toEqual({
      type: 'A',
      name: 'api.example.com',
      value: '203.0.113.10',
    })
  })
})

describe('scaling', () => {
  const ctx = {
    namespace: 'apps',
    deploymentName: 'checkout',
    containerName: 'checkout',
    port: 3000,
  } as AppDeployContext

  it('defaults to one instance with autoscale off', () => {
    expect(intentOf(null)).toEqual({
      instances: 1,
      autoscale: false,
      minInstances: 1,
      maxInstances: 3,
      cpuTargetPct: 70,
      memoryTargetPct: null,
    })
  })

  it('rejects an autoscale range the API server would reject anyway', () => {
    expect(() =>
      validateIntent({ instances: 1, autoscale: true, minInstances: 5, maxInstances: 2, cpuTargetPct: 70, memoryTargetPct: null }),
    ).toThrow(/at least the minimum/)
  })

  it('leaves a fixed replica count alone whatever the range says', () => {
    expect(() =>
      validateIntent({ instances: 4, autoscale: false, minInstances: 5, maxInstances: 2, cpuTargetPct: 70, memoryTargetPct: null }),
    ).not.toThrow()
  })

  it('renders the row to an HPA pointing at the deployment the driver patches', () => {
    const hpa = hpaManifest(ctx, {
      instances: 2,
      autoscale: true,
      minInstances: 2,
      maxInstances: 8,
      cpuTargetPct: 60,
      memoryTargetPct: 80,
    })
    expect(hpa.metadata?.name).toBe(hpaNameFor('checkout'))
    expect(hpa.metadata?.namespace).toBe('apps')
    expect(hpa.spec?.scaleTargetRef).toMatchObject({ kind: 'Deployment', name: 'checkout' })
    expect(hpa.spec?.minReplicas).toBe(2)
    expect(hpa.spec?.maxReplicas).toBe(8)
    expect(hpa.spec?.metrics?.map((m) => m.resource?.name)).toEqual(['cpu', 'memory'])
  })

  it('omits the memory metric when no memory target is set', () => {
    const hpa = hpaManifest(ctx, {
      instances: 1,
      autoscale: true,
      minInstances: 1,
      maxInstances: 3,
      cpuTargetPct: 70,
      memoryTargetPct: null,
    })
    expect(hpa.spec?.metrics).toHaveLength(1)
  })
})
