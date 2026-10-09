import { config } from '../../config.js'
import { errors } from '../../lib/errors.js'
import { loadSource } from '../data-sources/service.js'
import { SQL_SOURCE_DIALECTS, SQL_SOURCE_TYPES } from '../data-sources/registry.js'
import { interpolateEs, interpolateSql, normalizeVariables, type VariableValue } from '../datasets/interpolate.js'
import { DOCUMENT_SOURCE_TYPES, readDocumentRows } from '../datasets/documents.js'
import { loadFileRows } from '../datasets/source.js'
import { datasetSourceOf, loadDataset, parseEsDatasetQuery, type DatasetRow } from '../datasets/service.js'
import type { EsSearchRequest } from '../query-proxy/es.js'
import { queryProxy } from '../query-proxy/service.js'
import { executeInDuck, type DuckResult, type DuckSide } from './duck.js'
import type { QueryPlan } from './plan.js'
import { compileSideSql, type SqlDialect } from './sql.js'

/**
 * FEDERATED_QUERY Tier B — the splitter and the broker's front door.
 *
 * A plan that spans more than one source cannot be one statement. It becomes
 * one SIDE per dataset — the primary and every join target — each read out by
 * the engine that already knows how to, and joined + aggregated in DuckDB.
 *
 * Pushdown is the whole game. A connection-backed primary carries every filter
 * and time bound that reference only its own columns DOWN into the source
 * (`compileSideSql`), so what crosses the wire is the rows the question is
 * about, not the table. A file side is already the file. A join target is read
 * whole: its filters, if any, were written against the primary's aliases and
 * are applied after the join, where they mean what they say.
 *
 * Every side has the same ceiling as a file dataset — `DATASET_FILE_MAX_ROWS` —
 * and past it the side is REFUSED, never truncated. A join whose side was cut
 * to fit memory returns wrong numbers that look right, which is the one thing
 * this module must never do.
 */

export interface MaterializedSide extends DuckSide {
  /** what was read, for the explain text */
  origin: string
  /** filters + time bounds pushed into the source, when it took any */
  pushed: number
}

export interface FederatedResult extends DuckResult {
  sides: MaterializedSide[]
  elapsedMs: number
}

export interface FederateOptions {
  now?: Date
}

const SQL_DIALECTS: Record<string, SqlDialect> = { ...SQL_SOURCE_DIALECTS }

/** Elasticsearch will not page past this without a scroll, and a scroll is not a dataset read. */
const ES_SIDE_CAP = 10_000

const ceiling = (): number => config.DATASET_FILE_MAX_ROWS

const tooLarge = (alias: string, label: string, limit: number): never => {
  throw errors.badRequest(
    'side_too_large',
    `${label} (${alias}) has more than ${limit.toLocaleString()} rows after its filters — too many to join in the broker. Narrow the dataset's query, or add a filter this query can push down.`,
  )
}

/**
 * Read one dataset out as rows, bounded. The PRIMARY may carry a pushdown
 * (its plan's own filters); a join target is read as its query says.
 */
async function materialize(
  workspaceId: string,
  alias: string,
  dataset: DatasetRow,
  plan: QueryPlan,
  opts: FederateOptions & { pushdown: boolean },
): Promise<MaterializedSide> {
  const source = datasetSourceOf(dataset)
  const limit = ceiling()

  if (source.kind !== 'connection') {
    // Already ceilinged by the reader — it refuses a file past the cap.
    const data = await loadFileRows(workspaceId, source)
    return { alias, rows: data.rows, origin: `${source.kind} · ${data.rows.length.toLocaleString()} rows`, pushed: 0 }
  }

  const connection = await loadSource(workspaceId, source.sourceId)
  const variables = normalizeVariables(plan.variables as Record<string, VariableValue>)

  if (SQL_DIALECTS[connection.type]) {
    const dialect = SQL_DIALECTS[connection.type]!
    const compiled = opts.pushdown
      ? compileSideSql(plan, dialect, { now: opts.now })
      : (() => {
          const bound = interpolateSql(dataset.query, variables, dialect)
          return { text: bound.query, params: bound.params, pushed: 0 }
        })()
    const rows: Array<Record<string, unknown>> = []
    // Streamed, not `execute`d: the proxy's execute path caps at 10k rows and a
    // side may legitimately be larger. The cursor hands over batches and the
    // cap here is the same file ceiling, checked as rows arrive so an oversized
    // side stops being read the moment it is known to be oversized.
    const streamed = await queryProxy.sql.stream(
      workspaceId,
      source.sourceId,
      { query: compiled.text, params: compiled.params, maxRows: limit + 1 },
      async (batch) => {
        for (const row of batch) rows.push(row)
      },
    )
    if (streamed.truncated || rows.length > limit) tooLarge(alias, dataset.label, limit)
    return {
      alias,
      rows,
      origin: `${connection.type} · ${rows.length.toLocaleString()} rows${compiled.pushed ? ` · ${compiled.pushed} filter(s) pushed down` : ''}`,
      pushed: compiled.pushed,
    }
  }

  if (connection.type === 'elasticsearch') {
    const cap = Math.min(limit, ES_SIDE_CAP)
    const req = interpolateEs(parseEsDatasetQuery(dataset.query), variables) as EsSearchRequest
    req.size = cap
    req.from = 0
    const res = (await queryProxy.es.search(workspaceId, source.sourceId, req)) as {
      hits?: { total?: { value?: number; relation?: string } | number; hits?: Array<{ _id: string; _source?: unknown }> }
    }
    const hits = res.hits?.hits ?? []
    const total = res.hits?.total
    const totalValue = typeof total === 'number' ? total : (total?.value ?? hits.length)
    const relation = typeof total === 'object' && total !== null ? total.relation : 'eq'
    if (totalValue > cap || (relation === 'gte' && hits.length >= cap)) tooLarge(alias, dataset.label, cap)
    const rows = hits.map((hit) => {
      const body = hit._source
      return body !== null && typeof body === 'object' && !Array.isArray(body)
        ? { _id: hit._id, ...(body as Record<string, unknown>) }
        : { _id: hit._id, value: body }
    })
    return { alias, rows, origin: `elasticsearch · ${rows.length.toLocaleString()} hits`, pushed: 0 }
  }

  if (DOCUMENT_SOURCE_TYPES.includes(connection.type)) {
    // No pushdown: there is no statement to push into. The window belongs in
    // the dataset's own query (`{ "$date": "now-3d" }`), and the plan's filters
    // are applied over the rows in the broker like any other side's.
    const read = await readDocumentRows(workspaceId, connection, dataset.query, variables, { maxRows: limit, now: opts.now })
    if (read.truncated) tooLarge(alias, dataset.label, limit)
    return { alias, rows: read.rows, origin: `${connection.type} · ${read.rows.length.toLocaleString()} rows`, pushed: 0 }
  }

  throw errors.badRequest(
    'wrong_source_type',
    `Analytics queries require a ${[...SQL_SOURCE_TYPES, 'elasticsearch', ...DOCUMENT_SOURCE_TYPES].join(', ')} source`,
  )
}

/**
 * Does this plan need the broker? True when the primary is not a connection at
 * all, when it is a document source (MongoDB, an HTTP API) that no compiler
 * here targets, or when any join reaches a dataset a single statement cannot
 * reach — another source, a file, or anything at all when the primary is
 * Elasticsearch, which has no JOIN. A `full` join always does: MySQL has no
 * FULL JOIN, and one rule for both dialects beats a statement that compiles on
 * one of them.
 */
export function needsBroker(plan: QueryPlan, primaryType: string | null, targets: Map<string, DatasetRow>): boolean {
  const source = datasetSourceOf(plan.dataset)
  if (source.kind !== 'connection') return true
  if (primaryType !== null && DOCUMENT_SOURCE_TYPES.includes(primaryType)) return true
  if (plan.joins.length === 0) return false
  if (plan.joins.some((join) => join.kind === 'full')) return true
  if (primaryType === 'elasticsearch') return true
  for (const join of plan.joins) {
    const target = targets.get(join.alias)
    if (!target) throw errors.internal(`join ${join.alias} was planned without its target`)
    const targetSource = datasetSourceOf(target)
    if (targetSource.kind !== 'connection' || targetSource.sourceId !== source.sourceId) return true
  }
  return false
}

export async function loadJoinTargets(workspaceId: string, plan: QueryPlan): Promise<Map<string, DatasetRow>> {
  const out = new Map<string, DatasetRow>()
  for (const join of plan.joins) out.set(join.alias, await loadDataset(workspaceId, join.targetDatasetId))
  return out
}

/**
 * Materialize every side and run the plan in the broker. Sides are read in
 * parallel — they are independent reads against independent systems — and
 * the first one to refuse refuses the whole query.
 */
export async function runFederated(
  workspaceId: string,
  plan: QueryPlan,
  targets: Map<string, DatasetRow>,
  opts: FederateOptions = {},
): Promise<FederatedResult> {
  const started = Date.now()
  // Under a FULL join the primary's filters cannot travel down. A row the
  // source withheld is a row the join then reports as missing from the primary
  // — `id IS NULL` pushed into the source would make every row on the other
  // side look unmatched, which is exactly the answer a reconciliation asks for
  // and exactly wrong. The broker applies every filter after the join instead.
  const pushdown = !plan.joins.some((join) => join.kind === 'full')
  const sides = await Promise.all([
    materialize(workspaceId, '_ds', plan.dataset, plan, { ...opts, pushdown }),
    ...plan.joins.map((join) => {
      const target = targets.get(join.alias)
      if (!target) throw errors.internal(`join ${join.alias} was planned without its target`)
      return materialize(workspaceId, join.alias, target, plan, { ...opts, pushdown: false })
    }),
  ])
  const result = await executeInDuck(plan, sides, { now: opts.now })
  return { ...result, sides, elapsedMs: Date.now() - started }
}

/** The explain text: the statement, headed by where each side came from. */
export function explainFederated(result: FederatedResult): string {
  const header = result.sides.map((side) => `-- ${side.alias} ← ${side.origin}`).join('\n')
  return `-- broker: duckdb\n${header}\n${result.sql}`
}
