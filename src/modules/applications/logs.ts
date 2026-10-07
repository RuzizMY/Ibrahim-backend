import { and, desc, eq } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { db } from '../../db/index.js'
import { deployments } from '../../db/schema/deployments.js'
import { pipelineRuns } from '../../db/schema/pipelines.js'
import { esClient } from '../../events/index.js'
import { createRedis } from '../../redis.js'
import { BUILTIN_FAILURE_RULES, fillCopy, type FailureSource } from './explain.rules.js'

/**
 * PLAN_6 A3 §15 — one log stream, two modes.
 *
 * Technical mode is the stream the shipped runners already write. Simple mode is
 * a RULE-BASED extraction over that same stream — the identical catalog the
 * failure classifier uses — turned into one to three plain sentences.
 *
 * There is deliberately NO model here: matched rules are instant, free and
 * reproducible, and a summarizer that hallucinates a cause is worse than a
 * stack trace, because the beginner cannot tell which one lied.
 *
 * Reads are best-effort by design: a finished run lives in the event store, a
 * live one lives in the Redis resume stream, and neither being reachable is a
 * degraded log view, never an error page.
 */

export interface LogLine {
  stream: string
  line: string
  t: string
  jobId?: string
  stepId?: string
}

export type LogOrigin = 'pipeline' | 'deployment'

let logsRedis: Redis | null = null
function redis(): Redis {
  if (!logsRedis) logsRedis = createRedis('app-logs')
  return logsRedis
}

export function closeAppLogs(): void {
  logsRedis?.disconnect()
  logsRedis = null
}

/** The realtime channel each runner publishes its log lines on. */
export const logChannel = (origin: LogOrigin, id: string): string =>
  origin === 'pipeline' ? `pipeline-run:${id}` : `deployment:${id}`

// ---- sources ------------------------------------------------------------------------------

/** Archived log out of the event store. `logRef` is `<index>/<docId>`. */
async function fromEventStore(logRef: string | null): Promise<LogLine[]> {
  if (!logRef) return []
  const slash = logRef.indexOf('/')
  if (slash <= 0) return []
  const index = logRef.slice(0, slash)
  const id = logRef.slice(slash + 1)
  try {
    const res = await esClient.get<{ logs?: LogLine[] }>({ index, id })
    return res._source?.logs ?? []
  } catch {
    return []
  }
}

/**
 * Live (or very recent) log out of the channel's resume stream. Bounded by the
 * hub's MAXLEN, which is exactly the point: this is the tail, not the archive.
 */
async function fromRealtimeStream(channel: string): Promise<LogLine[]> {
  try {
    const rows = await redis().xrange(`rt:stream:${channel}`, '-', '+')
    const out: LogLine[] = []
    for (const [, fields] of rows) {
      const map: Record<string, string> = {}
      for (let i = 0; i + 1 < fields.length; i += 2) map[fields[i]!] = fields[i + 1]!
      if (map.type !== 'log' || !map.data) continue
      try {
        const parsed = JSON.parse(map.data) as LogLine
        if (typeof parsed?.line === 'string') out.push(parsed)
      } catch {
        // a malformed frame is one dropped line, not a failed request
      }
    }
    return out
  } catch {
    return []
  }
}

export interface LoadLogsInput {
  workspaceId: string
  runId?: string | null
  deploymentId?: string | null
  limit?: number
}

export interface LoadedLogs {
  origin: LogOrigin | null
  /** id of the run or deployment the lines came from */
  sourceId: string | null
  lines: LogLine[]
  /** SSE channel the caller can subscribe to for the live continuation */
  channel: string | null
  /** true when the run/deployment is still going, so the archive does not exist yet */
  live: boolean
  status: string | null
  error: string | null
  exitCodes: number[]
}

interface JobStateShape {
  steps?: { exitCode?: number | null }[]
}

/**
 * Load one attempt's technical log. Prefers the live stream (it is the newest
 * truth while a run is in flight) and falls back to the archive, so a page
 * opened five seconds or five days after the failure both render.
 */
export async function loadLogs(input: LoadLogsInput): Promise<LoadedLogs> {
  const limit = Math.min(Math.max(input.limit ?? 500, 1), 5000)
  const empty: LoadedLogs = {
    origin: null,
    sourceId: null,
    lines: [],
    channel: null,
    live: false,
    status: null,
    error: null,
    exitCodes: [],
  }

  if (input.deploymentId) {
    const [row] = await db
      .select()
      .from(deployments)
      .where(and(eq(deployments.id, input.deploymentId), eq(deployments.workspaceId, input.workspaceId)))
      .limit(1)
    if (!row) return empty
    const channel = logChannel('deployment', row.id)
    const live = row.status === 'pending' || row.status === 'in_progress'
    const streamed = await fromRealtimeStream(channel)
    const lines = streamed.length > 0 ? streamed : await fromEventStore(row.logRef)
    return {
      origin: 'deployment',
      sourceId: row.id,
      lines: lines.slice(-limit),
      channel,
      live,
      status: row.status,
      error: row.error,
      exitCodes: [],
    }
  }

  if (input.runId) {
    const [row] = await db
      .select()
      .from(pipelineRuns)
      .where(and(eq(pipelineRuns.id, input.runId), eq(pipelineRuns.workspaceId, input.workspaceId)))
      .limit(1)
    if (!row) return empty
    const channel = logChannel('pipeline', row.id)
    const live = row.status === 'queued' || row.status === 'building'
    const streamed = await fromRealtimeStream(channel)
    const lines = streamed.length > 0 ? streamed : await fromEventStore(row.logRef)
    // step exit codes are part of the classifier's evidence: 137 is an OOM kill
    // no matter what the log text says
    const exitCodes: number[] = []
    for (const job of (row.jobs as JobStateShape[]) ?? []) {
      for (const step of job.steps ?? []) {
        if (typeof step.exitCode === 'number' && step.exitCode !== 0) exitCodes.push(step.exitCode)
      }
    }
    return {
      origin: 'pipeline',
      sourceId: row.id,
      lines: lines.slice(-limit),
      channel,
      live,
      status: row.status,
      error: row.error,
      exitCodes,
    }
  }

  return empty
}

/**
 * The attempt to show when the caller named neither a run nor a deployment: the
 * newest deployment if the app has ever deployed, otherwise the newest build.
 * A never-deployed app whose first build failed must still show that build.
 */
export async function latestAttempt(app: {
  workspaceId: string
  serviceId: string | null
  projectId: string | null
}): Promise<{ deploymentId: string | null; runId: string | null }> {
  // Whichever is NEWER. A build that fails makes no deployment, so preferring
  // the deployment would show the last successful deploy's log on the page
  // somebody opened to read why the build after it broke.
  const [deployment] = app.serviceId
    ? await db
        .select({ id: deployments.id, createdAt: deployments.createdAt })
        .from(deployments)
        .where(and(eq(deployments.serviceId, app.serviceId), eq(deployments.workspaceId, app.workspaceId)))
        .orderBy(desc(deployments.createdAt))
        .limit(1)
    : []
  const [run] = app.projectId
    ? await db
        .select({ id: pipelineRuns.id, createdAt: pipelineRuns.createdAt })
        .from(pipelineRuns)
        .where(and(eq(pipelineRuns.projectId, app.projectId), eq(pipelineRuns.workspaceId, app.workspaceId)))
        .orderBy(desc(pipelineRuns.createdAt))
        .limit(1)
    : []
  if (run && (!deployment || run.createdAt > deployment.createdAt)) return { deploymentId: null, runId: run.id }
  if (deployment) return { deploymentId: deployment.id, runId: null }
  return { deploymentId: null, runId: null }
}

/** Newest N lines as plain text — what the classifier matches against. */
export function logTail(lines: LogLine[], count = 80): string[] {
  return lines.slice(-count).map((l) => l.line)
}

// ---- simple mode (§15) --------------------------------------------------------------------

export interface SimpleLog {
  /** one to three plain sentences, newest understanding first */
  sentences: string[]
  /** the rule that produced them, or null when nothing matched */
  cause: string | null
  /** lines the sentences were derived from — shown as "evidence", not as the log */
  evidence: string[]
}

/**
 * Rule-based summary of a technical stream. Matches the same catalog the
 * classifier uses, so what the log page says in Simple mode and what the
 * failure card says can never disagree.
 */
export function simplify(
  lines: LogLine[],
  ctx: { phase?: string; source?: FailureSource; status?: string | null; error?: string | null } = {},
): SimpleLog {
  const text = [...lines.map((l) => l.line), ctx.error ?? ''].join('\n')
  const sentences: string[] = []
  const evidence: string[] = []

  const rules = [...BUILTIN_FAILURE_RULES].sort((a, b) => b.priority - a.priority)
  let cause: string | null = null
  for (const rule of rules) {
    if (rule.matcher.phases?.length && ctx.phase && !rule.matcher.phases.includes(ctx.phase as never)) continue
    if (rule.matcher.sources?.length && ctx.source && !rule.matcher.sources.includes(ctx.source)) continue
    const re = new RegExp(rule.matcher.pattern, rule.matcher.flags ?? '')
    const match = text.match(re)
    if (!match) continue
    cause = rule.cause
    sentences.push(fillCopy(rule.copy.simple ?? rule.copy.what, match))
    sentences.push(fillCopy(rule.copy.why, match))
    if (match[0]) evidence.push(match[0].split('\n')[0]!.slice(0, 400))
    break
  }

  if (!cause) {
    // honest degradation (§14): describe the state, never invent a reason
    const failed = ctx.status === 'failed' || ctx.status === 'error' || ctx.status === 'unhealthy'
    if (failed) {
      sentences.push(
        ctx.phase && ctx.phase !== 'failed'
          ? `The application failed during ${phraseForPhase(ctx.phase)}.`
          : 'The application failed.',
      )
      if (ctx.error) evidence.push(ctx.error.slice(0, 400))
      const lastError = [...lines].reverse().find((l) => /error|fail|exception|fatal/i.test(l.line))
      if (lastError) {
        sentences.push('The last error reported was shown below — switch to Technical for the full log.')
        evidence.push(lastError.line.slice(0, 400))
      }
    } else if (ctx.status === 'ready' || ctx.status === 'healthy') {
      sentences.push('The application deployed successfully and is running.')
    } else if (lines.length === 0) {
      sentences.push('No logs yet.')
    } else {
      sentences.push('The application is still working — this summary fills in when it finishes.')
    }
  }

  return { sentences: sentences.filter(Boolean).slice(0, 3), cause, evidence: evidence.slice(0, 3) }
}

export function phraseForPhase(phase: string): string {
  switch (phase) {
    case 'building':
      return 'the build'
    case 'testing':
      return 'the tests'
    case 'packaging':
      return 'packaging'
    case 'deploying':
      return 'the deploy'
    case 'health_check':
      return 'the health check'
    case 'queued':
    case 'pending':
      return 'start-up'
    default:
      return 'the deploy'
  }
}
