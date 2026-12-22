/**
 * Legacy (milestone 1) view blocks → real (milestone 3) databases.
 *
 * M1 views (`tableView`, `kanbanView`, `calendarView`, `timelineView`) render
 * child pages' free-form `pages.properties` read-only. This module infers a
 * typed schema from those values, converts each view block's props into a
 * database view config, and turns each row's properties into cells.
 *
 * Pure — no database access — so the same code upgrades the built-in template
 * fixtures at load time and converts a user's existing pages via
 * POST /page-databases/convert.
 *
 * Everything is addressed through a `ref(legacyName)` callback, so callers
 * decide whether a property is named by template key or by real id.
 */

export const LEGACY_VIEW_TYPES = ['tableView', 'kanbanView', 'calendarView', 'timelineView'] as const
export const isLegacyView = (type: string): boolean => (LEGACY_VIEW_TYPES as readonly string[]).includes(type)

const VIEW_TYPE: Record<string, string> = {
  tableView: 'table',
  kanbanView: 'board',
  calendarView: 'calendar',
  timelineView: 'timeline',
}

export interface InferredOption {
  id: string
  name: string
  color: string
  group?: 'todo' | 'inProgress' | 'complete'
}

export interface InferredProperty {
  /** the key in the legacy `properties` object */
  legacy: string
  name: string
  type: 'text' | 'number' | 'select' | 'status' | 'multiSelect' | 'date' | 'person' | 'checkbox'
  options?: InferredOption[]
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DATE_RE = /^\d{4}-\d{2}-\d{2}([T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/

const DATE_HINT = /date|due|deadline|start|end|release|target/i
const PERSON_HINT = /assignee|owner|participant|stakeholder|reviewer|people|person|member/i
const STATUS_HINT = /^(status|stage|state)$/i
const SELECT_HINT = /priority|quarter|severity|likelihood|team|function|area|segment|source|impact|effort|stage|type|category|topic/i

const KNOWN_ORDER: Record<string, string[]> = {
  priority: ['low', 'medium', 'high', 'urgent'],
  severity: ['low', 'medium', 'high', 'critical'],
  likelihood: ['low', 'medium', 'high'],
  impact: ['low', 'medium', 'high'],
  effort: ['low', 'medium', 'high'],
}

const COLORS = ['gray', 'blue', 'purple', 'orange', 'yellow', 'green', 'pink', 'red', 'brown']

/** "dueDate" → "Due date", "pm_owner" → "Pm owner" */
export function humanize(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .toLowerCase()
  return words ? words[0]!.toUpperCase() + words.slice(1) : key
}

const slug = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48) || 'option'

function statusGroup(name: string): InferredOption['group'] {
  if (/done|complete|closed|launched|shipped|accepted|verified|resolved|hired|won/i.test(name)) return 'complete'
  if (/doing|progress|review|on track|at risk|pitched|onsite|screen|build|active|started|proposed/i.test(name)) {
    return 'inProgress'
  }
  return 'todo'
}

function makeOptions(names: string[], legacy: string, status: boolean): InferredOption[] {
  const order = KNOWN_ORDER[legacy.toLowerCase()]
  const sorted = order
    ? [...names].sort((a, b) => {
        const ia = order.indexOf(a.toLowerCase())
        const ib = order.indexOf(b.toLowerCase())
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
      })
    : names
  const used = new Set<string>()
  return sorted.map((name, i) => {
    let id = slug(name)
    while (used.has(id)) id = `${id}-${i}`
    used.add(id)
    if (!status) return { id, name, color: COLORS[i % COLORS.length]! }
    const group = statusGroup(name)
    return { id, name, color: group === 'complete' ? 'green' : group === 'inProgress' ? 'blue' : 'gray', group }
  })
}

const isEmpty = (v: unknown): boolean =>
  v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0)

interface SchemaHint {
  type?: string
  options?: string[]
}

/**
 * Infer typed properties from row values. `hint` is an explicit M1 schema
 * (`pages.properties.schema` on the source page), which wins over inference.
 * `extraKeys` are names only referenced by views (e.g. a date property no row
 * has filled in yet), so the view still has something to point at.
 */
export function inferSchema(
  rows: Array<Record<string, unknown>>,
  hint: Record<string, SchemaHint> = {},
  extraKeys: string[] = [],
): InferredProperty[] {
  const keys: string[] = []
  const add = (k: string) => {
    if (!keys.includes(k) && k !== 'schema' && k !== 'title') keys.push(k)
  }
  Object.keys(hint).forEach(add)
  for (const r of rows) Object.keys(r).forEach(add)
  extraKeys.forEach(add)

  return keys.map((legacy) => {
    const values = rows.map((r) => r[legacy]).filter((v) => !isEmpty(v))
    const name = humanize(legacy)
    const h = hint[legacy]
    const distinct = (vs: unknown[]) => [...new Set(vs.flatMap((v) => (Array.isArray(v) ? v : [v])).map(String))]

    if (h?.type) {
      const t = h.type === 'status' || h.type === 'select' || h.type === 'multiSelect' ? h.type : h.type
      if (t === 'status' || t === 'select' || t === 'multiSelect') {
        const names = [...new Set([...(h.options ?? []), ...distinct(values)])]
        return { legacy, name, type: t, options: makeOptions(names, legacy, t === 'status') }
      }
      if (t === 'person') {
        return values.every((v) => (Array.isArray(v) ? v : [v]).every((x) => typeof x === 'string' && UUID_RE.test(x)))
          ? { legacy, name, type: 'person' }
          : { legacy, name, type: 'text' }
      }
      if (t === 'date' || t === 'number' || t === 'checkbox' || t === 'text') return { legacy, name, type: t }
    }

    if (values.length && values.every((v) => typeof v === 'boolean')) return { legacy, name, type: 'checkbox' }
    if (values.length && values.every((v) => typeof v === 'number')) return { legacy, name, type: 'number' }
    const allStrings = values.every((v) => typeof v === 'string')
    if (values.every((v) => typeof v === 'string' && DATE_RE.test(v)) && (values.length || DATE_HINT.test(legacy))) {
      if (values.length || !PERSON_HINT.test(legacy)) return { legacy, name, type: 'date' }
    }
    if (PERSON_HINT.test(legacy)) {
      const ids = values.every((v) => (Array.isArray(v) ? v : [v]).every((x) => typeof x === 'string' && UUID_RE.test(x)))
      return ids ? { legacy, name, type: 'person' } : { legacy, name, type: 'text' }
    }
    if (values.length && values.every((v) => Array.isArray(v) && v.every((x) => typeof x === 'string'))) {
      return { legacy, name, type: 'multiSelect', options: makeOptions(distinct(values), legacy, false) }
    }
    if (allStrings) {
      const names = distinct(values)
      if (STATUS_HINT.test(legacy)) return { legacy, name, type: 'status', options: makeOptions(names, legacy, true) }
      if (SELECT_HINT.test(legacy) && names.length <= 20) {
        return { legacy, name, type: 'select', options: makeOptions(names, legacy, false) }
      }
    }
    return { legacy, name, type: 'text' }
  })
}

/** One row's legacy properties → cell values keyed by `ref(legacy)`. Values that do not fit are dropped. */
export function legacyCells(
  row: Record<string, unknown>,
  props: InferredProperty[],
  ref: (legacy: string) => string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const p of props) {
    const v = row[p.legacy]
    if (isEmpty(v)) continue
    const optionId = (name: unknown) => p.options?.find((o) => o.name === String(name))?.id
    let cell: unknown
    switch (p.type) {
      case 'status':
      case 'select':
        cell = optionId(Array.isArray(v) ? v[0] : v)
        break
      case 'multiSelect':
        cell = (Array.isArray(v) ? v : [v]).map(optionId).filter(Boolean)
        break
      case 'person':
        cell = (Array.isArray(v) ? v : [v]).filter((x) => typeof x === 'string' && UUID_RE.test(x))
        break
      case 'date':
        cell = typeof v === 'string' && DATE_RE.test(v) ? { start: v.length === 10 ? v : new Date(v).toISOString() } : undefined
        break
      case 'number':
        cell = typeof v === 'number' ? v : Number.isFinite(Number(v)) ? Number(v) : undefined
        break
      case 'checkbox':
        cell = typeof v === 'boolean' ? v : undefined
        break
      default:
        cell = typeof v === 'string' ? v : JSON.stringify(v)
    }
    if (!isEmpty(cell)) out[ref(p.legacy)] = cell
  }
  return out
}

/** Property names a legacy view block references, so inference can include unfilled ones. */
export function legacyViewKeys(props: Record<string, unknown>): string[] {
  const out: string[] = []
  for (const k of ['groupBy', 'sortBy', 'dateProperty', 'endDateProperty']) {
    if (typeof props[k] === 'string') out.push(props[k] as string)
  }
  if (Array.isArray(props.properties)) out.push(...(props.properties as unknown[]).filter((x): x is string => typeof x === 'string'))
  if (Array.isArray(props.filters)) {
    for (const f of props.filters as Array<{ property?: unknown }>) if (typeof f.property === 'string') out.push(f.property)
  }
  return out.filter((k) => !['updatedAt', 'createdAt', 'title'].includes(k))
}

const PSEUDO: Record<string, string> = { updatedAt: 'updatedAt', createdAt: 'createdAt', title: 'title' }

/**
 * A legacy view block's props → `{ name, type, config }` for a database view.
 * Unknown properties and filters that cannot be expressed are dropped rather
 * than failing the conversion.
 */
export function legacyViewToDbView(
  blockType: string,
  props: Record<string, unknown>,
  schema: InferredProperty[],
  ref: (legacy: string) => string,
): { name: string; type: string; config: Record<string, unknown> } {
  const byLegacy = new Map(schema.map((p) => [p.legacy, p]))
  const refOf = (k: unknown): string | undefined => {
    if (typeof k !== 'string') return undefined
    if (PSEUDO[k]) return PSEUDO[k]
    return byLegacy.has(k) ? ref(k) : undefined
  }
  const type = VIEW_TYPE[blockType] ?? 'table'
  const config: Record<string, unknown> = {}

  const sort = refOf(props.sortBy)
  if (sort) config.sorts = [{ property: sort, direction: props.sortDirection === 'desc' ? 'desc' : 'asc' }]

  if (type === 'board') {
    const groupable = (p?: InferredProperty) => p && ['status', 'select', 'person', 'checkbox'].includes(p.type)
    const g = groupable(byLegacy.get(String(props.groupBy))) ? String(props.groupBy) : schema.find(groupable)?.legacy
    if (g) config.groupByPropertyId = ref(g)
  }
  if (type === 'calendar' || type === 'timeline') {
    const d = byLegacy.get(String(props.dateProperty))?.type === 'date' ? String(props.dateProperty) : schema.find((p) => p.type === 'date')?.legacy
    if (d) config.datePropertyId = ref(d)
    const e = props.endDateProperty
    if (typeof e === 'string' && byLegacy.get(e)?.type === 'date') config.endDatePropertyId = ref(e)
  }
  if (Array.isArray(props.properties)) {
    const visible = (props.properties as unknown[]).map(refOf).filter((x): x is string => !!x && x !== 'title')
    if (visible.length) config.visiblePropertyIds = visible
  }

  const conditions: Array<Record<string, unknown>> = []
  for (const f of (Array.isArray(props.filters) ? props.filters : []) as Array<Record<string, unknown>>) {
    const key = f.property
    if (typeof key !== 'string') continue
    if ((key === 'updatedAt' || key === 'createdAt') && f.operator === 'withinDays') {
      conditions.push({ property: key, operator: 'withinPastDays', value: Number(f.value) || 7 })
      continue
    }
    const p = byLegacy.get(key)
    if (!p) continue
    const negate = f.operator === 'notEquals'
    if (f.operator !== 'equals' && !negate) continue
    switch (p.type) {
      case 'status':
      case 'select': {
        const id = p.options?.find((o) => o.name === String(f.value))?.id
        if (id) conditions.push({ property: ref(key), operator: negate ? 'notEquals' : 'equals', value: id })
        break
      }
      case 'person':
        conditions.push({ property: ref(key), operator: negate ? 'notContains' : 'contains', value: f.value === '@me' ? '@me' : f.value })
        break
      case 'checkbox':
        conditions.push({ property: ref(key), operator: negate ? 'notEquals' : 'equals', value: Boolean(f.value) })
        break
      case 'number':
        conditions.push({ property: ref(key), operator: negate ? 'notEquals' : 'equals', value: Number(f.value) })
        break
      case 'text':
        if (typeof f.value === 'string') conditions.push({ property: ref(key), operator: negate ? 'notEquals' : 'equals', value: f.value })
        break
      default:
        break
    }
  }
  if (conditions.length === 1) config.filter = conditions[0]
  else if (conditions.length > 1) config.filter = { and: conditions }

  const name = typeof props.title === 'string' && props.title.trim() ? props.title.trim() : humanize(type)
  return { name, type, config }
}
