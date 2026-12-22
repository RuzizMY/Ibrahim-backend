import { describe, expect, it } from 'vitest'
import {
  explainFailure,
  maskSecretPair,
  normalizeForDiff,
  orderForMode,
  parseManifest,
  parseWarnings,
  REDACTED,
  resourcePath,
  restoreRedacted,
  sameObject,
  type ManifestObject,
} from '../src/modules/k8s/apply.js'

/**
 * KUBERNETES.md §4–§6 unit coverage — the halves of the apply engine that decide
 * what is sent and what a person is shown, without a cluster: parsing, ordering,
 * the diff normalization, and above all Secret masking, where a wrong answer is
 * a credential on somebody's screen.
 */

describe('parseManifest', () => {
  it('reads multi-document YAML and skips empty documents', () => {
    const objs = parseManifest(`
---
apiVersion: v1
kind: Namespace
metadata: { name: shop }
---
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
  namespace: shop
`)
    expect(objs.map((o) => `${o.kind}/${o.metadata.name}`)).toEqual(['Namespace/shop', 'Deployment/web'])
  })

  it('reads JSON, and expands a List (what kubectl get -o yaml prints)', () => {
    const objs = parseManifest(
      JSON.stringify({
        apiVersion: 'v1',
        kind: 'List',
        metadata: {},
        items: [
          { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'a' } },
          { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'b' } },
        ],
      }),
    )
    expect(objs.map((o) => o.metadata.name)).toEqual(['a', 'b'])
  })

  it('names the document and line of a YAML syntax error', () => {
    expect(() => parseManifest('apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: [unclosed\n')).toThrow(/document 1/)
  })

  it('refuses objects without apiVersion, kind or name, and generateName', () => {
    expect(() => parseManifest('kind: ConfigMap\nmetadata: { name: a }')).toThrow(/apiVersion is required/)
    expect(() => parseManifest('apiVersion: v1\nmetadata: { name: a }')).toThrow(/kind is required/)
    expect(() => parseManifest('apiVersion: v1\nkind: Pod\nmetadata: { generateName: job- }')).toThrow(/generateName/)
  })

  it('refuses the same object twice rather than letting the second silently win', () => {
    const doc = 'apiVersion: v1\nkind: ConfigMap\nmetadata: { name: a }\n'
    expect(() => parseManifest(`${doc}---\n${doc}`)).toThrow(/appears twice/)
  })

  it('refuses duplicate keys inside one object', () => {
    expect(() => parseManifest('apiVersion: v1\nkind: ConfigMap\nmetadata: { name: a }\ndata: { x: "1", x: "2" }')).toThrow()
  })

  it('refuses an empty manifest', () => {
    expect(() => parseManifest('---\n---\n')).toThrow(/no objects/)
  })
})

describe('ordering', () => {
  const items = ['Deployment', 'Service', 'Namespace', 'Widget', 'ConfigMap', 'CustomResourceDefinition'].map((kind, index) => ({
    kind,
    index,
  }))

  it('applies what others reference first, custom resources last', () => {
    expect(orderForMode(items, 'apply').map((i) => i.kind)).toEqual([
      'Namespace',
      'ConfigMap',
      'CustomResourceDefinition',
      'Service',
      'Deployment',
      'Widget',
    ])
  })

  it('deletes in the reverse order', () => {
    expect(orderForMode(items, 'delete').map((i) => i.kind)[0]).toBe('Widget')
    expect(orderForMode(items, 'delete').map((i) => i.kind).at(-1)).toBe('Namespace')
  })

  it('keeps the written order within one kind', () => {
    const two = [
      { kind: 'ConfigMap', index: 0 },
      { kind: 'ConfigMap', index: 1 },
    ]
    expect(orderForMode(two, 'apply').map((i) => i.index)).toEqual([0, 1])
  })
})

describe('diff normalization', () => {
  it('strips status and server bookkeeping, including last-applied-configuration', () => {
    const out = normalizeForDiff({
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: {
        name: 'a',
        resourceVersion: '12',
        uid: 'u',
        managedFields: [{}],
        creationTimestamp: 'x',
        generation: 3,
        annotations: { 'kubectl.kubernetes.io/last-applied-configuration': '{"data":{"secret":"x"}}' },
      },
      data: { k: 'v' },
      status: { phase: 'x' },
    })
    expect(out).toEqual({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'a' }, data: { k: 'v' } })
  })

  it('compares independent of key order', () => {
    expect(sameObject({ a: 1, b: { c: 2, d: 3 } }, { b: { d: 3, c: 2 }, a: 1 })).toBe(true)
    expect(sameObject({ a: [1, 2] }, { a: [2, 1] })).toBe(false)
  })
})

describe('Secret masking', () => {
  const secret = (data: Record<string, string>) => ({ apiVersion: 'v1', kind: 'Secret', metadata: { name: 's' }, data })

  it('never returns a value, but says which keys changed or are new', () => {
    const [before, after] = maskSecretPair(secret({ a: 'MQ==', b: 'Mg==' }), secret({ a: 'MQ==', b: 'Mw==', c: 'NA==' }))
    expect(before!.data).toEqual({ a: REDACTED, b: REDACTED })
    expect(after!.data).toEqual({ a: REDACTED, b: `${REDACTED} (changed)`, c: `${REDACTED} (new)` })
    expect(JSON.stringify([before, after])).not.toMatch(/MQ==|Mg==|Mw==|NA==/)
  })

  it('masks a Secret being created and one being deleted', () => {
    const [, created] = maskSecretPair(null, secret({ a: 'MQ==' }))
    expect(created!.data).toEqual({ a: REDACTED })
    const [deleted] = maskSecretPair(secret({ a: 'MQ==' }), null)
    expect(deleted!.data).toEqual({ a: REDACTED })
  })

  it('folds stringData into the masked keys (a create the server has not seen yet)', () => {
    const [, after] = maskSecretPair(null, { ...secret({ a: 'MQ==' }), stringData: { b: 'hunter2' } })
    expect(after!.data).toEqual({ a: REDACTED, b: REDACTED })
    expect(after!.stringData).toBeUndefined()
    expect(JSON.stringify(after)).not.toMatch(/hunter2/)
  })

  it('leaves other kinds alone', () => {
    const cm = { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'c' }, data: { a: '1' } }
    expect(maskSecretPair(cm, cm)).toEqual([cm, cm])
  })

  it('an edit that keeps the placeholder keeps the live value', () => {
    const edited = secret({ a: REDACTED, b: 'bmV3' }) as ManifestObject
    const out = restoreRedacted(edited, secret({ a: 'b2xk', b: 'MQ==' }))
    expect(out.data).toEqual({ a: 'b2xk', b: 'bmV3' })
  })

  it('refuses a placeholder with nothing live behind it instead of writing the literal', () => {
    expect(() => restoreRedacted(secret({ a: REDACTED }) as ManifestObject, null)).toThrow(/placeholder/)
    expect(() =>
      restoreRedacted({ ...secret({}), stringData: { a: REDACTED } } as ManifestObject, secret({ a: 'MQ==' })),
    ).toThrow(/placeholder/)
  })
})

describe('API plumbing', () => {
  it('builds core, grouped, namespaced and cluster-scoped paths', () => {
    expect(resourcePath('v1', { plural: 'configmaps', namespaced: true }, 'shop', 'a')).toBe('/api/v1/namespaces/shop/configmaps/a')
    expect(resourcePath('apps/v1', { plural: 'deployments', namespaced: true }, 'shop')).toBe('/apis/apps/v1/namespaces/shop/deployments')
    expect(resourcePath('rbac.authorization.k8s.io/v1', { plural: 'clusterroles', namespaced: false }, '', 'r')).toBe(
      '/apis/rbac.authorization.k8s.io/v1/clusterroles/r',
    )
  })

  it('parses Warning headers', () => {
    expect(parseWarnings('299 - "policy/v1beta1 PodDisruptionBudget is deprecated", 299 - "second \\"quoted\\""')).toEqual([
      'policy/v1beta1 PodDisruptionBudget is deprecated',
      'second "quoted"',
    ])
    expect(parseWarnings(undefined)).toEqual([])
  })

  it('turns API server failures into something actionable', () => {
    expect(explainFailure(409, { message: 'Apply failed with 1 conflict: conflict with "kubectl"' }).hint).toMatch(/Take ownership/)
    expect(explainFailure(409, { message: 'the object has been modified; please apply your changes to the latest version' }).hint).toMatch(
      /changed this object/,
    )
    const immutable = explainFailure(422, {
      message: 'Deployment.apps "web" is invalid: spec.selector: Invalid value: field is immutable',
      details: { causes: [{ field: 'spec.selector', message: 'field is immutable' }] },
    })
    expect(immutable.hint).toMatch(/cannot change/)
    expect(immutable.causes).toEqual([{ field: 'spec.selector', message: 'field is immutable' }])
    expect(explainFailure(404, { message: 'namespaces "nope" not found' }).hint).toMatch(/namespace does not exist/)
  })
})
