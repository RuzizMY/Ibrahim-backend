import { errors } from '../../lib/errors.js'
import type { PropertyConfig, PropertyType } from './schemas.js'

/**
 * Cell values: validation, canonicalization and the typed-column projection.
 *
 * `value` is what the API returns; the projection columns exist only so SQL
 * can filter and sort without jsonb extraction. Both are derived here, in one
 * place, so they can never disagree.
 */

export interface CellProjection {
  value: unknown
  textValue: string | null
  numberValue: number | null
  dateValue: string | null
  dateEndValue: string | null
  boolValue: boolean | null
}

export interface PropertyLike {
  id: string
  type: PropertyType | string
  config: PropertyConfig
}

/** Types whose cells are computed on read and never stored. */
export const COMPUTED_TYPES: ReadonlySet<string> = new Set(['rollup'])

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const MAX_TEXT = 10_000
const MAX_LIST = 200

function invalid(propertyId: string, reason: string): never {
  throw errors.badRequest('invalid_cell_value', `Invalid value for property ${propertyId}: ${reason}`, {
    propertyId,
    reason,
  })
}

/** A date or datetime string, normalized to ISO; date-only stays date-only. */
function normalizeDate(propertyId: string, raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) invalid(propertyId, 'date must be an ISO string')
  if (DATE_RE.test(raw)) {
    if (Number.isNaN(Date.parse(`${raw}T00:00:00Z`))) invalid(propertyId, 'invalid date')
    return raw
  }
  const ms = Date.parse(raw)
  if (Number.isNaN(ms)) invalid(propertyId, 'invalid date')
  return new Date(ms).toISOString()
}

/** Date-only values are anchored at UTC midnight for the timestamp projection. */
export const dateToTimestamp = (d: string): string => (DATE_RE.test(d) ? `${d}T00:00:00.000Z` : d)

function stringList(propertyId: string, raw: unknown): string[] {
  if (!Array.isArray(raw)) invalid(propertyId, 'expected an array of ids')
  if (raw.length > MAX_LIST) invalid(propertyId, `at most ${MAX_LIST} values`)
  const out: string[] = []
  for (const v of raw) {
    if (typeof v !== 'string' || v.length === 0 || v.length > 64) invalid(propertyId, 'ids must be non-empty strings')
    if (!out.includes(v)) out.push(v)
  }
  return out
}

function optionIds(config: PropertyConfig): Set<string> {
  return new Set((config.options ?? []).flatMap((o) => (o.id ? [o.id] : [])))
}

const empty = (value: unknown): CellProjection => ({
  value,
  textValue: null,
  numberValue: null,
  dateValue: null,
  dateEndValue: null,
  boolValue: null,
})

/**
 * Validate and project one cell. Returns `null` when the value clears the cell
 * (null, empty string, empty list) — callers delete the row instead of storing
 * an empty value, so "is empty" is simply "no cell".
 *
 * Relation ids are checked for shape here; membership in the target database
 * is checked by the caller, which has the database at hand.
 */
export function normalizeCell(prop: PropertyLike, raw: unknown): CellProjection | null {
  if (raw === null || raw === undefined) return null
  if (COMPUTED_TYPES.has(prop.type)) invalid(prop.id, `${prop.type} properties are computed and read-only`)

  switch (prop.type) {
    case 'text':
    case 'url':
    case 'email':
    case 'phone': {
      if (typeof raw !== 'string') invalid(prop.id, 'expected a string')
      if (raw.length > MAX_TEXT) invalid(prop.id, `at most ${MAX_TEXT} characters`)
      if (raw.length === 0) return null
      return { ...empty(raw), textValue: raw }
    }
    case 'number': {
      if (typeof raw !== 'number' || !Number.isFinite(raw)) invalid(prop.id, 'expected a finite number')
      return { ...empty(raw), numberValue: raw }
    }
    case 'checkbox': {
      if (typeof raw !== 'boolean') invalid(prop.id, 'expected a boolean')
      // an unchecked box is stored, not cleared: `equals false` must match it
      return { ...empty(raw), boolValue: raw }
    }
    case 'select':
    case 'status': {
      if (typeof raw !== 'string') invalid(prop.id, 'expected an option id')
      if (raw.length === 0) return null
      if (!optionIds(prop.config).has(raw)) invalid(prop.id, `unknown option "${raw}"`)
      return { ...empty(raw), textValue: raw }
    }
    case 'multiSelect': {
      const ids = stringList(prop.id, raw)
      const known = optionIds(prop.config)
      const bad = ids.find((i) => !known.has(i))
      if (bad) invalid(prop.id, `unknown option "${bad}"`)
      if (ids.length === 0) return null
      return { ...empty(ids), textValue: ids.join(',') }
    }
    case 'person':
    case 'relation': {
      const ids = stringList(prop.id, raw)
      if (ids.length === 0) return null
      return { ...empty(ids), textValue: ids.join(',') }
    }
    case 'date': {
      if (typeof raw !== 'object' || Array.isArray(raw)) invalid(prop.id, 'expected { start, end? }')
      const r = raw as { start?: unknown; end?: unknown }
      const start = normalizeDate(prop.id, r.start)
      const end = r.end === null || r.end === undefined || r.end === '' ? null : normalizeDate(prop.id, r.end)
      const startTs = dateToTimestamp(start)
      const endTs = end ? dateToTimestamp(end) : null
      if (endTs && Date.parse(endTs) < Date.parse(startTs)) invalid(prop.id, 'end is before start')
      const value = end ? { start, end } : { start }
      return { ...empty(value), dateValue: startTs, dateEndValue: endTs }
    }
    default:
      return invalid(prop.id, `unsupported property type "${prop.type}"`)
  }
}

/**
 * Best-effort conversion when a property changes type. Anything that cannot
 * be expressed in the new type is dropped (returns null) rather than failing
 * the schema change — Notion behaves the same way.
 */
export function convertCell(from: PropertyLike, to: PropertyLike, value: unknown): CellProjection | null {
  const asText = cellText(from, value)
  const attempt = (raw: unknown): CellProjection | null => {
    try {
      return normalizeCell(to, raw)
    } catch {
      return null
    }
  }

  switch (to.type) {
    case 'text':
    case 'url':
    case 'email':
    case 'phone':
      return attempt(asText)
    case 'number': {
      const n = typeof value === 'number' ? value : Number.parseFloat(asText)
      return Number.isFinite(n) ? attempt(n) : null
    }
    case 'checkbox':
      if (typeof value === 'boolean') return attempt(value)
      return attempt(['true', 'yes', '1', 'done', 'x'].includes(asText.trim().toLowerCase()))
    case 'select':
    case 'status': {
      const name = Array.isArray(value) ? cellText(from, value.slice(0, 1)) : asText
      const opt = (to.config.options ?? []).find((o) => o.id === value || o.name.toLowerCase() === name.toLowerCase())
      return opt ? attempt(opt.id) : null
    }
    case 'multiSelect': {
      const names = asText.split(',').map((s) => s.trim().toLowerCase())
      const ids = (to.config.options ?? [])
        .filter((o) => names.includes(o.name.toLowerCase()) || (Array.isArray(value) && value.includes(o.id)))
        .map((o) => o.id)
      return attempt(ids)
    }
    case 'date': {
      if (from.type === 'date') return attempt(value)
      const ms = Date.parse(asText)
      return Number.isNaN(ms) ? null : attempt({ start: new Date(ms).toISOString().slice(0, 10) })
    }
    case 'person':
    case 'relation':
      return from.type === to.type ? attempt(value) : null
    default:
      return null
  }
}

/** Human text of a stored value — used for type conversion and row search. */
export function cellText(prop: PropertyLike, value: unknown): string {
  if (value === null || value === undefined) return ''
  const optionName = (id: unknown) => (prop.config.options ?? []).find((o) => o.id === id)?.name ?? String(id)
  switch (prop.type) {
    case 'select':
    case 'status':
      return optionName(value)
    case 'multiSelect':
      return Array.isArray(value) ? value.map(optionName).join(', ') : ''
    case 'date': {
      const d = value as { start?: string; end?: string }
      return d.end ? `${d.start} → ${d.end}` : (d.start ?? '')
    }
    default:
      return Array.isArray(value) ? value.join(', ') : String(value)
  }
}

/** Drop option ids that no longer exist after a config change; null = clear the cell. */
export function pruneOptions(prop: PropertyLike, value: unknown): { changed: boolean; next: CellProjection | null } {
  const known = optionIds(prop.config)
  if (prop.type === 'select' || prop.type === 'status') {
    return known.has(value as string) ? { changed: false, next: null } : { changed: true, next: null }
  }
  if (prop.type === 'multiSelect' && Array.isArray(value)) {
    const kept = value.filter((v) => known.has(v as string))
    if (kept.length === value.length) return { changed: false, next: null }
    return { changed: true, next: kept.length ? normalizeCell(prop, kept) : null }
  }
  return { changed: false, next: null }
}
