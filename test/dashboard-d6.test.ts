import { describe, expect, it } from 'vitest'
import { AppError } from '../src/lib/errors.js'
import { conditionSchema } from '../src/modules/alerts/schemas.js'
import { enforceDashboardInvariants } from '../src/modules/analytics/ai.js'
import type { FieldCatalog, ResolvedField } from '../src/modules/analytics/plan.js'
import { EMPTY_EFFECT } from '../src/modules/analytics/policy.js'
import { actionSchema } from '../src/modules/workflows/schemas.js'
import {
  diffDefinitions,
  type DashboardDefinition,
} from '../src/modules/dashboards/versions.js'
import { instantiateTemplate, listTemplates, loadTemplate } from '../src/modules/dashboards/templates.js'
import type { DatasetRow } from '../src/modules/datasets/service.js'

/**
 * PLAN_12 D6 — versions, templates, alerts, digests, AI.
 *
 * Pure again. What the suite is really asserting is that every one of the five
 * pieces refuses rather than approximates: a diff names what moved instead of
 * dumping JSON, a template will not bind a metric where a dimension belongs, an
 * alert condition will not accept a window it cannot measure, and the AI path
 * drops what a caller may not read rather than storing a query that will 400 on
 * somebody else's screen.
 */

const uuid = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`

// ── versions ────────────────────────────────────────────────────────────────

const panel = (id: string, title: string, over: Record<string, unknown> = {}) =>
  ({ id, title, layout: { x: 0, y: 0, w: 6, h: 6 }, ...over }) as never

const definition = (over: Partial<DashboardDefinition> = {}): DashboardDefinition => ({
  name: 'Sales',
  description: '',
  tags: [],
  variables: [],
  pages: [{ id: 'overview', name: 'Overview', order: 0, panels: [panel('p1', 'Revenue')] } as never],
  filters: [],
  refreshInterval: null,
  timeRange: { type: 'relative', value: '24h' },
  ...over,
})

describe('version diff', () => {
  it('reports nothing when nothing changed', () => {
    const diff = diffDefinitions(definition(), definition())
    expect(diff.fields).toEqual([])
    expect(diff.panels).toEqual({ added: [], removed: [], changed: [], moved: [] })
  })

  it('names scalar changes rather than dumping json', () => {
    const diff = diffDefinitions(definition(), definition({ name: 'Sales v2', refreshInterval: 60 }))
    expect(diff.fields.map((f) => f.key).sort()).toEqual(['name', 'refreshInterval'])
    expect(diff.fields.find((f) => f.key === 'name')).toEqual({ key: 'name', from: 'Sales', to: 'Sales v2' })
  })

  it('is insensitive to key order — a re-save is not a change', () => {
    const a = definition({ timeRange: { type: 'relative', value: '7d' } })
    const b = definition({ timeRange: { value: '7d', type: 'relative' } })
    expect(diffDefinitions(a, b).fields).toEqual([])
  })

  it('reads a panel that changed page as a move, not a delete and an add', () => {
    const before = definition()
    const after = definition({
      pages: [
        { id: 'overview', name: 'Overview', order: 0, panels: [] } as never,
        { id: 'finance', name: 'Finance', order: 1, panels: [panel('p1', 'Revenue')] } as never,
      ],
    })
    const diff = diffDefinitions(before, after)
    expect(diff.panels.moved).toEqual([{ id: 'p1', from: 'overview', to: 'finance' }])
    expect(diff.panels.added).toEqual([])
    expect(diff.panels.removed).toEqual([])
    expect(diff.pages.added).toEqual(['finance'])
  })

  it('lists what changed about a panel, not that it changed', () => {
    const after = definition({
      pages: [
        {
          id: 'overview',
          name: 'Overview',
          order: 0,
          panels: [panel('p1', 'Net revenue', { layout: { x: 6, y: 0, w: 6, h: 6 }, locked: true })],
        } as never,
      ],
    })
    const diff = diffDefinitions(definition(), after)
    expect(diff.panels.changed[0]!.changes.sort()).toEqual(['layout', 'locked', 'title'])
  })
})

// ── templates ───────────────────────────────────────────────────────────────

const available = new Map<string, { kind: 'dimension' | 'metric' }>([
  ['sold_at', { kind: 'dimension' }],
  ['product', { kind: 'dimension' }],
  ['revenue', { kind: 'metric' }],
  ['orders', { kind: 'metric' }],
])

const expectRefusal = (fn: () => unknown, code: string): void => {
  try {
    fn()
    throw new Error(`expected ${code}, but the call succeeded`)
  } catch (err) {
    expect(err).toBeInstanceOf(AppError)
    expect((err as AppError).code).toBe(code)
  }
}

describe('templates', () => {
  it('ships the nine §24 templates, each naming roles rather than columns', () => {
    const keys = listTemplates().map((t) => t.key).sort()
    expect(keys).toEqual(
      ['devops', 'finance', 'hr', 'inventory', 'marketing', 'model-monitoring', 'saas', 'sales', 'support'].sort(),
    )
    for (const template of listTemplates()) {
      expect(template.roles.length).toBeGreaterThan(0)
      expect(template.roles.some((r) => r.required)).toBe(true)
    }
  })

  it('builds panels that carry a D0 query model, not SQL', () => {
    const input = instantiateTemplate({
      template: loadTemplate('sales'),
      datasetId: uuid(1),
      bindings: { time: 'sold_at', primary: 'revenue', secondary: 'orders', category: 'product' },
      available,
    }) as unknown as { panels: Array<{ inline: Record<string, unknown> }>; pages: unknown[] }

    expect(input.panels.length).toBeGreaterThan(3)
    for (const p of input.panels) {
      expect(p.inline.queryMode).toBe('dataset')
      expect(p.inline.datasetId).toBe(uuid(1))
      expect(p.inline).toHaveProperty('query')
      expect(JSON.stringify(p.inline)).not.toMatch(/select /i)
    }
  })

  it('drops the optional panels a binding did not cover, and still builds', () => {
    const input = instantiateTemplate({
      template: loadTemplate('sales'),
      datasetId: uuid(1),
      bindings: { time: 'sold_at', primary: 'revenue' },
      available,
    }) as unknown as { panels: unknown[] }
    expect(input.panels.length).toBeGreaterThan(0)
  })

  it('refuses a missing required role, an unknown field, and a swapped kind', () => {
    expectRefusal(
      () =>
        instantiateTemplate({
          template: loadTemplate('sales'),
          datasetId: uuid(1),
          bindings: { time: 'sold_at' },
          available,
        }),
      'missing_binding',
    )
    expectRefusal(
      () =>
        instantiateTemplate({
          template: loadTemplate('sales'),
          datasetId: uuid(1),
          bindings: { time: 'sold_at', primary: 'margin' },
          available,
        }),
      'unknown_field',
    )
    expectRefusal(
      () =>
        instantiateTemplate({
          template: loadTemplate('sales'),
          datasetId: uuid(1),
          bindings: { time: 'revenue', primary: 'revenue' },
          available,
        }),
      'wrong_field_kind',
    )
  })
})

// ── the analytics alert condition ───────────────────────────────────────────

const condition = (query: Record<string, unknown>) =>
  conditionSchema.safeParse({ query, operator: '>', threshold: 100, evaluateEvery: '5m' })

describe('analytics alert condition', () => {
  it('needs no sourceId — the dataset names the source', () => {
    expect(condition({ kind: 'analytics', datasetId: uuid(1), metric: 'revenue' }).success).toBe(true)
    // every other source-backed kind still demands one
    expect(condition({ kind: 'sql', text: 'select 1' }).success).toBe(false)
  })

  it('refuses a window with no field to measure it on', () => {
    expect(condition({ kind: 'analytics', datasetId: uuid(1), metric: 'revenue', window: '1h' }).success).toBe(false)
    expect(
      condition({ kind: 'analytics', datasetId: uuid(1), metric: 'revenue', window: '1h', timeField: 'sold_at' })
        .success,
    ).toBe(true)
  })

  it('refuses a previous-period comparison with no window to compare', () => {
    expect(
      condition({ kind: 'analytics', datasetId: uuid(1), metric: 'revenue', compare: 'percent' }).success,
    ).toBe(false)
    expect(
      condition({
        kind: 'analytics',
        datasetId: uuid(1),
        metric: 'revenue',
        compare: 'percent',
        // s/m/h is the alerts module's whole duration vocabulary; a day is 24h
        // here rather than a new unit that would change parsing for every rule
        window: '24h',
        timeField: 'sold_at',
      }).success,
    ).toBe(true)
  })
})

// ── the report action ───────────────────────────────────────────────────────

describe('report action', () => {
  it('takes channels and a dashboard, and has nowhere to put an attachment', () => {
    const parsed = actionSchema.safeParse({
      type: 'report',
      dashboardId: uuid(1),
      channels: [{ sourceId: uuid(2) }],
    })
    expect(parsed.success).toBe(true)
    if (parsed.success) expect(Object.keys(parsed.data)).not.toContain('attachment')
  })

  it('refuses a report that would be sent to nobody', () => {
    expect(actionSchema.safeParse({ type: 'report', dashboardId: uuid(1), channels: [] }).success).toBe(false)
  })
})

// ── AI invariants ───────────────────────────────────────────────────────────

const field = (over: Partial<ResolvedField> & { key: string }): ResolvedField => ({
  label: over.key,
  kind: 'dimension',
  expression: over.key,
  agg: null,
  percentile: null,
  semanticType: 'text',
  format: null,
  sensitive: false,
  hidden: false,
  derived: false,
  ...over,
})

const catalog = (over: Partial<FieldCatalog> = {}): FieldCatalog => ({
  dataset: { id: uuid(1), label: 'Sales', query: 'SELECT 1' } as DatasetRow,
  joins: [],
  fields: new Map([
    ['sold_at', field({ key: 'sold_at', semanticType: 'date' })],
    ['product', field({ key: 'product' })],
    ['revenue', field({ key: 'revenue', kind: 'metric', agg: 'sum', semanticType: 'currency' })],
    ['salary', field({ key: 'salary', kind: 'metric', agg: 'sum', sensitive: true })],
  ]),
  masked: new Set(),
  policy: EMPTY_EFFECT,
  ...over,
})

describe('AI dashboard invariants', () => {
  it('drops a field the model invented, and says so', () => {
    const { dashboard, warnings } = enforceDashboardInvariants(
      {
        name: 'Sales',
        description: '',
        panels: [
          { title: 'Revenue by product', type: 'bar', dimensions: [{ field: 'product' }], metrics: [{ field: 'revenue' }] },
          { title: 'Ghost', type: 'bar', dimensions: [{ field: 'product' }], metrics: [{ field: 'profit' }] },
        ],
      },
      { datasetId: uuid(1), catalog: catalog() },
    )
    expect(dashboard.panels).toHaveLength(1)
    expect(warnings.join(' ')).toContain('profit')
  })

  it('drops a field a D5 policy masked — generation is not a way around a policy', () => {
    const { dashboard, warnings } = enforceDashboardInvariants(
      {
        name: 'Payroll',
        description: '',
        panels: [
          { title: 'Salary by product', type: 'bar', dimensions: [{ field: 'product' }], metrics: [{ field: 'salary' }] },
          { title: 'Revenue', type: 'kpi', dimensions: [], metrics: [{ field: 'revenue' }] },
        ],
      },
      { datasetId: uuid(1), catalog: catalog({ masked: new Set(['salary']) }) },
    )
    expect(dashboard.panels.map((p) => p.title)).toEqual(['Revenue'])
    expect(warnings.join(' ')).toContain('salary')
  })

  it('refuses a granularity on a non-date field instead of failing at render', () => {
    const { dashboard } = enforceDashboardInvariants(
      {
        name: 'Sales',
        description: '',
        panels: [
          {
            title: 'By product',
            type: 'bar',
            dimensions: [{ field: 'product', granularity: 'month' }],
            metrics: [{ field: 'revenue' }],
          },
        ],
      },
      { datasetId: uuid(1), catalog: catalog() },
    )
    const query = dashboard.panels[0]!.inline.query as { dimensions: Array<Record<string, unknown>> }
    expect(query.dimensions[0]).toEqual({ field: 'product' })
  })

  it('will not swap a dimension for a metric, and falls back to a known chart type', () => {
    const { dashboard, warnings } = enforceDashboardInvariants(
      {
        name: 'Sales',
        description: '',
        panels: [
          {
            title: 'Odd',
            type: 'sankey',
            dimensions: [{ field: 'revenue' }, { field: 'product' }],
            metrics: [{ field: 'revenue' }],
          },
        ],
      },
      { datasetId: uuid(1), catalog: catalog() },
    )
    expect(dashboard.panels[0]!.inline.type).toBe('bar')
    expect(warnings.join(' ')).toContain('sankey')
    const query = dashboard.panels[0]!.inline.query as { dimensions: Array<{ field: string }> }
    expect(query.dimensions.map((d) => d.field)).toEqual(['product'])
  })

  it('refuses outright when nothing survives, rather than storing an empty dashboard', () => {
    expectRefusal(
      () =>
        enforceDashboardInvariants(
          {
            name: 'Sales',
            description: '',
            panels: [{ title: 'Ghost', type: 'bar', dimensions: [{ field: 'nope' }], metrics: [{ field: 'nope' }] }],
          },
          { datasetId: uuid(1), catalog: catalog() },
        ),
      'nothing_generated',
    )
  })

  it('never emits SQL — the panel carries a query model or nothing', () => {
    const { dashboard } = enforceDashboardInvariants(
      {
        name: 'Sales',
        description: '',
        panels: [{ title: 'Revenue', type: 'kpi', dimensions: [], metrics: [{ field: 'revenue' }] }],
      },
      { datasetId: uuid(1), catalog: catalog() },
    )
    expect(JSON.stringify(dashboard)).not.toMatch(/select |from |where /i)
    expect(dashboard.panels[0]!.inline).toHaveProperty('query')
  })
})
