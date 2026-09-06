import { describe, expect, it } from 'vitest'
import { AppError } from '../src/lib/errors.js'
import { applyPage } from '../src/modules/visualizations/service.js'
import {
  createVizSchema,
  isSelfSourcedVizType,
  isStaticVizType,
  PLATFORM_PANELS,
  queryModeError,
  vizPageSchema,
  vizPanelConfigSchema,
  vizQueryModelSchema,
  VIZ_TYPES,
} from '../src/modules/visualizations/schemas.js'

/**
 * PLAN_12 D2 — the visualization registry's server half.
 *
 * Pure schema behaviour: no database, no source, no server. What is asserted is
 * the two rules D2 adds to a stored visualization — a static panel may not
 * claim to read data, and a request may page a panel's own query model but may
 * never widen it.
 */

const base = {
  name: 'Revenue',
  type: 'bar' as const,
  queryMode: 'dataset' as const,
  datasetId: '00000000-0000-4000-8000-000000000001',
}

describe('viz types', () => {
  it('keeps every shipped chart type', () => {
    for (const type of ['line', 'area', 'bar', 'stacked-bar', 'pie', 'donut', 'scatter', 'radar', 'radial', 'treemap', 'funnel', 'heatmap', 'graph']) {
      expect(VIZ_TYPES).toContain(type)
    }
  })

  it('adds D2 forms, and only the furniture is static', () => {
    for (const type of ['combo', 'kpi', 'gauge', 'table', 'pivot', 'leaderboard']) {
      expect(VIZ_TYPES).toContain(type)
      expect(isStaticVizType(type)).toBe(false)
    }
    for (const type of ['text', 'image', 'divider', 'iframe']) {
      expect(isStaticVizType(type)).toBe(true)
    }
  })
})

describe('query mode', () => {
  it('accepts a dataset-backed chart', () => {
    expect(createVizSchema.safeParse(base).success).toBe(true)
  })

  it('refuses a static type that claims to read a dataset', () => {
    expect(queryModeError({ type: 'text', queryMode: 'dataset', datasetId: base.datasetId })).toMatch(/must use queryMode "static"/)
  })

  it('refuses a chart declaring itself static', () => {
    expect(queryModeError({ type: 'bar', queryMode: 'static' })).toMatch(/only valid for a text/)
  })

  it('lets a static panel carry no source at all', () => {
    const parsed = createVizSchema.safeParse({ name: 'Note', type: 'text', queryMode: 'static' })
    expect(parsed.success).toBe(true)
  })

  it('refuses a query model on a static panel', () => {
    expect(queryModeError({ type: 'divider', queryMode: 'static', query: { metrics: [] } })).toMatch(/cannot carry a query model/)
  })

  it('refuses a query model on a custom query — there is no semantic layer to resolve against', () => {
    expect(
      queryModeError({
        type: 'table',
        queryMode: 'custom',
        sourceId: base.datasetId,
        customQuery: 'select 1',
        query: { metrics: [] },
      }),
    ).toMatch(/needs a dataset/)
  })
})

describe('panel config (§11)', () => {
  it('defaults to empty — a stored viz with no config renders as it did before D2', () => {
    expect(vizPanelConfigSchema.parse({})).toEqual({})
  })

  it('refuses an unknown key rather than storing configuration nothing reads', () => {
    expect(vizPanelConfigSchema.safeParse({ nope: true }).success).toBe(false)
  })

  it('refuses a non-https iframe URL', () => {
    expect(vizPanelConfigSchema.safeParse({ iframe: { url: 'http://example.com' } }).success).toBe(false)
    expect(vizPanelConfigSchema.safeParse({ iframe: { url: 'https://example.com' } }).success).toBe(true)
  })

  it('carries the per-type blocks', () => {
    const parsed = vizPanelConfigSchema.parse({
      kpi: { metric: 'revenue', compareTo: 'previous', target: 1000 },
      table: { columns: ['month', 'revenue'], pageSize: 25 },
      combo: { barKeys: ['orders'], lineKeys: ['revenue'], rightAxisKeys: ['revenue'] },
    })
    expect(parsed.kpi?.metric).toBe('revenue')
    expect(parsed.table?.pageSize).toBe(25)
    expect(parsed.combo?.rightAxisKeys).toEqual(['revenue'])
  })
})

describe('paging a query model', () => {
  const model = vizQueryModelSchema.parse({
    dimensions: [{ field: 'month' }],
    metrics: [{ field: 'revenue', agg: 'sum' }],
  })

  it('is a no-op without a page', () => {
    expect(applyPage(model)).toBe(model)
  })

  it('overrides limit, offset and order', () => {
    const paged = applyPage(model, vizPageSchema.parse({ limit: 25, offset: 50, orderBy: [{ key: 'revenue', direction: 'asc' }] }))
    expect(paged.limit).toBe(25)
    expect(paged.offset).toBe(50)
    expect(paged.orderBy).toEqual([{ key: 'revenue', direction: 'asc' }])
  })

  it('refuses a sort on a column the panel does not select', () => {
    // A pager that could introduce a column would be a second way to ask for
    // data, next to the model the panel was reviewed as.
    expect(() => applyPage(model, { orderBy: [{ key: 'cost', direction: 'desc' }] })).toThrow(AppError)
  })

  it('sorts by an alias when the model renamed the column', () => {
    const aliased = vizQueryModelSchema.parse({
      dimensions: [{ field: 'created_at', granularity: 'month', alias: 'bucket' }],
      metrics: [{ field: 'total', agg: 'sum', alias: 'revenue' }],
    })
    expect(applyPage(aliased, { orderBy: [{ key: 'bucket', direction: 'asc' }] }).orderBy).toEqual([
      { key: 'bucket', direction: 'asc' },
    ])
    expect(() => applyPage(aliased, { orderBy: [{ key: 'total', direction: 'asc' }] })).toThrow(AppError)
  })
})

describe('the query model itself', () => {
  it('refuses an empty selection', () => {
    expect(vizQueryModelSchema.safeParse({ dimensions: [], metrics: [] }).success).toBe(false)
  })

  it('takes a granularity on a date dimension', () => {
    const parsed = vizQueryModelSchema.parse({ dimensions: [{ field: 'created_at', granularity: 'day' }] })
    expect(parsed.dimensions[0]?.granularity).toBe('day')
  })
})

/**
 * A `platform` panel reads THIS product — services, apps, workflow runs, cases
 * — with the reader's own identity, so it names no dataset and no source and
 * nothing about it goes through the planner. The rules below are what stops it
 * from being stored in a shape nothing can draw.
 */
describe('platform panels', () => {
  const platform = {
    name: 'Service health',
    type: 'platform' as const,
    queryMode: 'static' as const,
    config: { platform: { panel: 'service-health' as const } },
  }

  it('is a type, is self-sourced, and is NOT furniture', () => {
    expect(VIZ_TYPES).toContain('platform')
    expect(isSelfSourcedVizType('platform')).toBe(true)
    // The distinction matters: furniture draws from its own config, a platform
    // panel fetches. Folding them together would make "static" mean two things.
    expect(isStaticVizType('platform')).toBe(false)
  })

  it('accepts a panel that names a rollup', () => {
    expect(createVizSchema.safeParse(platform).success).toBe(true)
  })

  it('refuses one that names none — nothing could draw it', () => {
    const parsed = createVizSchema.safeParse({ ...platform, config: { platform: {} } })
    expect(parsed.success).toBe(false)
  })

  it('refuses a rollup this build does not ship', () => {
    const parsed = createVizSchema.safeParse({
      ...platform,
      config: { platform: { panel: 'billing-forecast' } },
    })
    expect(parsed.success).toBe(false)
  })

  it('must be queryMode static — it resolves nothing through the planner', () => {
    expect(queryModeError({ type: 'platform', queryMode: 'dataset', datasetId: 'x' })).toBeTruthy()
    expect(queryModeError({ type: 'platform', queryMode: 'static' })).toBeNull()
  })

  it('carries no dataset, source or query model', () => {
    expect(
      queryModeError({ type: 'platform', queryMode: 'static', datasetId: 'x' }),
    ).toBeTruthy()
    expect(queryModeError({ type: 'platform', queryMode: 'static', query: {} })).toBeTruthy()
  })

  it('still refuses static for a form that reads data', () => {
    expect(queryModeError({ type: 'bar', queryMode: 'static' })).toBeTruthy()
  })

  it('every catalogued rollup id parses', () => {
    for (const panel of PLATFORM_PANELS) {
      expect(vizPanelConfigSchema.safeParse({ platform: { panel } }).success).toBe(true)
    }
  })

  it('covers Applications, Fleet Agents and Kubernetes, not only Observe', () => {
    for (const panel of ['app-health', 'app-metrics', 'fleet-nodes', 'fleet-metrics', 'k8s-clusters']) {
      expect(PLATFORM_PANELS).toContain(panel)
    }
  })

  it('takes the subject a rollup is pinned to, and only as a uuid', () => {
    const id = '00000000-0000-4000-8000-000000000009'
    for (const key of ['serviceId', 'appId', 'nodeId', 'clusterId']) {
      expect(
        vizPanelConfigSchema.safeParse({ platform: { panel: 'app-metrics', [key]: id } }).success,
      ).toBe(true)
      expect(
        vizPanelConfigSchema.safeParse({ platform: { panel: 'app-metrics', [key]: 'not-an-id' } })
          .success,
      ).toBe(false)
    }
  })

  it('refuses a key the config does not define', () => {
    // `.strict()` is the point: a scope nothing reads would be stored and never
    // applied, and the next reader could not tell it was inert.
    expect(
      vizPanelConfigSchema.safeParse({ platform: { panel: 'app-metrics', podId: 'x' } }).success,
    ).toBe(false)
  })

  it('takes 15m, the node-metrics window', () => {
    expect(vizPanelConfigSchema.safeParse({ platform: { panel: 'fleet-metrics', range: '15m' } }).success).toBe(true)
    expect(vizPanelConfigSchema.safeParse({ platform: { panel: 'fleet-metrics', range: '30d' } }).success).toBe(false)
  })
})
