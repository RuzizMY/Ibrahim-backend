import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { ADDONS, certManagerValues, namespaceManifest, traefikValues, type NodeChoice } from '../src/modules/k8s/addons.js'
import { parseManifest } from '../src/modules/k8s/apply.js'
import { setupFixSchema } from '../src/modules/k8s/setup-fix.js'

/**
 * KUBERNETES.md §28 CS2 — what the Traefik install is made of. The values are
 * the whole judgement: placement by affinity (never a label we write), an
 * address published on Ingresses when there is no LoadBalancer to read one
 * from, and a warning rather than a silent bind failure on a control plane.
 */

const worker: NodeChoice = { name: 'w1', hostname: 'w1.internal', controlPlane: false, address: '203.0.113.7' }
const worker2: NodeChoice = { name: 'w2', hostname: 'w2.internal', controlPlane: false, address: '203.0.113.8' }
const controlPlane: NodeChoice = { name: 'cp1', hostname: 'cp1', controlPlane: true, address: '10.0.0.1' }

type Values = Record<string, any>

describe('traefikValues', () => {
  it('hostPort: a DaemonSet on 80/443, pinned by affinity, publishing the node address', () => {
    const plan = traefikValues({ nodes: [worker], exposure: 'hostPort' })
    const v = parse(plan.values) as Values
    expect(v.deployment).toEqual({ kind: 'DaemonSet' })
    expect(v.ports).toEqual({ web: { hostPort: 80 }, websecure: { hostPort: 443 } })
    expect(v.service).toEqual({ type: 'ClusterIP' })
    expect(v.updateStrategy.rollingUpdate).toEqual({ maxUnavailable: 1, maxSurge: 0 })
    expect(v.additionalArguments).toEqual(['--providers.kubernetesingress.ingressendpoint.ip=203.0.113.7'])
    expect(v.ingressClass).toEqual({ enabled: true, isDefaultClass: true })
    expect(plan.warnings).toEqual([])
  })

  it('places by affinity on kubernetes.io/hostname — no nodeSelector, no label to write', () => {
    const v = parse(traefikValues({ nodes: [worker, worker2], exposure: 'hostPort' }).values) as Values
    const expr = v.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions[0]
    expect(expr).toEqual({ key: 'kubernetes.io/hostname', operator: 'In', values: ['w1.internal', 'w2.internal'] })
    expect(v).not.toHaveProperty('nodeSelector')
  })

  it('an explicit entry address wins; a malformed one is refused', () => {
    const v = parse(traefikValues({ nodes: [worker], exposure: 'hostPort', address: '198.51.100.9' }).values) as Values
    expect(v.additionalArguments).toEqual(['--providers.kubernetesingress.ingressendpoint.ip=198.51.100.9'])
    expect(() => traefikValues({ nodes: [worker], exposure: 'hostPort', address: 'lb.example.com; rm -rf' })).toThrow(/IPv4/)
  })

  it('a control-plane node warns about 80/443 and gets the toleration it needs to schedule', () => {
    const plan = traefikValues({ nodes: [controlPlane], exposure: 'hostPort' })
    const v = parse(plan.values) as Values
    expect(plan.warnings.join(' ')).toMatch(/control-plane node.*80 and 443/)
    expect(v.tolerations.map((t: { key: string }) => t.key)).toContain('node-role.kubernetes.io/control-plane')
  })

  it('loadBalancer: a LoadBalancer Service, no host ports, address read from the Service', () => {
    const v = parse(traefikValues({ nodes: [worker], exposure: 'loadBalancer' }).values) as Values
    expect(v.service).toEqual({ type: 'LoadBalancer' })
    expect(v).not.toHaveProperty('ports')
    expect(v).not.toHaveProperty('additionalArguments')
    expect(v.providers.kubernetesIngress.publishedService.enabled).toBe(true)
  })

  it('refuses an empty node selection', () => {
    expect(() => traefikValues({ nodes: [], exposure: 'hostPort' })).toThrow(/at least one server/)
  })
})

describe('catalog', () => {
  it('pins exact versions from HTTP repositories', () => {
    for (const addon of Object.values(ADDONS)) {
      expect(addon.version).toMatch(/^v?\d+\.\d+\.\d+$/)
      expect(addon.repo.url).toMatch(/^https:\/\//)
    }
  })

  it('cert-manager installs its CRDs and says the hook is not run', () => {
    const plan = certManagerValues()
    expect(parse(plan.values)).toEqual({ crds: { enabled: true } })
    expect(plan.warnings.join(' ')).toContain('not run')
  })

  it('the namespace fix is one Namespace object', () => {
    const objects = parseManifest(namespaceManifest('production'))
    expect(objects).toHaveLength(1)
    expect(objects[0]).toMatchObject({ apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'production' } })
  })
})

describe('fix schema', () => {
  it('a certificate fix is a dry run unless it says otherwise', () => {
    const parsed = setupFixSchema.parse({ fix: 'certificate', certificate: 'x', privateKey: 'y' })
    expect(parsed).toMatchObject({ dryRun: true })
  })

  it('refuses an unknown fix and a traefik fix naming no nodes', () => {
    expect(() => setupFixSchema.parse({ fix: 'metallb' })).toThrow()
    expect(() => setupFixSchema.parse({ fix: 'traefik', nodes: [], exposure: 'hostPort' })).toThrow()
  })
})

// The contract with the chart is "these keys mean what we think": render the
// REAL pinned chart when it is on disk (HELM_TEST_TRAEFIK_CHART) and helm exists.
const chartPath = process.env.HELM_TEST_TRAEFIK_CHART
const hasHelm = (() => {
  try {
    execFileSync('helm', ['version', '--short'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

describe.runIf(Boolean(chartPath) && hasHelm)('rendered against the pinned chart', () => {
  it('produces a DaemonSet with host ports, the affinity and a default IngressClass', async () => {
    const { readFileSync } = await import('node:fs')
    const { renderChart } = await import('../src/modules/k8s/helm.js')
    const plan = traefikValues({ nodes: [worker], exposure: 'hostPort' })
    const rendered = await renderChart({
      tgz: readFileSync(chartPath!),
      releaseName: ADDONS.traefik.releaseName,
      namespace: ADDONS.traefik.namespace,
      values: parse(plan.values) as Record<string, unknown>,
      kubeVersion: 'v1.34.0',
    })
    const ds = rendered.objects.find((o) => o.kind === 'DaemonSet') as any
    expect(ds).toBeTruthy()
    const container = ds.spec.template.spec.containers[0]
    expect(container.ports.filter((p: any) => p.hostPort).map((p: any) => p.hostPort).sort()).toEqual([443, 80])
    expect(container.args).toContain('--providers.kubernetesingress.ingressendpoint.ip=203.0.113.7')
    expect(JSON.stringify(ds.spec.template.spec.affinity)).toContain('w1.internal')
    const cls = rendered.objects.find((o) => o.kind === 'IngressClass') as any
    expect(cls.metadata.name).toBe('traefik')
    expect(cls.metadata.annotations['ingressclass.kubernetes.io/is-default-class']).toBe('true')
    expect(rendered.objects.some((o) => o.kind === 'CustomResourceDefinition' && o.metadata.name === 'tlsstores.traefik.io')).toBe(true)
  })
})
