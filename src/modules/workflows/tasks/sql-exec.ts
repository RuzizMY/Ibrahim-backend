import { loadSource } from '../../data-sources/service.js'
import { sqlDialectOf } from '../../data-sources/registry.js'
import { queryProxy } from '../../query-proxy/service.js'
import { bindSqlExec } from '../sql-exec.js'
import { buildTemplateScope, lookupPath } from '../templates.js'
import type { TaskContext, TaskResult } from './index.js'

/**
 * `sql_exec` — one INSERT / UPDATE / DELETE against a SQL connection, with the
 * run's values bound. It goes through the shipped write path of the query proxy
 * (one transaction, bound params only), so there is no second way to reach a
 * customer database.
 *
 * A dry run binds and stops: a missing input is found without a row changing.
 */
export async function runSqlExecTask(ctx: TaskContext): Promise<TaskResult> {
  const spec = ctx.spec.run
  if (spec.kind !== 'sql_exec') throw new Error('runSqlExecTask called with a non-sql_exec task')

  const source = await loadSource(ctx.workspaceId, spec.sourceId)
  const dialect = sqlDialectOf(source.type)
  if (!dialect) throw new Error(`sql_exec needs a SQL connection — "${source.name}" is ${source.type}`)

  const scope = buildTemplateScope({
    run: { id: ctx.runId, trigger: ctx.trigger, startedAt: ctx.runStartedAt },
    workflow: { id: ctx.workflow.id, name: ctx.workflow.name, slug: ctx.workflow.slug },
    rows: ctx.rows,
    output: ctx.input,
    ctx: ctx.payload,
    tasks: ctx.inputs,
  })
  const bound = bindSqlExec(spec.sql, dialect, (path) => lookupPath(scope, path))
  const preview = { sourceId: spec.sourceId, sql: bound.query, params: bound.params, refs: bound.refs }

  if (ctx.dryRun) {
    ctx.log('system', `dry-run: sql_exec skipped (${bound.params.length} bound value(s), preview stored)`)
    return { output: ctx.input, preview, dryRunSkipped: true }
  }

  const res = await queryProxy.sql.write(ctx.workspaceId, spec.sourceId, [{ query: bound.query, params: bound.params }])
  ctx.log('system', `sql_exec: ${res.affected} row(s) affected in ${res.elapsedMs}ms`)
  return {
    output: { affected: res.affected, sourceId: spec.sourceId },
    preview: { ...preview, affected: res.affected },
    rowCount: res.affected,
  }
}
