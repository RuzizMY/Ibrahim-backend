import { z } from 'zod'
import { TrackerError, type StatusCategory } from '../provider.js'
import { plainText } from './render.js'

/**
 * NOTION.md §6.1 — which property plays which role.
 *
 * A Notion database has no fixed fields, only whatever properties somebody made.
 * So a role is resolved against the data source's LIVE schema every time: a stored
 * choice wins while the property still exists with an accepted type, and otherwise
 * the role falls back to detection by type and conventional name. Roles are stored
 * as property IDS — a rename in Notion must not unmap a column.
 *
 * `caseLink` is the one role detection never guesses beyond its own name: writing
 * our case URL into somebody's "Website" column would be worse than refusing.
 */

export const CASE_LINK_NAME = 'Ibrahim case'

export const ROLE_TYPES = {
  status: ['status', 'select'],
  priority: ['select'],
  caseLink: ['url'],
  severity: ['select'],
  opened: ['date'],
  caseNumber: ['rich_text'],
  key: ['unique_id'],
  assignee: ['people'],
} as const satisfies Record<string, readonly string[]>

export type Role = keyof typeof ROLE_TYPES
export const ROLES = Object.keys(ROLE_TYPES) as Role[]

/** conventional names detection accepts, lower-case; `null` = the sole property of that type */
const ROLE_NAMES: Record<Role, string[] | null> = {
  status: ['status', 'state'],
  priority: ['priority'],
  caseLink: [CASE_LINK_NAME.toLowerCase()],
  severity: ['severity'],
  opened: ['opened', 'opened at', 'reported'],
  caseNumber: ['case', 'case number', 'ibrahim case number'],
  key: null,
  assignee: ['assignee', 'assigned to', 'owner'],
}

interface NotionOption {
  id: string
  name: string
}

export interface NotionProperty {
  id: string
  name: string
  type: string
  status?: { options?: NotionOption[]; groups?: Array<{ name: string; option_ids?: string[] }> }
  select?: { options?: NotionOption[] }
  unique_id?: { prefix?: string | null }
}

export interface NotionDataSource {
  id: string
  title?: unknown
  url?: string
  parent?: { type?: string; database_id?: string }
  properties?: Record<string, NotionProperty>
  in_trash?: boolean
  archived?: boolean
}

/** What is stored per data source: role → property id, plus which select options mean done. */
export type StoredRoles = Partial<Record<Role, string>> & { doneOptions?: string[] }

export const storedRolesSchema: z.ZodType<StoredRoles> = z
  .object({
    ...(Object.fromEntries(ROLES.map((r) => [r, z.string().max(200).optional()])) as Record<Role, z.ZodOptional<z.ZodString>>),
    doneOptions: z.array(z.string().max(200)).max(50).optional(),
  })
  .strict()

export const rolesMapSchema = z.record(z.string().max(64), storedRolesSchema)

/** The `roles` config field: a JSON object in a string, because connector config is flat strings. */
export function parseRolesConfig(raw: string | undefined): Record<string, StoredRoles> {
  if (!raw) return {}
  try {
    const parsed = rolesMapSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : {}
  } catch {
    return {}
  }
}

const DATA_SOURCE_ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i

/** A Notion id, dashed or not → the dashed lower-case form Notion answers with. */
export function normalizeId(raw: string): string | null {
  const s = raw.trim()
  if (!DATA_SOURCE_ID.test(s)) return null
  const h = s.replace(/-/g, '').toLowerCase()
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

export const propertiesOf = (ds: NotionDataSource): NotionProperty[] => Object.values(ds.properties ?? {})

export const dataSourceName = (ds: NotionDataSource) => plainText(ds.title) || 'Untitled'

function detect(role: Role, props: NotionProperty[]): NotionProperty | undefined {
  const names = ROLE_NAMES[role]
  for (const type of ROLE_TYPES[role] as readonly string[]) {
    const ofType = props.filter((p) => p.type === type)
    if (names === null) {
      if (ofType.length === 1) return ofType[0]
      continue
    }
    const named = ofType.find((p) => names.includes(p.name.trim().toLowerCase()))
    if (named) return named
    // a `status`-type property is a status whatever it is called, when it is the only one
    if (role === 'status' && type === 'status' && ofType.length === 1) return ofType[0]
  }
  return undefined
}

export interface ResolvedRoles {
  title: NotionProperty
  props: Partial<Record<Role, NotionProperty>>
  /** stored choices that no longer hold, each said in words */
  problems: string[]
  doneOptions: string[]
}

export function resolveRoles(ds: NotionDataSource, stored: StoredRoles | undefined): ResolvedRoles {
  const all = propertiesOf(ds)
  const title = all.find((p) => p.type === 'title')
  if (!title) throw new TrackerError('notion_no_title', `"${dataSourceName(ds)}" has no title property — it is not a database Ibrahim can write rows to`)
  const props: Partial<Record<Role, NotionProperty>> = {}
  const problems: string[] = []
  for (const role of ROLES) {
    const id = stored?.[role]
    if (id !== undefined) {
      // '' is a stored "none": the role is deliberately unmapped, so detection must not fill it
      if (id === '') continue
      const p = all.find((x) => x.id === id)
      if (p && (ROLE_TYPES[role] as readonly string[]).includes(p.type)) {
        props[role] = p
        continue
      }
      problems.push(
        p
          ? `"${p.name}" was mapped as ${role} but is now a ${p.type} property`
          : `the property mapped as ${role} no longer exists on ${dataSourceName(ds)}`,
      )
    }
    const found = detect(role, all)
    if (found) props[role] = found
  }
  return { title, props, problems, doneOptions: stored?.doneOptions ?? [] }
}

/** A roles choice somebody is saving, checked against the schema it will be used on. */
export function validateRoles(ds: NotionDataSource, input: StoredRoles): StoredRoles {
  const all = propertiesOf(ds)
  const out: StoredRoles = {}
  for (const role of ROLES) {
    const id = input[role]
    if (id === undefined) continue
    if (id === '') {
      if (role === 'caseLink') continue // "none" is not a choice for the idempotency key; fall back to detection
      out[role] = ''
      continue
    }
    const p = all.find((x) => x.id === id)
    if (!p) throw new TrackerError('notion_role_unknown', `${dataSourceName(ds)} has no property with id "${id}" (${role})`)
    const accepted = ROLE_TYPES[role] as readonly string[]
    if (!accepted.includes(p.type)) {
      throw new TrackerError('notion_role_type', `"${p.name}" is a ${p.type} property; ${role} needs ${accepted.join(' or ')}`)
    }
    out[role] = id
  }
  if (input.doneOptions?.length) {
    const status = all.find((x) => x.id === (out.status || undefined))
    const options = status?.type === 'select' ? (status.select?.options ?? []) : null
    if (!options) throw new TrackerError('notion_done_options', 'Done options only apply when the status role is a select property')
    for (const id of input.doneOptions) {
      if (!options.some((o) => o.id === id)) throw new TrackerError('notion_done_options', `"${status!.name}" has no option with id "${id}"`)
    }
    out.doneOptions = input.doneOptions
  }
  return out
}

const GROUP_CATEGORY: Record<string, StatusCategory> = { 'to-do': 'todo', 'in progress': 'in_progress', complete: 'done' }

/**
 * Status options with their category. A `status` property carries Notion's own
 * groups; a `select` has none, so only the options somebody marked as done are —
 * the rest read as to-do rather than as a guess.
 */
export function statusOptions(r: ResolvedRoles): Array<{ id: string; name: string; category: StatusCategory }> {
  const p = r.props.status
  if (!p) return []
  if (p.type === 'status') {
    const byOption = new Map<string, StatusCategory>()
    for (const g of p.status?.groups ?? []) {
      const cat = GROUP_CATEGORY[g.name.trim().toLowerCase()] ?? 'todo'
      for (const id of g.option_ids ?? []) byOption.set(id, cat)
    }
    return (p.status?.options ?? []).map((o) => ({ id: o.id, name: o.name, category: byOption.get(o.id) ?? 'todo' }))
  }
  const done = new Set(r.doneOptions)
  return (p.select?.options ?? []).map((o) => ({ id: o.id, name: o.name, category: done.has(o.id) ? 'done' : 'todo' }))
}

export const selectOptions = (p: NotionProperty | undefined): NotionOption[] =>
  p?.type === 'select' ? (p.select?.options ?? []).map((o) => ({ id: o.id, name: o.name })) : []

/** An option named by id or by name (case-insensitive) — or nothing. Never a guess. */
export function findOption(options: NotionOption[], idOrName: string | undefined): NotionOption | undefined {
  const needle = idOrName?.trim()
  if (!needle) return undefined
  return options.find((o) => o.id === needle) ?? options.find((o) => o.name.trim().toLowerCase() === needle.toLowerCase())
}
