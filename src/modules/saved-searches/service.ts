import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { savedSearches } from '../../db/schema/saved-searches.js'
import { errors } from '../../lib/errors.js'
import { registerDependentCheck } from '../data-sources/dependents.js'
import { fieldQuery, kqlToDsl, luceneToDsl, type EsQuery, type TimeRange } from '../query-proxy/kql.js'
import { queryProxy } from '../query-proxy/service.js'

/**
 * Saved searches (§7) — persisted Discover state. `execute()` runs through
 * queryProxy.es.search so workflows (plan 06) inherit RBAC, pooling and error
 * mapping for free.
 */

export type SavedSearchRow = typeof savedSearches.$inferSelect

export interface SavedSearchFilter {
  field: string
  value: string | number | boolean
  negate?: boolean
}

export type SavedSearchTimeRange =
  | { type: 'relative'; value: '15m' | '1h' | '6h' | '24h' | '7d' }
  | { type: 'absolute'; from: string; to: string }

export async function loadSavedSearch(workspaceId: string, id: string): Promise<SavedSearchRow> {
  const [row] = await db
    .select()
    .from(savedSearches)
    .where(and(eq(savedSearches.id, id), eq(savedSearches.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('saved search', id)
  return row
}

/** DSL queryText is stored as a JSON string — validated at write time by the routes. */
export function parseDslQueryText(queryText: string): EsQuery {
  let parsed: unknown
  try {
    parsed = JSON.parse(queryText)
  } catch {
    throw errors.badRequest('invalid_dsl', 'queryText must be a JSON object when queryLanguage is "dsl"')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw errors.badRequest('invalid_dsl', 'queryText must be a JSON object when queryLanguage is "dsl"')
  }
  return parsed as EsQuery
}

function baseQuery(language: string, queryText: string): EsQuery {
  if (language === 'kql') return kqlToDsl(queryText)
  if (language === 'lucene') return queryText.trim() === '' ? { match_all: {} } : luceneToDsl(queryText)
  return parseDslQueryText(queryText)
}

/** Compose stored query + filter pills into one DSL query (§7). */
export function composeQuery(language: string, queryText: string, filters: SavedSearchFilter[]): EsQuery {
  const base = baseQuery(language, queryText)
  if (filters.length === 0) return base
  const keep = filters.filter((f) => !f.negate).map((f) => fieldQuery(f.field, String(f.value)))
  const drop = filters.filter((f) => f.negate).map((f) => fieldQuery(f.field, String(f.value)))
  return {
    bool: {
      must: [base],
      ...(keep.length > 0 ? { filter: keep } : {}),
      ...(drop.length > 0 ? { must_not: drop } : {}),
    },
  }
}

/** Stored time range → the query-proxy `{ field, from, to }` shape (ES date math). */
export function resolveTimeRange(timeField: string, timeRange: SavedSearchTimeRange): TimeRange {
  if (timeRange.type === 'relative') return { field: timeField, from: `now-${timeRange.value}`, to: 'now' }
  return { field: timeField, from: timeRange.from, to: timeRange.to }
}

export interface ExecuteOverrides {
  timeRange?: SavedSearchTimeRange
  from?: number
  size?: number
  sort?: unknown
}

/**
 * Internal resolver used by the workflow engine (plan 06): runs the saved
 * search via the ES proxy and returns the raw ES response.
 */
export async function executeSavedSearch(
  workspaceId: string,
  id: string,
  overrides: ExecuteOverrides = {},
): Promise<unknown> {
  const row = await loadSavedSearch(workspaceId, id)
  const filters = (row.filters ?? []) as SavedSearchFilter[]
  return queryProxy.es.search(workspaceId, row.sourceId, {
    index: row.indexPattern,
    query: composeQuery(row.queryLanguage, row.queryText, filters),
    timeRange: resolveTimeRange(row.timeField, (overrides.timeRange ?? row.timeRange) as SavedSearchTimeRange),
    from: overrides.from,
    size: overrides.size,
    sort: overrides.sort,
  })
}

// §5.2 DELETE guard: a data source cannot be deleted while a saved search
// references it. Module-level so it registers exactly once per process.
registerDependentCheck(async (workspaceId, sourceId) => {
  const rows = await db
    .select({ id: savedSearches.id, name: savedSearches.name })
    .from(savedSearches)
    .where(and(eq(savedSearches.workspaceId, workspaceId), eq(savedSearches.sourceId, sourceId)))
  return rows.map((r) => ({ type: 'saved_search', id: r.id, name: r.name }))
})
