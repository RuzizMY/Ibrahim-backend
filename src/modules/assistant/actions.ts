import { randomUUID } from 'node:crypto'
import { loadCase, userName } from '../support/service.js'
import { loadTracker } from '../trackers/registry.js'
import { createRecord as createTrackerRecord, linkRecord as linkTrackerRecord } from '../trackers/service.js'
import { and, eq } from 'drizzle-orm'
import type { Redis } from 'ioredis'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { dataSources } from '../../db/schema.js'
import { AppError, errors } from '../../lib/errors.js'
import { createRedis } from '../../redis.js'
import { enforceDashboardInvariants } from '../analytics/ai.js'
import { CHART_TYPES, modelPanelSchema } from '../analytics/schemas.js'
import { loadCatalog } from '../analytics/plan.js'
import { createAlertRule } from '../alerts/create.js'
import { createAlertRuleSchema } from '../alerts/schemas.js'
import { appendDashboardPanels, createDashboard, loadDashboard } from '../dashboards/service.js'
import { createDashboardSchema } from '../dashboards/schemas.js'
import { sqlDialectOf } from '../data-sources/registry.js'
import { loadSource } from '../data-sources/service.js'
import { assertReadOnlySql, DATASET_SQL_MAX_LENGTH } from '../datasets/sql-guard.js'
import { createDataset, PREVIEW_MAX_ROWS, runTabularQuery } from '../datasets/service.js'
import { createWorkflow } from '../workflows/create.js'
import { createGeneratedWorkflow, generateWorkflow } from '../workflows/generate.js'
import { createWorkflowSchema } from '../workflows/schemas.js'
import { loadWorkflow } from '../workflows/service.js'
import { enqueueWorkflowRun } from '../workflows/scheduling.js'
import { modelStageSchema } from '../models/schemas.js'
import { loadModel, promoteModelStage, setModelApiEnabled } from '../models/service.js'
import type { AssistantTool, ToolCitation, ToolContext } from './tools.js'
import { resolveDataset } from './tools.analytics.js'
import { createSkill } from './skills.js'

/**
 * PLAN_9 N6 — the tools that change something.
 *
 * Two kinds live here and the difference is the whole design:
 *
 *  - **draft** tools run immediately, because what they create is inert by
 *    construction: a disabled alert rule never evaluates, a paused workflow never
 *    schedules, a dashboard only draws. The model can be wrong and nothing happens.
 *  - **write** tools never run when the model asks for them. The executor turns the
 *    call into an `assistant_action_requests` row and stops. A human approves, and
 *    the approval path calls `execute` below with the *approver's* identity.
 *
 * Every `execute` calls the owning module's service function — the same one the UI
 * route calls — so that module's role gate, reference checks and dual control fire
 * again at execution time. The action request is an intent record, never authority.
 */

// ---- proposals ------------------------------------------------------------------

export interface ActionProposal {
  title: string
  description: string
}

/** A write tool adds a human-readable proposal and an executor to the tool contract. */
export interface AssistantActionTool<I = Record<string, unknown>> extends AssistantTool<I> {
  /** what the approver reads before deciding — never the raw JSON alone */
  propose(input: I): ActionProposal
  /** runs only after approval, as the approver */
  execute(ctx: ToolContext, input: I): Promise<{ summary: string; result: Record<string, unknown> }>
  /**
   * Optional check before a proposal is stored, as the REQUESTER. It may refuse
   * (the model sees why and can correct it — a human is never asked to decide on
   * something that could only fail) and may resolve names into ids for the
   * approval card. It must not change anything, and must not run what is being
   * proposed: that is exactly the thing waiting for a human.
   */
  prepare?(ctx: ToolContext, input: I): Promise<I>
}

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
})

/**
 * The model is handed a deliberately small schema and the server fills the rest in
 * from the module's own defaults. A local 8B asked to emit the full 20-field
 * workflow schema produces something that fails validation; asked for a name and a
 * cron it produces something usable.
 */
const alertRuleFields = {
  name: { type: 'string', description: 'short rule name' },
  description: { type: 'string', description: 'what this rule watches and why' },
  severity: { type: 'string', enum: ['critical', 'warning', 'info'] },
  serviceId: { type: 'string', description: 'monitored service id the metric belongs to' },
  metric: { type: 'string', description: 'metric key the service maps, e.g. cpu, error_rate' },
  operator: { type: 'string', enum: ['>', '>=', '<', '<=', '==', '!='] },
  threshold: { type: 'number', description: 'value the metric is compared against' },
  forDuration: { type: 'string', description: 'how long it must hold before firing, e.g. "5m"; "0s" fires immediately' },
  evaluateEvery: { type: 'string', description: 'how often the rule is evaluated, e.g. "1m"' },
}

const alertRuleInput = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(2_000).optional(),
  severity: z.enum(['critical', 'warning', 'info']).default('warning'),
  serviceId: z.string().uuid(),
  metric: z.string().min(1).max(200),
  // the module's own operator vocabulary, not a friendlier one: a translation
  // layer here would be a second place to keep in sync for no gain
  operator: z.enum(['>', '>=', '<', '<=', '==', '!=']).default('>'),
  threshold: z.number(),
  forDuration: z.string().max(32).optional(),
  evaluateEvery: z.string().max(32).default('1m'),
})
type AlertRuleInput = z.infer<typeof alertRuleInput>

/**
 * The model's compact input, expanded into the module's real create shape and then
 * validated by *that* module's own zod schema — so a tool can never construct a
 * rule the HTTP API would have rejected.
 */
const toAlertRulePayload = (input: AlertRuleInput, enabled: boolean) =>
  createAlertRuleSchema.parse({
    name: input.name,
    description: input.description ?? '',
    severity: input.severity,
    enabled,
    condition: {
      query: { kind: 'metric', serviceId: input.serviceId, metric: input.metric },
      operator: input.operator,
      threshold: input.threshold,
      evaluateEvery: input.evaluateEvery,
      ...(input.forDuration ? { forDuration: input.forDuration } : {}),
    },
    channels: [],
  })

const alertRuleProposal = (input: AlertRuleInput): ActionProposal => ({
  title: `Create alert rule "${input.name}"`,
  description: `Fires ${input.severity} when ${input.metric} is ${input.operator} ${input.threshold}${
    input.forDuration ? ` for ${input.forDuration}` : ''
  } on service ${input.serviceId}. No notification channels are attached — add them after it is created.`,
})

const ruleCitation = (id: string, name: string): ToolCitation[] => [
  { kind: 'alert', label: name, href: '/alerts', resourceId: id },
]

/** The single placeholder task a generated workflow shell starts with. */
const PLACEHOLDER_TASK = {
  id: 'start',
  name: 'Start here',
  run: { kind: 'script', language: 'python', code: '# replace this with the first step\n' },
}

// ---- draft tools (inert by construction) -----------------------------------------

const draftAlertRule: AssistantTool<AlertRuleInput> = {
  name: 'draftAlertRule',
  description:
    'Create a DISABLED alert rule from a metric threshold. It is saved but never evaluates until someone enables it. Use this to propose monitoring without changing behaviour.',
  risk: 'draft',
  input: alertRuleInput,
  parameters: objectSchema(alertRuleFields, ['name', 'serviceId', 'metric', 'threshold']),
  async run(ctx, input) {
    const row = await createAlertRule(
      { workspaceId: ctx.workspaceId, userId: ctx.userId },
      toAlertRulePayload(input, false),
    )
    return { id: row.id, name: row.name, enabled: row.enabled, severity: row.severity, status: 'draft' }
  },
  cite: (_input, output) => ruleCitation((output as { id: string }).id, (output as { name: string }).name),
}

const draftDashboardInput = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(2_000).optional(),
})

const draftDashboard: AssistantTool<z.infer<typeof draftDashboardInput>> = {
  name: 'draftDashboard',
  description:
    'Create an empty dashboard the user can add panels to. A dashboard only displays data — creating one changes nothing operationally.',
  risk: 'draft',
  input: draftDashboardInput,
  parameters: objectSchema(
    {
      name: { type: 'string', description: 'dashboard title' },
      description: { type: 'string', description: 'what this dashboard is for' },
    },
    ['name'],
  ),
  async run(ctx, input) {
    const row = await createDashboard(
      { workspaceId: ctx.workspaceId, userId: ctx.userId },
      createDashboardSchema.parse({
        name: input.name,
        description: input.description ?? '',
        // tagged so a human can find (and sweep) everything the assistant drafted
        tags: [ASSISTANT_DRAFT_TAG],
        panels: [],
      }),
    )
    return { id: row.id, name: row.name, panels: 0, status: 'draft' }
  },
  cite: (_input, output) => [
    {
      kind: 'dashboard' as const,
      label: (output as { name: string }).name,
      href: `/dashboards?id=${(output as { id: string }).id}`,
      resourceId: (output as { id: string }).id,
    },
  ],
}

// ---- dashboard panels ---------------------------------------------------------

/** What `draftDashboard` stamps on its rows — and the only dashboards this tool edits. */
const ASSISTANT_DRAFT_TAG = 'assistant-draft'

const addDashboardPanelsInput = z.object({
  dashboardId: z.string().uuid(),
  dataset: z.string().min(1).max(255),
  panels: z.array(modelPanelSchema).min(1).max(12),
})

/**
 * Fills a draft dashboard with charts. The model sends D0 query models — field
 * names and aggregations, never SQL — and the SHIPPED validator of the AI
 * dashboard generator (`enforceDashboardInvariants`) re-resolves every name
 * against the caller's own catalog, D5 masks included. It is a draft tool because
 * it only ever edits a dashboard the assistant itself drafted: a dashboard only
 * draws, and one nobody else built yet has nobody's arrangement to disturb.
 */
const addDashboardPanels: AssistantTool<z.infer<typeof addDashboardPanelsInput>> = {
  name: 'addDashboardPanels',
  description:
    'Add charts to a dashboard you drafted with draftDashboard. Each panel is built from ONE dataset: call listDatasets and ' +
    'getDatasetFields first and use the field keys exactly as listed. You never write SQL here. If the data is not in a dataset yet, ' +
    `propose one with createDataset and wait for it to be approved. Panel types: ${CHART_TYPES.join(', ')}. ` +
    'A kpi has metrics and no dimensions; every other type needs at least one dimension.',
  risk: 'draft',
  input: addDashboardPanelsInput,
  parameters: objectSchema(
    {
      dashboardId: { type: 'string', description: 'id returned by draftDashboard' },
      dataset: { type: 'string', description: 'dataset name or id (from listDatasets)' },
      panels: {
        type: 'array',
        minItems: 1,
        maxItems: 12,
        items: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            type: { type: 'string', enum: [...CHART_TYPES] },
            dimensions: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  field: { type: 'string', description: 'a dimension field key' },
                  granularity: { type: 'string', enum: ['hour', 'day', 'week', 'month', 'quarter', 'year'], description: 'date fields only' },
                },
                required: ['field'],
              },
            },
            metrics: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  field: { type: 'string', description: 'a field key' },
                  agg: { type: 'string', enum: ['sum', 'count', 'count_distinct', 'avg', 'min', 'max', 'median'] },
                },
                required: ['field'],
              },
            },
            limit: { type: 'integer', minimum: 1, maximum: 1000, description: 'rows to show, e.g. 50 for a top-50 table' },
          },
          required: ['title', 'type', 'metrics'],
        },
      },
    },
    ['dashboardId', 'dataset', 'panels'],
  ),
  async run(ctx, input) {
    const dashboard = await loadDashboard(ctx.workspaceId, input.dashboardId)
    if (!((dashboard.tags as string[] | null) ?? []).includes(ASSISTANT_DRAFT_TAG)) {
      throw errors.badRequest(
        'not_an_assistant_draft',
        `"${dashboard.name}" was not drafted by the assistant, so it is not yours to change. ` +
          'Draft a new dashboard with draftDashboard, or tell the user which panels to add themselves.',
      )
    }
    const dataset = await resolveDataset(ctx, input.dataset)
    const catalog = await loadCatalog(ctx.workspaceId, dataset.id, { userId: ctx.userId, role: ctx.role })

    let built: ReturnType<typeof enforceDashboardInvariants>
    try {
      built = enforceDashboardInvariants(
        { name: dashboard.name, description: '', panels: input.panels },
        { datasetId: dataset.id, catalog },
      )
    } catch (err) {
      // the refusal's details carry WHY each panel was dropped — the part the model can fix
      const warnings = err instanceof AppError ? ((err.details as { warnings?: string[] } | undefined)?.warnings ?? []) : []
      if (warnings.length > 0) throw errors.badRequest('nothing_generated', `No panel could be built: ${warnings.join(' ')}`)
      throw err
    }

    // `ai-1…` is unique within one generation, not across several calls on one dashboard
    const panels = built.dashboard.panels.map((panel) => ({ ...panel, id: `ai-${randomUUID().slice(0, 8)}` }))
    const row = await appendDashboardPanels({ workspaceId: ctx.workspaceId, userId: ctx.userId }, dashboard.id, panels)
    return {
      id: row.id,
      name: row.name,
      dataset: dataset.label,
      added: panels.map((panel) => panel.title),
      warnings: built.warnings,
      status: 'draft',
    }
  },
  cite: (_input, output) => [
    {
      kind: 'dashboard' as const,
      label: (output as { name: string }).name,
      href: `/dashboards?id=${(output as { id: string }).id}`,
      resourceId: (output as { id: string }).id,
    },
  ],
}

const draftWorkflowInput = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(2_000).optional(),
  cron: z.string().max(120).optional(),
})

const draftWorkflow: AssistantTool<z.infer<typeof draftWorkflowInput>> = {
  name: 'draftWorkflow',
  description:
    'Create a PAUSED workflow shell with no tasks. It never runs and never schedules until someone builds and activates it. Use this to start an automation the user described.',
  risk: 'draft',
  input: draftWorkflowInput,
  parameters: objectSchema(
    {
      name: { type: 'string', description: 'workflow name' },
      description: { type: 'string', description: 'what this workflow should do' },
      cron: { type: 'string', description: 'optional cron expression it should eventually run on' },
    },
    ['name'],
  ),
  async run(ctx, input) {
    const row = await createWorkflow(
      { workspaceId: ctx.workspaceId, userId: ctx.userId },
      createWorkflowSchema.parse({
        name: input.name,
        description: input.description ?? '',
        trigger: input.cron ? { type: 'schedule', cron: input.cron } : { type: 'manual' },
        // the DAG must be non-empty, so the shell gets one inline no-op script:
        // an empty program is the closest thing to "nothing yet" the engine has,
        // and a paused workflow never reaches even that
        tasks: [PLACEHOLDER_TASK],
      }),
      { status: 'paused' },
    )
    return { id: row.id, slug: row.slug, name: row.name, status: row.status }
  },
  cite: (_input, output) => [
    {
      kind: 'document' as const,
      label: (output as { name: string }).name,
      href: `/workflows/${(output as { id: string }).id}/edit`,
      resourceId: (output as { id: string }).id,
    },
  ],
}

const generateWorkflowInput = z.object({
  request: z.string().trim().min(10).max(4_000),
  name: z.string().min(1).max(120).optional(),
})

/**
 * WORKFLOW_DAG W9 Level 1 from chat. Unlike `draftWorkflow` this builds the whole
 * graph — the generator writes W7 YAML against the workspace catalog and the
 * engine's own validators reject anything invalid — but it is still a draft: it
 * is saved PAUSED, and running or activating it stays a human step.
 */
const generateWorkflowTool: AssistantTool<z.infer<typeof generateWorkflowInput>> = {
  name: 'generateWorkflow',
  description:
    'Build a complete workflow (trigger + tasks) from a plain-language description, using only connectors this workspace has, and save it PAUSED for review. Prefer this over draftWorkflow when the user described what the automation should do.',
  risk: 'draft',
  input: generateWorkflowInput,
  parameters: objectSchema(
    {
      request: {
        type: 'string',
        description: 'what the workflow should do, in full: when it runs, what it reads, what it decides, whom it notifies',
      },
      name: { type: 'string', description: 'optional workflow name' },
    },
    ['request'],
  ),
  async run(ctx, input) {
    const generated = await generateWorkflow(ctx.workspaceId, { request: input.request, name: input.name })
    const row = await createGeneratedWorkflow({ workspaceId: ctx.workspaceId, userId: ctx.userId }, generated.definition)
    return {
      id: row.id,
      name: row.name,
      status: row.status,
      tasks: generated.definition.tasks.map((t) => ({ id: t.id, kind: t.run.kind, needs: t.needs })),
      warnings: generated.warnings,
      yaml: generated.yaml,
    }
  },
  cite: (_input, output) => [
    {
      kind: 'document' as const,
      label: (output as { name: string }).name,
      href: `/workflows/${(output as { id: string }).id}/edit`,
      resourceId: (output as { id: string }).id,
    },
  ],
}

const draftSkillInput = z.object({
  title: z.string().min(1).max(200),
  description: z.string().max(2_000).optional(),
  trigger: z.string().max(2_000).optional(),
  steps: z.array(z.object({ title: z.string().min(1).max(160), detail: z.string().max(2_000).optional() })).min(1).max(20),
  tools: z.array(z.string().min(1).max(120)).max(20).default([]),
  tags: z.array(z.string().min(1).max(60)).max(20).default([]),
  sourceRefs: z.array(z.string().min(1).max(300)).max(20).default([]),
  confidence: z.number().int().min(0).max(100).default(50),
})

const draftSkill: AssistantTool<z.infer<typeof draftSkillInput>> = {
  name: 'draftSkill',
  description:
    'Create an inert draft skill/playbook from a repeatable investigation or resolution pattern. It is not used by retrieval until a human publishes it.',
  risk: 'draft',
  input: draftSkillInput,
  parameters: objectSchema(
    {
      title: { type: 'string', description: 'short playbook name' },
      description: { type: 'string', description: 'what this skill helps with' },
      trigger: { type: 'string', description: 'when the assistant should consider this skill' },
      steps: {
        type: 'array',
        description: 'ordered playbook steps',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            detail: { type: 'string' },
          },
          required: ['title'],
          additionalProperties: false,
        },
      },
      tools: { type: 'array', items: { type: 'string' }, description: 'assistant tools this skill commonly uses' },
      tags: { type: 'array', items: { type: 'string' }, description: 'search tags' },
      sourceRefs: { type: 'array', items: { type: 'string' }, description: 'case ids, alert ids, docs or URLs this came from' },
      confidence: { type: 'integer', minimum: 0, maximum: 100 },
    },
    ['title', 'steps'],
  ),
  async run(ctx, input) {
    const row = await createSkill(
      ctx.workspaceId,
      {
        title: input.title,
        description: input.description ?? '',
        trigger: input.trigger ?? '',
        steps: input.steps.map((step) => ({ title: step.title, detail: step.detail ?? '' })),
        tools: input.tools,
        tags: input.tags,
        sourceRefs: input.sourceRefs,
        confidence: input.confidence,
      },
      ctx.userId,
    )
    return { id: row.id, title: row.title, status: row.status, confidence: row.confidence, steps: input.steps.length }
  },
  cite: (_input, output) => [
    {
      kind: 'document' as const,
      label: (output as { title: string }).title,
      href: '/assistant',
      resourceId: (output as { id: string }).id,
    },
  ],
}

// ---- write tools (approval required) ---------------------------------------------

const createAlertRuleTool: AssistantActionTool<AlertRuleInput> = {
  name: 'createAlertRule',
  description:
    'Create an ENABLED alert rule that will start evaluating and can page people. Requires human approval before it runs.',
  risk: 'write',
  input: alertRuleInput,
  parameters: objectSchema(alertRuleFields, ['name', 'serviceId', 'metric', 'threshold']),
  propose: (input) => {
    const draft = alertRuleProposal(input)
    return { ...draft, description: `${draft.description} This rule is enabled on creation and will evaluate.` }
  },
  async run() {
    // unreachable: the executor turns a `write` call into an action request
    throw new Error('createAlertRule requires approval')
  },
  async execute(ctx, input) {
    const row = await createAlertRule(
      { workspaceId: ctx.workspaceId, userId: ctx.userId },
      toAlertRulePayload(input, true),
    )
    return {
      summary: `Created enabled alert rule "${row.name}"`,
      result: { id: row.id, name: row.name, enabled: row.enabled, kind: 'alert_rule' },
    }
  },
  cite: (_input, output) => ruleCitation((output as { id: string }).id, (output as { name: string }).name),
}

const runWorkflowInput = z.object({
  workflowId: z.string().uuid(),
  dryRun: z.boolean().optional(),
})

let redis: Redis | null = null
/** Lazily opened: most turns never run a workflow, and a connection per boot is waste. */
const actionRedis = (): Redis => (redis ??= createRedis('assistant-actions'))

export const closeAssistantActions = (): void => {
  redis?.disconnect()
  redis = null
}

const runWorkflowTool: AssistantActionTool<z.infer<typeof runWorkflowInput>> = {
  name: 'runWorkflow',
  description:
    'Trigger a workflow run right now. This executes whatever the workflow does. Requires human approval before it runs.',
  risk: 'write',
  input: runWorkflowInput,
  parameters: objectSchema(
    {
      workflowId: { type: 'string', description: 'id of the workflow to run' },
      dryRun: { type: 'boolean', description: 'run without performing its actions' },
    },
    ['workflowId'],
  ),
  propose: (input) => ({
    title: `Run workflow ${input.workflowId}`,
    description: input.dryRun
      ? 'Runs the workflow in dry-run mode: tasks execute but actions do not fire.'
      : 'Runs the workflow for real. Every task and action in it will execute.',
  }),
  async run() {
    throw new Error('runWorkflow requires approval')
  },
  async execute(ctx, input) {
    const workflow = await loadWorkflow(ctx.workspaceId, input.workflowId)
    const dryRun = input.dryRun ?? workflow.dryRunDefault
    // the engine's own admission control (max active runs, pools, dual control on
    // host executors) decides whether this actually starts — approval does not
    // bypass any of it
    const { runId, status } = await enqueueWorkflowRun(actionRedis(), workflow, { trigger: 'manual', dryRun })
    return {
      summary: `Workflow "${workflow.name}" ${status === 'skipped' ? 'was skipped by admission control' : 'was queued'}`,
      result: { runId, status, workflowId: workflow.id, dryRun, kind: 'workflow_run' },
    }
  },
  cite: (input, output) => [
    {
      kind: 'document' as const,
      label: `run ${(output as { runId: string }).runId}`,
      href: `/workflows/runs/${(output as { runId: string }).runId}`,
      resourceId: input.workflowId,
    },
  ],
}

const enableModelApiInput = z.object({
  modelId: z.string().uuid(),
  enabled: z.boolean().default(true),
})

const enableModelApiTool: AssistantActionTool<z.infer<typeof enableModelApiInput>> = {
  name: 'enableModelApi',
  description:
    'Publish (or unpublish) a model\'s public predict endpoint. Publishing exposes the model to anything holding a predict token. Requires human approval.',
  risk: 'write',
  input: enableModelApiInput,
  parameters: objectSchema(
    {
      modelId: { type: 'string', description: 'id of the registry model' },
      enabled: { type: 'boolean', description: 'true publishes the endpoint, false withdraws it' },
    },
    ['modelId'],
  ),
  propose: (input) => ({
    title: `${input.enabled ? 'Publish' : 'Unpublish'} the predict endpoint for model ${input.modelId}`,
    description: input.enabled
      ? 'Makes POST /models/:id/predict callable by any token holding the predict:models scope, subject to the model\'s rate limit.'
      : 'Withdraws the public predict endpoint. In-flight callers start receiving errors.',
  }),
  async run() {
    throw new Error('enableModelApi requires approval')
  },
  async execute(ctx, input) {
    const row = await setModelApiEnabled(
      { workspaceId: ctx.workspaceId, userId: ctx.userId },
      input.modelId,
      input.enabled,
    )
    return {
      summary: `${input.enabled ? 'Published' : 'Withdrew'} the predict endpoint for "${row.name}"`,
      result: { id: row.id, name: row.name, apiEnabled: row.apiEnabled, kind: 'model' },
    }
  },
  cite: (input, output) => [
    { kind: 'model' as const, label: (output as { name: string }).name, href: '/models', resourceId: input.modelId },
  ],
}

const updateModelStageInput = z.object({
  modelId: z.string().uuid(),
  stage: modelStageSchema,
  note: z.string().max(500).optional(),
})

const updateModelStageTool: AssistantActionTool<z.infer<typeof updateModelStageInput>> = {
  name: 'updateModelStage',
  description:
    'Move a registry model to another lifecycle stage (development, validation, staging, production, archived). Requires human approval; promoting to production or archiving needs an admin approver.',
  // production is the stage that changes what a model may serve — the higher risk
  // is what makes the approval route demand an admin rather than an editor
  risk: 'dangerous',
  input: updateModelStageInput,
  parameters: objectSchema(
    {
      modelId: { type: 'string', description: 'id of the registry model' },
      stage: {
        type: 'string',
        enum: ['development', 'validation', 'staging', 'production', 'archived'],
      },
      note: { type: 'string', description: 'why this promotion is being made' },
    },
    ['modelId', 'stage'],
  ),
  propose: (input) => ({
    title: `Move model ${input.modelId} to ${input.stage}`,
    description: `${
      input.stage === 'production'
        ? 'Promotes the model to production, which is the stage consumers select for serving. '
        : input.stage === 'archived'
          ? 'Archives the model. '
          : ''
    }${input.note ?? 'No rationale was given.'}`,
  }),
  async run() {
    throw new Error('updateModelStage requires approval')
  },
  async execute(ctx, input) {
    const model = await loadModel(ctx.workspaceId, input.modelId)
    const { from } = await promoteModelStage(
      { workspaceId: ctx.workspaceId, userId: ctx.userId },
      input.modelId,
      input.stage,
      input.note,
    )
    return {
      summary: `Moved "${model.slug}" from ${from ?? 'no stage'} to ${input.stage}`,
      result: { id: model.id, slug: model.slug, from, to: input.stage, kind: 'model' },
    }
  },
  cite: (input, output) => [
    { kind: 'model' as const, label: (output as { slug: string }).slug, href: '/models', resourceId: input.modelId },
  ],
}

const createDashboardTool: AssistantActionTool<z.infer<typeof draftDashboardInput>> = {
  name: 'createDashboard',
  description:
    'Create a dashboard as a normal (untagged) workspace dashboard rather than a draft. Requires human approval.',
  risk: 'write',
  input: draftDashboardInput,
  parameters: objectSchema(
    {
      name: { type: 'string', description: 'dashboard title' },
      description: { type: 'string', description: 'what this dashboard is for' },
    },
    ['name'],
  ),
  propose: (input) => ({
    title: `Create dashboard "${input.name}"`,
    description: input.description ?? 'An empty dashboard, ready for panels.',
  }),
  async run() {
    throw new Error('createDashboard requires approval')
  },
  async execute(ctx, input) {
    const row = await createDashboard(
      { workspaceId: ctx.workspaceId, userId: ctx.userId },
      createDashboardSchema.parse({ name: input.name, description: input.description ?? '', panels: [] }),
    )
    return {
      summary: `Created dashboard "${row.name}"`,
      result: { id: row.id, name: row.name, kind: 'dashboard' },
    }
  },
}

// ---- datasets (SQL, approval required) ------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const createDatasetInput = z.object({
  label: z.string().min(1).max(255),
  /** the model names a connection; `prepare` resolves it */
  source: z.string().min(1).max(255),
  query: z.string().min(1).max(DATASET_SQL_MAX_LENGTH),
  cacheTtlSeconds: z.coerce.number().int().min(1).max(24 * 3600).optional(),
  // filled by `prepare`, never by the model — what the approver is shown and what
  // `execute` reloads by id rather than by a name that could since point elsewhere
  sourceId: z.string().uuid().optional(),
  sourceName: z.string().max(255).optional(),
  dialect: z.enum(['postgresql', 'mysql']).optional(),
})
type CreateDatasetInput = z.infer<typeof createDatasetInput>

async function resolveSqlSource(ctx: ToolContext, ref: string) {
  const [byName] = await db
    .select()
    .from(dataSources)
    .where(and(eq(dataSources.name, ref), eq(dataSources.workspaceId, ctx.workspaceId)))
    .limit(1)
  const source = byName ?? (UUID_RE.test(ref) ? await loadSource(ctx.workspaceId, ref) : null)
  if (!source) throw errors.notFound('data source', ref)
  const dialect = sqlDialectOf(source.type)
  if (!dialect) {
    throw errors.badRequest(
      'wrong_source_type',
      `"${source.name}" is a ${source.type} connection; createDataset takes a SQL (PostgreSQL / MySQL) connection`,
    )
  }
  return { source, dialect }
}

/**
 * The model's SQL becomes a dataset — the one place in the assistant where a
 * statement it wrote is ever stored. Three gates, in order:
 *
 *  1. `prepare` (requester, before any human is asked): the connection must exist
 *     and be SQL, and `assertReadOnlySql` must pass — one SELECT, no write, lock,
 *     session change or denied function. NOTHING runs here: executing the model's
 *     SQL before a human has read it is what this tool exists to not do.
 *  2. The approval card shows the full statement and the connection it targets.
 *  3. `execute` (approver): the check runs again, the query is previewed through
 *     `query-proxy` — read-only transaction, LIMIT wrap, statement timeout — to
 *     learn its columns, and only then is the row created through the same
 *     service the POST route uses.
 */
const createDatasetTool: AssistantActionTool<CreateDatasetInput> = {
  name: 'createDataset',
  description:
    'Propose a dataset: a saved read-only SQL query on a PostgreSQL or MySQL connection, which charts and askDataset can then use. ' +
    'Write ONE SELECT (or WITH … SELECT) — no semicolons, no writes, no locks. Name the columns clearly (use AS aliases); ' +
    'do not add ORDER BY/LIMIT for a "top N" — dashboards sort and limit per panel. Do not use {{variables}}. ' +
    'Use listDataSources to find the connection name. Requires human approval: nothing runs until someone approves it.',
  risk: 'write',
  input: createDatasetInput,
  parameters: objectSchema(
    {
      label: { type: 'string', description: 'dataset name, e.g. "Applications"' },
      source: { type: 'string', description: 'SQL connection name or id (from listDataSources)' },
      query: { type: 'string', description: 'a single read-only SELECT statement' },
      cacheTtlSeconds: { type: 'integer', minimum: 1, maximum: 86400, description: 'optional result cache, in seconds' },
    },
    ['label', 'source', 'query'],
  ),
  async prepare(ctx, input) {
    const { source, dialect } = await resolveSqlSource(ctx, input.source)
    const query = assertReadOnlySql(input.query, dialect)
    return { ...input, query, sourceId: source.id, sourceName: source.name, dialect }
  },
  propose: (input) => ({
    title: `Create dataset "${input.label}" on ${input.sourceName ?? input.source}`,
    description:
      `Saves the SQL below as a dataset on ${input.sourceName ?? input.source}${input.dialect ? ` (${input.dialect})` : ''}. ` +
      'It passed the read-only check (one SELECT, no writes, locks or denied functions) and has NOT been run. ' +
      'Approving runs it once as a 100-row preview, read-only, to learn its columns, then saves it.',
  }),
  async run() {
    throw new Error('createDataset requires approval')
  },
  async execute(ctx, input) {
    // by id, not name: a connection renamed or replaced since the proposal is not
    // silently swapped in under the SQL somebody approved
    if (!input.sourceId) throw errors.badRequest('source_unresolved', 'The proposal names no resolved connection')
    const source = await loadSource(ctx.workspaceId, input.sourceId)
    const dialect = sqlDialectOf(source.type)
    if (!dialect) throw errors.badRequest('wrong_source_type', `"${source.name}" is no longer a SQL connection`)
    const query = assertReadOnlySql(input.query, dialect)

    const preview = await runTabularQuery(ctx.workspaceId, source.id, query, {}, { maxRows: PREVIEW_MAX_ROWS })
    const row = await createDataset(
      { workspaceId: ctx.workspaceId, userId: ctx.userId },
      {
        label: input.label,
        source: { kind: 'connection', sourceId: source.id, query },
        fields: preview.fields,
        cache: input.cacheTtlSeconds ? { ttlSeconds: input.cacheTtlSeconds } : null,
      },
    )
    return {
      summary: `Created dataset "${row.label}" with ${preview.fields.length} columns`,
      result: { id: row.id, label: row.label, kind: 'dataset', columns: preview.fields.map((f) => f.key) },
    }
  },
}

const createWorkflowTool: AssistantActionTool<z.infer<typeof draftWorkflowInput>> = {
  name: 'createWorkflow',
  description:
    'Create an ACTIVE workflow shell — it will schedule on its trigger. Requires human approval. Prefer draftWorkflow unless the user explicitly wants it live.',
  risk: 'write',
  input: draftWorkflowInput,
  parameters: objectSchema(
    {
      name: { type: 'string', description: 'workflow name' },
      description: { type: 'string', description: 'what this workflow should do' },
      cron: { type: 'string', description: 'cron expression it runs on; omit for manual' },
    },
    ['name'],
  ),
  propose: (input) => ({
    title: `Create workflow "${input.name}"`,
    description: input.cron
      ? `Active on schedule ${input.cron}. It is created with a single placeholder task, so each run does nothing until tasks are added.`
      : 'Active, manually triggered. It is created with a single placeholder task.',
  }),
  async run() {
    throw new Error('createWorkflow requires approval')
  },
  async execute(ctx, input) {
    const row = await createWorkflow(
      { workspaceId: ctx.workspaceId, userId: ctx.userId },
      createWorkflowSchema.parse({
        name: input.name,
        description: input.description ?? '',
        trigger: input.cron ? { type: 'schedule', cron: input.cron } : { type: 'manual' },
        tasks: [PLACEHOLDER_TASK],
      }),
    )
    return {
      summary: `Created workflow "${row.name}"`,
      result: { id: row.id, slug: row.slug, name: row.name, status: row.status, kind: 'workflow' },
    }
  },
}

// ---- tracker records (TRACKER_SYNC §6.4) -------------------------------------------

const trackerCreateInput = z.object({
  caseId: z.string().uuid(),
  connectorId: z.string().uuid(),
  title: z.string().max(255).optional(),
  /** resolved by `prepare` for the approval card — never supplied by the model */
  connectorName: z.string().max(200).optional(),
  caseKey: z.string().max(40).optional(),
})
type TrackerCreateInput = z.infer<typeof trackerCreateInput>

const caseCitation = (caseId: string, label: string): ToolCitation[] => [
  { kind: 'case', label, href: `/support/cases/${caseId}`, resourceId: caseId },
]

/**
 * Open a record for a case in a connected tracker. Never on the model's say-so:
 * the call becomes a proposal, and approving runs the SAME idempotent create the
 * case card's button runs, as the approver. It goes into the connector's default
 * target — picking a project is a person's decision, made on the connector.
 */
const createTrackerRecordTool: AssistantActionTool<TrackerCreateInput> = {
  name: 'createTrackerRecord',
  description:
    'Propose opening a record (a Jira issue, a Notion row, a ClickUp task) for a support case in a connected tracker. Requires human approval before anything is created.',
  risk: 'write',
  input: trackerCreateInput,
  parameters: objectSchema(
    {
      caseId: { type: 'string', description: 'the support case id (uuid)' },
      connectorId: { type: 'string', description: 'the tracker connector id' },
      title: { type: 'string', description: 'record title; defaults to the case title' },
    },
    ['caseId', 'connectorId'],
  ),
  async prepare(ctx, input) {
    const kase = await loadCase(ctx.workspaceId, input.caseId)
    const tr = await loadTracker(ctx.workspaceId, input.connectorId)
    if (!tr.provider.defaultTarget(tr.conn)) {
      throw errors.badRequest('tracker_target_required', `"${tr.row.name}" has no default target, so there is nowhere to propose a record — set one on the connector`)
    }
    return { ...input, connectorName: tr.row.name, caseKey: `SUP-${kase.number}` }
  },
  propose: (input) => ({
    title: `Open a record in ${input.connectorName ?? 'the tracker'} for ${input.caseKey ?? 'this case'}`,
    description: `Creates one record${input.title ? ` titled "${input.title}"` : ' titled after the case'} in the connector's default target and links it to the case. If a record already exists for this case there, it is linked instead of creating a second.`,
  }),
  async run() {
    throw new Error('createTrackerRecord requires approval')
  },
  async execute(ctx, input) {
    const { link, reused } = await createTrackerRecord(actionRedis(), {
      workspaceId: ctx.workspaceId,
      caseId: input.caseId,
      connectorId: input.connectorId,
      title: input.title,
      actor: { id: ctx.userId, name: await userName(ctx.userId) },
    })
    const name = link.key ?? link.title
    return {
      summary: reused ? `${name} already existed for this case — linked it` : `Created ${name}`,
      result: { caseId: input.caseId, linkId: link.id, key: link.key, url: link.url, reused, kind: 'tracker_record' },
    }
  },
  cite: (input) => caseCitation(input.caseId, input.caseKey ?? 'case'),
}

const trackerLinkInput = z.object({
  caseId: z.string().uuid(),
  connectorId: z.string().uuid(),
  ref: z.string().trim().min(1).max(2_000),
  connectorName: z.string().max(200).optional(),
  caseKey: z.string().max(40).optional(),
  recordLabel: z.string().max(400).optional(),
})
type TrackerLinkInput = z.infer<typeof trackerLinkInput>

const linkTrackerRecordTool: AssistantActionTool<TrackerLinkInput> = {
  name: 'linkTrackerRecord',
  description:
    'Propose linking an EXISTING tracker record (found with searchTrackerRecords or named by the user) to a support case. Requires human approval. Nothing in the tracker is changed.',
  risk: 'write',
  input: trackerLinkInput,
  parameters: objectSchema(
    {
      caseId: { type: 'string', description: 'the support case id (uuid)' },
      connectorId: { type: 'string', description: 'the tracker connector id' },
      ref: { type: 'string', description: 'a key (OPS-12), an id, or a link to the record' },
    },
    ['caseId', 'connectorId', 'ref'],
  ),
  async prepare(ctx, input) {
    const kase = await loadCase(ctx.workspaceId, input.caseId)
    const tr = await loadTracker(ctx.workspaceId, input.connectorId)
    // read it now, as the requester: a reference that names nothing is refused here, not on an approver's desk
    const rec = await tr.provider.resolve(tr.conn, input.ref)
    return { ...input, ref: rec.remoteId, connectorName: tr.row.name, caseKey: `SUP-${kase.number}`, recordLabel: `${rec.key ? `${rec.key} ` : ''}${rec.title}`.slice(0, 400) }
  },
  propose: (input) => ({
    title: `Link ${input.recordLabel ?? input.ref} to ${input.caseKey ?? 'this case'}`,
    description: `Links the existing record in ${input.connectorName ?? 'the tracker'} to the case. The record itself is not changed.`,
  }),
  async run() {
    throw new Error('linkTrackerRecord requires approval')
  },
  async execute(ctx, input) {
    const { link, existed } = await linkTrackerRecord({
      workspaceId: ctx.workspaceId,
      caseId: input.caseId,
      connectorId: input.connectorId,
      ref: input.ref,
      actor: { id: ctx.userId, name: await userName(ctx.userId) },
    })
    const name = link.key ?? link.title
    return {
      summary: existed ? `${name} was already linked` : `Linked ${name}`,
      result: { caseId: input.caseId, linkId: link.id, key: link.key, url: link.url, existed, kind: 'tracker_record' },
    }
  },
  cite: (input) => caseCitation(input.caseId, input.caseKey ?? 'case'),
}

// ---- registries ------------------------------------------------------------------

/** Inert writes: they run in the turn, like a read tool, because nothing acts on them. */
export const ASSISTANT_DRAFT_TOOLS: AssistantTool<never>[] = [
  draftAlertRule,
  draftDashboard,
  addDashboardPanels,
  draftWorkflow,
  generateWorkflowTool,
  draftSkill,
] as unknown as AssistantTool<never>[]

/** Effective writes: proposed in a turn, executed only by an approval. */
export const ASSISTANT_ACTION_TOOLS: AssistantActionTool<never>[] = [
  createAlertRuleTool,
  createDashboardTool,
  createDatasetTool,
  createWorkflowTool,
  runWorkflowTool,
  enableModelApiTool,
  updateModelStageTool,
  createTrackerRecordTool,
  linkTrackerRecordTool,
] as unknown as AssistantActionTool<never>[]

const ACTIONS_BY_NAME = new Map(ASSISTANT_ACTION_TOOLS.map((tool) => [tool.name, tool]))

export const actionToolByName = (name: string): AssistantActionTool<never> | undefined => ACTIONS_BY_NAME.get(name)
