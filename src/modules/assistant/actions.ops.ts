import { and, eq, ilike } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { alertRules, applications, projects, remediationPolicies } from '../../db/schema.js'
import { errors } from '../../lib/errors.js'
import { acknowledgeAlert, silenceAlert } from '../alerts/instance-actions.js'
import { loadAlert } from '../alerts/service.js'
import { previewRollback, rollbackDeployment } from '../deployments/rollback.js'
import { loadNode } from '../infra/service.js'
import { retryPipelineRun } from '../pipelines/retry.js'
import { loadProject, loadRun as loadPipelineRun } from '../pipelines/service.js'
import { applySuggestion, pipelineSuggestions } from '../ci-insights/suggestions.js'
import { resolveProject } from './tools.pipelines.js'
import { runPolicyNow } from '../remediation/manual.js'
import { getSettings as remediationSettings, loadPolicy } from '../remediation/service.js'
import { compileWorkflow } from '../workflows/compile.js'
import { retryWorkflowRun } from '../workflows/retry.js'
import { loadRunByIdOnly, loadWorkflow } from '../workflows/service.js'
import { actionRedis } from './action-redis.js'
import type { AssistantActionTool } from './actions.js'
import type { ToolContext } from './tools.js'

/**
 * `docs/AI_ASSISTANT_TOOLS.md` §7 — the operational writes, behind the N6 approval flow.
 *
 * The first nine write tools CREATE things. These six ACT on things that already exist:
 * acknowledge or silence an alert, re-run a workflow or a build, roll a deployment back,
 * run an Auto-Fix policy. They are the actions an investigation ends in, and without them
 * the assistant could say "roll this back" and then had to leave the person to go and find
 * the button.
 *
 * Three rules hold for every tool here:
 *
 *  1. **Nothing runs when the model asks.** The executor turns the call into an
 *     `assistant_action_requests` row. `run` is unreachable.
 *  2. **`execute` is the owning module's own function** — the one its HTTP route calls
 *     (`alerts/instance-actions.ts`, `workflows/retry.ts`, `pipelines/retry.ts`,
 *     `deployments/rollback.ts`, `remediation/manual.ts`). So the role gate, the state
 *     check, the audit row and every engine guard fire again, as the approver, at
 *     approval time. There is no second implementation of any of them.
 *  3. **`prepare` refuses what could only fail** and names the subject for the approval
 *     card — an alert already resolved, a run still in flight, a deployment with nothing
 *     to roll back to. It reads; it never changes anything.
 *
 * What is deliberately still absent: anything on the agent command channel, anything at
 * the Cloudflare edge, any cloud write. `runAutoFixPolicy` is not the way around the first
 * of those — it enqueues a policy a human already wrote and an admin approves, and the
 * engine's kill switch, maintenance windows, cooldown and rate window all still decide.
 */

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
})

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const actor = (ctx: ToolContext) => ({ workspaceId: ctx.workspaceId, userId: ctx.userId })
const needsApproval = (name: string) => async (): Promise<never> => {
  // unreachable: the executor turns a `write`/`dangerous` call into an action request
  throw new Error(`${name} requires approval`)
}

/** The rule's name for an approval card — correlation only, so a deleted rule degrades to null. */
async function ruleNameOf(workspaceId: string, ruleId: string): Promise<string | null> {
  const [row] = await db
    .select({ name: alertRules.name })
    .from(alertRules)
    .where(and(eq(alertRules.id, ruleId), eq(alertRules.workspaceId, workspaceId)))
    .limit(1)
  return row?.name ?? null
}

// ---- alerts ----------------------------------------------------------------------------------

const acknowledgeAlertInput = z.object({
  alertId: z.string().uuid(),
  reason: z.string().max(500).optional(),
  /** resolved by `prepare` for the approval card — never supplied by the model */
  ruleName: z.string().max(200).nullable().optional(),
})
type AcknowledgeAlertInput = z.infer<typeof acknowledgeAlertInput>

const acknowledgeAlertTool: AssistantActionTool<AcknowledgeAlertInput> = {
  name: 'acknowledgeAlert',
  description:
    'Acknowledge one active alert: marks it as being handled by the approver and cancels its escalation timer, so nobody further up the ' +
    'chain is paged. It does NOT resolve the alert and does not stop the rule evaluating. Use the alert id from listAlerts or getAlert. ' +
    'Requires human approval before it runs.',
  risk: 'write',
  input: acknowledgeAlertInput,
  parameters: objectSchema(
    {
      alertId: { type: 'string', description: 'id of the alert (from listAlerts or getAlert)' },
      reason: { type: 'string', description: 'why it is being acknowledged — shown to the approver' },
    },
    ['alertId'],
  ),
  async prepare(ctx, input) {
    const alert = await loadAlert(ctx.workspaceId, input.alertId)
    if (alert.status !== 'active') {
      throw errors.conflict('invalid_transition', `Alert is already ${alert.status} — there is nothing to acknowledge`)
    }
    return { ...input, ruleName: await ruleNameOf(ctx.workspaceId, alert.ruleId) }
  },
  propose: (input) => ({
    title: `Acknowledge alert${input.ruleName ? ` "${input.ruleName}"` : ` ${input.alertId}`}`,
    description:
      'Marks the alert as acknowledged by whoever approves this and cancels its escalation timer. The alert stays open and the rule keeps ' +
      `evaluating. ${input.reason ?? 'No reason was given.'}`,
  }),
  run: needsApproval('acknowledgeAlert'),
  async execute(ctx, input) {
    const row = await acknowledgeAlert(actor(ctx), actionRedis(), input.alertId)
    return {
      summary: `Acknowledged alert${input.ruleName ? ` "${input.ruleName}"` : ''}`,
      result: { id: row.id, status: row.status, acknowledgedAt: row.acknowledgedAt, kind: 'alert' },
    }
  },
  cite: (input) => [{ kind: 'alert' as const, label: input.ruleName ?? 'alert', href: '/alerts', resourceId: input.alertId }],
}

const DURATION_RE = /^(\d{1,4})(m|h|d)$/
const DURATION_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const
/** A week. A silence longer than that is a disabled rule wearing a disguise — disable the rule. */
const MAX_SILENCE_MS = 7 * 86_400_000

const silenceMs = (duration: string): number => {
  const m = DURATION_RE.exec(duration)
  if (!m) return Number.NaN
  return Number(m[1]) * DURATION_MS[m[2] as keyof typeof DURATION_MS]
}

const silenceAlertInput = z.object({
  alertId: z.string().uuid(),
  duration: z
    .string()
    .regex(DURATION_RE, 'use a duration like 30m, 2h or 1d')
    .refine((d) => silenceMs(d) > 0 && silenceMs(d) <= MAX_SILENCE_MS, 'a silence lasts between 1 minute and 7 days'),
  reason: z.string().max(500).optional(),
  ruleName: z.string().max(200).nullable().optional(),
})
type SilenceAlertInput = z.infer<typeof silenceAlertInput>

const silenceAlertTool: AssistantActionTool<SilenceAlertInput> = {
  name: 'silenceAlert',
  description:
    'Silence one alert for a while: notifications for it stop until the silence expires, then resume by themselves. The rule keeps ' +
    'evaluating and the alert stays open — this hides the noise, it does not fix or resolve anything. Give a duration (30m, 2h, 1d; at most 7d). ' +
    'Requires human approval before it runs.',
  risk: 'write',
  input: silenceAlertInput,
  parameters: objectSchema(
    {
      alertId: { type: 'string', description: 'id of the alert (from listAlerts or getAlert)' },
      duration: { type: 'string', description: 'how long to silence it for: 30m, 2h, 1d — at most 7d' },
      reason: { type: 'string', description: 'why it is being silenced — shown to the approver' },
    },
    ['alertId', 'duration'],
  ),
  async prepare(ctx, input) {
    const alert = await loadAlert(ctx.workspaceId, input.alertId)
    if (alert.status === 'resolved') {
      throw errors.conflict('invalid_transition', 'Alert is already resolved — there is nothing to silence')
    }
    return { ...input, ruleName: await ruleNameOf(ctx.workspaceId, alert.ruleId) }
  },
  propose: (input) => ({
    title: `Silence alert${input.ruleName ? ` "${input.ruleName}"` : ` ${input.alertId}`} for ${input.duration}`,
    description:
      `Suppresses notifications for this alert for ${input.duration}, counted from the moment this is approved. The rule keeps evaluating ` +
      `and the alert stays open; when the silence expires, notifications resume. ${input.reason ?? 'No reason was given.'}`,
  }),
  run: needsApproval('silenceAlert'),
  async execute(ctx, input) {
    // counted from APPROVAL, not from the proposal: "two hours" approved after lunch must
    // not be a silence that already ran out
    const until = new Date(Date.now() + silenceMs(input.duration)).toISOString()
    const row = await silenceAlert(actor(ctx), actionRedis(), input.alertId, until)
    return {
      summary: `Silenced alert${input.ruleName ? ` "${input.ruleName}"` : ''} until ${row.silencedUntil}`,
      result: { id: row.id, status: row.status, silencedUntil: row.silencedUntil, kind: 'alert' },
    }
  },
  cite: (input) => [{ kind: 'alert' as const, label: input.ruleName ?? 'alert', href: '/alerts', resourceId: input.alertId }],
}

// ---- workflow retry ---------------------------------------------------------------------------

const retryWorkflowTaskInput = z.object({
  runId: z.string().uuid(),
  taskId: z.string().min(1).max(64).optional(),
  dryRun: z.boolean().optional(),
  /** resolved by `prepare` — a run id alone does not say which workflow it belongs to */
  workflowId: z.string().uuid().optional(),
  workflowName: z.string().max(200).optional(),
})
type RetryWorkflowTaskInput = z.infer<typeof retryWorkflowTaskInput>

const retryWorkflowTaskTool: AssistantActionTool<RetryWorkflowTaskInput> = {
  name: 'retryWorkflowTask',
  description:
    'Retry a finished workflow run from one task: a NEW run that reuses every task output that already succeeded and re-runs only the named ' +
    'task and everything downstream of it. Omit taskId to re-run every task that did not succeed. This executes whatever those tasks do. ' +
    'Use the run id and task id from getWorkflowRun. Requires human approval before it runs.',
  risk: 'write',
  input: retryWorkflowTaskInput,
  parameters: objectSchema(
    {
      runId: { type: 'string', description: 'id of the finished run to retry (from listWorkflowRuns)' },
      taskId: { type: 'string', description: 'task to restart from (from getWorkflowRun); omit for everything that did not succeed' },
      dryRun: { type: 'boolean', description: 'run without performing the tasks\' actions' },
    },
    ['runId'],
  ),
  async prepare(ctx, input) {
    const run = await loadRunByIdOnly(ctx.workspaceId, input.runId)
    if (run.status === 'queued' || run.status === 'running') {
      throw errors.conflict('run_active', 'That run is still active — it has to finish or be cancelled before it can be retried')
    }
    const workflow = await loadWorkflow(ctx.workspaceId, run.workflowId)
    if (input.taskId && !compileWorkflow(workflow).some((t) => t.id === input.taskId)) {
      throw errors.badRequest('unknown_task', `workflow "${workflow.name}" has no task "${input.taskId}"`)
    }
    return { ...input, workflowId: workflow.id, workflowName: workflow.name }
  },
  propose: (input) => ({
    title: `Retry workflow "${input.workflowName ?? input.workflowId ?? input.runId}"${input.taskId ? ` from task "${input.taskId}"` : ''}`,
    description:
      `Starts a new run that reuses the successful task outputs of run ${input.runId} and re-runs ` +
      `${input.taskId ? `"${input.taskId}" and everything downstream of it` : 'every task that did not succeed, and what depends on them'}. ` +
      (input.dryRun ? 'Dry run: tasks execute but their actions do not fire.' : 'The re-run tasks execute for real.'),
  }),
  run: needsApproval('retryWorkflowTask'),
  async execute(ctx, input) {
    // by id, resolved in `prepare`: a run id that now belongs to nothing is refused by the loader
    const workflowId = input.workflowId ?? (await loadRunByIdOnly(ctx.workspaceId, input.runId)).workflowId
    const result = await retryWorkflowRun(actor(ctx), actionRedis(), {
      workflowId,
      runId: input.runId,
      ...(input.taskId ? { fromTaskId: input.taskId } : {}),
      ...(input.dryRun !== undefined ? { dryRun: input.dryRun } : {}),
      auditAs: input.taskId ? 'workflow.task_retry' : 'workflow.run_retry',
    })
    return {
      summary: `Retry of "${result.workflow.name}" ${result.status === 'skipped' ? 'was skipped by admission control' : 'was queued'}`,
      result: {
        runId: result.runId,
        status: result.status,
        retryOfRunId: input.runId,
        fromTaskId: result.fromTaskId,
        workflowId,
        kind: 'workflow_run',
      },
    }
  },
  cite: (_input, output) => [
    {
      kind: 'document' as const,
      label: `run ${(output as { runId: string }).runId}`,
      href: `/workflows/runs/${(output as { runId: string }).runId}`,
      resourceId: (output as { workflowId: string }).workflowId,
    },
  ],
}

// ---- build retry ------------------------------------------------------------------------------

const retryBuildInput = z.object({
  runId: z.string().uuid(),
  /** resolved by `prepare` for the approval card */
  label: z.string().max(300).optional(),
  appId: z.string().uuid().nullable().optional(),
})
type RetryBuildInput = z.infer<typeof retryBuildInput>

const retryBuildTool: AssistantActionTool<RetryBuildInput> = {
  name: 'retryBuild',
  description:
    'Re-run one finished CI build: a NEW numbered run for the SAME commit, with the same trigger. Every job runs again, and a build whose ' +
    'pipeline ends in a deploy step will deploy. Worth proposing for a failure that looks transient (a registry timeout, a flaky test) — ' +
    'not for one the code caused. Use the run id from listBuilds. Requires human approval before it runs.',
  risk: 'write',
  input: retryBuildInput,
  parameters: objectSchema({ runId: { type: 'string', description: 'id of the finished build to re-run (from listBuilds)' } }, ['runId']),
  async prepare(ctx, input) {
    const run = await loadPipelineRun(ctx.workspaceId, input.runId)
    if (run.status === 'queued' || run.status === 'building') {
      throw errors.conflict('run_active', 'That build is still in progress')
    }
    const [project] = await db
      .select({ id: projects.id, name: projects.name })
      .from(projects)
      .where(and(eq(projects.id, run.projectId), eq(projects.workspaceId, ctx.workspaceId)))
      .limit(1)
    const [app] = await db
      .select({ id: applications.id, name: applications.name })
      .from(applications)
      .where(and(eq(applications.projectId, run.projectId), eq(applications.workspaceId, ctx.workspaceId)))
      .limit(1)
    const commit = run.commit as { shortSha?: string; message?: string } | null
    const what = app?.name ?? project?.name ?? 'build'
    return {
      ...input,
      appId: app?.id ?? null,
      label: `${what} #${run.number}${commit?.shortSha ? ` (${commit.shortSha})` : ''}`,
    }
  },
  propose: (input) => ({
    title: `Re-run build ${input.label ?? input.runId}`,
    description:
      'Starts a new numbered build for the same commit. Every job runs again from the start; if this pipeline deploys on success, ' +
      'the re-run will deploy too. The original run is left as it finished.',
  }),
  run: needsApproval('retryBuild'),
  async execute(ctx, input) {
    const retried = await retryPipelineRun(actor(ctx), input.runId)
    return {
      summary: `Queued build #${retried.number} as a re-run of ${input.label ?? input.runId}`,
      result: {
        runId: retried.id,
        number: retried.number,
        status: retried.status,
        retryOfRunId: input.runId,
        appId: input.appId ?? null,
        kind: 'pipeline_run',
      },
    }
  },
  cite: (_input, output) => {
    const out = output as { runId: string; number: number; appId: string | null }
    return out.appId
      ? [{ kind: 'document' as const, label: `build #${out.number}`, href: `/apps/${out.appId}/pipeline`, resourceId: out.runId }]
      : []
  },
}

// ---- docs/CI_GAPS.md B5 — apply one pipeline suggestion -----------------------------------------

const proposePipelineChangeInput = z.object({
  app: z.string().min(1).max(200),
  suggestionId: z.string().min(1).max(200),
  /** resolved by `prepare` — never supplied by the model */
  projectId: z.string().uuid().optional(),
  hash: z.string().max(64).optional(),
  title: z.string().max(300).optional(),
  evidence: z.string().max(1000).optional(),
  diff: z.string().max(8000).optional(),
})
type ProposePipelineChangeInput = z.infer<typeof proposePipelineChangeInput>

const proposePipelineChangeTool: AssistantActionTool<ProposePipelineChangeInput> = {
  name: 'proposePipelineChange',
  description:
    'Propose ONE change from getPipelineSuggestions, by its suggestionId. The model never writes the change: the server recomputes the suggestion from the builds, ' +
    'applies its typed patch, and stores it only if the validator accepts it (no step that ships or gates is ever touched). The approver sees the evidence and the YAML diff. ' +
    'Refused when the pipeline lives in the repository or the suggestion is advisory. Requires human approval before it is applied.',
  risk: 'write',
  input: proposePipelineChangeInput,
  parameters: objectSchema(
    {
      app: { type: 'string', description: 'application or project slug or id' },
      suggestionId: { type: 'string', description: 'suggestionId from getPipelineSuggestions' },
    },
    ['app', 'suggestionId'],
  ),
  async prepare(ctx, input) {
    const project = await resolveProject(ctx, input.app)
    const report = await pipelineSuggestions(project)
    if (!report.applicable) throw errors.conflict('yaml_pipeline', report.reason ?? 'This pipeline cannot be changed here')
    const s = report.items.find((i) => i.id === input.suggestionId)
    if (!s) throw errors.notFound('pipeline suggestion', input.suggestionId)
    if (!s.patch || !s.diff) throw errors.badRequest('suggestion_advisory', 'That suggestion is advice to act on by hand — there is nothing to apply')
    return {
      ...input,
      projectId: project.id,
      hash: report.hash ?? undefined,
      title: s.title,
      evidence: s.why,
      diff: s.diff.map((l) => `${l.op}${l.text}`).join('\n').slice(0, 8000),
    }
  },
  propose: (input) => ({
    title: `Pipeline: ${input.title ?? input.suggestionId}`,
    description:
      `${input.evidence ?? ''}\n\nThe change, as YAML:\n${input.diff ?? '(diff unavailable)'}\n\n` +
      'Approving recomputes the suggestion from the builds and applies it only if the pipeline has not changed since and the validator accepts it.',
  }),
  run: needsApproval('proposePipelineChange'),
  async execute(ctx, input) {
    const project = await loadProject(ctx.workspaceId, input.projectId!)
    const applied = await applySuggestion(project, input.suggestionId, input.hash ?? '')
    return {
      summary: `Applied "${applied.suggestion.title}" to the pipeline`,
      result: { projectId: project.id, suggestionId: input.suggestionId, kind: applied.suggestion.kind, hash: applied.hash },
    }
  },
}

// ---- rollback ---------------------------------------------------------------------------------

const rollbackDeploymentInput = z.object({
  deploymentId: z.string().uuid(),
  reason: z.string().max(500).optional(),
  /** resolved by `prepare` — what is live now and what would be put back */
  fromVersion: z.string().max(200).optional(),
  toVersion: z.string().max(200).optional(),
  environment: z.string().max(64).optional(),
  appName: z.string().max(200).nullable().optional(),
  appId: z.string().uuid().nullable().optional(),
})
type RollbackDeploymentInput = z.infer<typeof rollbackDeploymentInput>

const rollbackDeploymentTool: AssistantActionTool<RollbackDeploymentInput> = {
  name: 'rollbackDeployment',
  description:
    'Roll one deployment back: a NEW deployment that ships the previous healthy version of the same application to the same environment — ' +
    'the same release that ran before, nothing is rebuilt. This changes what users are served. Propose it when a deployment lines up with ' +
    'the start of a problem and the evidence says so; say what that evidence is. Use the deployment id from listDeployments. ' +
    'Requires human approval, and the approver must be an admin.',
  // it replaces what production serves — the higher risk is what makes approval demand an admin
  risk: 'dangerous',
  input: rollbackDeploymentInput,
  parameters: objectSchema(
    {
      deploymentId: { type: 'string', description: 'id of the deployment to roll back FROM (from listDeployments)' },
      reason: { type: 'string', description: 'the evidence that this deployment is the cause — shown to the approver' },
    },
    ['deploymentId'],
  ),
  async prepare(ctx, input) {
    // refuses a deployment still in flight and one with nothing healthy behind it — a human
    // is never asked to approve a rollback that has no target
    const { from, target } = await previewRollback(ctx.workspaceId, input.deploymentId)
    const [app] = await db
      .select({ id: applications.id, name: applications.name })
      .from(applications)
      .where(and(eq(applications.serviceId, from.serviceId), eq(applications.workspaceId, ctx.workspaceId)))
      .limit(1)
    return {
      ...input,
      fromVersion: from.version,
      toVersion: target.version,
      environment: from.environment,
      appName: app?.name ?? null,
      appId: app?.id ?? null,
    }
  },
  propose: (input) => ({
    title: `Roll back ${input.appName ?? 'deployment'}${input.environment ? ` in ${input.environment}` : ''} to ${input.toVersion ?? 'the previous healthy version'}`,
    description:
      `Deploys ${input.toVersion ?? 'the previous healthy version'}${input.fromVersion ? ` in place of ${input.fromVersion}` : ''}` +
      `${input.environment ? ` to ${input.environment}` : ''}. It ships the release that ran before — nothing is rebuilt — and it replaces what ` +
      'users are being served. The version is re-read when this is approved, so if another deployment lands first, the target is whatever is ' +
      `healthy then. ${input.reason ?? 'No reason was given.'}`,
  }),
  run: needsApproval('rollbackDeployment'),
  async execute(ctx, input) {
    const { rollback, from, target } = await rollbackDeployment(actor(ctx), input.deploymentId)
    return {
      summary: `Rolling ${input.appName ?? 'the service'} back to ${target.version} in ${from.environment}`,
      result: {
        id: rollback.id,
        status: rollback.status,
        environment: rollback.environment,
        version: target.version,
        fromDeploymentId: from.id,
        fromVersion: from.version,
        appId: input.appId ?? null,
        kind: 'deployment',
      },
    }
  },
  cite: (input, output) => {
    const out = output as { id: string; appId: string | null }
    return out.appId
      ? [{ kind: 'document' as const, label: input.appName ?? 'deployment', href: `/apps/${out.appId}/deployments`, resourceId: out.id }]
      : []
  },
}

// ---- Auto-Fix ---------------------------------------------------------------------------------

const runAutoFixPolicyInput = z.object({
  policy: z.string().min(1).max(200),
  node: z.string().max(200).optional(),
  dryRun: z.boolean().optional(),
  reason: z.string().max(500).optional(),
  /** resolved by `prepare` — by id from here on, so a renamed policy is not silently swapped in */
  policyId: z.string().uuid().optional(),
  policyName: z.string().max(200).optional(),
  nodeId: z.string().uuid().optional(),
  nodeName: z.string().max(200).optional(),
  steps: z.array(z.string().max(64)).max(50).optional(),
  policyDryRun: z.boolean().optional(),
})
type RunAutoFixPolicyInput = z.infer<typeof runAutoFixPolicyInput>

async function resolvePolicy(ctx: ToolContext, ref: string) {
  if (UUID_RE.test(ref)) return loadPolicy(ctx.workspaceId, ref)
  const where = (cond: ReturnType<typeof eq>) => and(cond, eq(remediationPolicies.workspaceId, ctx.workspaceId))
  const [byName] = await db.select().from(remediationPolicies).where(where(eq(remediationPolicies.name, ref))).limit(1)
  if (byName) return byName
  // two candidates is a refusal, not a guess: this tool runs commands on hosts
  const like = await db.select().from(remediationPolicies).where(where(ilike(remediationPolicies.name, `%${ref}%`))).limit(2)
  if (like.length === 1) return like[0]!
  if (like.length > 1) {
    throw errors.badRequest('ambiguous_policy', `More than one Auto-Fix policy matches "${ref}" — use the exact name from listRemediationPolicies`)
  }
  throw errors.notFound('remediation policy', ref)
}

const runAutoFixPolicyTool: AssistantActionTool<RunAutoFixPolicyInput> = {
  name: 'runAutoFixPolicy',
  description:
    'Run one existing Auto-Fix (self-healing) policy now, without waiting for its trigger. The policy and its steps are what a human already ' +
    'wrote — you choose WHICH policy, never what it does. Every guard still applies: the kill switch, maintenance windows, cooldown and the ' +
    'rate limit can each stop it, and a policy in dry-run changes nothing. Name the policy as listRemediationPolicies shows it; optionally one ' +
    'host it targets. Requires human approval, and the approver must be an admin.',
  // it issues commands to hosts — the one write here that reaches the agent channel, through the engine
  risk: 'dangerous',
  input: runAutoFixPolicyInput,
  parameters: objectSchema(
    {
      policy: { type: 'string', description: 'the policy, by name or id (from listRemediationPolicies)' },
      node: { type: 'string', description: 'restrict this run to one host id the policy targets; omit to run on every host it targets' },
      dryRun: { type: 'boolean', description: 'true forces a trial run that issues no commands (only honoured together with node)' },
      reason: { type: 'string', description: 'why this should run now — shown to the approver' },
    },
    ['policy'],
  ),
  async prepare(ctx, input) {
    const policy = await resolvePolicy(ctx, input.policy)
    if (!policy.enabled) {
      throw errors.conflict('policy_disabled', `Auto-Fix policy "${policy.name}" is disabled — enabling it is a human's decision, not a run`)
    }
    // said to the model now rather than discovered by the approver afterwards: with
    // actuation halted the engine would skip every node this enqueues
    const settings = await remediationSettings(ctx.workspaceId)
    if (settings.killSwitch) {
      throw errors.conflict('actuation_halted', 'The Auto-Fix kill switch is on for this workspace: no policy runs until an admin lifts it')
    }
    // a fan-out has no per-run dry-run override, so the flag would be silently dropped
    if (input.dryRun !== undefined && !input.node) {
      throw errors.badRequest('dry_run_needs_node', 'dryRun applies to a run on ONE host — name the node, or omit dryRun to run the policy as configured')
    }
    const node = input.node ? await loadNode(ctx.workspaceId, input.node) : null
    return {
      ...input,
      policyId: policy.id,
      policyName: policy.name,
      policyDryRun: policy.dryRun,
      steps: ((policy.steps as Array<{ type?: string; action?: string }> | null) ?? []).map((s) => s.action ?? s.type ?? 'step'),
      ...(node ? { nodeId: node.id, nodeName: node.name } : {}),
    }
  },
  propose: (input) => {
    const dryRun = input.dryRun ?? input.policyDryRun ?? false
    return {
      title: `Run Auto-Fix policy "${input.policyName ?? input.policy}"${input.nodeName ? ` on ${input.nodeName}` : ''}${dryRun ? ' (dry run)' : ''}`,
      description:
        `Runs the policy now on ${input.nodeName ?? 'every host it targets'}. Steps: ${input.steps?.length ? input.steps.join(' → ') : 'none recorded'}. ` +
        (dryRun
          ? 'DRY RUN: it writes the execution log it would have written and issues no commands. '
          : 'This issues real commands to the host(s) through the Fleet Agent. ') +
        `Cooldown, the rate limit and any open maintenance window can still skip it — check the execution log afterwards. ${input.reason ?? 'No reason was given.'}`,
    }
  },
  run: needsApproval('runAutoFixPolicy'),
  async execute(ctx, input) {
    if (!input.policyId) throw errors.badRequest('policy_unresolved', 'The proposal names no resolved policy')
    const { enqueued, policy, dryRun } = await runPolicyNow(actor(ctx), input.policyId, {
      ...(input.nodeId ? { nodeId: input.nodeId } : {}),
      ...(input.nodeId && input.dryRun !== undefined ? { dryRun: input.dryRun } : {}),
    })
    return {
      summary:
        enqueued === 0
          ? `Auto-Fix policy "${policy.name}" matched no host — nothing was queued`
          : `Queued Auto-Fix policy "${policy.name}" on ${enqueued} host${enqueued === 1 ? '' : 's'}${dryRun ? ' (dry run)' : ''}`,
      result: { policyId: policy.id, name: policy.name, enqueued, dryRun, kind: 'remediation_run' },
    }
  },
  cite: (_input, output) => [
    {
      kind: 'audit' as const,
      label: (output as { name: string }).name,
      href: '/remediation',
      resourceId: (output as { policyId: string }).policyId,
    },
  ],
}

export const ASSISTANT_OPS_ACTION_TOOLS: AssistantActionTool<never>[] = [
  acknowledgeAlertTool,
  silenceAlertTool,
  retryWorkflowTaskTool,
  retryBuildTool,
  proposePipelineChangeTool,
  rollbackDeploymentTool,
  runAutoFixPolicyTool,
] as unknown as AssistantActionTool<never>[]
