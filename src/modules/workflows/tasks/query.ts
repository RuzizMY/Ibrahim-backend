import { queryProxy } from '../../query-proxy/service.js'
import { executeSavedSearch } from '../../saved-searches/service.js'
import type { TaskContext, TaskResult } from './index.js'

/**
 * Read task (`query` / `saved-search`). Lifted verbatim out of the old runner's
 * `fetchRows`, so a compiled legacy `source` step reads exactly as it did before
 * the DAG existed.
 */

const ROW_LIMIT = 1000

export async function runQueryTask(ctx: TaskContext): Promise<TaskResult> {
  const spec = ctx.spec.run
  if (spec.kind !== 'query' && spec.kind !== 'saved-search') {
    throw new Error('runQueryTask called with a non-read task')
  }
  const rows = await fetchRows(ctx.workspaceId, spec)
  ctx.log('system', `${spec.kind === 'saved-search' ? 'saved search' : spec.query.kind}: ${rows.length} rows`)
  return { output: rows, rowCount: rows.length }
}

type QuerySpec = Extract<TaskContext['spec']['run'], { kind: 'query' } | { kind: 'saved-search' }>

async function fetchRows(workspaceId: string, spec: QuerySpec): Promise<unknown[]> {
  if (spec.kind === 'saved-search') {
    const res = (await executeSavedSearch(workspaceId, spec.savedSearchId, { size: ROW_LIMIT })) as {
      hits?: { hits?: Array<{ _source?: unknown }> }
    }
    return (res.hits?.hits ?? []).map((h) => h._source ?? h)
  }
  const { sourceId, query } = spec
  switch (query.kind) {
    case 'es': {
      const res = (await queryProxy.es.search(workspaceId, sourceId, {
        index: query.index,
        query: query.dsl,
        size: ROW_LIMIT,
      })) as { hits?: { hits?: Array<{ _source?: unknown }> } }
      return (res.hits?.hits ?? []).map((h) => h._source ?? h)
    }
    case 'sql': {
      const res = await queryProxy.sql.execute(workspaceId, sourceId, { query: query.text })
      return res.rows.map((row) => Object.fromEntries(res.columns.map((c, i) => [c.name, row[i]])))
    }
    case 'mongo': {
      const res = await queryProxy.mongo.find(workspaceId, sourceId, {
        collection: query.collection,
        filter: query.filter as never,
        limit: ROW_LIMIT,
      })
      return res.items
    }
    case 'http': {
      const res = await queryProxy.http.request(workspaceId, sourceId, { method: query.method, path: query.path })
      return Array.isArray(res.body) ? res.body : [res.body]
    }
  }
}
