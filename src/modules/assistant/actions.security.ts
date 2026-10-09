import { z } from 'zod'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { requireMemberRole } from '../../plugins/auth.js'
import { startActiveRun } from '../pentest/active-runner.js'
import { plannedRequests } from '../pentest/scanners.js'
import { executePassiveRun } from '../pentest/runner.js'
import { assertApproved, planForTarget } from '../pentest/service.js'
import type { AssistantActionTool } from './actions.js'
import { resolveSecurityTarget } from './tools.security.js'
import type { ToolContext } from './tools.js'

/**
 * BURPSUITE Phase 5 — starting a security run from a conversation, behind the
 * N6 approval flow.
 *
 * The rules of actions.ops.ts hold here too: nothing runs when the model asks,
 * `execute` calls the pentest module's own entry points so every gate fires
 * again as the approver, and `prepare` refuses what could only fail.
 *
 * Two tools, because they are two different acts:
 *
 * - `startPassiveSecurityRun` (`write`) reads the specification and files
 *   findings. It sends nothing to the target.
 * - `startActiveSecurityRun` (`dangerous` — an ADMIN approves) sends requests.
 *   The approval card is the run's explicit confirmation, so it states the
 *   target, its URL and how many requests.
 *
 * What a model cannot do through either: name a target that is not already
 * registered and approved (there is no URL parameter), choose which checks run
 * (the whole plan, as the scope allows), or reach production — an active run
 * against a production target is started by a person on the Security page,
 * where the workspace switch and the second confirmation live.
 */

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
})

const needsApproval = (name: string) => async (): Promise<never> => {
  // unreachable: the executor turns a `write`/`dangerous` call into an action request
  throw new Error(`${name} requires approval`)
}

const runInput = z.object({
  target: z.string().min(1).max(200),
  reason: z.string().max(500).optional(),
  /** resolved by `prepare` for the approval card and for `execute` — never supplied by the model */
  targetId: z.string().uuid().optional(),
  targetName: z.string().max(200).optional(),
  baseUrl: z.string().max(2000).optional(),
  environment: z.string().max(40).optional(),
  checks: z.number().int().optional(),
  requests: z.number().int().optional(),
})
type RunInput = z.infer<typeof runInput>

const targetParameters = objectSchema(
  {
    target: { type: 'string', description: 'target name or id from listSecurityTargets — it must already be registered and approved' },
    reason: { type: 'string', description: 'why the run is being started — shown to the approver' },
  },
  ['target'],
)

/** Shared by both tools: the target as it stands, refused unless an admin approved it. */
async function prepareTarget(ctx: ToolContext, input: RunInput) {
  const target = await resolveSecurityTarget(ctx, input.target)
  assertApproved(target)
  return target
}

/** `execute` re-resolves by the id `prepare` pinned: a target renamed in between is still the one that was approved. */
async function approvedTarget(ctx: ToolContext, input: RunInput) {
  await requireMemberRole(ctx.workspaceId, ctx.userId, 'editor')
  const target = await resolveSecurityTarget(ctx, input.targetId ?? input.target)
  assertApproved(target)
  return target
}

const auditRun = (ctx: ToolContext, run: { id: string; mode: string; status: string; summary: unknown }, target: { id: string; name: string; baseUrl: string; environment: string }) =>
  writeAudit({
    workspaceId: ctx.workspaceId,
    actorId: ctx.userId,
    action: 'pentest.run.create',
    resourceType: 'pentest_run',
    resourceId: run.id,
    metadata: { targetId: target.id, targetName: target.name, baseUrl: target.baseUrl, mode: run.mode, environment: target.environment, status: run.status, summary: run.summary, via: 'assistant' },
  })

const startPassiveSecurityRunTool: AssistantActionTool<RunInput> = {
  name: 'startPassiveSecurityRun',
  description:
    'Start a PASSIVE security run of one approved target: it reads the API specification and files what the specification itself proves as findings. ' +
    'It sends nothing to the target. Use the target name from listSecurityTargets. Requires human approval before it runs.',
  risk: 'write',
  input: runInput,
  parameters: targetParameters,
  async prepare(ctx, input) {
    const target = await prepareTarget(ctx, input)
    const plan = await planForTarget(target, 'passive')
    if (plan.checks.length === 0) {
      throw errors.badRequest('empty_plan', `${target.name} has no specification to read, so a passive run would check nothing`)
    }
    return { ...input, targetId: target.id, targetName: target.name, baseUrl: target.baseUrl, environment: target.environment, checks: plan.checks.length }
  },
  propose: (input) => ({
    title: `Run passive security checks on "${input.targetName ?? input.target}"`,
    description:
      `Reads the API specification of ${input.targetName ?? input.target} (${input.environment ?? 'unknown environment'}) and files what it proves as findings — ` +
      `${input.checks ?? 'its'} checks. Nothing is sent to ${input.baseUrl ?? 'the target'}. ${input.reason ?? 'No reason was given.'}`,
  }),
  run: needsApproval('startPassiveSecurityRun'),
  async execute(ctx, input) {
    const target = await approvedTarget(ctx, input)
    const run = await executePassiveRun({ target, userId: ctx.userId, trigger: 'assistant' })
    await auditRun(ctx, run, target)
    const summary = run.summary as { findingsCreated?: number; findingsUpdated?: number } | null
    return {
      summary:
        run.status === 'completed'
          ? `Passive run of "${target.name}" finished: ${summary?.findingsCreated ?? 0} new finding(s), ${summary?.findingsUpdated ?? 0} seen again`
          : `Passive run of "${target.name}" ${run.status}: ${run.error ?? 'no detail'}`,
      result: { id: run.id, status: run.status, mode: run.mode, targetId: target.id, href: `/security/runs/${run.id}`, kind: 'security_run' },
    }
  },
  cite: (input) => (input.targetId ? [{ kind: 'document' as const, label: input.targetName ?? 'security target', href: `/security/targets/${input.targetId}`, resourceId: input.targetId }] : []),
}

const startActiveSecurityRunTool: AssistantActionTool<RunInput> = {
  name: 'startActiveSecurityRun',
  description:
    'Start an ACTIVE security run of one approved, non-production target: it SENDS a small number of unauthenticated GET/HEAD/OPTIONS requests to the target ' +
    '(security headers, CORS, error handling, advertised methods, and whether protected endpoints refuse a request with no credentials). ' +
    'Only offer this when the user has asked for requests to be sent. Requires approval by a workspace ADMIN before anything is sent.',
  risk: 'dangerous',
  input: runInput,
  parameters: targetParameters,
  async prepare(ctx, input) {
    const target = await prepareTarget(ctx, input)
    if (target.environment === 'production') {
      // not a judgement about this run: production has its own switch and its own confirmation, and both are a person's
      throw errors.forbidden(`${target.name} is a production target. An active run against production is started by a person on the Security page, not from a conversation.`)
    }
    const plan = await planForTarget(target, 'safe_active')
    const requests = plannedRequests(plan.checks)
    if (requests === 0) throw errors.badRequest('nothing_to_send', `No check of ${target.name} sends a request within its scope — a passive run covers it`)
    return { ...input, targetId: target.id, targetName: target.name, baseUrl: target.baseUrl, environment: target.environment, checks: plan.checks.length, requests }
  },
  propose: (input) => ({
    title: `SEND security probes to "${input.targetName ?? input.target}"`,
    description:
      `Sends up to ${input.requests ?? 'several'} requests to ${input.baseUrl ?? 'the target'} (${input.environment ?? 'unknown environment'}): unauthenticated GET, HEAD and OPTIONS only, ` +
      `no request body, paced by the target's own rate limit, redirects never followed. Approving this is the confirmation that requests may be sent. ${input.reason ?? 'No reason was given.'}`,
  }),
  run: needsApproval('startActiveSecurityRun'),
  async execute(ctx, input) {
    const target = await approvedTarget(ctx, input)
    // asked again at approval time: the target may have been re-pointed at production since the proposal
    if (target.environment === 'production') throw errors.forbidden(`${target.name} is now a production target — start this run from the Security page`)
    // the approval IS the explicit confirmation `startActiveRun` demands; every other gate is its own
    const run = await startActiveRun({ target, userId: ctx.userId, confirmActive: true, trigger: 'assistant' })
    await auditRun(ctx, run, target)
    return {
      summary: `Active run of "${target.name}" queued — results appear on the run page as each check is answered`,
      result: { id: run.id, status: run.status, mode: run.mode, targetId: target.id, href: `/security/runs/${run.id}`, kind: 'security_run' },
    }
  },
  cite: (input) => (input.targetId ? [{ kind: 'document' as const, label: input.targetName ?? 'security target', href: `/security/targets/${input.targetId}`, resourceId: input.targetId }] : []),
}

export const ASSISTANT_SECURITY_ACTION_TOOLS: AssistantActionTool<never>[] = [
  startPassiveSecurityRunTool,
  startActiveSecurityRunTool,
] as unknown as AssistantActionTool<never>[]
