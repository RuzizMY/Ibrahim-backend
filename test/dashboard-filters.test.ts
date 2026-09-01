import { describe, expect, it } from 'vitest'
import { AppError } from '../src/lib/errors.js'
import { resolveDashboardFilters, toClickFilters } from '../src/modules/dashboards/filters.js'
import { compilePages, findPanel, flattenPages, withDerivedPanels } from '../src/modules/dashboards/service.js'
import { dashboardFilterSchema, panelDataBodySchema, type DashboardFilterDef } from '../src/modules/dashboards/schemas.js'
import { applyDrill } from '../src/modules/visualizations/service.js'
import { vizQueryModelSchema } from '../src/modules/visualizations/schemas.js'

/**
 * PLAN_12 D3 — filters, pages and drill-down.
 *
 * Pure: no database, no source, no server. Two properties are what these
 * assert. **A request carries values, never structure** — the field, the
 * operator, the scope and the drill path all come from what the dashboard
 * stored, so a crafted request can change what is asked for but not what may be
 * asked of. And **a filter that cannot reach a panel says so**, because a panel
 * quietly showing unfiltered numbers next to filtered ones is worse than one
 * that admits it was left out.
 */

const DATASET = '00000000-0000-4000-8000-000000000001'
const OTHER_DATASET = '00000000-0000-4000-8000-000000000002'

const filter = (over: Partial<DashboardFilterDef> & { id: string }): DashboardFilterDef =>
  dashboardFilterSchema.parse({
    label: over.id,
    kind: 'dropdown',
    datasetId: DATASET,
    field: 'branch',
    ...over,
  })

const target = (over: Partial<Parameters<typeof resolveDashboardFilters>[2]> = {}) => ({
  panelId: 'p1',
  pageId: 'overview',
  datasetId: DATASET,
  hasQueryModel: true,
  ...over,
})

describe('filter scope', () => {
  const defs = [
    filter({ id: 'everywhere' }),
    filter({ id: 'this_page', scope: { type: 'page', pageId: 'overview' } }),
    filter({ id: 'other_page', scope: { type: 'page', pageId: 'sales' } }),
    filter({ id: 'listed', scope: { type: 'panels', panelIds: ['p1'] } }),
    filter({ id: 'not_listed', scope: { type: 'panels', panelIds: ['p9'] } }),
  ]
  const values = Object.fromEntries(defs.map((d) => [d.id, 'KL']))

  it('applies only the filters whose stored scope covers this panel', () => {
    const out = resolveDashboardFilters(defs, values, target())
    expect(out.applied.sort()).toEqual(['everywhere', 'listed', 'this_page'])
    expect(out.skipped.map((s) => s.filterId).sort()).toEqual(['not_listed', 'other_page'])
    expect(out.skipped.every((s) => s.reason === 'out_of_scope')).toBe(true)
  })

  it('reports a filter bound to another dataset instead of dropping it silently', () => {
    const defs2 = [filter({ id: 'elsewhere', datasetId: OTHER_DATASET })]
    const out = resolveDashboardFilters(defs2, { elsewhere: 'KL' }, target())
    expect(out.filters).toEqual([])
    expect(out.skipped).toEqual([{ filterId: 'elsewhere', reason: 'other_dataset' }])
  })

  it('reports a panel with no query model — there is no field to resolve against', () => {
    const out = resolveDashboardFilters([filter({ id: 'f' })], { f: 'KL' }, target({ hasQueryModel: false }))
    expect(out.skipped).toEqual([{ filterId: 'f', reason: 'no_query_model' }])
  })
})

describe('filter values', () => {
  it('falls back to the stored default, and treats an empty value as "all"', () => {
    const withDefault = filter({ id: 'f', defaultValue: 'KL' })
    expect(resolveDashboardFilters([withDefault], {}, target()).filters).toEqual([
      { field: 'branch', operator: 'equals', value: 'KL' },
    ])
    expect(resolveDashboardFilters([filter({ id: 'f' })], { f: '' }, target()).applied).toEqual([])
    expect(resolveDashboardFilters([filter({ id: 'f' })], { f: [] }, target()).applied).toEqual([])
  })

  it('maps each control kind to the operator it means', () => {
    const one = (def: DashboardFilterDef, value: unknown) =>
      resolveDashboardFilters([def], { [def.id]: value as never }, target()).filters

    expect(one(filter({ id: 'a', kind: 'dropdown' }), 'KL')).toEqual([{ field: 'branch', operator: 'equals', value: 'KL' }])
    expect(one(filter({ id: 'b', kind: 'multi_select' }), ['KL', 'JB'])).toEqual([
      { field: 'branch', operator: 'in', value: ['KL', 'JB'] },
    ])
    expect(one(filter({ id: 'c', kind: 'search' }), 'ku')).toEqual([{ field: 'branch', operator: 'contains', value: 'ku' }])
  })

  it('turns a half-open range into the one comparison it implies, not a fabricated bound', () => {
    const range = filter({ id: 'r', kind: 'number_range', field: 'total' })
    const one = (value: unknown) => resolveDashboardFilters([range], { r: value as never }, target()).filters

    expect(one({ from: 10, to: 20 })).toEqual([{ field: 'total', operator: 'between', value: [10, 20] }])
    expect(one({ from: 10 })).toEqual([{ field: 'total', operator: 'gte', value: 10 }])
    expect(one({ to: 20 })).toEqual([{ field: 'total', operator: 'lte', value: 20 }])
  })

  it('refuses a value shape the control cannot hold', () => {
    const dropdown = filter({ id: 'd', kind: 'dropdown' })
    expect(() => resolveDashboardFilters([dropdown], { d: { from: 1 } }, target())).toThrow(AppError)
  })
})

describe('cross-filters', () => {
  it('become equality, or membership for a multi-select click', () => {
    expect(toClickFilters([{ field: 'branch', value: 'KL' }])).toEqual([
      { field: 'branch', operator: 'equals', value: 'KL' },
    ])
    expect(toClickFilters([{ field: 'branch', value: ['KL', 'JB'] }])).toEqual([
      { field: 'branch', operator: 'in', value: ['KL', 'JB'] },
    ])
  })

  it('are capped, so one dashboard click cannot build an unbounded predicate list', () => {
    const many = Array.from({ length: 11 }, (_, i) => ({ field: 'branch', value: `b${i}` }))
    expect(panelDataBodySchema.safeParse({ crossFilters: many }).success).toBe(false)
  })
})

describe('pages', () => {
  const legacy = { panels: [{ id: 'p1' }, { id: 'p2' }], pages: [] } as never

  it('compiles a pre-D3 dashboard into one page instead of migrating it', () => {
    const pages = compilePages(legacy)
    expect(pages).toHaveLength(1)
    expect(pages[0]?.name).toBe('Overview')
    expect(pages[0]?.panels).toHaveLength(2)
  })

  it('returns stored pages in order once they exist', () => {
    const row = {
      panels: [],
      pages: [
        { id: 'b', name: 'Second', order: 1, panels: [] },
        { id: 'a', name: 'First', order: 0, panels: [{ id: 'p1' }] },
      ],
    } as never
    expect(compilePages(row).map((p) => p.id)).toEqual(['a', 'b'])
  })

  it('derives `panels` from `pages` on write, and only in that direction', () => {
    const input = {
      pages: [
        { id: 'a', name: 'A', order: 0, panels: [{ id: 'p1' }] },
        { id: 'b', name: 'B', order: 1, panels: [{ id: 'p2' }] },
      ],
      panels: [{ id: 'stale' }],
    } as never
    expect(withDerivedPanels(input).panels?.map((p) => p.id)).toEqual(['p1', 'p2'])
    // A write that never mentions pages is left exactly as it was.
    const legacyWrite = { panels: [{ id: 'p1' }] } as never
    expect(withDerivedPanels(legacyWrite)).toBe(legacyWrite)
  })

  it('finds a panel on any page and reports which page it is on', () => {
    const pages = compilePages({
      panels: [],
      pages: [
        { id: 'a', name: 'A', order: 0, panels: [{ id: 'p1' }] },
        { id: 'b', name: 'B', order: 1, panels: [{ id: 'p2' }] },
      ],
    } as never)
    expect(findPanel(pages, 'p2')?.pageId).toBe('b')
    expect(findPanel(pages, 'nope')).toBeNull()
    expect(flattenPages(pages)).toHaveLength(2)
  })
})

describe('drill-down', () => {
  const model = vizQueryModelSchema.parse({
    dimensions: [{ field: 'country' }],
    metrics: [{ field: 'revenue', agg: 'sum' }],
    orderBy: [{ key: 'country', direction: 'asc' }],
  })
  const config = { drill: { levels: [{ field: 'country' }, { field: 'state' }, { field: 'city' }] } }

  it('level 0 is the panel as saved', () => {
    expect(applyDrill(model, config, 0)).toBe(model)
    expect(applyDrill(model, config, undefined)).toBe(model)
  })

  it('swaps the grouping dimension for the level the reader drilled to', () => {
    const drilled = applyDrill(model, config, 1)
    expect(drilled.dimensions).toEqual([{ field: 'state' }])
    // Ordering by the dimension we just left would name a column that is gone.
    expect(drilled.orderBy).toEqual([])
    expect(drilled.metrics).toEqual(model.metrics)
  })

  it('carries a granularity when the hierarchy is one date column bucketed differently', () => {
    const dateModel = vizQueryModelSchema.parse({
      dimensions: [{ field: 'created_at', granularity: 'year' }],
      metrics: [{ field: 'revenue', agg: 'sum' }],
    })
    const dateConfig = {
      drill: {
        levels: [
          { field: 'created_at', granularity: 'year' },
          { field: 'created_at', granularity: 'month' },
        ],
      },
    }
    expect(applyDrill(dateModel, dateConfig, 1).dimensions).toEqual([
      { field: 'created_at', granularity: 'month' },
    ])
  })

  it('refuses a level the panel does not offer — the path is the author\'s, not the caller\'s', () => {
    expect(() => applyDrill(model, config, 5)).toThrow(AppError)
    expect(() => applyDrill(model, {}, 1)).toThrow(AppError)
  })

  it('refuses to drill a panel that groups by nothing', () => {
    const kpi = vizQueryModelSchema.parse({ metrics: [{ field: 'revenue', agg: 'sum' }] })
    expect(() => applyDrill(kpi, config, 1)).toThrow(AppError)
  })

  it('reads its hierarchy out of a config carrying keys this build does not know', () => {
    const future = { ...config, somethingNew: { added: 'later' } }
    expect(applyDrill(model, future, 1).dimensions).toEqual([{ field: 'state' }])
  })
})
