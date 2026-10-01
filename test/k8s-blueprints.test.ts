import { describe, expect, it } from 'vitest'
import { ADDON_IDS, ADDONS } from '../src/modules/k8s/addons.js'
import {
  addonCatalog,
  blueprintInputSchema,
  deriveClusterStatus,
  deriveItemStatus,
  effectiveValues,
  mergeValues,
  normalizeBlueprint,
  valuesDrift,
  type BlueprintFacts,
  type BlueprintItem,
  type ReleaseFact,
} from '../src/modules/k8s/blueprints.js'
import { parseValues } from '../src/modules/k8s/helm.js'

/**
 * KUBERNETES.md §11 — blueprints, judged over fixture facts.
 *
 * The reads need a cluster; the judgement does not, and the judgement is the
 * part that can lie: a release that could not be read reported as in sync, a
 * cluster's own values reported as drift, a second copy of a chart offered
 * where one already runs, a value leaking into a status a viewer can read.
 */

const item = (over: Partial<BlueprintItem> = {}): BlueprintItem => ({
  id: 'cert-manager',
  addon: 'cert-manager',
  chart: 'cert-manager',
  version: 'v1.21.2',
  releaseName: 'cert-manager',
  namespace: 'cert-manager',
  values: 'crds:\n  enabled: true\n',
  ...over,
})

const release = (over: Partial<ReleaseFact> = {}): ReleaseFact => ({
  name: 'cert-manager',
  namespace: 'cert-manager',
  status: 'deployed',
  chart: 'cert-manager',
  chartVersion: 'v1.21.2',
  appVersion: 'v1.21.2',
  revision: 3,
  updated: '2026-09-30T10:00:00.000Z',
  config: { crds: { enabled: true } },
  workloads: [{ kind: 'Deployment', namespace: 'cert-manager', name: 'cert-manager' }],
  ...over,
})

const facts = (releases: ReleaseFact[], ready = 1): BlueprintFacts => ({
  releases: { ok: true, value: releases },
  workloads: {
    'cert-manager': { ok: true, value: [{ kind: 'Deployment', namespace: 'cert-manager', name: 'cert-manager', ready, want: 1 }] },
  },
})

describe('deriveItemStatus', () => {
  it('in sync: pinned version, the named values hold, workloads ready', () => {
    const s = deriveItemStatus(item(), undefined, facts([release()]))
    expect(s.state).toBe('in_sync')
    expect(s.action).toBeNull()
    expect(s.health).toEqual({ ready: 1, total: 1, notReady: [] })
  })

  it('a release that could not be read is unknown, never in sync and never missing', () => {
    const s = deriveItemStatus(item(), undefined, { releases: { ok: false, error: 'secrets is forbidden' }, workloads: {} })
    expect(s.state).toBe('unknown')
    expect(s.action).toBeNull()
    expect(s.message).toContain('secrets is forbidden')
  })

  it('missing offers an install', () => {
    const s = deriveItemStatus(item(), undefined, facts([]))
    expect(s).toMatchObject({ state: 'missing', action: 'install', live: null })
  })

  it('the same chart under another name is "elsewhere" — no second copy is offered', () => {
    // k3s: Traefik lives in kube-system
    const traefik = item({ id: 'traefik', addon: 'traefik', chart: 'traefik', version: '41.6.1', releaseName: 'traefik', namespace: 'traefik', values: '' })
    const s = deriveItemStatus(traefik, undefined, facts([release({ name: 'traefik', namespace: 'kube-system', chart: 'traefik', chartVersion: '37.1.0' })]))
    expect(s.state).toBe('elsewhere')
    expect(s.action).toBeNull()
    expect(s.message).toContain('kube-system/traefik')
  })

  it('a different chart holding the release name is a conflict, not an upgrade', () => {
    const s = deriveItemStatus(item(), undefined, facts([release({ chart: 'something-else' })]))
    expect(s).toMatchObject({ state: 'conflict', action: null })
  })

  it('version drift offers an upgrade; a leading v is not a difference', () => {
    expect(deriveItemStatus(item(), undefined, facts([release({ chartVersion: 'v1.19.0' })]))).toMatchObject({
      state: 'version_drift',
      action: 'upgrade',
    })
    expect(deriveItemStatus(item({ version: '1.21.2' }), undefined, facts([release()])).state).toBe('in_sync')
  })

  it('values drift names the PATHS and never the values', () => {
    const wanted = item({ values: 'crds:\n  enabled: true\nglobal:\n  token: hunter2\n' })
    const s = deriveItemStatus(wanted, undefined, facts([release({ config: { crds: { enabled: true }, global: { token: 'other' } } })]))
    expect(s.state).toBe('values_drift')
    expect(s.drift).toEqual(['global.token'])
    expect(JSON.stringify(s)).not.toContain('hunter2')
    expect(JSON.stringify(s)).not.toContain('other')
  })

  it("keys only the cluster has are not drift — a blueprint sets keys, it does not own the file", () => {
    const live = release({ config: { crds: { enabled: true }, affinity: { nodeAffinity: {} }, replicaCount: 3 } })
    expect(deriveItemStatus(item(), undefined, facts([live])).state).toBe('in_sync')
  })

  it('a per-cluster override is part of what must hold', () => {
    const override = { values: 'replicaCount: 3\n' }
    expect(deriveItemStatus(item(), override, facts([release()]))).toMatchObject({ state: 'values_drift', drift: ['replicaCount'] })
    expect(deriveItemStatus(item(), override, facts([release({ config: { crds: { enabled: true }, replicaCount: 3 } })])).state).toBe('in_sync')
  })

  it('skip wins over everything, and a skipped item does not count', () => {
    expect(deriveItemStatus(item(), { skip: true }, facts([])).state).toBe('skipped')
    const c = deriveClusterStatus({ id: 'c1', name: 'prod' }, [item()], { 'cert-manager': { skip: true } }, facts([]))
    expect(c).toMatchObject({ inSync: 0, total: 0 })
  })

  it('failed offers an upgrade; an operation in flight offers nothing', () => {
    expect(deriveItemStatus(item(), undefined, facts([release({ status: 'failed' })]))).toMatchObject({ state: 'failed', action: 'upgrade' })
    expect(deriveItemStatus(item(), undefined, facts([release({ status: 'pending-upgrade' })]))).toMatchObject({ state: 'pending', action: null })
  })

  it('matching but not running is unhealthy, naming the workload', () => {
    const s = deriveItemStatus(item(), undefined, facts([release()], 0))
    expect(s.state).toBe('unhealthy')
    expect(s.health?.notReady).toEqual(['Deployment cert-manager 0/1 ready'])
  })

  it('workloads that could not be read make it unknown — matching values are not proof it runs', () => {
    const f = facts([release()])
    f.workloads['cert-manager'] = { ok: false, error: 'deployments is forbidden' }
    expect(deriveItemStatus(item(), undefined, f).state).toBe('unknown')
  })

  it('a workload scaled to zero on purpose is not a failure', () => {
    const f = facts([release()])
    f.workloads['cert-manager'] = { ok: true, value: [{ kind: 'Deployment', namespace: 'cert-manager', name: 'cert-manager', ready: 0, want: 0 }] }
    expect(deriveItemStatus(item(), undefined, f).state).toBe('in_sync')
  })
})

describe('values', () => {
  it('maps merge key by key; lists and scalars are replaced whole', () => {
    expect(mergeValues({ a: { b: 1, c: 2 }, l: [1, 2] }, { a: { c: 3 }, l: [9] })).toEqual({ a: { b: 1, c: 3 }, l: [9] })
  })

  it('effective values are the blueprint then the cluster', () => {
    expect(effectiveValues(item({ values: 'a: 1\nb: 1\n' }), { values: 'b: 2\n' })).toEqual({ a: 1, b: 2 })
  })

  it('a list differs as a whole', () => {
    expect(valuesDrift({ args: ['--a'] }, { args: ['--a', '--b'] })).toEqual(['args'])
    expect(valuesDrift({ args: ['--a'] }, { args: ['--a'] })).toEqual([])
  })
})

describe('normalizeBlueprint', () => {
  const parse = (over: Record<string, unknown>) => blueprintInputSchema.parse({ name: 'baseline', items: [item()], ...over })

  it("a catalog item's chart is the catalog's, whatever was sent", () => {
    const [stored] = normalizeBlueprint(parse({ items: [item({ chart: 'evil' })] }))
    expect(stored!.chart).toBe('cert-manager')
  })

  it('refuses an item with both sources, or neither', () => {
    expect(() => normalizeBlueprint(parse({ items: [item({ repoId: '0190a000-0000-7000-8000-000000000001' })] }))).toThrow(/either/)
    expect(() => normalizeBlueprint(parse({ items: [item({ addon: undefined })] }))).toThrow(/either/)
  })

  it('refuses two items that would be the same release', () => {
    expect(() => normalizeBlueprint(parse({ items: [item(), item({ id: 'again' })] }))).toThrow(/same|both be the release/)
  })

  it('refuses an override naming an item the blueprint does not have', () => {
    const input = parse({ clusters: [{ clusterId: '0190a000-0000-7000-8000-000000000002', overrides: { ghost: { skip: true } } }] })
    expect(() => normalizeBlueprint(input)).toThrow(/not an item/)
  })

  it('refuses values that are not a YAML mapping, in the item and in an override', () => {
    expect(() => normalizeBlueprint(parse({ items: [item({ values: '- a\n- b\n' })] }))).toThrow(/mapping/)
    const input = parse({ clusters: [{ clusterId: '0190a000-0000-7000-8000-000000000002', overrides: { 'cert-manager': { values: 'a: [' } } }] })
    expect(() => normalizeBlueprint(input)).toThrow(/YAML/)
  })

  it('a version is required — there is no "latest"', () => {
    expect(() => parse({ items: [{ ...item(), version: '' }] })).toThrow()
  })
})

describe('catalog', () => {
  it('every entry is pinned, has an https repository and default values that parse', () => {
    expect(addonCatalog().map((a) => a.id)).toEqual([...ADDON_IDS])
    for (const id of ADDON_IDS) {
      const a = ADDONS[id]
      expect(a.version).toMatch(/^v?\d+\.\d+\.\d+$/)
      expect(a.repo.url).toMatch(/^https:\/\//)
      expect(() => parseValues(a.defaultValues)).not.toThrow()
    }
  })

  it('no two entries are the same release', () => {
    const keys = ADDON_IDS.map((id) => `${ADDONS[id].namespace}/${ADDONS[id].releaseName}`)
    expect(new Set(keys).size).toBe(keys.length)
  })
})
