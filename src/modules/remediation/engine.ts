import { and, eq } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { pino } from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { remediationPolicies } from '../../db/schema/remediation.js'
import { emitEvent } from '../../events/index.js'
import { writeAudit } from '../../lib/audit.js'
import { createRedis } from '../../redis.js'
import { publishRealtimeEvent } from '../../realtime/hub.js'
import { canSend, sendNotification } from '../data-sources/senders.js'
import { loadSource, loadSourceSecrets } from '../data-sources/service.js'
import { awaitCommandResult, issueCommand, type AwaitedResult } from '../infra/command-service.js'
import { lookupPath } from '../workflows/templates.js'
import type { CommandStep, NotifyStep, RemediationStep, StepRecord, VerifyStep } from './schemas.js'
import {
  evaluateGuards,
  finishExecution,
  isActuationHalted,
  recordSkip,
  startExecution,
  type ExecutionRow,
  type NodeRow,
  type PolicyRow,
} from './service.js'

const log = pino({ name: 'remediation-engine', level: config.LOG_LEVEL })

/**
 * PLAN_2 P4 — policy execution.
 *
 *   guards → per-node lock → steps (command | wait | verify | notify) → escalation
 *
 * Two properties this file exists to hold:
 *
 * 1. **Dry-run issues nothing.** A shadow run walks the identical step list and
 *    writes the identical execution log with `wouldIssue` in place of a command
 *    id. There is no second code path to keep in sync (§2.8).
 * 2. **The kill-switch is re-read before every command**, not just at admission.
 *    A long policy — restart, wait 60s, verify, escalate — must stop mid-flight
 *    when an operator pulls the switch, which is what "within one evaluation
 *    cycle" means in practice.
 */

// worker-side singleton — the worker process has no Fastify redis decoration
let engineRedis: Redis | null = null
function redis(): Redis {
  if (!engineRedis) engineRedis = createRedis('remediation-engine')
  return engineRedis
}

export function closeRemediationEngine(): void {
  engineRedis?.disconnect()
  engineRedis = null
}

const nowIso = () => new Date().toISOString()
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export const remediationChannel = (workspaceId: string): string => `remediation:${workspaceId}`

// ---- per-node concurrency lock -----------------------------------------------------------

/**
 * One remediation at a time per host. A DB predicate cannot make "no run is
 * active" atomic across processes, so this is a Redis SET NX with a TTL: a
 * worker that dies releases the node when the TTL lapses rather than wedging it.
 */
const lockKey = (nodeId: string) => `remediation:lock:${nodeId}`

async function acquireLock(r: Redis, nodeId: string, ttlSeconds: number, holder: string): Promise<boolean> {
  const res = await r.set(lockKey(nodeId), holder, 'EX', Math.max(30, ttlSeconds), 'NX')
  return res === 'OK'
}

async function releaseLock(r: Redis, nodeId: string, holder: string): Promise<void> {
  // only the holder clears it — a lapsed TTL may already have handed the node on
  const current = await r.get(lockKey(nodeId)).catch(() => null)
  if (current === holder) await r.del(lockKey(nodeId)).catch(() => {})
}

/** Worst-case wall clock for a step list — the lock TTL, so a crash cannot wedge a node. */
function budgetSeconds(steps: RemediationStep[], escalation: RemediationStep[] | null): number {
  const cost = (step: RemediationStep): number => {
    switch (step.type) {
      case 'wait':
        return step.seconds
      case 'command':
        return step.waitForSeconds
      case 'verify':
        return (step.retries + 1) * (step.waitForSeconds + step.intervalSeconds)
      case 'notify':
        return 30
    }
  }
  const total = [...steps, ...(escalation ?? [])].reduce((sum, step) => sum + cost(step), 0)
  return Math.min(total + 60, 6 * 3600)
}

// ---- step execution -------------------------------------------------------------------------

interface StepContext {
  policy: PolicyRow
  node: NodeRow
  execution: ExecutionRow
  dryRun: boolean
  commandIds: string[]
  trigger: Record<string, unknown>
}

interface StepOutcome {
  ok: boolean
  detail: Record<string, unknown>
}

async function runCommandStep(step: CommandStep, ctx: StepContext): Promise<StepOutcome> {
  if (ctx.dryRun) {
    return { ok: true, detail: { dryRun: true, wouldIssue: { action: step.action, params: step.params ?? {} } } }
  }
  if (await isActuationHalted(ctx.policy.workspaceId)) {
    return { ok: false, detail: { halted: true, reason: 'kill_switch flipped mid-execution' } }
  }
  try {
    // The per-node allowlist still applies: a policy is not a way around §2.4.
    // Dual-control actions have no second approver here, so a policy that names
    // one fails closed with `approval_required` — by design.
    const { row } = await issueCommand({
      redis: redis(),
      workspaceId: ctx.policy.workspaceId,
      nodeId: ctx.node.id,
      action: step.action,
      params: step.params ?? {},
      actor: { type: 'rule', id: ctx.policy.id },
      timeoutMs: step.timeoutMs,
    })
    ctx.commandIds.push(row.id)
    const result = await awaitCommandResult(row.id, step.waitForSeconds)
    return {
      ok: result.status === 'ok',
      detail: {
        commandId: row.id,
        action: step.action,
        status: result.status,
        exitCode: result.exitCode,
        stderr: result.stderr.slice(0, 2000),
      },
    }
  } catch (err) {
    return { ok: false, detail: { action: step.action, error: (err as Error).message } }
  }
}

const expectationHolds = (expect: VerifyStep['expect'], result: AwaitedResult): boolean => {
  if (expect.exitCode !== undefined && result.exitCode !== expect.exitCode) return false
  if (expect.stdoutContains && !result.stdout.includes(expect.stdoutContains)) return false
  if (expect.stdoutMatches) {
    try {
      if (!new RegExp(expect.stdoutMatches).test(result.stdout)) return false
    } catch {
      return false // an invalid pattern fails the verify rather than passing it
    }
  }
  return true
}

async function runVerifyStep(step: VerifyStep, ctx: StepContext): Promise<StepOutcome> {
  if (ctx.dryRun) {
    return { ok: true, detail: { dryRun: true, wouldVerify: { action: step.action, expect: step.expect } } }
  }
  const attempts: Array<Record<string, unknown>> = []
  for (let attempt = 0; attempt <= step.retries; attempt += 1) {
    if (attempt > 0) await sleep(step.intervalSeconds * 1000)
    if (await isActuationHalted(ctx.policy.workspaceId)) {
      return { ok: false, detail: { halted: true, attempts } }
    }
    try {
      const { row } = await issueCommand({
        redis: redis(),
        workspaceId: ctx.policy.workspaceId,
        nodeId: ctx.node.id,
        action: step.action,
        params: step.params ?? {},
        actor: { type: 'rule', id: ctx.policy.id },
      })
      ctx.commandIds.push(row.id)
      const result = await awaitCommandResult(row.id, step.waitForSeconds)
      const passed = result.status === 'ok' && expectationHolds(step.expect, result)
      attempts.push({ commandId: row.id, status: result.status, exitCode: result.exitCode, passed })
      if (passed) return { ok: true, detail: { attempts, stdout: result.stdout.slice(0, 2000) } }
    } catch (err) {
      attempts.push({ error: (err as Error).message })
    }
  }
  return { ok: false, detail: { attempts, expect: step.expect } }
}

/** Notify templates address `{{policy.name}}`, `{{node.name}}`, `{{trigger.*}}`, `{{execution.id}}`. */
const VAR_RE = /\{\{\s*([\w.$-]+)\s*\}\}/g

function renderNotify(template: string, ctx: StepContext): string {
  const scope: Record<string, unknown> = {
    policy: { id: ctx.policy.id, name: ctx.policy.name },
    node: { id: ctx.node.id, name: ctx.node.name, roleTags: ctx.node.roleTags },
    trigger: ctx.trigger,
    execution: { id: ctx.execution.id, dryRun: ctx.dryRun },
  }
  return template.replace(VAR_RE, (_m, path: string) => {
    const value = lookupPath(scope, path)
    if (value === undefined || value === null) return ''
    return typeof value === 'string' ? value : JSON.stringify(value)
  })
}

async function runNotifyStep(step: NotifyStep, ctx: StepContext): Promise<StepOutcome> {
  const text = renderNotify(step.template, ctx)
  // a dry run still renders — an operator reviewing shadow output should see the
  // message body, just not receive it
  if (ctx.dryRun) return { ok: true, detail: { dryRun: true, wouldSend: { sourceId: step.sourceId, text } } }
  try {
    const source = await loadSource(ctx.policy.workspaceId, step.sourceId)
    if (!canSend(source.type)) {
      return { ok: false, detail: { error: `source type "${source.type}" cannot send notifications` } }
    }
    const secrets = await loadSourceSecrets(source.id)
    const detail = await sendNotification(source.type, source.config as Record<string, string>, secrets, {
      subject: step.subject,
      text,
    })
    return { ok: true, detail: { sourceId: source.id, result: detail } }
  } catch (err) {
    return { ok: false, detail: { error: (err as Error).message } }
  }
}

async function runStep(step: RemediationStep, ctx: StepContext): Promise<StepOutcome> {
  switch (step.type) {
    case 'command':
      return runCommandStep(step, ctx)
    case 'verify':
      return runVerifyStep(step, ctx)
    case 'notify':
      return runNotifyStep(step, ctx)
    case 'wait':
      // a shadow run must not hold a worker slot for an hour to prove it can wait
      if (!ctx.dryRun) await sleep(step.seconds * 1000)
      return { ok: true, detail: { seconds: step.seconds, skipped: ctx.dryRun } }
  }
}

// ---- policy execution -------------------------------------------------------------------------

export interface ExecutePolicyArgs {
  policy: PolicyRow
  node: NodeRow
  trigger: Record<string, unknown>
  /** force shadow mode for one run even when the policy is live */
  dryRunOverride?: boolean
}

/**
 * Run one policy against one node. Never throws: a failure ends in the execution
 * row, the same way a workflow run owns its own errors (NFR 7.3).
 */
export async function executePolicy(args: ExecutePolicyArgs): Promise<ExecutionRow> {
  const { policy, node } = args
  const dryRun = args.dryRunOverride ?? policy.dryRun
  const r = redis()

  const verdict = await evaluateGuards(policy, node)
  if (!verdict.allowed) {
    const row = await recordSkip({
      workspaceId: policy.workspaceId,
      policyId: policy.id,
      nodeId: node.id,
      dryRun,
      trigger: args.trigger,
      reason: verdict.reason,
    })
    await publish(r, policy.workspaceId, 'skipped', row, verdict.reason)
    return row
  }

  const steps = policy.steps as RemediationStep[]
  const escalation = (policy.escalation as RemediationStep[] | null) ?? null
  const holder = `${process.pid}:${Date.now()}`
  // shadow runs issue nothing, so they never contend for the host
  const locked = dryRun || (await acquireLock(r, node.id, budgetSeconds(steps, escalation), holder))
  if (!locked) {
    const row = await recordSkip({
      workspaceId: policy.workspaceId,
      policyId: policy.id,
      nodeId: node.id,
      dryRun,
      trigger: args.trigger,
      reason: 'concurrent_execution: another remediation holds this node',
    })
    await publish(r, policy.workspaceId, 'skipped', row, row.skipReason)
    return row
  }

  const execution = await startExecution({
    workspaceId: policy.workspaceId,
    policyId: policy.id,
    nodeId: node.id,
    dryRun,
    trigger: args.trigger,
  })
  await publish(r, policy.workspaceId, 'started', execution)
  await writeAudit({
    workspaceId: policy.workspaceId,
    actorId: null,
    action: 'remediation.execute',
    resourceType: 'node',
    resourceId: node.id,
    metadata: { policyId: policy.id, executionId: execution.id, dryRun, trigger: args.trigger },
  })

  const ctx: StepContext = { policy, node, execution, dryRun, commandIds: [], trigger: args.trigger }
  const records: StepRecord[] = []
  let status: ExecutionRow['status'] = 'succeeded'
  let error: string | null = null

  const runBranch = async (list: RemediationStep[], branch: 'main' | 'escalation'): Promise<'ok' | 'stop' | 'escalate'> => {
    for (const [index, step] of list.entries()) {
      const startedAt = nowIso()
      let outcome: StepOutcome
      try {
        outcome = await runStep(step, ctx)
      } catch (err) {
        outcome = { ok: false, detail: { error: (err as Error).message } }
      }
      records.push({
        index,
        type: step.type,
        status: outcome.ok ? 'succeeded' : 'failed',
        branch,
        detail: outcome.detail,
        startedAt,
        finishedAt: nowIso(),
      })
      if (outcome.ok) continue
      error = `step ${index} (${step.type}) failed`
      // `wait` has no onFailure — it cannot fail, but the switch must stay total
      const policyOnFailure = step.type === 'wait' ? 'stop' : step.onFailure
      if (policyOnFailure === 'continue') continue
      if (policyOnFailure === 'stop') return 'stop'
      return 'escalate'
    }
    return 'ok'
  }

  try {
    const outcome = await runBranch(steps, 'main')
    if (outcome === 'stop') {
      status = 'failed'
    } else if (outcome === 'escalate') {
      if (!escalation || escalation.length === 0) {
        status = 'failed'
        error = `${error ?? 'step failed'} (no escalation configured)`
      } else {
        const escalated = await runBranch(escalation, 'escalation')
        status = escalated === 'ok' ? 'escalated' : 'failed'
      }
    }
  } catch (err) {
    status = 'failed'
    error = (err as Error).message
    log.error({ err: error, policyId: policy.id, nodeId: node.id }, 'remediation execution escaped')
  } finally {
    if (!dryRun) await releaseLock(r, node.id, holder)
  }

  const finished =
    (await finishExecution(execution.id, {
      status,
      steps: records,
      commandIds: ctx.commandIds,
      error: status === 'succeeded' ? null : error,
    })) ?? execution

  if (!dryRun) {
    await db
      .update(remediationPolicies)
      .set({ lastTriggeredAt: nowIso() })
      .where(and(eq(remediationPolicies.id, policy.id), eq(remediationPolicies.workspaceId, policy.workspaceId)))
  }
  await publish(r, policy.workspaceId, 'finished', finished, error ?? undefined)
  emitEvent({
    workspaceId: policy.workspaceId,
    kind: `remediation.${status}`,
    resourceType: 'remediation_policy',
    resourceId: policy.id,
    payload: { executionId: finished.id, nodeId: node.id, dryRun, commandIds: ctx.commandIds, error },
  })
  return finished
}

async function publish(
  r: Redis,
  workspaceId: string,
  type: string,
  execution: ExecutionRow,
  note?: string | null,
): Promise<void> {
  await publishRealtimeEvent(
    r,
    remediationChannel(workspaceId),
    {
      type,
      executionId: execution.id,
      policyId: execution.policyId,
      nodeId: execution.nodeId,
      status: execution.status,
      dryRun: execution.dryRun,
      startedAt: execution.startedAt,
      finishedAt: execution.finishedAt,
      note: note ?? null,
    },
    type,
  ).catch(() => {})
}
