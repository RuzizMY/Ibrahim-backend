import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { and, eq } from 'drizzle-orm'
import { config } from '../../../config.js'
import { db } from '../../../db/index.js'
import { datasets } from '../../../db/schema/dashboards.js'
import { workflowDatasets } from '../../../db/schema/workflows.js'
import { queryProxy } from '../../query-proxy/service.js'
import { DatasetWriter, asDataRef, envelope, s3Available, type DataRef, type DatasetFormat } from '../dataref.js'
import type { SparkInput, SparkOutput } from '../schemas.js'
import type { TaskContext, TaskResult } from './index.js'

type SparkRun = Extract<TaskContext['spec']['run'], { kind: 'spark' }>
type ResolvedSparkInput =
  | { type: 'dataset'; datasetId: string; versionId?: string; uri?: string; format?: string; source?: unknown }
  | { type: 'object_uri'; uri: string; format?: string }
  | { type: 'upstream_ref'; taskId: string; uri: string; format: string; rows?: number }
  | { type: 'staged'; sourceType: 'sql_query' | 'api_export'; uri: string; format: DatasetFormat; rows?: number; bytes?: number; datasetId?: string }

interface SparkSubmission {
  provider: SparkRun['provider']
  applicationId?: string
  batchId?: number
  state: string
  logs?: string[]
  elapsedMs: number
}

export async function runSparkTask(ctx: TaskContext): Promise<TaskResult> {
  const spec = ctx.spec.run
  if (spec.kind !== 'spark') throw new Error('runSparkTask called with a non-spark task')

  const input = await resolveSparkInput(ctx, spec.input)
  const output = resolveSparkOutput(ctx, spec.output)
  const metadata = { workflowId: ctx.workflow.id, runId: ctx.runId, taskId: ctx.spec.id, attempt: ctx.attempt }
  const args = [
    ...spec.args,
    '--ibrahim-input',
    JSON.stringify(input),
    '--ibrahim-output',
    JSON.stringify(output),
    '--ibrahim-run',
    JSON.stringify(metadata),
  ]
  const conf = {
    ...spec.conf,
    'spark.ibrahim.input': JSON.stringify(input),
    'spark.ibrahim.output': JSON.stringify(output),
    'spark.ibrahim.run': JSON.stringify(metadata),
  }
  const env = {
    ...spec.env,
    IBRAHIM_SPARK_INPUT: JSON.stringify(input),
    IBRAHIM_SPARK_OUTPUT: JSON.stringify(output),
    IBRAHIM_SPARK_RUN: JSON.stringify(metadata),
  }

  ctx.log('system', `spark: submitting ${spec.application} job to ${spec.provider}`)
  if (ctx.dryRun) {
    return {
      output: { provider: spec.provider, application: spec.application, input, output, args, conf, dryRun: true },
      preview: { provider: spec.provider, application: spec.application, input, output },
      dryRunSkipped: true,
    }
  }

  const submission = await submitSpark(ctx, spec, args, conf, env)
  const result = {
    provider: spec.provider,
    application: spec.application,
    input,
    output,
    submission,
  }
  const outputRef = outputToDataRef(output)
  return {
    output: outputRef ? envelope(outputRef) : result,
    outputRef: outputRef ?? undefined,
    preview: { provider: spec.provider, state: submission.state, output },
    rowCount: outputRef?.rows,
    dryRunSkipped: false,
  }
}

async function resolveSparkInput(ctx: TaskContext, input: SparkInput): Promise<ResolvedSparkInput> {
  switch (input.type) {
    case 'object_uri':
      return { type: 'object_uri', uri: input.uri, format: input.format }
    case 'upstream_ref': {
      const ref = ctx.inputRefs[input.taskId] ?? asDataRef(ctx.inputs[input.taskId])
      if (!ref) throw new Error(`spark input "${input.taskId}" has no DataRef output; use a dataset/object URI or make the upstream task write data`)
      return { type: 'upstream_ref', taskId: input.taskId, uri: ref.uri, format: ref.format, rows: ref.rows }
    }
    case 'dataset':
      return resolveDatasetInput(ctx, input.datasetId, input.versionId)
    case 'sql_query':
      return stageSqlInput(ctx, input)
    case 'api_export':
      return stageApiInput(ctx, input)
  }
}

async function resolveDatasetInput(ctx: TaskContext, datasetId: string, versionId?: string): Promise<ResolvedSparkInput> {
  const [workflowDataset] = await db
    .select()
    .from(workflowDatasets)
    .where(and(eq(workflowDatasets.id, versionId ?? datasetId), eq(workflowDatasets.workspaceId, ctx.workspaceId)))
    .limit(1)
  if (workflowDataset) {
    return {
      type: 'dataset',
      datasetId,
      versionId,
      uri: workflowDataset.uri,
      format: workflowDataset.format,
      source: { kind: 'workflow_dataset', taskId: workflowDataset.taskId, runId: workflowDataset.runId },
    }
  }

  const [dataset] = await db
    .select()
    .from(datasets)
    .where(and(eq(datasets.id, datasetId), eq(datasets.workspaceId, ctx.workspaceId)))
    .limit(1)
  if (!dataset) throw new Error(`dataset ${datasetId} was not found in this workspace`)

  const source = dataset.source as null | { kind?: string; uri?: string; format?: string; sourceId?: string; query?: string }
  if (source?.kind === 'object_storage' && source.uri) {
    return { type: 'dataset', datasetId, versionId, uri: source.uri, format: source.format, source }
  }
  if ((source?.kind === 'connection' || (!source && dataset.sourceId)) && (source?.query ?? dataset.query)) {
    const staged = await stageSqlInput(ctx, {
      type: 'sql_query',
      sourceId: source?.sourceId ?? dataset.sourceId!,
      query: source?.query ?? dataset.query,
      stagingFormat: 'ndjson',
    })
    return { type: 'dataset', datasetId, versionId, uri: staged.uri, format: staged.format, source: { kind: 'staged_connection', datasetId } }
  }

  throw new Error(`dataset ${datasetId} is not directly readable by Spark yet; use an object-storage dataset or stage it upstream`)
}

async function stageSqlInput(ctx: TaskContext, input: Extract<SparkInput, { type: 'sql_query' }>): Promise<ResolvedSparkInput> {
  if (!s3Available()) throw new Error('spark sql_query input needs object storage for staging (S3_ENDPOINT/S3_ACCESS_KEY/S3_SECRET_KEY)')
  if (input.stagingFormat !== 'ndjson') {
    ctx.log('system', `spark: staging SQL as ndjson; ${input.stagingFormat} staging is produced by Spark outputs, not the Node DatasetWriter`)
  }
  const writer = new DatasetWriter({
    workspaceId: ctx.workspaceId,
    workflowId: ctx.workflow.id,
    runId: ctx.runId,
    taskId: `${ctx.spec.id}-input`,
    attempt: ctx.attempt,
  })
  try {
    const res = await queryProxy.sql.stream(ctx.workspaceId, input.sourceId, { query: input.query }, (rows) => writer.write(rows))
    const ref = await writer.finish()
    ctx.log('system', `spark: staged ${ref.rows ?? 0} SQL rows for input (${res.elapsedMs}ms) → ${ref.uri}`)
    return { type: 'staged', sourceType: 'sql_query', uri: ref.uri, format: ref.format, rows: ref.rows, bytes: ref.bytes, datasetId: ref.datasetId }
  } catch (err) {
    await writer.abort().catch(() => {})
    throw err
  }
}

async function stageApiInput(ctx: TaskContext, input: Extract<SparkInput, { type: 'api_export' }>): Promise<ResolvedSparkInput> {
  if (!s3Available()) throw new Error('spark api_export input needs object storage for staging (S3_ENDPOINT/S3_ACCESS_KEY/S3_SECRET_KEY)')
  const res = await queryProxy.http.request(ctx.workspaceId, input.sourceId, { method: input.method, path: input.path })
  const rows = Array.isArray(res.body) ? res.body : [res.body]
  const writer = new DatasetWriter({
    workspaceId: ctx.workspaceId,
    workflowId: ctx.workflow.id,
    runId: ctx.runId,
    taskId: `${ctx.spec.id}-input`,
    attempt: ctx.attempt,
  })
  try {
    await writer.write(rows)
    const ref = await writer.finish()
    ctx.log('system', `spark: staged ${ref.rows ?? 0} API rows for input → ${ref.uri}`)
    return { type: 'staged', sourceType: 'api_export', uri: ref.uri, format: ref.format, rows: ref.rows, bytes: ref.bytes, datasetId: ref.datasetId }
  } catch (err) {
    await writer.abort().catch(() => {})
    throw err
  }
}

function resolveSparkOutput(ctx: TaskContext, output: SparkOutput): SparkOutput & { uri?: string } {
  if (output.type === 'dataset_version' && !output.uri) {
    return { ...output, uri: `s3://${config.S3_BUCKET}/workspaces/${ctx.workspaceId}/spark/${ctx.runId}/${ctx.spec.id}/` }
  }
  if (output.type === 'model_feature_set' && !output.datasetId) return { ...output }
  return output
}

async function submitSpark(
  ctx: TaskContext,
  spec: SparkRun,
  args: string[],
  conf: Record<string, string>,
  env: Record<string, string>,
): Promise<SparkSubmission> {
  switch (spec.provider) {
    case 'livy':
      return submitLivy(ctx, spec, args, conf)
    case 'spark-submit':
      return submitSparkSubmit(ctx, spec, args, conf, env)
    case 'kubernetes':
      return submitSparkSubmit(ctx, spec, args, { ...conf, ...(config.SPARK_K8S_MASTER ? { 'spark.master': config.SPARK_K8S_MASTER } : {}) }, env)
    case 'emr':
      if (!config.SPARK_EMR_API_BASE) throw new Error('Spark EMR provider is registered but not configured: set SPARK_EMR_API_BASE or use provider "spark-submit" against an EMR/YARN master')
      throw new Error('Spark EMR direct submission is not implemented yet')
    case 'dataproc':
      if (!config.SPARK_DATAPROC_API_BASE) throw new Error('Spark Dataproc provider is registered but not configured: set SPARK_DATAPROC_API_BASE or use provider "spark-submit" against a Dataproc/YARN master')
      throw new Error('Spark Dataproc direct submission is not implemented yet')
  }
}

async function submitLivy(
  ctx: TaskContext,
  spec: SparkRun,
  args: string[],
  conf: Record<string, string>,
): Promise<SparkSubmission> {
  if (!config.SPARK_LIVY_URL) throw new Error('Spark Livy provider needs SPARK_LIVY_URL')
  if (spec.application === 'sql' && spec.code && !spec.mainFile) {
    throw new Error('Livy batch SQL needs mainFile pointing at a runnable SQL/PySpark application; inline Spark SQL is supported by spark-submit only')
  }
  const started = Date.now()
  const body: Record<string, unknown> = { args, conf }
  if (spec.mainFile) body.file = spec.mainFile
  if (spec.application === 'jar' && spec.mainClass) body.className = spec.mainClass
  const create = await fetch(`${config.SPARK_LIVY_URL.replace(/\/$/, '')}/batches`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: ctx.signal,
  })
  if (!create.ok) throw new Error(`Livy submit failed: HTTP ${create.status} ${await create.text()}`)
  const created = (await create.json()) as { id: number; state?: string; appId?: string }
  ctx.log('system', `spark: Livy batch ${created.id} submitted`)

  while (Date.now() - started < config.SPARK_LIVY_TIMEOUT_MS) {
    if (ctx.signal.aborted) throw new Error('run canceled')
    await sleep(config.SPARK_LIVY_POLL_MS, ctx.signal)
    const res = await fetch(`${config.SPARK_LIVY_URL.replace(/\/$/, '')}/batches/${created.id}`, { signal: ctx.signal })
    if (!res.ok) throw new Error(`Livy status failed: HTTP ${res.status} ${await res.text()}`)
    const state = (await res.json()) as { state?: string; appId?: string; log?: string[] }
    if (state.state) ctx.log('system', `spark: Livy batch ${created.id} ${state.state}`)
    if (state.state === 'success') {
      return { provider: 'livy', batchId: created.id, applicationId: state.appId ?? created.appId, state: state.state, logs: state.log, elapsedMs: Date.now() - started }
    }
    if (state.state && ['dead', 'error', 'killed'].includes(state.state)) {
      throw new Error(`Livy batch ${created.id} ended as ${state.state}`)
    }
  }
  throw new Error(`Livy batch ${created.id} did not finish within ${config.SPARK_LIVY_TIMEOUT_MS}ms`)
}

async function submitSparkSubmit(
  ctx: TaskContext,
  spec: SparkRun,
  args: string[],
  conf: Record<string, string>,
  env: Record<string, string>,
): Promise<SparkSubmission> {
  const started = Date.now()
  const tempDir = spec.application === 'sql' && spec.code ? await mkdtemp(join(tmpdir(), 'ibrahim-spark-')) : null
  const mainFile = tempDir ? await writeSqlWrapper(tempDir, spec.code!) : spec.mainFile
  if (!mainFile) throw new Error('spark-submit needs mainFile, or inline SQL code for application "sql"')

  const submitArgs: string[] = []
  for (const [k, v] of Object.entries(conf)) submitArgs.push('--conf', `${k}=${v}`)
  for (const [k, v] of Object.entries(env)) submitArgs.push('--conf', `spark.driverEnv.${k}=${v}`)
  if (spec.application === 'jar' && spec.mainClass) submitArgs.push('--class', spec.mainClass)
  submitArgs.push(mainFile, ...args)

  try {
    const { code, stdout, stderr } = await runProcess(config.SPARK_SUBMIT_BIN, submitArgs, env, ctx)
    for (const line of stdout) ctx.log('stdout', line)
    for (const line of stderr) ctx.log('stderr', line)
    if (code !== 0) throw new Error(`spark-submit exited with code ${code}`)
    return { provider: spec.provider, state: 'success', logs: [...stdout.slice(-20), ...stderr.slice(-20)], elapsedMs: Date.now() - started }
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function writeSqlWrapper(dir: string, sql: string): Promise<string> {
  const file = join(dir, 'query.py')
  await writeFile(
    file,
    [
      'from pyspark.sql import SparkSession',
      'spark = SparkSession.builder.appName("ibrahim-spark-sql").getOrCreate()',
      `spark.sql(${JSON.stringify(sql)})`,
      'spark.stop()',
      '',
    ].join('\n'),
    'utf8',
  )
  return file
}

async function runProcess(
  command: string,
  args: string[],
  env: Record<string, string>,
  ctx: TaskContext,
): Promise<{ code: number | null; stdout: string[]; stderr: string[] }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    const stdout: string[] = []
    const stderr: string[] = []
    const onAbort = () => {
      child.kill('SIGTERM')
      reject(new Error('run canceled'))
    }
    ctx.signal.addEventListener('abort', onAbort, { once: true })
    child.stdout?.on('data', (chunk) => collectLines(stdout, String(chunk)))
    child.stderr?.on('data', (chunk) => collectLines(stderr, String(chunk)))
    child.on('error', (err) => {
      ctx.signal.removeEventListener('abort', onAbort)
      reject(err)
    })
    child.on('close', (code) => {
      ctx.signal.removeEventListener('abort', onAbort)
      resolve({ code, stdout, stderr })
    })
  })
}

function collectLines(target: string[], chunk: string): void {
  for (const line of chunk.split(/\r?\n/)) {
    if (!line) continue
    target.push(line)
    if (target.length > 500) target.shift()
  }
}

function outputToDataRef(output: SparkOutput & { uri?: string }): DataRef | null {
  if ((output.type !== 'object_uri' && output.type !== 'dataset_version') || !output.uri) return null
  if (output.format === 'iceberg') return null
  return { uri: output.uri, format: output.format as DatasetFormat }
}

async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        reject(new Error('run canceled'))
      },
      { once: true },
    )
  })
}
