import { and, desc, eq, ilike, isNull, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import {
  catalogApis,
  catalogEndpoints,
  catalogSpecVersions,
  dataSources,
  datasets,
  deployedEndpoints,
  mockServers,
  pages,
  savedSearches,
  sqlScripts,
  visualizations,
} from '../../db/schema.js'
import { errors } from '../../lib/errors.js'
import { mockBaseUrl } from '../api-builder/service.js'
import { loadApiBySlugOrId, resolveVersion } from '../api-catalog/service.js'
import { breadcrumb, loadPage, searchPages } from '../pages/service.js'
import { loadSqlScript } from '../sql-scripts/service.js'
import { loadViz } from '../visualizations/service.js'
import type { AssistantTool, ToolContext } from './tools.js'

/**
 * `docs/AI_ASSISTANT_TOOLS.md` §10.2 — the modules that had no tool at all, and hold what a
 * workspace WROTE DOWN rather than what it measured.
 *
 *   pages                  the workspace's own wiki. The assistant indexes EXTERNAL
 *                          documentation for retrieval (§4) and could not read the runbook
 *                          somebody wrote in the product it is running inside
 *   visualizations         the saved charts behind dashboard panels — what a panel asks
 *   saved searches         "what did we search for last time this broke"
 *   SQL scripts            the same, for the SQL console
 *   API catalog            the documented surface of the services this workspace runs
 *   API builder            the endpoints and mock servers this workspace PUBLISHES
 *
 * Two rules, and both are about what these tools do NOT do.
 *
 * **Text is read, never run.** A saved search and a SQL script are queries, and returning
 * one is not executing it: `docs/AI_ASSISTANT_TOOLS.md` §8 keeps the raw query proxy out
 * of the model's hands, and nothing here opens a connection to a customer database. The
 * model can say "this is the script that was used" — running it stays a person's click, or
 * `askDataset` when the question fits a dataset.
 *
 * **A definition is returned, a credential never is.** A deployed endpoint is listed with
 * the KIND of auth it requires and not its configuration; a mock route with its method and
 * path and not its canned body; a collection is not listed at all, because a request
 * collection is where tokens are pasted.
 */

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
})

const clampLimit = (value: number | undefined, fallback = 20): number =>
  Math.min(value ?? fallback, config.ASSISTANT_MAX_TOOL_RESULTS)

const limitField = (description: string) => ({
  type: 'integer',
  minimum: 1,
  maximum: config.ASSISTANT_MAX_TOOL_RESULTS,
  description,
})

const limitSchema = z.coerce.number().int().min(1).transform((n) => Math.min(n, 1_000)).optional()
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * How much of a long text one call returns. Below the default per-value clamp on purpose:
 * a slice the redaction pass then cuts in half would hand the model a page it believes is
 * whole, and a workspace may have lowered that clamp further.
 */
const TEXT_SLICE = Math.max(400, Math.min(1_800, config.ASSISTANT_TOOL_STRING_LIMIT - 100))

/** One window of a long text, with where the next one starts. */
function sliceText(text: string, offset: number): { text: string; offset: number; length: number; nextOffset: number | null } {
  const start = Math.min(Math.max(0, offset), text.length)
  const end = Math.min(text.length, start + TEXT_SLICE)
  return { text: text.slice(start, end), offset: start, length: text.length, nextOffset: end < text.length ? end : null }
}

const offsetSchema = z.coerce.number().int().min(0).max(5_000_000).optional()
const offsetField = { type: 'integer', minimum: 0, description: 'where to continue reading from — the nextOffset of the previous call' }

/** Names of the connections a list refers to, in one query, so a row never quotes a uuid at the user. */
async function sourceNames(workspaceId: string, ids: Array<string | null>): Promise<Map<string, { name: string; type: string }>> {
  const unique = [...new Set(ids.filter((id): id is string => !!id))]
  if (unique.length === 0) return new Map()
  const rows = await db
    .select({ id: dataSources.id, name: dataSources.name, type: dataSources.type })
    .from(dataSources)
    .where(and(eq(dataSources.workspaceId, workspaceId), or(...unique.map((id) => eq(dataSources.id, id)))))
  return new Map(rows.map((row) => [row.id, { name: row.name, type: row.type }]))
}

// ---- pages -------------------------------------------------------------------------------------

const searchPagesInput = z.object({ q: z.string().min(1).max(200), limit: limitSchema })

const searchPages_: AssistantTool<z.infer<typeof searchPagesInput>> = {
  name: 'searchPages',
  description:
    'Search the workspace\'s own wiki pages (/pages) — runbooks, postmortems, architecture notes, on-call guides the team wrote here — by full text. ' +
    'Returns the matching pages with a snippet around the match. Use it when the answer is likely something the team already wrote down ' +
    '("how do we rotate the database password", "what happened last time checkout was slow"), then getPage to read one.',
  risk: 'read',
  input: searchPagesInput,
  parameters: objectSchema(
    {
      q: { type: 'string', description: 'words to search for; a single word also matches as a prefix' },
      limit: limitField('how many pages to return (default 10)'),
    },
    ['q'],
  ),
  async run(ctx, input) {
    const hits = await searchPages(ctx.workspaceId, {
      q: input.q,
      limit: Math.min(clampLimit(input.limit, 10), 50),
      includeArchived: false,
    })
    return {
      total: hits.length,
      items: hits.map((hit) => ({
        id: hit.id,
        title: hit.title || 'Untitled',
        // the search marks its match with <mark>; a model reads words, not markup
        snippet: String(hit.snippet ?? '').replace(/<\/?mark>/g, ''),
        updatedAt: hit.updatedAt,
      })),
      ...(hits.length === 0
        ? { note: 'No page matches. The search has no stemming — try the exact word as written, a shorter fragment, or a different term.' }
        : {}),
    }
  },
  cite: (_input, output) =>
    ((output as { items: Array<{ id: string; title: string }> }).items ?? []).slice(0, 5).map((page) => ({
      kind: 'document' as const,
      label: page.title,
      href: `/pages/${page.id}`,
      resourceId: page.id,
    })),
}

const getPageInput = z.object({ page: z.string().min(1).max(300), offset: offsetSchema })

/** A page is addressed by id in a link and by title in a sentence. Two candidates is a list, not a guess. */
async function resolvePage(ctx: ToolContext, ref: string) {
  if (UUID_RE.test(ref)) return loadPage(ctx.workspaceId, ref)
  const scope = and(eq(pages.workspaceId, ctx.workspaceId), isNull(pages.archivedAt))
  const [exact] = await db.select().from(pages).where(and(scope, eq(pages.title, ref))).orderBy(desc(pages.updatedAt)).limit(1)
  if (exact) return exact
  const [like] = await db.select().from(pages).where(and(scope, ilike(pages.title, `%${ref}%`))).orderBy(desc(pages.updatedAt)).limit(1)
  if (like) return like
  throw errors.notFound('page', ref)
}

const getPage: AssistantTool<z.infer<typeof getPageInput>> = {
  name: 'getPage',
  description:
    'Read one wiki page as plain text: its title, where it sits in the page tree, when it was last edited, and its content. ' +
    'A long page comes back a section at a time — when nextOffset is not null, call again with that offset to keep reading. ' +
    'Name the page by the id searchPages returned, or by its title.',
  risk: 'read',
  input: getPageInput,
  parameters: objectSchema(
    { page: { type: 'string', description: 'page id (from searchPages) or its title' }, offset: offsetField },
    ['page'],
  ),
  async run(ctx, input) {
    const row = await resolvePage(ctx, input.page)
    const trail = await breadcrumb(ctx.workspaceId, row).catch(() => [])
    const part = sliceText(row.plainText ?? '', input.offset ?? 0)
    return {
      id: row.id,
      title: row.title || 'Untitled',
      path: trail.map((crumb) => crumb.title || 'Untitled'),
      updatedAt: row.updatedAt,
      archived: row.archivedAt !== null,
      blockCount: row.blockCount,
      content: part.text,
      offset: part.offset,
      totalLength: part.length,
      nextOffset: part.nextOffset,
      ...(part.length === 0
        ? { note: 'This page has no text. It may hold only images, embeds or a database view, none of which are read here.' }
        : part.nextOffset !== null
          ? { note: `This is part of the page (${part.offset}–${part.offset + part.text.length} of ${part.length} characters). Call again with offset ${part.nextOffset} for the rest.` }
          : {}),
    }
  },
  cite: (_input, output) => {
    const page = output as { id: string; title: string }
    return [{ kind: 'document' as const, label: page.title, href: `/pages/${page.id}`, resourceId: page.id }]
  },
}

// ---- visualizations ----------------------------------------------------------------------------

const listVisualizationsInput = z.object({
  q: z.string().max(200).optional(),
  type: z.string().max(64).optional(),
  limit: limitSchema,
})

const listVisualizations: AssistantTool<z.infer<typeof listVisualizationsInput>> = {
  name: 'listVisualizations',
  description:
    'The saved visualizations in this workspace (/visualize) — the charts dashboards are built from — with each one\'s type, ' +
    'how it gets its data (a dataset, a custom query, or the platform itself) and which dataset it reads. ' +
    'Use it to find a chart by name, or to see what already exists before proposing a new one.',
  risk: 'read',
  input: listVisualizationsInput,
  parameters: objectSchema({
    q: { type: 'string', description: 'match part of the name' },
    type: { type: 'string', description: 'only one chart type, e.g. line, bar, kpi, table, pivot, platform' },
    limit: limitField('how many to return (default 20)'),
  }),
  async run(ctx, input) {
    const conds = [eq(visualizations.workspaceId, ctx.workspaceId)]
    if (input.q) conds.push(ilike(visualizations.name, `%${input.q}%`))
    // compared as text: an unknown type must match nothing, not throw on the enum cast
    if (input.type) conds.push(sql`${visualizations.type}::text = ${input.type}`)
    const rows = await db
      .select({
        id: visualizations.id,
        name: visualizations.name,
        description: visualizations.description,
        type: visualizations.type,
        queryMode: visualizations.queryMode,
        datasetId: visualizations.datasetId,
        datasetLabel: datasets.label,
        sourceId: visualizations.sourceId,
        hasQueryModel: sql<boolean>`${visualizations.query} is not null`,
        updatedAt: visualizations.updatedAt,
      })
      .from(visualizations)
      .leftJoin(datasets, eq(datasets.id, visualizations.datasetId))
      .where(and(...conds))
      .orderBy(desc(visualizations.updatedAt))
      .limit(clampLimit(input.limit))
    const sources = await sourceNames(ctx.workspaceId, rows.map((row) => row.sourceId))
    return {
      total: rows.length,
      items: rows.map((row) => ({
        id: row.id,
        name: row.name,
        description: row.description,
        type: row.type,
        queryMode: row.queryMode,
        dataset: row.datasetId ? { id: row.datasetId, label: row.datasetLabel ?? null } : null,
        source: row.sourceId ? (sources.get(row.sourceId)?.name ?? null) : null,
        // true = it asks an aggregated question through the semantic layer; false = it
        // charts whatever columns its dataset or query returns
        aggregated: row.hasQueryModel,
        updatedAt: row.updatedAt,
      })),
    }
  },
  cite: (_input, output) =>
    ((output as { items: Array<{ id: string; name: string }> }).items ?? []).slice(0, 5).map((viz) => ({
      kind: 'dashboard' as const,
      label: viz.name,
      href: `/visualize/view?id=${viz.id}`,
      resourceId: viz.id,
    })),
}

const getVisualizationInput = z.object({ visualization: z.string().min(1).max(200) })

async function resolveViz(ctx: ToolContext, ref: string) {
  if (UUID_RE.test(ref)) return loadViz(ctx.workspaceId, ref)
  const scope = eq(visualizations.workspaceId, ctx.workspaceId)
  const [exact] = await db.select().from(visualizations).where(and(scope, eq(visualizations.name, ref))).limit(1)
  if (exact) return exact
  const [like] = await db
    .select()
    .from(visualizations)
    .where(and(scope, ilike(visualizations.name, `%${ref}%`)))
    .orderBy(desc(visualizations.updatedAt))
    .limit(1)
  if (like) return like
  throw errors.notFound('visualization', ref)
}

const getVisualization: AssistantTool<z.infer<typeof getVisualizationInput>> = {
  name: 'getVisualization',
  description:
    'One saved visualization in full: its chart type, the dataset it reads, and WHAT IT ASKS — the dimensions it groups by, the metrics it measures, ' +
    'its filters, sort and limit — or, for an older chart, the columns it plots and the custom query behind it. ' +
    'Use it to explain what a panel is showing and how its number is computed. To get the numbers themselves, ask the same question with askDataset.',
  risk: 'read',
  input: getVisualizationInput,
  parameters: objectSchema({ visualization: { type: 'string', description: 'visualization name or id (from listVisualizations)' } }, ['visualization']),
  async run(ctx, input) {
    const row = await resolveViz(ctx, input.visualization)
    const [dataset] = row.datasetId
      ? await db
          .select({ id: datasets.id, label: datasets.label })
          .from(datasets)
          .where(and(eq(datasets.id, row.datasetId), eq(datasets.workspaceId, ctx.workspaceId)))
          .limit(1)
      : []
    const sources = await sourceNames(ctx.workspaceId, [row.sourceId])
    const cfg = (row.config ?? {}) as { platform?: unknown; drill?: unknown }
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      type: row.type,
      queryMode: row.queryMode,
      dataset: dataset ?? null,
      source: row.sourceId ? (sources.get(row.sourceId) ?? null) : null,
      // the D0 query model: what is asked. Null on a chart that predates it
      query: row.query ?? null,
      // the legacy path: which returned columns are plotted
      xKey: row.xKey || null,
      seriesKeys: row.seriesKeys,
      // text, not a result: the query is shown and nothing here runs it
      customQuery: row.customQuery ?? null,
      ...(cfg.platform ? { platform: cfg.platform } : {}),
      ...(cfg.drill ? { drill: cfg.drill } : {}),
      updatedAt: row.updatedAt,
      note:
        row.queryMode === 'static'
          ? row.type === 'platform'
            ? 'A platform panel: it draws a rollup of this product (see "platform") and reads no dataset.'
            : 'A static panel (text, image, divider or iframe): it reads no data at all.'
          : row.query
            ? 'This chart aggregates in the database through its query model. askDataset on the same dataset with the same dimensions and metrics returns the numbers it draws.'
            : 'This chart has no query model: it plots the columns its dataset or custom query returns as they come back.',
    }
  },
  cite: (_input, output) => {
    const viz = output as { id: string; name: string }
    return [{ kind: 'dashboard' as const, label: viz.name, href: `/visualize/view?id=${viz.id}`, resourceId: viz.id }]
  },
}

// ---- saved searches ----------------------------------------------------------------------------

const listSavedSearchesInput = z.object({ q: z.string().max(200).optional(), limit: limitSchema })

const listSavedSearches: AssistantTool<z.infer<typeof listSavedSearchesInput>> = {
  name: 'listSavedSearches',
  description:
    'The saved Elasticsearch searches in this workspace (Discover): each one\'s name, the connection and index pattern it runs against, ' +
    'its query text and language, its filters and its time range. This is "what did we search for last time" — the query somebody found useful ' +
    'enough to keep. The search is shown, not executed.',
  risk: 'read',
  input: listSavedSearchesInput,
  parameters: objectSchema({
    q: { type: 'string', description: 'match part of the name or of the query text' },
    limit: limitField('how many to return (default 20)'),
  }),
  async run(ctx, input) {
    const conds = [eq(savedSearches.workspaceId, ctx.workspaceId)]
    if (input.q) {
      conds.push(or(ilike(savedSearches.name, `%${input.q}%`), ilike(savedSearches.queryText, `%${input.q}%`))!)
    }
    const rows = await db
      .select()
      .from(savedSearches)
      .where(and(...conds))
      .orderBy(desc(savedSearches.updatedAt))
      .limit(clampLimit(input.limit))
    const sources = await sourceNames(ctx.workspaceId, rows.map((row) => row.sourceId))
    return {
      total: rows.length,
      items: rows.map((row) => ({
        id: row.id,
        name: row.name,
        source: sources.get(row.sourceId)?.name ?? null,
        indexPattern: row.indexPattern,
        queryLanguage: row.queryLanguage,
        queryText: row.queryText,
        filters: row.filters,
        timeField: row.timeField,
        timeRange: row.timeRange,
        updatedAt: row.updatedAt,
      })),
      ...(rows.length === 0 ? { note: 'No saved search matches. Saved SQL lives elsewhere — see listSqlScripts.' } : {}),
    }
  },
  cite: () => [{ kind: 'document', label: 'Saved searches', href: '/elasticsearch/discover' }],
}

// ---- SQL scripts -------------------------------------------------------------------------------

const listSqlScriptsInput = z.object({ q: z.string().max(200).optional(), limit: limitSchema })

const listSqlScripts: AssistantTool<z.infer<typeof listSqlScriptsInput>> = {
  name: 'listSqlScripts',
  description:
    'The saved SQL scripts in this workspace (the SQL console\'s library), most recently edited first: name, description, ' +
    'the connection each was written against, and its first lines. Use it to find the query somebody already wrote — ' +
    '"the script for stuck orders" — then getSqlScript to read it in full.',
  risk: 'read',
  input: listSqlScriptsInput,
  parameters: objectSchema({
    q: { type: 'string', description: 'match part of the name, the description or the SQL itself' },
    limit: limitField('how many to return (default 20)'),
  }),
  async run(ctx, input) {
    const conds = [eq(sqlScripts.workspaceId, ctx.workspaceId)]
    if (input.q) {
      const like = `%${input.q}%`
      conds.push(or(ilike(sqlScripts.name, like), ilike(sqlScripts.description, like), ilike(sqlScripts.sql, like))!)
    }
    const rows = await db
      .select()
      .from(sqlScripts)
      .where(and(...conds))
      // last edited, the order the library itself uses: "the query I wrote yesterday"
      .orderBy(desc(sqlScripts.updatedAt))
      .limit(clampLimit(input.limit))
    const sources = await sourceNames(ctx.workspaceId, rows.map((row) => row.sourceId))
    return {
      total: rows.length,
      items: rows.map((row) => ({
        id: row.id,
        name: row.name,
        description: row.description,
        // null = the connection it was written against is gone; the script is still text
        source: row.sourceId ? (sources.get(row.sourceId) ?? null) : null,
        preview: row.sql.slice(0, 240),
        length: row.sql.length,
        updatedAt: row.updatedAt,
      })),
    }
  },
  cite: () => [{ kind: 'document', label: 'Saved SQL scripts', href: '/sql/console' }],
}

const getSqlScriptInput = z.object({ script: z.string().min(1).max(200), offset: offsetSchema })

async function resolveScript(ctx: ToolContext, ref: string) {
  if (UUID_RE.test(ref)) return loadSqlScript(ctx.workspaceId, ref)
  const scope = eq(sqlScripts.workspaceId, ctx.workspaceId)
  // the name is unique per workspace, so an exact match is THE script
  const [exact] = await db.select().from(sqlScripts).where(and(scope, eq(sqlScripts.name, ref))).limit(1)
  if (exact) return exact
  const [like] = await db
    .select()
    .from(sqlScripts)
    .where(and(scope, ilike(sqlScripts.name, `%${ref}%`)))
    .orderBy(desc(sqlScripts.updatedAt))
    .limit(1)
  if (like) return like
  throw errors.notFound('sql script', ref)
}

const getSqlScript: AssistantTool<z.infer<typeof getSqlScriptInput>> = {
  name: 'getSqlScript',
  description:
    'Read one saved SQL script in full: its statements exactly as typed, and the connection it was written against. ' +
    'You can read and explain it; you cannot run it — no tool executes SQL against a connection. ' +
    'If its question fits a dataset, askDataset answers it; otherwise tell the user it is in the SQL console to run. ' +
    'A long script comes back in parts: follow nextOffset.',
  risk: 'read',
  input: getSqlScriptInput,
  parameters: objectSchema(
    { script: { type: 'string', description: 'script name or id (from listSqlScripts)' }, offset: offsetField },
    ['script'],
  ),
  async run(ctx, input) {
    const row = await resolveScript(ctx, input.script)
    const sources = await sourceNames(ctx.workspaceId, [row.sourceId])
    const part = sliceText(row.sql, input.offset ?? 0)
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      source: row.sourceId ? (sources.get(row.sourceId) ?? null) : null,
      sql: part.text,
      offset: part.offset,
      totalLength: part.length,
      nextOffset: part.nextOffset,
      updatedAt: row.updatedAt,
      note:
        part.nextOffset !== null
          ? `This is part of the script. Call again with offset ${part.nextOffset} for the rest before explaining what it does.`
          : 'This is the script as saved. It has not been run, and it cannot be run from here.',
    }
  },
  cite: (_input, output) => {
    const script = output as { id: string; name: string }
    return [{ kind: 'document' as const, label: script.name, href: '/sql/console', resourceId: script.id }]
  },
}

// ---- API catalog -------------------------------------------------------------------------------

const listApiCatalogInput = z.object({ q: z.string().max(200).optional(), limit: limitSchema })

const listApiCatalog: AssistantTool<z.infer<typeof listApiCatalogInput>> = {
  name: 'listApiCatalog',
  description:
    'The APIs documented in this workspace\'s catalog (/api-catalog): each API\'s name, kind (rest, graphql, async, grpc), ' +
    'the version currently served, how many operations it documents and which monitored service it is bound to. ' +
    'Use it to find the API a question is about, then searchApiOperations to read its operations.',
  risk: 'read',
  input: listApiCatalogInput,
  parameters: objectSchema({
    q: { type: 'string', description: 'match part of the API name or description' },
    limit: limitField('how many APIs to return (default 20)'),
  }),
  async run(ctx, input) {
    const conds = [eq(catalogApis.workspaceId, ctx.workspaceId)]
    if (input.q) conds.push(or(ilike(catalogApis.name, `%${input.q}%`), ilike(catalogApis.description, `%${input.q}%`))!)
    const rows = await db
      .select({
        id: catalogApis.id,
        slug: catalogApis.slug,
        name: catalogApis.name,
        description: catalogApis.description,
        kind: catalogApis.kind,
        tags: catalogApis.tags,
        observeServiceId: catalogApis.observeServiceId,
        currentVersionId: catalogApis.currentVersionId,
        version: catalogSpecVersions.version,
        format: catalogSpecVersions.format,
        servers: catalogSpecVersions.servers,
        operations: sql<number>`(select count(*)::int from ${catalogEndpoints} e where e.spec_version_id = ${catalogApis.currentVersionId})`,
        updatedAt: catalogApis.updatedAt,
      })
      .from(catalogApis)
      .leftJoin(catalogSpecVersions, eq(catalogSpecVersions.id, catalogApis.currentVersionId))
      .where(and(...conds))
      .orderBy(desc(catalogApis.updatedAt))
      .limit(clampLimit(input.limit))
    return {
      total: rows.length,
      items: rows.map((row) => ({
        id: row.id,
        slug: row.slug,
        name: row.name,
        description: row.description,
        kind: row.kind,
        tags: row.tags,
        // null = no specification has been imported yet, so there is nothing to search
        currentVersion: row.currentVersionId ? { version: row.version, format: row.format } : null,
        servers: row.servers ?? [],
        operations: row.currentVersionId ? row.operations : 0,
        observeServiceId: row.observeServiceId,
        updatedAt: row.updatedAt,
      })),
    }
  },
  cite: (_input, output) =>
    ((output as { items: Array<{ id: string; slug: string; name: string }> }).items ?? []).slice(0, 5).map((api) => ({
      kind: 'document' as const,
      label: api.name,
      href: `/api-catalog/${api.slug}`,
      resourceId: api.id,
    })),
}

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const

const searchApiOperationsInput = z.object({
  api: z.string().min(1).max(200),
  q: z.string().max(200).optional(),
  method: z.preprocess((v) => (typeof v === 'string' ? v.toUpperCase() : v), z.enum(HTTP_METHODS)).optional(),
  detail: z.boolean().optional(),
  limit: limitSchema,
})

interface SpecParameter {
  name?: string
  in?: string
  required?: boolean
  schema?: { type?: string }
  type?: string
}

const searchApiOperations: AssistantTool<z.infer<typeof searchApiOperationsInput>> = {
  name: 'searchApiOperations',
  description:
    'The operations one cataloged API documents, from the version currently served: method, path, summary, tags and whether it is deprecated. ' +
    'Narrow with a search word or a method. Set detail to true for a short list to also get each operation\'s parameters (name, where it goes, ' +
    'whether it is required), its response status codes and its security requirement — the shape needed to call it or to explain a 4xx.',
  risk: 'read',
  input: searchApiOperationsInput,
  parameters: objectSchema(
    {
      api: { type: 'string', description: 'API slug or id (from listApiCatalog)' },
      q: { type: 'string', description: 'match part of the path, the summary or the operation id' },
      method: { type: 'string', enum: [...HTTP_METHODS], description: 'only one HTTP method' },
      detail: { type: 'boolean', description: 'true adds parameters, response codes and security per operation (use with a small limit)' },
      limit: limitField('how many operations to return (default 20; 10 with detail)'),
    },
    ['api'],
  ),
  async run(ctx, input) {
    const api = await loadApiBySlugOrId(ctx.workspaceId, input.api)
    // the module's own resolution of "current", so a promoted version is the one read
    const version = await resolveVersion(api).catch(() => null)
    if (!version) {
      return {
        api: { id: api.id, slug: api.slug, name: api.name },
        version: null,
        total: 0,
        items: [],
        note: 'This API has no specification imported yet, so it documents no operations.',
      }
    }
    const conds = [eq(catalogEndpoints.specVersionId, version.id), eq(catalogEndpoints.workspaceId, ctx.workspaceId)]
    if (input.method) conds.push(eq(catalogEndpoints.method, input.method))
    if (input.q) {
      const like = `%${input.q}%`
      conds.push(
        or(ilike(catalogEndpoints.path, like), ilike(catalogEndpoints.summary, like), ilike(catalogEndpoints.operationId, like))!,
      )
    }
    const limit = clampLimit(input.limit, input.detail ? 10 : 20)
    const rows = await db
      .select()
      .from(catalogEndpoints)
      .where(and(...conds))
      .orderBy(catalogEndpoints.path, catalogEndpoints.method)
      .limit(limit + 1)
    return {
      api: { id: api.id, slug: api.slug, name: api.name },
      version: { id: version.id, version: version.version, format: version.format, isCurrent: version.isCurrent },
      servers: version.servers,
      total: Math.min(rows.length, limit),
      items: rows.slice(0, limit).map((row) => ({
        method: row.method,
        path: row.path,
        operationId: row.operationId,
        summary: row.summary,
        tags: row.tags,
        deprecated: row.deprecated,
        ...(input.detail
          ? {
              parameters: ((row.parameters as SpecParameter[] | null) ?? []).map((p) => ({
                name: p.name ?? null,
                in: p.in ?? null,
                required: p.required ?? false,
                type: p.schema?.type ?? p.type ?? null,
              })),
              hasRequestBody: Array.isArray(row.requestBody) ? row.requestBody.length > 0 : !!row.requestBody,
              // status codes only: a response body schema is a tree, and the code is what
              // explains a failure
              responses: ((row.responses as Array<{ status?: string | number; code?: string | number }> | null) ?? []).map(
                (r) => String(r.status ?? r.code ?? ''),
              ),
              security: row.security,
            }
          : {}),
      })),
      ...(rows.length > limit ? { truncated: true, note: 'More operations match than were returned — narrow with q or a method.' } : {}),
    }
  },
  cite: (_input, output) => {
    const api = (output as { api: { id: string; slug: string; name: string } }).api
    return [{ kind: 'document' as const, label: api.name, href: `/api-catalog/${api.slug}`, resourceId: api.id }]
  },
}

// ---- API builder -------------------------------------------------------------------------------

const listBuiltApisInput = z.object({ limit: limitSchema })

interface MockRoute {
  method?: string
  path?: string
  mode?: string
  status?: number
  enabled?: boolean
}

const listBuiltApis: AssistantTool<z.infer<typeof listBuiltApisInput>> = {
  name: 'listBuiltApis',
  description:
    'The HTTP surface this workspace PUBLISHES through the API builder: mock servers with their routes (method, path, and whether a route ' +
    'returns a canned response or runs SQL), and deployed endpoints with their path, method, deploy status, environment, rate limit and the ' +
    'KIND of auth they require. Use it for "what endpoints do we expose", "is this endpoint deployed" and "does it need a key". ' +
    'Response bodies, queries and auth configuration are not returned.',
  risk: 'read',
  input: listBuiltApisInput,
  parameters: objectSchema({ limit: limitField('how many of each to return (default 20)') }),
  async run(ctx, input) {
    const limit = clampLimit(input.limit)
    const [servers, endpoints] = await Promise.all([
      db
        .select()
        .from(mockServers)
        .where(eq(mockServers.workspaceId, ctx.workspaceId))
        .orderBy(desc(mockServers.updatedAt))
        .limit(limit),
      db
        .select()
        .from(deployedEndpoints)
        .where(eq(deployedEndpoints.workspaceId, ctx.workspaceId))
        .orderBy(desc(deployedEndpoints.updatedAt))
        .limit(limit),
    ])
    return {
      mockServers: servers.map((row) => {
        const routes = (row.routes as MockRoute[] | null) ?? []
        return {
          id: row.id,
          name: row.name,
          baseUrl: mockBaseUrl(row.slug),
          routeCount: routes.length,
          routes: routes.slice(0, 30).map((route) => ({
            method: route.method ?? 'GET',
            path: route.path ?? '/',
            // absent reads as static, exactly as the runtime treats it
            mode: route.mode ?? 'static',
            ...(route.enabled === false ? { enabled: false } : {}),
          })),
          ...(routes.length > 30 ? { routesTruncated: true } : {}),
          updatedAt: row.updatedAt,
        }
      }),
      deployedEndpoints: endpoints.map((row) => ({
        id: row.id,
        method: row.method,
        path: row.path,
        status: row.status,
        environment: row.environment,
        rateLimitRps: row.rateLimitRps,
        // the mode and nothing else: the rest of `auth` is how a caller is verified
        auth: (row.auth as { mode?: string } | null)?.mode ?? 'none',
        sourceKind: (row.source as { kind?: string; type?: string } | null)?.kind ?? (row.source as { type?: string } | null)?.type ?? null,
        updatedAt: row.updatedAt,
      })),
      ...(servers.length === 0 && endpoints.length === 0
        ? { note: 'This workspace publishes nothing through the API builder: no mock server and no deployed endpoint.' }
        : {}),
    }
  },
  cite: () => [{ kind: 'document', label: 'API builder', href: '/api/mock' }],
}

export const ASSISTANT_LIBRARY_TOOLS: AssistantTool<never>[] = [
  searchPages_,
  getPage,
  listVisualizations,
  getVisualization,
  listSavedSearches,
  listSqlScripts,
  getSqlScript,
  listApiCatalog,
  searchApiOperations,
  listBuiltApis,
] as unknown as AssistantTool<never>[]
