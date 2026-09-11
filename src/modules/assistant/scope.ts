import type { Role } from '../../plugins/auth.js'
import type { AssistantMode, AssistantScope, AssistantScopeKind } from './schemas.js'
import { toolsFor, type AssistantTool } from './tools.js'

/**
 * PLAN_9 N7 — what a scoped session is, mechanically.
 *
 * A session opened from a page carries a `scope` (stored since N1, unread until
 * now). This file is the only place that gives it meaning, and it gives it exactly
 * three:
 *
 *  1. **A tool subset.** An alert drawer offers alert, metric, log and trace reads;
 *     it does not offer the Kubernetes fleet. Fewer, better-aimed tools measurably
 *     improve a small local model's first choice, which is the whole reason the
 *     scope exists rather than a sentence in the prompt.
 *  2. **A retrieval recipe.** The question is retrieved for as usual, and the
 *     *subject* gets its own small retrieval pass — so "why is this failing?" in an
 *     application drawer can still surface the deployment documentation the
 *     question never named.
 *  3. **A brief.** The subject's live state, read once at the start of the turn
 *     through the scope's own primary tool, so the model does not spend its first
 *     call discovering what it was already pointed at.
 *
 * What a scope is *not*: a second authority. The subset is intersected with what
 * the caller's role already allows, so a viewer in an alert drawer is offered the
 * alert reads and not `createAlertRule`, exactly as they would be on `/assistant`.
 */

export interface ScopeBrief {
  /** the tool run at the start of a scoped turn, with the subject's id */
  tool: string
  /** how the scope's id reaches that tool's input */
  input: (scope: AssistantScope) => Record<string, unknown>
}

export interface ScopeRecipe {
  kind: AssistantScopeKind
  /** the word for the subject, used in the prompt and the drawer header */
  label: string
  /** mode a contextual entry point opens with when it does not name one */
  mode: AssistantMode
  /**
   * Tool names offered in this scope, on top of `CORE_TOOLS`. Empty means "no
   * narrowing" — `global` and `page` sessions see everything their role allows.
   */
  tools: string[]
  /** what the model is told about investigating this kind of subject */
  guidance: string
  /** a second retrieval pass on the subject itself, so the docs about it rank */
  retrievalTopic?: string
  brief?: ScopeBrief
}

/**
 * Offered in every scope. An investigation that cannot reach logs, alerts or
 * service health is not an investigation, whatever it was opened from — the
 * subset is meant to aim the model, not to blind it.
 */
const CORE_TOOLS = ['searchLogs', 'listAlerts', 'listServices', 'getServiceMetrics', 'getSloStatus']

const idInput =
  (field: string) =>
  (scope: AssistantScope): Record<string, unknown> => ({ [field]: scope.id })

export const SCOPE_RECIPES: Record<AssistantScopeKind, ScopeRecipe> = {
  global: {
    kind: 'global',
    label: 'workspace',
    mode: 'ops',
    tools: [],
    guidance: 'The user is asking about the workspace as a whole.',
  },

  application: {
    kind: 'application',
    label: 'application',
    mode: 'ops',
    tools: [
      'listApplications',
      'getApplication',
      'listAppFailures',
      'getAppLogs',
      'getAppTimeline',
      'listDeployments',
      'listBuilds',
      'getBuild',
      'listReleases',
      'getRelease',
      'searchTraces',
      'draftSkill',
    ],
    guidance: `This session is about one application (Ibrahim's deploy unit: a repo, a pipeline, environments and a running service).
When something is wrong with it, work in this order: the classified failures (listAppFailures) say what Ibrahim
already worked out, the timeline (getAppTimeline) says which phase stopped, and the build/deploy log (getAppLogs)
is the raw evidence. Runtime problems after a successful deploy are in searchLogs and getServiceMetrics instead.
Quote the failure's own "what / why / fix" when one exists rather than re-deriving it from the log.
When the classified failures do not cover it, getBuild reads the build itself: which job stopped, at which step, with
what exit code and after how many attempts, plus the failing test names and any scan findings that build recorded.`,
    retrievalTopic: 'application deployment build pipeline environment',
    brief: { tool: 'getApplication', input: idInput('app') },
  },

  cluster: {
    kind: 'cluster',
    label: 'Kubernetes cluster',
    mode: 'ops',
    tools: ['listClusters', 'getCluster', 'listClusterResources', 'getResourceEvents', 'listApplications'],
    guidance: `This session is about one Kubernetes cluster. You can read its objects but you cannot change anything in it:
there is no restart, scale, delete or apply available to you, and you must not claim otherwise.
For a workload that will not come up, read the object list for the kind, then getResourceEvents on the failing
object — events name the cause (ImagePullBackOff, OOMKilled, unschedulable) far more reliably than status fields.`,
    retrievalTopic: 'kubernetes cluster workload namespace pod',
    brief: { tool: 'getCluster', input: idInput('cluster') },
  },

  alert: {
    kind: 'alert',
    label: 'alert',
    mode: 'incident',
    tools: [
      'getAlert',
      'searchTraces',
      'getTrace',
      'listDashboards',
      'getDashboard',
      'listReleases',
      'searchAuditLog',
      'listAutoFixExecutions',
      'draftAlertRule',
      'createAlertRule',
      'draftSkill',
    ],
    guidance: `This session is about one firing alert. Establish what the rule actually measures and what value tripped it,
then look for the change that explains it: recent errors in the logs, the service's own metrics, a deploy in the
same window. Finish with a triage recommendation — acknowledge, silence, or act — and say which.`,
    retrievalTopic: 'alert rule threshold incident response runbook',
    brief: { tool: 'getAlert', input: idInput('alertId') },
  },

  service: {
    kind: 'service',
    label: 'monitored service',
    mode: 'metrics',
    tools: [
      'searchTraces',
      'getTrace',
      'getAlert',
      'listApplications',
      'listDeployments',
      'listReleases',
      'getServiceGraph',
      'listNodes',
      'getNodeMetrics',
      'listContainers',
    ],
    guidance: `This session is about one monitored service. Its SLO summary (getServiceMetrics) is the ground truth for health,
uptime and error budget; traces explain latency, logs explain errors. If the numbers turned at a particular time,
check whether a deployment lines up with it. Never guess a service name — listServices is what tells you the names
that exist, and getServiceMetrics only accepts one of those.
A service can also be sick because its host is: listNodes says which Fleet Agent hosts exist and whether their agents
are still reporting, getNodeMetrics answers "is the box out of disk or memory", and listContainers shows a crash loop
as a climbing restart count.`,
    retrievalTopic: 'service SLO uptime error budget probe',
    brief: { tool: 'getServiceMetrics', input: idInput('service') },
  },

  model: {
    kind: 'model',
    label: 'registered model',
    mode: 'model_registry',
    tools: ['listModels', 'getModelStats', 'getSloStatus', 'enableModelApi', 'updateModelStage'],
    guidance: `This session is about one registered model. Traffic, latency and error rate come from getModelStats;
stage, provider and API state come from the registry. Promoting a model or opening its prediction API are
changes — propose them, and say plainly that nothing happens until a human approves.
A registered model is NOT a monitored service: getServiceMetrics reads the /observe registry and will not find a
model by name, so do not reach for it to answer "how is this model performing?" — getModelStats is that answer.
It applies only once someone has monitored the model from the registry, which creates an Observe service of the
same name; if the user wants uptime, SLO status or charts over time for a model, say that monitoring it is the step
that produces them.`,
    retrievalTopic: 'model registry stage promotion governance',
    brief: { tool: 'getModelStats', input: idInput('model') },
  },

  datasource: {
    kind: 'datasource',
    label: 'connector',
    mode: 'datasource',
    tools: ['listDataSources', 'getDataSourceStatus', 'searchAuditLog'],
    guidance: `This session is about one data-source connector. Its status and last check message are the evidence;
you never see its credentials, so never guess at them — if the failure looks like an authentication problem,
say which field to check rather than inventing what it contains.`,
    retrievalTopic: 'data source connector configuration connection',
    brief: { tool: 'getDataSourceStatus', input: idInput('dataSourceId') },
  },

  trace: {
    kind: 'trace',
    label: 'trace',
    mode: 'traces',
    tools: ['getTrace', 'searchTraces'],
    guidance: `This session is about one distributed trace. The slowest spans are already sorted for you: name where the time
went, and whether it was one slow span or many. Correlate with logs on the same trace id before blaming a service.`,
    retrievalTopic: 'trace span latency instrumentation',
    brief: { tool: 'getTrace', input: idInput('traceId') },
  },

  log: {
    kind: 'log',
    label: 'log search',
    mode: 'logs',
    tools: ['searchTraces', 'getTrace', 'listDataSources', 'searchAuditLog'],
    guidance: `This session is about the log explorer. Start from the query the user was looking at, summarize what the matching
lines actually say, and follow a trace id into the trace when the lines carry one.`,
    retrievalTopic: 'logs telemetry collector ingest severity',
  },

  workflow: {
    kind: 'workflow',
    label: 'workflow',
    mode: 'workflow_builder',
    tools: [
      'listWorkflows',
      'listWorkflowRuns',
      'getWorkflowRun',
      'getTaskRunLogs',
      'draftWorkflow',
      'createWorkflow',
      'runWorkflow',
      'draftSkill',
    ],
    guidance: `This session is about workflow orchestration. A draft is inert — it is created paused and never schedules —
so say so when you make one. Running an existing workflow is a change and needs approval.
When a run went wrong, work down: listWorkflowRuns finds it, getWorkflowRun says which task stopped the graph, and
getTaskRunLogs says what that task printed. A task marked "upstream_failed" is a consequence — name the task with
status "error" as the cause, never one that was skipped because of it.`,
    retrievalTopic: 'workflow DAG task schedule trigger',
    brief: { tool: 'listWorkflowRuns', input: (scope) => ({ workflow: scope.id }) },
  },

  page: {
    kind: 'page',
    label: 'page',
    mode: 'ops',
    tools: [],
    guidance: 'The user opened this from a specific page and is asking about what is on it.',
  },

  // PLAN_10 Phase 4 — the case workspace's AI panel and drawer
  support_case: {
    kind: 'support_case',
    label: 'support case',
    mode: 'incident',
    tools: [
      'getSupportCase',
      'listCaseMessages',
      'listCaseEvidence',
      'getCaseTimeline',
      'searchSupportCases',
      'searchTraces',
      'getTrace',
      'listApplications',
      'listDeployments',
      'draftSkill',
    ],
    guidance: `This session is about one customer support case. The case itself (getSupportCase) carries the classification,
SLA state and customer; the conversation (listCaseMessages) is what the customer actually said; the technical
evidence (listCaseEvidence) is what their browser captured — console errors, failed requests, the page URL.
Work evidence-first: an error message or failing endpoint in the evidence is worth more than the customer's summary
of it. Check whether the platform saw the same thing (searchLogs, searchTraces) and whether a deployment lines up
with when the problem started (listDeployments). Similar past cases (searchSupportCases) may already name the fix.
Label every conclusion as FACT (directly observed in evidence or data you read), INFERENCE (likely, from correlation),
or RECOMMENDATION (what to do next). Never present an inference as certain.`,
    retrievalTopic: 'support case resolution runbook known issue troubleshooting',
    brief: { tool: 'getSupportCase', input: idInput('caseId') },
  },

  cloud_account: {
    kind: 'cloud_account',
    label: 'cloud account',
    mode: 'ops',
    tools: [
      'getCloudCost',
      'getCloudCostBreakdown',
      'getCloudCostSignals',
      'listCloudAccountResources',
      'listCloudResources',
      'listNodes',
    ],
    guidance: `This session is about one connected cloud provider account and, usually, what it costs.

Work from the bill down: getCloudCost is the total and the per-service split, getCloudCostBreakdown slices ONE
service by usage type, region or instance type (that is where "S3 went up" becomes "S3 GET requests in eu-west-1
went up"), and getCloudCostSignals is everything that did not need a model — stopped instances still holding
disks, load balancers with nothing healthy behind them, unused commitment, and the provider's own rightsizing
and anomaly findings. listCloudAccountResources says what is actually running.

Rules for money, which matter more here than anywhere else:
- NEVER state a saving, a price or a percentage that a tool did not return. You have no pricing catalogue. If a
  change would obviously save money but nothing priced it, say that it is not priced.
- A cost rise next to a deploy or a new resource is a CORRELATION. Say so; do not call it the cause.
- A tool that reports null for credits, commitments or recommendations means the provider would not tell us. That
  is not zero, and it is not "everything is fine".
- Compare like with like: a month-to-date total is not smaller than last month's, it is younger.

You can read this account and you cannot change anything in it. There is no stop, resize, delete or purchase
available to you and you must not imply otherwise — hand the operator the resource id and what to check.`,
    retrievalTopic: 'cloud cost billing budget rightsizing savings plan optimization',
    brief: { tool: 'getCloudCost', input: idInput('account') },
  },
}

export const scopeRecipe = (scope: AssistantScope | null | undefined): ScopeRecipe | null =>
  scope ? (SCOPE_RECIPES[scope.kind] ?? null) : null

/** The subject's noun — "application", "alert" — for prompt text and drawer headers. */
export const scopeLabel = (scope: AssistantScope | null | undefined): string =>
  scopeRecipe(scope)?.label ?? 'subject'

/**
 * The tools a scoped turn offers: the recipe's set plus the core reads, intersected
 * with what the caller's role already allows. The intersection is the important
 * half — a recipe naming `createAlertRule` offers nothing extra to a viewer.
 */
export function scopeTools(scope: AssistantScope | null | undefined, role: Role): AssistantTool<never>[] {
  const allowed = toolsFor(role)
  const recipe = scopeRecipe(scope)
  if (!recipe || recipe.tools.length === 0) return allowed
  const wanted = new Set([...recipe.tools, ...CORE_TOOLS, ...(recipe.brief ? [recipe.brief.tool] : [])])
  const narrowed = allowed.filter((tool) => wanted.has(tool.name))
  // a recipe that somehow narrows to nothing is a bug in this file, not a session
  // with no tools — fall back rather than silently shipping a blind assistant
  return narrowed.length > 0 ? narrowed : allowed
}

/** The subject line the prompt opens with — richer than N1's, because it now means something. */
export function scopePromptSection(scope: AssistantScope | null | undefined): string {
  const recipe = scopeRecipe(scope)
  if (!scope || !recipe) return ''
  const subject = [
    `This conversation is scoped to one ${recipe.label}`,
    scope.label ? `: ${scope.label}` : '',
    scope.id ? ` (id ${scope.id})` : '',
    '.',
  ].join('')
  return `\n${subject}
${recipe.guidance}
Stay on this subject: when the user asks about something else, say that this drawer is scoped to the ${recipe.label} and that the full assistant page can answer it.`
}

/**
 * The second retrieval pass (PLAN_9 N7 "scope drives the retrieval recipe").
 *
 * It is a separate query rather than extra words on the user's one, because both
 * retrieval paths would be damaged by concatenation: appended terms dilute an
 * embedding, and `websearch_to_tsquery` ANDs them, so a lexical search would go
 * from "few results" to "none".
 */
export const scopeRetrievalTopic = (scope: AssistantScope | null | undefined): string | null => {
  const recipe = scopeRecipe(scope)
  if (!recipe?.retrievalTopic) return null
  return scope?.label ? `${recipe.retrievalTopic} ${scope.label}` : recipe.retrievalTopic
}

/** The brief call for a scope, or null when there is nothing to read (no id, no primary tool). */
export function scopeBriefCall(
  scope: AssistantScope | null | undefined,
): { name: string; input: Record<string, unknown> } | null {
  const recipe = scopeRecipe(scope)
  if (!scope?.id || !recipe?.brief) return null
  return { name: recipe.brief.tool, input: recipe.brief.input(scope) }
}

/** `GET /assistant/scopes` — what each entry point will actually be able to do. */
export const serializeRecipe = (recipe: ScopeRecipe, role: Role) => ({
  kind: recipe.kind,
  label: recipe.label,
  mode: recipe.mode,
  tools: scopeTools({ kind: recipe.kind }, role).map((tool) => tool.name),
  /** the read this scope makes before the model's first word, if any */
  brief: recipe.brief?.tool ?? null,
})
