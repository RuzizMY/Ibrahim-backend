import { and, asc, desc, eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { dashboards, dashboardVersions } from '../../db/schema/dashboards.js'
import { errors } from '../../lib/errors.js'
import { compilePages, flattenPages, type DashboardRow } from './service.js'
import type { DashboardFilterDef, DashboardPageDef, PanelDef, VariableDef } from './schemas.js'

/**
 * PLAN_12 D6 §25 — dashboard versions, diff and rollback.
 *
 * The workflow version model, applied to a dashboard rather than reinvented:
 * one row per deliberate snapshot, a monotonic number per dashboard, a diff
 * computed from the two definitions, and a restore that writes an old
 * definition back onto the row *after* recording the current one, so a rollback
 * is itself undoable.
 *
 * Two decisions worth stating, because both are refusals:
 *
 * **A version is not cut on every save.** The D1 studio autosaves on a debounce;
 * versioning that would produce dozens of near-identical rows between two
 * meaningful states. Undo/redo already covers a working session. A version is
 * taken when somebody says so — snapshot, publish, or automatically just before
 * a restore overwrites what is there.
 *
 * **A version carries content, never access.** Grants, embeds and the share
 * token are deliberately outside `definition`: rolling back last week's layout
 * must not quietly restore a share link somebody revoked on Friday.
 */

export type DashboardVersionRow = typeof dashboardVersions.$inferSelect

/** The content of a dashboard — everything a reader sees, nothing about who may. */
export interface DashboardDefinition {
  name: string
  description: string
  tags: string[]
  variables: VariableDef[]
  pages: DashboardPageDef[]
  filters: DashboardFilterDef[]
  refreshInterval: number | null
  timeRange: unknown
}

export function dashboardDefinition(row: DashboardRow): DashboardDefinition {
  return {
    name: row.name,
    description: row.description,
    tags: (row.tags as string[]) ?? [],
    variables: (row.variables as VariableDef[]) ?? [],
    // Pages, always — a pre-D3 row is compiled here the same way it is
    // everywhere else, so history never records the legacy shape.
    pages: compilePages(row),
    filters: (row.filters as DashboardFilterDef[]) ?? [],
    refreshInterval: row.refreshInterval,
    timeRange: row.timeRange,
  }
}

/** Stable stringification, so "did anything change" is not answered by key order. */
function canonical(value: unknown): string {
  const walk = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(walk)
    if (input && typeof input === 'object') {
      return Object.fromEntries(
        Object.entries(input as Record<string, unknown>)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, v]) => [k, walk(v)]),
      )
    }
    return input
  }
  return JSON.stringify(walk(value))
}

export async function listVersions(workspaceId: string, dashboardId: string): Promise<DashboardVersionRow[]> {
  return db
    .select()
    .from(dashboardVersions)
    .where(and(eq(dashboardVersions.workspaceId, workspaceId), eq(dashboardVersions.dashboardId, dashboardId)))
    .orderBy(desc(dashboardVersions.version))
}

export async function loadVersion(
  workspaceId: string,
  dashboardId: string,
  version: number,
): Promise<DashboardVersionRow> {
  const [row] = await db
    .select()
    .from(dashboardVersions)
    .where(
      and(
        eq(dashboardVersions.workspaceId, workspaceId),
        eq(dashboardVersions.dashboardId, dashboardId),
        eq(dashboardVersions.version, version),
      ),
    )
    .limit(1)
  if (!row) throw errors.notFound('dashboard version', String(version))
  return row
}

export interface RecordVersionArgs {
  dashboard: DashboardRow
  note: string
  actorId: string | null
  /** record even when the definition is byte-identical (a restore does) */
  force?: boolean
}

/**
 * Cut a version for the dashboard's current state, or return the latest one when
 * nothing changed. Called after the row is written, so a version always
 * describes something that really exists.
 */
export async function recordVersion(args: RecordVersionArgs): Promise<DashboardVersionRow> {
  const definition = dashboardDefinition(args.dashboard)
  const [latest] = await db
    .select()
    .from(dashboardVersions)
    .where(eq(dashboardVersions.dashboardId, args.dashboard.id))
    .orderBy(desc(dashboardVersions.version))
    .limit(1)

  if (!args.force && latest && canonical(latest.definition) === canonical(definition)) return latest

  const version = (latest?.version ?? 0) + 1
  const [row] = await db
    .insert(dashboardVersions)
    .values({
      workspaceId: args.dashboard.workspaceId,
      dashboardId: args.dashboard.id,
      version,
      status: 'draft',
      definition,
      note: args.note,
      createdBy: args.actorId,
    })
    .returning()
  if (!row) throw errors.internal('dashboard version insert failed')
  return row
}

/**
 * Publish a version.
 *
 * The previously published version is archived rather than deleted — "what were
 * we showing customers in March" is the question a published history exists to
 * answer. `dashboards.published_version` moves to the new one, which is what
 * the share link and the embed then serve.
 */
export async function publishVersion(
  workspaceId: string,
  dashboardId: string,
  version: number,
): Promise<DashboardVersionRow> {
  const target = await loadVersion(workspaceId, dashboardId, version)
  await db
    .update(dashboardVersions)
    .set({ status: 'archived' })
    .where(and(eq(dashboardVersions.dashboardId, dashboardId), eq(dashboardVersions.status, 'published')))
  const [row] = await db
    .update(dashboardVersions)
    .set({ status: 'published' })
    .where(eq(dashboardVersions.id, target.id))
    .returning()
  await db.update(dashboards).set({ publishedVersion: version }).where(eq(dashboards.id, dashboardId))
  return row ?? target
}

/**
 * What an audience OUTSIDE the workspace is served.
 *
 * A published version wins over the live row for share links and embeds; a
 * dashboard that has never been published serves the row, which is how every
 * link that works today keeps working. Members always see the row: an editor
 * who could not see their own unsaved-to-published work would publish blind.
 */
export async function servedDashboard(row: DashboardRow): Promise<DashboardRow> {
  if (row.publishedVersion === null) return row
  const published = await loadVersion(row.workspaceId, row.id, row.publishedVersion).catch(() => null)
  if (!published) return row
  const definition = published.definition as DashboardDefinition
  return {
    ...row,
    name: definition.name,
    description: definition.description,
    tags: definition.tags,
    variables: definition.variables,
    pages: definition.pages,
    panels: flattenPages(definition.pages),
    filters: definition.filters,
    refreshInterval: definition.refreshInterval,
    timeRange: definition.timeRange,
  } as DashboardRow
}

// ── diff ────────────────────────────────────────────────────────────────────

export interface DashboardDiff {
  fields: Array<{ key: string; from: unknown; to: unknown }>
  pages: { added: string[]; removed: string[]; renamed: Array<{ id: string; from: string; to: string }> }
  panels: {
    added: Array<{ id: string; title: string; page: string }>
    removed: Array<{ id: string; title: string; page: string }>
    changed: Array<{ id: string; title: string; changes: string[] }>
    moved: Array<{ id: string; from: string; to: string }>
  }
  filters: { added: string[]; removed: string[]; changed: string[] }
}

const SCALAR_KEYS = ['name', 'description', 'refreshInterval', 'timeRange', 'tags'] as const

/**
 * A structural diff, not a text one.
 *
 * "Three lines of JSON changed" tells a reader nothing; "the revenue panel
 * moved to page Finance and its metric changed" is what they came for. Panels
 * are matched by id across pages, so moving one reads as a move rather than as
 * a delete and an unrelated add.
 */
export function diffDefinitions(from: DashboardDefinition, to: DashboardDefinition): DashboardDiff {
  const fields = SCALAR_KEYS.flatMap((key) =>
    canonical(from[key]) === canonical(to[key]) ? [] : [{ key, from: from[key], to: to[key] }],
  )

  const fromPages = new Map(from.pages.map((p) => [p.id, p]))
  const toPages = new Map(to.pages.map((p) => [p.id, p]))
  const pages = {
    added: [...toPages.keys()].filter((id) => !fromPages.has(id)),
    removed: [...fromPages.keys()].filter((id) => !toPages.has(id)),
    renamed: [...toPages.values()].flatMap((page) => {
      const before = fromPages.get(page.id)
      return before && before.name !== page.name ? [{ id: page.id, from: before.name, to: page.name }] : []
    }),
  }

  const index = (def: DashboardDefinition): Map<string, { panel: PanelDef; page: string }> => {
    const out = new Map<string, { panel: PanelDef; page: string }>()
    for (const page of def.pages) for (const panel of page.panels) out.set(panel.id, { panel, page: page.id })
    return out
  }
  const before = index(from)
  const after = index(to)

  const panels: DashboardDiff['panels'] = { added: [], removed: [], changed: [], moved: [] }
  for (const [id, entry] of after) {
    const prior = before.get(id)
    if (!prior) {
      panels.added.push({ id, title: entry.panel.title, page: entry.page })
      continue
    }
    if (prior.page !== entry.page) panels.moved.push({ id, from: prior.page, to: entry.page })
    const changes: string[] = []
    if (prior.panel.title !== entry.panel.title) changes.push('title')
    if (canonical(prior.panel.layout) !== canonical(entry.panel.layout)) changes.push('layout')
    if (canonical(prior.panel.vizId ?? null) !== canonical(entry.panel.vizId ?? null)) changes.push('visualization')
    if (canonical(prior.panel.inline ?? null) !== canonical(entry.panel.inline ?? null)) changes.push('chart')
    if ((prior.panel.locked ?? false) !== (entry.panel.locked ?? false)) changes.push('locked')
    if (changes.length > 0) panels.changed.push({ id, title: entry.panel.title, changes })
  }
  for (const [id, entry] of before) {
    if (!after.has(id)) panels.removed.push({ id, title: entry.panel.title, page: entry.page })
  }

  const fromFilters = new Map(from.filters.map((f) => [f.id, f]))
  const toFilters = new Map(to.filters.map((f) => [f.id, f]))
  const filters = {
    added: [...toFilters.keys()].filter((id) => !fromFilters.has(id)),
    removed: [...fromFilters.keys()].filter((id) => !toFilters.has(id)),
    changed: [...toFilters.entries()].flatMap(([id, filter]) => {
      const prior = fromFilters.get(id)
      return prior && canonical(prior) !== canonical(filter) ? [id] : []
    }),
  }

  return { fields, pages, panels, filters }
}

export const createVersionSchema = z.object({ note: z.string().max(500).default('') })

export const restoreVersionSchema = z.object({ note: z.string().max(500).default('') })

export const serializeVersion = (row: DashboardVersionRow, includeDefinition = false) => ({
  id: row.id,
  dashboardId: row.dashboardId,
  version: row.version,
  status: row.status,
  note: row.note,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  ...(includeDefinition ? { definition: row.definition } : {}),
})

/** The versions endpoint's ascending variant — a timeline reads forwards. */
export async function listVersionsAscending(
  workspaceId: string,
  dashboardId: string,
): Promise<DashboardVersionRow[]> {
  return db
    .select()
    .from(dashboardVersions)
    .where(and(eq(dashboardVersions.workspaceId, workspaceId), eq(dashboardVersions.dashboardId, dashboardId)))
    .orderBy(asc(dashboardVersions.version))
}
