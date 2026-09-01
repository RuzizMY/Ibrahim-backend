import { errors } from '../../lib/errors.js'
import type { AnalyticsFilter } from '../analytics/schemas.js'
import type { DashboardFilterDef, FilterValue } from './schemas.js'

/**
 * PLAN_12 D3 — dashboard filters (§12), resolved into query-model filters.
 *
 * The load-bearing rule: a request carries VALUES and nothing else. Which
 * field, which operator, which panels a filter reaches and which dataset it
 * belongs to are all read from the stored definition, so a crafted request can
 * widen a value but never a scope, and never point a filter at a column the
 * dashboard's author did not bind it to.
 *
 * A filter whose dataset is not this panel's dataset is REPORTED as skipped
 * rather than silently ignored: "the branch filter does not reach this panel"
 * is a fact the reader needs, and a panel that quietly shows unfiltered numbers
 * beside filtered ones is the failure this phase exists to avoid.
 */

export interface FilterTarget {
  panelId: string
  pageId: string
  /** the dataset the panel actually queries; undefined ⇒ not a dataset panel */
  datasetId?: string | null
  /** false ⇒ the panel has no query model, so no semantic filter can apply */
  hasQueryModel: boolean
}

export interface FilterResolution {
  filters: AnalyticsFilter[]
  applied: string[]
  /** filterId → why it did not reach this panel */
  skipped: Array<{ filterId: string; reason: 'out_of_scope' | 'other_dataset' | 'no_query_model' | 'no_value' }>
}

/** Does this filter's stored scope include this panel? */
function inScope(def: DashboardFilterDef, target: FilterTarget): boolean {
  switch (def.scope.type) {
    case 'dashboard':
      return true
    case 'page':
      return def.scope.pageId === target.pageId
    case 'panels':
      return def.scope.panelIds.includes(target.panelId)
  }
}

const isEmpty = (value: FilterValue | undefined): boolean => {
  if (value === undefined || value === null || value === '') return true
  if (Array.isArray(value)) return value.length === 0
  if (typeof value === 'object') return value.from === undefined && value.to === undefined
  return false
}

type Scalar = string | number | boolean

const asScalar = (value: FilterValue): Scalar => {
  if (Array.isArray(value)) {
    const first = value[0]
    if (first === undefined) throw errors.badRequest('invalid_filter_value', 'this filter takes a single value')
    return first
  }
  if (value === null || typeof value === 'object') {
    throw errors.badRequest('invalid_filter_value', 'this filter takes a single value')
  }
  return value
}

const asList = (value: FilterValue): Scalar[] => {
  if (Array.isArray(value)) return value
  if (value === null || typeof value === 'object') {
    throw errors.badRequest('invalid_filter_value', 'this filter takes a list of values')
  }
  return [value]
}

const asRange = (value: FilterValue): { from?: Scalar; to?: Scalar } => {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value
  throw errors.badRequest('invalid_filter_value', 'this filter takes a { from, to } range')
}

/**
 * One control's value → the filters it means. A range with both ends is one
 * `between`; with one end it is the single comparison that end implies, which
 * is why "from 1 January onwards" does not need a fabricated upper bound.
 */
function toFilters(def: DashboardFilterDef, value: FilterValue): AnalyticsFilter[] {
  switch (def.kind) {
    case 'dropdown':
    case 'radio':
      return [{ field: def.field, operator: 'equals', value: asScalar(value) }]
    case 'checkbox': {
      // A single checkbox is a boolean; a checkbox GROUP arrives as a list.
      if (Array.isArray(value)) return [{ field: def.field, operator: 'in', value: asList(value) }]
      return [{ field: def.field, operator: 'equals', value: asScalar(value) }]
    }
    case 'multi_select':
      return [{ field: def.field, operator: 'in', value: asList(value) }]
    case 'search':
      return [{ field: def.field, operator: 'contains', value: String(asScalar(value)) }]
    case 'date_range':
    case 'number_range':
    case 'slider': {
      const range = asRange(value)
      if (range.from !== undefined && range.to !== undefined) {
        return [{ field: def.field, operator: 'between', value: [range.from, range.to] }]
      }
      if (range.from !== undefined) return [{ field: def.field, operator: 'gte', value: range.from }]
      return [{ field: def.field, operator: 'lte', value: range.to as Scalar }]
    }
  }
}

export function resolveDashboardFilters(
  defs: DashboardFilterDef[],
  values: Record<string, FilterValue>,
  target: FilterTarget,
): FilterResolution {
  const out: FilterResolution = { filters: [], applied: [], skipped: [] }

  for (const def of defs) {
    if (!inScope(def, target)) {
      out.skipped.push({ filterId: def.id, reason: 'out_of_scope' })
      continue
    }
    if (!target.datasetId || def.datasetId !== target.datasetId) {
      out.skipped.push({ filterId: def.id, reason: 'other_dataset' })
      continue
    }
    if (!target.hasQueryModel) {
      // The raw-dataset path has no semantic layer to resolve a field against,
      // so there is nowhere honest to put the predicate.
      out.skipped.push({ filterId: def.id, reason: 'no_query_model' })
      continue
    }

    const provided = values[def.id]
    const value = isEmpty(provided) ? (def.defaultValue as FilterValue | undefined) : provided
    if (isEmpty(value)) {
      out.skipped.push({ filterId: def.id, reason: 'no_value' })
      continue
    }

    out.filters.push(...toFilters(def, value as FilterValue))
    out.applied.push(def.id)
  }

  return out
}

/**
 * A cross-filter or a drill step. Both are "the reader clicked this mark", so
 * both become an equality (or a membership) on a field the planner still has to
 * resolve — an unknown field is a refusal from `planQuery`, not a dropped clause.
 */
export function toClickFilters(
  clicks: Array<{ field: string; value: string | number | boolean | Array<string | number> }>,
): AnalyticsFilter[] {
  return clicks.map((click) =>
    Array.isArray(click.value)
      ? { field: click.field, operator: 'in' as const, value: click.value }
      : { field: click.field, operator: 'equals' as const, value: click.value },
  )
}
