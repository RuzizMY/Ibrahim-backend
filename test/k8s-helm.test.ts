import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  compareSemver,
  decodeRecord,
  encodeRecord,
  normalizeRepoUrl,
  ownObjects,
  parseIndex,
  parseValues,
  pickVersion,
  renderChart,
  searchCharts,
  showChart,
  toManifest,
  type ReleaseRecord,
} from '../src/modules/k8s/helm.js'
import { helmReleaseSchema } from '../src/modules/k8s/schemas.js'

/**
 * KUBERNETES.md §9 unit coverage — what is rendered, what is recorded, and what
 * a repository index is allowed to mean, without a cluster. Rendering runs the
 * real `helm` binary against a chart packaged in the test, because the contract
 * here IS "what helm template prints": a mock would test our assumption of it.
 */

const hasHelm = (() => {
  try {
    execFileSync('helm', ['version', '--short'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

describe('compareSemver / pickVersion', () => {
  it('orders by precedence, prereleases below their release', () => {
    const sorted = ['1.0.0', '1.10.0', '1.2.0', '1.0.0-rc.1', '1.0.0-beta.2', '1.0.0-beta.11'].sort(compareSemver)
    expect(sorted).toEqual(['1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.2.0', '1.10.0'])
  })

  it('never picks a prerelease implicitly, but honours an exact request (with or without v)', () => {
    const mk = (version: string) => ({ version, appVersion: '', description: '', urls: [], digest: '', icon: '', created: '', deprecated: false })
    const versions = [mk('2.0.0-rc.1'), mk('1.4.0'), mk('1.3.0')]
    expect(pickVersion(versions, null)?.version).toBe('1.4.0')
    expect(pickVersion(versions, '2.0.0-rc.1')?.version).toBe('2.0.0-rc.1')
    expect(pickVersion(versions, 'v1.3.0')?.version).toBe('1.3.0')
    expect(pickVersion(versions, '9.9.9')).toBeNull()
  })
})

describe('repository index', () => {
  const index = parseIndex(`
apiVersion: v1
entries:
  nginx:
    - { version: 1.2.0, appVersion: 1.25, description: Web server, urls: [charts/nginx-1.2.0.tgz], digest: abc }
    - { version: 1.10.0, appVersion: "1.27", description: Web server, urls: [charts/nginx-1.10.0.tgz] }
  redis:
    - { version: 0.3.0-rc.1, description: Cache, urls: [charts/redis-0.3.0-rc.1.tgz] }
`)

  it('sorts a chart newest first and reads a numeric appVersion as a string', () => {
    expect(index.get('nginx')!.map((v) => v.version)).toEqual(['1.10.0', '1.2.0'])
    expect(index.get('nginx')![1]!.appVersion).toBe('1.25')
  })

  it('searches name and description, and lists a prerelease-only chart by what it has', () => {
    expect(searchCharts(index, 'cache').map((c) => c.name)).toEqual(['redis'])
    expect(searchCharts(index, 'web').map((c) => [c.name, c.version, c.versions])).toEqual([['nginx', '1.10.0', 2]])
    expect(searchCharts(index, '').map((c) => c.name)).toEqual(['nginx', 'redis'])
  })

  it('refuses a document that is not a chart repository', () => {
    expect(() => parseIndex('hello: world')).toThrow(/not a Helm chart repository/)
    expect(() => parseIndex('a: [unclosed')).toThrow(/not valid YAML/)
  })
})

describe('normalizeRepoUrl', () => {
  it('trims, drops the trailing slash, query and fragment', () => {
    expect(normalizeRepoUrl(' https://charts.example.com/stable/?x=1#y ')).toBe('https://charts.example.com/stable')
  })
  it('refuses OCI, other schemes and embedded credentials by name', () => {
    expect(() => normalizeRepoUrl('oci://ghcr.io/org/charts')).toThrow(/OCI/)
    expect(() => normalizeRepoUrl('ftp://x')).toThrow(/http/)
    expect(() => normalizeRepoUrl('https://u:p@x.example')).toThrow(/credentials/)
    expect(() => normalizeRepoUrl('nonsense')).toThrow(/valid URL/)
  })
})

describe('release record', () => {
  const rec: ReleaseRecord = {
    name: 'web',
    namespace: 'shop',
    version: 3,
    info: { first_deployed: 'a', last_deployed: 'b', deleted: '', description: 'Upgrade complete', status: 'deployed' },
    chart: { metadata: { name: 'nginx', version: '1.2.0', appVersion: '1.25', description: '', icon: '', apiVersion: 'v2' } },
    config: { replicaCount: 2 },
    manifest: 'kind: ConfigMap\n',
    hooks: [],
  }

  it('round-trips through the Secret encoding', () => {
    expect(decodeRecord(encodeRecord(rec))).toEqual(rec)
  })

  it('is Helm-compatible: Secret base64 → Helm base64 → gzip → JSON', () => {
    const helmLevel = Buffer.from(encodeRecord(rec), 'base64').toString('utf8')
    const gz = Buffer.from(helmLevel, 'base64')
    expect([gz[0], gz[1]]).toEqual([0x1f, 0x8b])
  })

  it('refuses a record that would not fit in a Secret', () => {
    const big = { ...rec, manifest: Array.from({ length: 200_000 }, (_, i) => `k${i}: ${Math.random()}`).join('\n') }
    expect(() => encodeRecord(big)).toThrow(/too large/)
  })
})

describe('ownObjects', () => {
  it('stamps the Helm ownership labels and annotations without touching the input', () => {
    const input = [{ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'a', labels: { x: '1' } } }]
    const [out] = ownObjects(input, 'web', 'shop')
    expect(out!.metadata.labels).toEqual({ x: '1', 'app.kubernetes.io/managed-by': 'Helm' })
    expect(out!.metadata.annotations).toEqual({ 'meta.helm.sh/release-name': 'web', 'meta.helm.sh/release-namespace': 'shop' })
    expect(input[0]!.metadata.labels).toEqual({ x: '1' })
  })
})

describe('parseValues', () => {
  it('accepts empty and mappings, refuses lists, scalars and bad YAML', () => {
    expect(parseValues('')).toEqual({})
    expect(parseValues('# nothing')).toEqual({})
    expect(parseValues('a: {b: 1}')).toEqual({ a: { b: 1 } })
    expect(() => parseValues('- a')).toThrow(/mapping/)
    expect(() => parseValues('just text')).toThrow(/mapping/)
    expect(() => parseValues('a: [unclosed')).toThrow(/not valid YAML/)
  })
})

describe('helmReleaseSchema', () => {
  const base = { releaseName: 'web', namespace: 'shop' }
  it('defaults to a preview and requires the fields each op needs', () => {
    const r = helmReleaseSchema.parse({ op: 'uninstall', ...base })
    expect(r.dryRun).toBe(true)
    expect(() => helmReleaseSchema.parse({ op: 'rollback', ...base })).toThrow()
    expect(() => helmReleaseSchema.parse({ op: 'install', ...base })).toThrow()
  })
  it('caps the release name at Helm’s 53 characters', () => {
    expect(() => helmReleaseSchema.parse({ op: 'uninstall', releaseName: 'a'.repeat(54), namespace: 'x' })).toThrow()
  })
})

describe.skipIf(!hasHelm)('rendering with the real helm binary', () => {
  let tmp = ''
  let tgz: Buffer

  beforeAll(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'helm-test-'))
    const dir = path.join(tmp, 'demo')
    mkdirSync(path.join(dir, 'templates'), { recursive: true })
    mkdirSync(path.join(dir, 'crds'))
    writeFileSync(path.join(dir, 'Chart.yaml'), 'apiVersion: v2\nname: demo\nversion: 0.1.0\nappVersion: "9"\n')
    writeFileSync(path.join(dir, 'values.yaml'), 'replicas: 1\nmessage: hi\n')
    writeFileSync(path.join(dir, 'crds', 'widget.yaml'), 'apiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\nmetadata: { name: widgets.example.com }\nspec: { group: example.com, names: { kind: Widget, plural: widgets }, scope: Namespaced, versions: [] }\n')
    writeFileSync(
      path.join(dir, 'templates', 'app.yaml'),
      `apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .Release.Name }}
  namespace: {{ .Release.Namespace }}
spec:
  replicas: {{ .Values.replicas }}
  selector: { matchLabels: { app: {{ .Release.Name }} } }
  template:
    metadata: { labels: { app: {{ .Release.Name }} } }
    spec: { containers: [ { name: c, image: nginx } ] }
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ .Release.Name }}-cfg
data:
  message: {{ .Values.message | quote }}
{{- if .Values.explode }}{{ fail "boom: explode is set" }}{{ end }}
---
apiVersion: v1
kind: Pod
metadata:
  name: {{ .Release.Name }}-test
  annotations: { "helm.sh/hook": test }
spec: { containers: [ { name: t, image: busybox } ], restartPolicy: Never }
`,
    )
    execFileSync('helm', ['package', dir, '-d', tmp], { stdio: 'ignore' })
    tgz = readFileSync(path.join(tmp, 'demo-0.1.0.tgz'))
  })
  afterAll(() => rmSync(tmp, { recursive: true, force: true }))

  it('renders release name, namespace and values into the objects, and includes CRDs', async () => {
    const out = await renderChart({ tgz, releaseName: 'shop-web', namespace: 'shop', values: { replicas: 3, message: 'a "quoted" thing' }, kubeVersion: 'v1.29.3+k3s1' })
    const kinds = out.objects.map((o) => `${o.kind}/${o.metadata.name}`)
    expect(kinds).toContain('Deployment/shop-web')
    expect(kinds).toContain('ConfigMap/shop-web-cfg')
    expect(kinds).toContain('CustomResourceDefinition/widgets.example.com')
    const dep = out.objects.find((o) => o.kind === 'Deployment')!
    expect((dep.spec as { replicas: number }).replicas).toBe(3)
    expect(dep.metadata.namespace).toBe('shop')
    expect((out.objects.find((o) => o.kind === 'ConfigMap')!.data as { message: string }).message).toBe('a "quoted" thing')
  })

  it('splits hooks out of the release instead of applying them', async () => {
    const out = await renderChart({ tgz, releaseName: 'x', namespace: 'n', values: {}, kubeVersion: null })
    expect(out.objects.some((o) => o.kind === 'Pod')).toBe(false)
    expect(out.hooks).toEqual([{ kind: 'Pod', name: 'x-test', hook: 'test' }])
  })

  it('names a template failure instead of printing helm’s stack', async () => {
    await expect(renderChart({ tgz, releaseName: 'x', namespace: 'n', values: { explode: true }, kubeVersion: null })).rejects.toThrow(/boom: explode is set/)
  })

  it('shows the chart’s default values', async () => {
    const shown = await showChart(tgz)
    expect(shown.values).toContain('replicas: 1')
  })

  it('serialises objects back to a manifest the apply engine parses', async () => {
    const out = await renderChart({ tgz, releaseName: 'x', namespace: 'n', values: {}, kubeVersion: null })
    const text = toManifest(ownObjects(out.objects, 'x', 'n'))
    expect(text).toContain('meta.helm.sh/release-name: x')
    expect(text.split('\n---\n').length).toBe(out.objects.length)
  })
})
