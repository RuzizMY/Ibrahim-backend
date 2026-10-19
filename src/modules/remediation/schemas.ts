import { CronExpressionParser } from 'cron-parser'
import { z } from 'zod'
import { conditionSchema } from '../alerts/schemas.js'
import { COMMAND_ACTIONS, commandParamsByAction, type CommandAction } from '../infra/protocol.js'

/**
 * PLAN_2 P4 entity shapes. A policy is: **trigger** (what fires it) →
 * **target** (which nodes) → **steps** (what to do) → **escalation** (what to do
 * when a step fails). Guards live on the policy row, not in the step list, so a
 * malformed step can never bypass a rate limit.
 */

// ---- trigger ---------------------------------------------------------------------------

const isValidCron = (cron: string): boolean => {
  try {
    CronExpressionParser.parse(cron)
    return true
  } catch {
    return false
  }
}

export const triggerSchema = z.discriminatedUnion('kind', [
  /**
   * Fires when an existing alert rule transitions. Reuses the shipped evaluator
   * wholesale — the policy adds actuation to a rule that already notifies.
   */
  z.object({
    kind: z.literal('alert'),
    alertRuleId: z.string().uuid(),
    on: z.enum(['fired', 'resolved']).default('fired'),
  }),
  /**
   * Standalone condition on a repeatable schedule. `condition` is the alert
   * module's own shape (§P4: "reuse alerts/evaluator.ts conditions"), so
   * metric/es/sql/http all work without a second query layer.
   */
  z.object({
    kind: z.literal('metric'),
    condition: conditionSchema,
  }),
  /**
   * Fires on a cron, unconditionally — routine host maintenance (nightly image prune)
   * rather than a reaction to a breach. The guards still apply to every run.
   */
  z.object({
    kind: z.literal('schedule'),
    // refined on the field, not the object: discriminatedUnion members must stay plain objects
    cron: z.string().min(1).max(100).refine(isValidCron, 'invalid cron expression'),
    timezone: z.string().min(1).max(64).default('UTC'),
  }),
  /** Operator-run only — no scheduler entry, no automatic firing. */
  z.object({ kind: z.literal('manual') }),
])
export type RemediationTrigger = z.infer<typeof triggerSchema>

// ---- target ----------------------------------------------------------------------------

export const targetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('node'), nodeIds: z.array(z.string().uuid()).min(1).max(200) }),
  z.object({ kind: z.literal('roleTag'), tags: z.array(z.string().min(1).max(64)).min(1).max(20) }),
  /** every enrolled node in the workspace — still capped by `maxNodes` */
  z.object({ kind: z.literal('all') }),
])
export type RemediationTarget = z.infer<typeof targetSchema>

/** Maintenance-window scope is the same selector, so one matcher serves both. */
export const scopeSchema = targetSchema
export type MaintenanceScope = z.infer<typeof scopeSchema>

// ---- steps -----------------------------------------------------------------------------

/**
 * Excluded from policy steps:
 * - `logs` streams and never posts a result, so a policy could never observe it;
 * - `file-fetch` / `file-push` carry a presigned URL minted per transfer, which a
 *   stored step cannot produce and would only ever hold as an expired string;
 * - `terminal-open` binds to a live operator session — an unattended policy has
 *   no one on the other end of the pty.
 *
 * Everything else in the action set is fair game: the per-node allowlist, not this
 * enum, decides what a given host will accept.
 */
const NON_STEP_ACTIONS = ['logs', 'file-fetch', 'file-push', 'terminal-open'] as const
type NonStepAction = (typeof NON_STEP_ACTIONS)[number]
export const STEP_ACTIONS = COMMAND_ACTIONS.filter(
  (a) => !NON_STEP_ACTIONS.includes(a as NonStepAction),
) as Exclude<CommandAction, NonStepAction>[]

/** Read-only actions a verify step may use — a verify must never mutate the host. */
export const VERIFY_ACTIONS = ['service-status', 'file-read', 'collect'] as const

const onFailure = z.enum(['stop', 'continue', 'escalate']).default('escalate')

const commandStepSchema = z.object({
  type: z.literal('command'),
  action: z.enum(STEP_ACTIONS as [Exclude<CommandAction, NonStepAction>, ...Exclude<CommandAction, NonStepAction>[]]),
  params: z.unknown().optional(),
  timeoutMs: z.number().int().min(1000).max(600_000).optional(),
  /** seconds to wait for the agent's result before the step counts as failed */
  waitForSeconds: z.number().int().min(1).max(600).default(60),
  onFailure,
})

const waitStepSchema = z.object({
  type: z.literal('wait'),
  seconds: z.number().int().min(1).max(3600),
})

const verifyStepSchema = z.object({
  type: z.literal('verify'),
  action: z.enum(VERIFY_ACTIONS),
  params: z.unknown().optional(),
  /** all present clauses must hold; an empty expect passes on any successful result */
  expect: z
    .object({
      stdoutContains: z.string().min(1).max(500).optional(),
      stdoutMatches: z.string().min(1).max(500).optional(),
      exitCode: z.number().int().min(-256).max(256).optional(),
    })
    .default({}),
  /** re-issue the check this many extra times before giving up */
  retries: z.number().int().min(0).max(10).default(3),
  intervalSeconds: z.number().int().min(1).max(300).default(5),
  waitForSeconds: z.number().int().min(1).max(600).default(30),
  onFailure,
})

const notifyStepSchema = z.object({
  type: z.literal('notify'),
  /** an email_smtp / resend / telegram data source */
  sourceId: z.string().uuid(),
  subject: z.string().max(500).default('Ibrahim remediation'),
  /** {{policy.name}} {{node.name}} {{trigger.kind}} {{execution.id}} */
  template: z.string().min(1).max(20_000),
  /** a notify failure must not abort a remediation — default is to carry on */
  onFailure: z.enum(['stop', 'continue', 'escalate']).default('continue'),
})

export const stepSchema = z.discriminatedUnion('type', [
  commandStepSchema,
  waitStepSchema,
  verifyStepSchema,
  notifyStepSchema,
])
export type RemediationStep = z.infer<typeof stepSchema>
export type CommandStep = z.infer<typeof commandStepSchema>
export type VerifyStep = z.infer<typeof verifyStepSchema>
export type NotifyStep = z.infer<typeof notifyStepSchema>

/** Params must satisfy the action's own protocol schema — the same check the route does. */
const validateStepParams = (steps: RemediationStep[], ctx: z.RefinementCtx): void => {
  steps.forEach((step, index) => {
    if (step.type !== 'command' && step.type !== 'verify') return
    const parsed = commandParamsByAction[step.action].safeParse(step.params ?? {})
    if (parsed.success) return
    for (const issue of parsed.error.issues) {
      ctx.addIssue({ ...issue, path: [index, 'params', ...issue.path] })
    }
  })
}

const stepListSchema = z.array(stepSchema).min(1).max(20).superRefine(validateStepParams)

// ---- policy ----------------------------------------------------------------------------

export const createPolicySchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(2000).default(''),
  enabled: z.boolean().default(true),
  /** shadow by default (§6.5) — an operator opts into real actuation */
  dryRun: z.boolean().default(true),
  trigger: triggerSchema,
  target: targetSchema,
  steps: stepListSchema,
  escalation: z.array(stepSchema).max(20).superRefine(validateStepParams).nullable().default(null),
  cooldownSeconds: z.number().int().min(0).max(86_400).default(300),
  maxPerWindow: z.number().int().min(1).max(1000).default(3),
  windowSeconds: z.number().int().min(60).max(604_800).default(3600),
  maxNodes: z.number().int().min(1).max(200).default(1),
})
export type CreatePolicyInput = z.infer<typeof createPolicySchema>

export const patchPolicySchema = createPolicySchema.partial()

export const runPolicyBodySchema = z
  .object({
    /** restrict this one run to a single node; must still match the policy target */
    nodeId: z.string().uuid().optional(),
    /** force shadow mode for a trial run even when the policy is live */
    dryRun: z.boolean().optional(),
  })
  .default({})

// ---- settings / maintenance ------------------------------------------------------------

export const settingsSchema = z.object({
  killSwitch: z.boolean(),
  reason: z.string().max(500).optional(),
})

export const createWindowSchema = z.object({
  name: z.string().min(1).max(120),
  enabled: z.boolean().default(true),
  scope: scopeSchema.default({ kind: 'all' }),
  cron: z.string().min(1).max(100),
  timezone: z.string().min(1).max(64).default('UTC'),
  durationSeconds: z.number().int().min(60).max(604_800),
})

export const patchWindowSchema = createWindowSchema.partial()

// ---- step record (execution log) --------------------------------------------------------

export interface StepRecord {
  index: number
  type: RemediationStep['type']
  status: 'succeeded' | 'failed' | 'skipped'
  /** which branch it belongs to — the escalation log is inlined, not a second row */
  branch: 'main' | 'escalation'
  detail: Record<string, unknown>
  startedAt: string
  finishedAt: string
}
