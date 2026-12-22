import { queryProxy } from '../../query-proxy/service.js'
import { DatasetWriter, envelope, s3Available } from '../dataref.js'
import type { TaskContext, TaskResult } from './index.js'

/**
 * WORKFLOW_DAG W3 — `sql_transform`.
 *
 * The correct answer for a join too large to pass through a worker, in two
 * shapes:
 *
 *   materialize.type = "table"    CREATE TABLE AS / INSERT INTO inside the
 *                                 source database. Zero rows cross Ibrahim; the
 *                                 output is a pointer to the table.
 *   materialize.type = "dataset"  cursor the result out in batches straight into
 *                                 a spilled dataset. Peak memory is one batch,
 *                                 whatever the row count.
 *
 * The query is a single SELECT/WITH either way (enforced in query-proxy), so the
 * write is the destination the operator named and never something the SQL smuggled in.
 */
export async function runSqlTransformTask(ctx: TaskContext): Promise<TaskResult> {
  const spec = ctx.spec.run
  if (spec.kind !== 'sql_transform') throw new Error('runSqlTransformTask called with a non-sql_transform task')

  if (spec.materialize.type === 'table') {
    const target = spec.materialize
    const res = await queryProxy.sql.materialize(ctx.workspaceId, spec.sourceId, {
      query: spec.sql,
      schema: target.schema,
      table: target.table,
      mode: target.mode,
    })
    ctx.log('system', `sql_transform: ${res.rows} rows ${target.mode === 'append' ? 'appended to' : 'written to'} ${res.target} in ${res.elapsedMs}ms`)
    return {
      output: { table: res.target, rows: res.rows, sourceId: spec.sourceId, mode: target.mode },
      rowCount: res.rows,
    }
  }

  if (!s3Available()) {
    throw new Error('sql_transform → dataset needs object storage (S3_ENDPOINT/S3_ACCESS_KEY/S3_SECRET_KEY)')
  }

  const writer = new DatasetWriter({
    workspaceId: ctx.workspaceId,
    workflowId: ctx.workflow.id,
    runId: ctx.runId,
    taskId: ctx.spec.id,
    attempt: ctx.attempt,
  })
  try {
    const res = await queryProxy.sql.stream(
      ctx.workspaceId,
      spec.sourceId,
      { query: spec.sql, batchRows: spec.materialize.batchRows, maxRows: spec.materialize.maxRows },
      async (rows) => {
        if (ctx.signal.aborted) throw new Error('run canceled')
        await writer.write(rows)
      },
    )
    const ref = await writer.finish()
    if (res.truncated) {
      ref.truncated = true
      ctx.log('stderr', `sql_transform stopped at the ${spec.materialize.maxRows}-row cap — the dataset is partial`)
    }
    ctx.log('system', `sql_transform: ${ref.rows} rows → ${ref.uri} (${ref.bytes} bytes, ${res.elapsedMs}ms)`)
    return { output: envelope(ref), outputRef: ref, rowCount: ref.rows }
  } catch (err) {
    await writer.abort().catch(() => {})
    throw err
  }
}
