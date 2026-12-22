import { and, desc, eq, isNull, or } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { db } from '../../db/index.js'
import { appFailureRules, appFailures, applications } from '../../db/schema/applications.js'
import { publishRealtimeEvent } from '../../realtime/hub.js'
import { createRedis } from '../../redis.js'
import {
  BUILTIN_FAILURE_RULES,
  fillCopy,
  UNKNOWN_CAUSE,
  type FailureAutofix,
  type FailureCopy,
  type FailureMatcher,
  type FailureSource,
} from './explain.rules.js'
import { loadLogs, logTail, phraseForPhase, type LogLine } from './logs.js'

/**
 * PLAN_6 A3 — the failure classifier (§14).
 *
 * A beginner must never meet a stack trace first. This file turns one terminal
 * failure into WHAT happened, WHY it happened and WHAT TO DO — from a seeded
 * rule catalog, deterministically, with no model in the path. An unmatched
 * failure degrades honestly ("failed during the build" + the log tail) rather
 * than inventing a cause, because a confident wrong explanation costs the user
 * more time than no explanation at all.
 *
 * It writes `app_failures` and publishes on the app channel. It imports NEITHER
 * the runners nor `provision.ts`: the autofix executor lives in `autofix.ts`,
 * so the timeline → explain path stays a leaf.
 */

export type AppFailureRow = typeof appFailures.$inferSelect

let explainRedis: Redis | null = null
function redis(): Redis {
  if (!explainRedis) explainRedis = createRedis('app-explain')
  return explainRedis
}

export function closeExplain(): void {
  explainRedis?.disconnect()
  explainRedis = null
}

// ---- rule loading -------------------------------------------------------------------------

interface LoadedRule {
  id: string | null
  cause: string
  priority: number
  confidence: number
  matcher: FailureMatcher
  copy: FailureCopy
  autofix: FailureAutofix | null
}

const IN_CODE_RULES: LoadedRule[] = BUILTIN_FAILURE_RULES.map((rule) => ({
  id: null,
  cause: rule.cause,
  priority: rule.priority,
  confidence: rule.confidence,
  matcher: rule.matcher,
  copy: rule.copy,
  autofix: rule.autofix,
}))

/**
 * Catalog for one workspace: its own rows override builtin rows of the same
 * cause, and the in-code catalog backs both up. The code copy is not a
 * duplicate of the seed — it is what keeps classification working in a worker
 * that boots before the seed ran, or against a database the seed never reached.
 */
export async function loadFailureRules(workspaceId: string): Promise<LoadedRule[]> {
  let rows: (typeof appFailureRules.$inferSelect)[] = []
  try {
    rows = await db
      .select()
      .from(appFailureRules)
      .where(
        and(
          eq(appFailureRules.enabled, true),
          or(isNull(appFailureRules.workspaceId), eq(appFailureRules.workspaceId, workspaceId)),
        ),
      )
  } catch {
    return IN_CODE_RULES
  }

  const byCause = new Map<string, LoadedRule>()
  for (const rule of IN_CODE_RULES) byCause.set(rule.cause, rule)
  for (const row of rows.sort((a, b) => (a.workspaceId === null ? -1 : 1) - (b.workspaceId === null ? -1 : 1))) {
    const matcher = row.matcher as FailureMatcher
    if (!matcher?.pattern) continue
    const copy = row.copy as FailureCopy
    byCause.set(row.cause, {
      id: row.id,
      cause: row.cause,
      priority: row.priority,
      // a DB row carries no confidence column: keep the builtin's when we know it
      confidence: byCause.get(row.cause)?.confidence ?? 70,
      matcher,
      copy,
      autofix: (row.autofix as FailureAutofix | null) ?? null,
    })
  }
  return [...byCause.values()].sort((a, b) => b.priority - a.priority)
}

/**
 * Seed the catalog as rows so a new cause ships as data and a workspace can
 * edit one. Idempotent: builtin rows are upserted on (workspace_id IS NULL,
 * cause), and a workspace's own override is a different row entirely.
 */
export async function seedBuiltinFailureRules(): Promise<void> {
  try {
    const existing = await db
      .select({ cause: appFailureRules.cause })
      .from(appFailureRules)
      .where(isNull(appFailureRules.workspaceId))
    const known = new Set(existing.map((r) => r.cause))
    const missing = BUILTIN_FAILURE_RULES.filter((rule) => !known.has(rule.cause))
    if (missing.length === 0) return
    await db
      .insert(appFailureRules)
      .values(
        missing.map((rule) => ({
          workspaceId: null,
          cause: rule.cause,
          matcher: rule.matcher,
          copy: rule.copy,
          autofix: rule.autofix,
          priority: rule.priority,
          builtin: true,
        })),
      )
      // two API instances booting together both pass the check above; the
      // partial unique index on (cause) WHERE workspace_id IS NULL settles it
      .onConflictDoNothing()
  } catch {
    // the in-code catalog still classifies; a failed seed must not fail boot
  }
}

// ---- classification -----------------------------------------------------------------------

export interface ClassifyInput {
  workspaceId: string
  appId: string
  deploymentId?: string | null
  runId?: string | null
  environmentId?: string | null
  /** §33 phase the failure landed in */
  phase?: string
  source?: FailureSource
  /** the runner's own error string, if it had one */
  error?: string | null
}

export interface Explanation {
  cause: string
  what: string
  why: string
  fixText: string
  fix: (FailureAutofix & { params: Record<string, string | number | boolean> }) | null
  confidence: number
  ruleId: string | null
  logTail: string[]
}

const PORT_CAUSE = 'port_mismatch'

/** Evidence the rules match against: log tail + runner error + exit codes. */
interface Evidence {
  text: string
  lines: LogLine[]
  exitCodes: number[]
  tail: string[]
}

async function gatherEvidence(input: ClassifyInput): Promise<Evidence> {
  const loaded = await loadLogs({
    workspaceId: input.workspaceId,
    runId: input.runId ?? null,
    deploymentId: input.deploymentId ?? null,
    limit: 2000,
  })
  const tail = logTail(loaded.lines, 120)
  return {
    text: [...tail, input.error ?? '', loaded.error ?? ''].filter(Boolean).join('\n'),
    lines: loaded.lines,
    exitCodes: loaded.exitCodes,
    tail: tail.slice(-40),
  }
}

/**
 * Match the catalog against the evidence. The first rule to fire at the highest
 * priority wins — which is why specific causes outrank generic ones in the
 * catalog, and why `port_mismatch` verifies the captured port really differs
 * from the configured one before claiming a mismatch.
 */
export async function explain(input: ClassifyInput, configuredPort?: number | null): Promise<Explanation> {
  const evidence = await gatherEvidence(input)
  const rules = await loadFailureRules(input.workspaceId)

  for (const rule of rules) {
    if (rule.matcher.phases?.length && input.phase && !rule.matcher.phases.includes(input.phase as never)) continue
    if (rule.matcher.sources?.length && input.source && !rule.matcher.sources.includes(input.source)) continue

    const byExitCode = rule.matcher.exitCodes?.some((code) => evidence.exitCodes.includes(code)) ?? false
    let match: RegExpMatchArray | null = null
    try {
      match = evidence.text.match(new RegExp(rule.matcher.pattern, rule.matcher.flags ?? ''))
    } catch {
      continue // a user-authored rule with a broken regex skips, it does not throw
    }
    if (!match && !byExitCode) continue

    if (rule.cause === PORT_CAUSE) {
      const found = Number(match?.slice(1).find((v) => v !== undefined) ?? NaN)
      // no configured port, or the app is on the right one → this is not the cause
      if (!Number.isFinite(found) || !configuredPort || found === configuredPort) continue
    }

    const params: Record<string, string | number | boolean> = { ...(rule.autofix?.params ?? {}) }
    const captured = match?.slice(1).find((v) => v !== undefined)
    if (rule.autofix?.action === 'add_env_var' && captured) params.key = captured
    if (rule.autofix?.action === 'change_port' && captured) params.port = Number(captured)

    return {
      cause: rule.cause,
      what: fillCopy(rule.copy.what, match),
      why: fillCopy(rule.copy.why, match),
      fixText: fillCopy(rule.copy.fixText, match),
      fix: rule.autofix ? { ...rule.autofix, label: fillCopy(rule.autofix.label, match), params } : null,
      // an exit-code-only match is real but less specific than a text match
      confidence: match ? rule.confidence : Math.min(rule.confidence, 70),
      ruleId: rule.id,
      logTail: evidence.tail,
    }
  }

  // §14 honest degradation — state the phase, show the tail, claim nothing else
  return {
    cause: UNKNOWN_CAUSE,
    what: `Deployment failed during ${phraseForPhase(input.phase ?? 'failed')}.`,
    why: 'The platform does not recognise this error yet, so the raw output is shown instead of a guess.',
    fixText: 'Read the log below — the first error line is usually the real cause.',
    fix: { action: 'retry', target: 'deployment', params: {}, label: 'Try again', needs: [] },
    confidence: 0,
    ruleId: null,
    logTail: evidence.tail,
  }
}

// ---- persistence --------------------------------------------------------------------------

/** One explanation per attempt: a re-classify updates the row, never duplicates it. */
async function findAttemptFailure(input: ClassifyInput): Promise<AppFailureRow | null> {
  const key = input.deploymentId
    ? eq(appFailures.deploymentId, input.deploymentId)
    : input.runId
      ? eq(appFailures.runId, input.runId)
      : null
  if (!key) return null
  const [row] = await db
    .select()
    .from(appFailures)
    .where(and(eq(appFailures.appId, input.appId), key))
    .limit(1)
  return row ?? null
}

/**
 * Classify one terminal failure and store the explanation. Never throws: the
 * timeline calls it, and a classifier that can break a deploy is worse than no
 * classifier.
 */
export async function classifyFailure(input: ClassifyInput): Promise<AppFailureRow | null> {
  try {
    const [app] = await db.select().from(applications).where(eq(applications.id, input.appId)).limit(1)
    const configuredPort = ((app?.config ?? {}) as { port?: number | null }).port ?? null
    const explanation = await explain(input, configuredPort)

    const values = {
      workspaceId: input.workspaceId,
      appId: input.appId,
      deploymentId: input.deploymentId ?? null,
      runId: input.runId ?? null,
      environmentId: input.environmentId ?? null,
      cause: explanation.cause,
      ruleId: explanation.ruleId,
      source: (input.source ?? 'unknown') as FailureSource,
      phase: (input.phase ?? 'failed') as 'failed',
      what: explanation.what,
      why: explanation.why,
      fix: explanation.fix
        ? { ...explanation.fix, text: explanation.fixText }
        : { text: explanation.fixText, action: null },
      confidence: explanation.confidence,
      logTail: explanation.logTail,
    }

    const existing = await findAttemptFailure(input)
    const [row] = existing
      ? await db.update(appFailures).set(values).where(eq(appFailures.id, existing.id)).returning()
      : await db.insert(appFailures).values(values).returning()
    if (!row) return null

    void publishRealtimeEvent(redis(), `app:${row.appId}`, serializeFailure(row), 'failure').catch(() => {})
    return row
  } catch {
    return null
  }
}

/** The seam the timeline calls on a terminal failure event. */
export async function classifyFromEvent(event: {
  workspaceId: string
  appId: string
  deploymentId: string | null
  runId: string | null
  environmentId: string | null
  phase: string
  message: string
}): Promise<void> {
  if (event.phase !== 'failed') return
  await classifyFailure({
    workspaceId: event.workspaceId,
    appId: event.appId,
    deploymentId: event.deploymentId,
    runId: event.runId,
    environmentId: event.environmentId,
    // the deploy-side phase is not on the event once it terminates; the source
    // is, and it is what decides which log stream the evidence comes from
    phase: event.deploymentId ? 'deploying' : 'building',
    source: event.deploymentId ? 'deployment' : 'pipeline',
    error: event.message || null,
  })
}

// ---- reads --------------------------------------------------------------------------------

export const serializeFailure = (row: AppFailureRow) => ({
  id: row.id,
  appId: row.appId,
  deploymentId: row.deploymentId,
  runId: row.runId,
  environmentId: row.environmentId,
  cause: row.cause,
  source: row.source,
  phase: row.phase,
  what: row.what,
  why: row.why,
  fix: row.fix as
    | ({ action: string | null; target?: string; params?: Record<string, unknown>; label?: string; needs?: string[]; text: string })
    | null,
  confidence: row.confidence,
  logTail: (row.logTail as string[]) ?? [],
  resolvedBy: row.resolvedBy,
  resolvedAt: row.resolvedAt,
  createdAt: row.createdAt,
})

export async function listFailures(workspaceId: string, appId: string, limit = 20): Promise<AppFailureRow[]> {
  return db
    .select()
    .from(appFailures)
    .where(and(eq(appFailures.workspaceId, workspaceId), eq(appFailures.appId, appId)))
    .orderBy(desc(appFailures.createdAt))
    .limit(Math.min(Math.max(limit, 1), 100))
}

export async function loadFailure(workspaceId: string, appId: string, failureId: string): Promise<AppFailureRow | null> {
  const [row] = await db
    .select()
    .from(appFailures)
    .where(
      and(eq(appFailures.id, failureId), eq(appFailures.appId, appId), eq(appFailures.workspaceId, workspaceId)),
    )
    .limit(1)
  return row ?? null
}

/**
 * The failure for one attempt. `ref` is a deployment id, a run id or a failure
 * id — the UI links from all three and should not have to know which it holds.
 */
export async function findFailureByRef(
  workspaceId: string,
  appId: string,
  ref: string,
): Promise<AppFailureRow | null> {
  const [row] = await db
    .select()
    .from(appFailures)
    .where(
      and(
        eq(appFailures.workspaceId, workspaceId),
        eq(appFailures.appId, appId),
        or(eq(appFailures.deploymentId, ref), eq(appFailures.runId, ref), eq(appFailures.id, ref))!,
      ),
    )
    .orderBy(desc(appFailures.createdAt))
    .limit(1)
  return row ?? null
}
