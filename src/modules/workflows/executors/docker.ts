import type { Writable } from 'node:stream'
import type Docker from 'dockerode'
import { docker } from '../../pipelines/runner.js'
import type { ExecutorRef } from '../schemas.js'
import type { TaskContext, TaskResult } from '../tasks/index.js'
import { buildScriptProgram, parseScriptOutput } from './remote-script.js'
import type { Executor } from './types.js'

/**
 * WORKFLOW_DAG W5 — the local docker executor.
 *
 * One ephemeral container per task attempt, on the same daemon the pipeline
 * runner already uses (`DOCKER_HOST` honoured, one client for the process). This
 * is what a `container` task runs on by default, and it gives a `script` task a
 * clean image with whatever runtime it needs instead of the worker's own.
 *
 * `resources` is honoured as real cgroup limits — a task that asks for 2 GB gets
 * killed at 2 GB rather than taking the worker down with it.
 */

/** Language default when a script task names no image. */
const DEFAULT_IMAGES: Record<'nodejs' | 'python', string> = {
  nodejs: 'node:20-bookworm-slim',
  python: 'python:3.12-slim',
}

async function ensureImage(image: string, log: TaskContext['log']): Promise<void> {
  try {
    await docker().getImage(image).inspect()
    return
  } catch {
    log('system', `pulling ${image}`)
  }
  const stream = await docker().pull(image)
  await new Promise<void>((resolve, reject) => {
    docker().modem.followProgress(stream, (err: Error | null) => (err ? reject(err) : resolve()))
  })
}

interface ContainerPlan {
  image: string
  cmd: string[]
  env: string[]
  workdir?: string
  stdin?: string
}

/** What to actually run: a wrapped script, or the image's own command. */
export function planContainer(ctx: TaskContext, ref: ExecutorRef): ContainerPlan {
  const spec = ctx.spec.run
  if (spec.kind === 'script') {
    const image =
      (ref.kind === 'docker' || ref.kind === 'k8sJob' ? ref.image : undefined) ?? DEFAULT_IMAGES[spec.language]
    const program = buildScriptProgram(ctx)
    return { image, cmd: ['sh', '-c', program.shell], env: [] }
  }
  if (spec.kind === 'container') {
    return {
      image: spec.image,
      cmd: [...spec.command, ...spec.args],
      env: Object.entries(spec.env).map(([k, v]) => `${k}=${v}`),
      workdir: spec.workdir,
      stdin:
        spec.input === 'rows-json'
          ? JSON.stringify(ctx.rows)
          : spec.input === 'rows-ndjson'
            ? ctx.rows.map((r) => JSON.stringify(r)).join('\n')
            : undefined,
    }
  }
  throw new Error(
    `the docker executor runs \`script\` and \`container\` tasks; "${ctx.spec.id}" is a ${spec.kind} task`,
  )
}

export const dockerExecutor: Executor = {
  kind: 'docker',
  async run(ctx: TaskContext, ref: ExecutorRef): Promise<TaskResult> {
    const plan = planContainer(ctx, ref)
    await ensureImage(plan.image, ctx.log)

    const memoryMb = ctx.spec.resources?.memoryMb
    const cpu = ctx.spec.resources?.cpu
    const container = await docker().createContainer({
      Image: plan.image,
      ...(plan.cmd.length > 0 ? { Cmd: plan.cmd } : {}),
      ...(plan.workdir ? { WorkingDir: plan.workdir } : {}),
      Env: [...plan.env, `IBRAHIM_RUN_ID=${ctx.runId}`, `IBRAHIM_TASK_ID=${ctx.spec.id}`],
      OpenStdin: Boolean(plan.stdin),
      StdinOnce: Boolean(plan.stdin),
      HostConfig: {
        AutoRemove: false,
        ...(memoryMb ? { Memory: memoryMb * 1024 * 1024 } : {}),
        // docker's cpu quota is per 100ms period; 1.5 cpus = 150000/100000
        ...(cpu ? { NanoCpus: Math.round(cpu * 1e9) } : {}),
      },
      Labels: { 'ibrahim.workflow-run': ctx.runId, 'ibrahim.task': ctx.spec.id },
    })

    const stdoutChunks: string[] = []
    const stderrChunks: string[] = []
    const sink = (chunks: string[]): Writable =>
      ({
        write: (chunk: Buffer | string) => {
          chunks.push(chunk.toString('utf8'))
          return true
        },
        end: () => {},
        on: () => {},
        once: () => {},
        emit: () => false,
        removeListener: () => {},
      }) as unknown as Writable

    const onAbort = () => void container.kill().catch(() => {})
    ctx.signal.addEventListener('abort', onAbort, { once: true })
    const killTimer = setTimeout(() => void container.kill().catch(() => {}), ctx.timeoutMs)

    try {
      const stream = await container.attach({ stream: true, stdout: true, stderr: true, stdin: Boolean(plan.stdin) })
      docker().modem.demuxStream(stream, sink(stdoutChunks), sink(stderrChunks))
      await container.start()
      if (plan.stdin) {
        stream.write(plan.stdin)
        stream.end()
      }
      const wait = (await container.wait()) as { StatusCode?: number }
      const exitCode = wait.StatusCode ?? -1

      const stdout = stdoutChunks.join('')
      const parsed = parseScriptOutput(stdout, { plainMarker: ctx.spec.run.kind === 'script' && ctx.spec.run.source?.type === 'file' })
      for (const line of parsed.logLines.slice(0, 500)) ctx.log('stdout', line.slice(0, 8192))
      for (const line of stderrChunks.join('').split('\n')) {
        if (line.trim().length > 0) ctx.log('stderr', line.slice(0, 8192))
      }

      if (ctx.signal.aborted) throw new Error('run canceled')
      if (exitCode !== 0) {
        throw new Error(`container exited ${exitCode}: ${stderrChunks.join('').slice(-500) || 'no stderr'}`)
      }
      return {
        // a container task that prints no marker still has an output: its exit
        // status and tail, which is what a downstream `when` guard needs
        output: parsed.hasOutput
          ? parsed.output
          : { exitCode, stdout: stdout.slice(-8192), image: plan.image },
        rowCount: ctx.rows.length,
        preview: { executor: 'docker', image: plan.image, exitCode },
      }
    } finally {
      clearTimeout(killTimer)
      ctx.signal.removeEventListener('abort', onAbort)
      await container.remove({ force: true }).catch(() => {})
    }
  },
}

/** Is a docker daemon reachable? `GET /workflows/executors` reports this. */
export async function dockerAvailable(): Promise<boolean> {
  try {
    await docker().ping()
    return true
  } catch {
    return false
  }
}

export type { Docker }
