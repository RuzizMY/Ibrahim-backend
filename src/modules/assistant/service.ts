import { and, asc, desc, eq, sql } from 'drizzle-orm'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { assistantMessages, assistantSessions, assistantSettings, assistantToolCalls } from '../../db/schema.js'
import { errors } from '../../lib/errors.js'
import { vault } from '../../lib/vault.js'
import {
  predictionDrivers,
  type ChatMessage,
  type ChatResult,
  type PredictionDriver,
} from '../models/drivers.js'
import { providerMeta } from '../models/providers.js'
import type { ModelSource } from '../models/schemas.js'
import { loadModel, type ModelRow } from '../models/service.js'
import type { Role } from '../../plugins/auth.js'
import { contextBlock, contextCitations, retrieveForScope, type RetrievalResult } from './context.js'
import {
  promptedToolInstructions,
  deploymentToolLimits,
  runTool,
  runToolLoop,
  type ToolLoopOptions,
  type ToolOutputLimits,
  type ToolRunRecord,
} from './executor.js'
import { scopeBriefCall, scopeLabel, scopePromptSection, scopeRetrievalTopic, scopeTools } from './scope.js'
import { ALL_TOOLS, type AssistantTool, type ToolCitation, type ToolContext } from './tools.js'
import { createActionRequest, type ActionRequestRow } from './action-requests.js'
import type { AssistantActionTool } from './actions.js'
import type { AssistantMode, AssistantScope } from './schemas.js'
import { recordSkillUse } from './skills.js'

/**
 * PLAN_9 N1 — sessions, messages and one non-streaming turn.
 *
 * The assistant owns no credentials and no second model store: it resolves a
 * `models` row, then calls that provider's `chat()` driver with the vaulted key.
 * Everything it can reach, the caller could already reach through the UI.
 */

export type SessionRow = typeof assistantSessions.$inferSelect
export type MessageRow = typeof assistantMessages.$inferSelect
export type SettingsRow = typeof assistantSettings.$inferSelect

// ---- settings ---------------------------------------------------------------------

export interface AssistantSettings {
  defaultModelId: string | null
  fallbackModelId: string | null
  embeddingModelId: string | null
  allowCloudModels: boolean
  maxToolCallsPerTurn: number
  maxContextChunks: number
  enabled: boolean
  /** N5: days of conversation history kept. 0 = forever. */
  retentionDays: number
  /**
   * How much of a tool result reaches the prompt. `null` means "whatever this
   * deployment is configured for" (`ASSISTANT_TOOL_STRING_LIMIT`,
   * `ASSISTANT_MAX_TOOL_RESULTS`, `ASSISTANT_MAX_TOOL_OUTPUT_BYTES`) — which is
   * what every workspace had before these existed, so nothing changes until
   * somebody deliberately sets one.
   */
  toolStringLimit: number | null
  maxToolResultRows: number | null
  maxToolOutputBytes: number | null
}

/** A workspace with no row behaves as an enabled assistant with no model picked yet. */
const DEFAULT_SETTINGS: AssistantSettings = {
  defaultModelId: null,
  fallbackModelId: null,
  embeddingModelId: null,
  allowCloudModels: false,
  maxToolCallsPerTurn: 5,
  maxContextChunks: 8,
  enabled: true,
  retentionDays: 0,
  toolStringLimit: null,
  maxToolResultRows: null,
  maxToolOutputBytes: null,
}

export async function loadSettings(workspaceId: string): Promise<AssistantSettings> {
  const [row] = await db
    .select()
    .from(assistantSettings)
    .where(eq(assistantSettings.workspaceId, workspaceId))
    .limit(1)
  if (!row) return { ...DEFAULT_SETTINGS }
  return {
    defaultModelId: row.defaultModelId,
    fallbackModelId: row.fallbackModelId,
    embeddingModelId: row.embeddingModelId,
    allowCloudModels: row.allowCloudModels,
    maxToolCallsPerTurn: row.maxToolCallsPerTurn,
    maxContextChunks: row.maxContextChunks,
    enabled: row.enabled,
    retentionDays: row.retentionDays,
    toolStringLimit: row.toolStringLimit,
    maxToolResultRows: row.maxToolResultRows,
    maxToolOutputBytes: row.maxToolOutputBytes,
  }
}

/**
 * The clamps this workspace's turns run under: its own number where it set one,
 * the deployment's where it did not. Resolved per turn rather than cached, so
 * changing the setting takes effect on the next question and not the next
 * restart.
 */
export function toolLimitsFor(settings: AssistantSettings): ToolOutputLimits {
  const deployment = deploymentToolLimits()
  return {
    stringLimit: settings.toolStringLimit ?? deployment.stringLimit,
    maxResults: settings.maxToolResultRows ?? deployment.maxResults,
    maxOutputBytes: settings.maxToolOutputBytes ?? deployment.maxOutputBytes,
  }
}

/** Partial update over the effective settings — one row per workspace, created on first write. */
export async function saveSettings(
  workspaceId: string,
  patch: Partial<AssistantSettings>,
): Promise<AssistantSettings> {
  const current = await loadSettings(workspaceId)
  const next: AssistantSettings = { ...current, ...patch }
  await db
    .insert(assistantSettings)
    .values({ workspaceId, ...next })
    .onConflictDoUpdate({ target: assistantSettings.workspaceId, set: { ...next } })
  return next
}

// ---- model resolution (G15) --------------------------------------------------------

export interface ResolvedAssistantModel {
  model: ModelRow
  source: Extract<ModelSource, { kind: 'provider' }>
  apiKey: string | null
}

/**
 * The assistant's model is an ordinary registry row. It must be provider-backed
 * (an upload/path row has no endpoint to talk to), its provider must have a chat
 * driver, and — unless the workspace opted in — it must run on infrastructure the
 * customer owns.
 */
export async function resolveAssistantModel(
  workspaceId: string,
  modelId: string | null,
  settings: AssistantSettings,
): Promise<ResolvedAssistantModel> {
  const id = modelId ?? settings.defaultModelId
  if (!id) {
    throw errors.conflict(
      'no_assistant_model',
      'No assistant model is configured — pick one in the workspace assistant settings',
    )
  }
  const model = await loadModel(workspaceId, id)
  const source = model.source as ModelSource
  if (source.kind !== 'provider') {
    throw errors.conflict(
      'not_a_provider_model',
      `Model "${model.slug}" is a ${source.kind} source — the assistant needs a provider-backed model`,
    )
  }
  const meta = providerMeta(source.provider)
  if (!meta.supportsChat || !predictionDrivers[source.provider].chat) {
    throw errors.conflict(
      'model_not_chat_capable',
      `${meta.label} has no chat API — pick an Ollama, OpenAI-compatible or other chat-capable model`,
      { provider: source.provider },
    )
  }
  if (!settings.allowCloudModels && !meta.selfHosted) {
    throw errors.conflict(
      'cloud_model_blocked',
      `${meta.label} is a hosted provider and this workspace only allows self-hosted models`,
      { provider: source.provider },
    )
  }
  const apiKey = source.credRef ? await vault.get('model', model.id, source.credRef) : null
  return { model, source, apiKey }
}

// ---- prompt contract (PLAN_9 §12) ---------------------------------------------------

const MODE_GUIDANCE: Record<AssistantMode, string> = {
  ops: 'Focus on operational investigation across services, infrastructure and deployments.',
  logs: 'Focus on searching, summarizing and explaining log data.',
  metrics: 'Focus on time series, SLOs and anomaly explanation.',
  traces: 'Focus on distributed traces, span latency and bottlenecks.',
  datasource: 'Focus on connector configuration, connectivity and query errors.',
  model_registry: 'Focus on model metadata, stages, performance and governance risk.',
  incident: 'Focus on alert triage and a concrete response plan.',
  analysis: 'Focus on cross-source correlation and investigation.',
  workflow_builder: 'Focus on drafting workflows and automations.',
  dashboard_builder: 'Focus on drafting dashboards and panels.',
}

const BASE_PROMPT = `You are Ibrahim's operations assistant, running inside the Ibrahim software operations platform.

Never claim that a service, model, alert or data source has a particular state unless that came from data you were given.
When evidence is incomplete, say what is missing and what you would need to check.
Prefer concise operational summaries: likely cause, evidence, recommended next steps.
Never reveal secrets, credentials or tokens.
Never claim to have performed a change unless a tool result in this conversation says it happened.
Respect workspace boundaries: only discuss the workspace the user is in.`

const RESPONSE_GUIDANCE = `Match the answer shape to the question:
- Status question: current status, evidence, risk, next check.
- Incident or outage: impact, evidence timeline, likely cause, immediate actions, follow-up.
- How-to or fix request: ordered steps, exact tool/data references, rollback or safety note.
- Comparison or decision: recommendation first, tradeoffs, confidence and missing data.
- Unknown or stale evidence: say what is uncertain and which read would settle it.

Citation discipline:
- Use [doc:N] only for documentation you actually used.
- Prefer live tool evidence over retrieved docs for current state.
- When a procedural [doc:N] skill fits the case, say you are using that playbook and still verify the live state.`

/** Tools switched off for the workspace (`maxToolCallsPerTurn: 0`) — say so rather
 *  than letting the model invent live state it cannot read. */
const NO_TOOLS_NOTE = `You currently have no platform tools connected to this session: you cannot read logs, metrics, traces, alerts or registry state.
Answer from what the user tells you and from your general knowledge of the platform, and say plainly when an answer would require live data you cannot see.`

/** PLAN_9 §12 — the tool-first contract, in force whenever the executor is available. */
const TOOLS_NOTE = `You can read live platform data with the tools you have been given. Use them before making any
operational claim: a service's health, an alert's state, a model's traffic, what a log or trace says.
Never state a fact about this workspace that did not come from a tool result in this conversation.
If a tool returns nothing, or a result is marked truncated, say so instead of filling the gap.

Call a tool through the tool interface. Do not write the call out as text or JSON in your reply — a reply that
contains {"name": ..., "parameters": ...} is not a tool call, it is you telling the user about one, and nothing
will have been read.

Never invent an identifier. The example values in a tool's schema ("your_app_name", "service_name") are
documentation, not data: when you do not know which application, service, model or cluster the user means,
call the matching list tool first and use a name it returned.

Some tools change things. A draft tool (draftAlertRule, draftDashboard, addDashboardPanels, draftWorkflow, draftSkill) saves something
inert — a disabled rule, an empty dashboard, a paused workflow — and takes effect immediately; say what you
created and that it is not active yet. A draftSkill is not retrieved as a playbook until a human publishes it.
draftMockServer is the one draft that is live at once: it serves canned JSON or text at a public URL and touches
no data, so give the user the URLs it returned. A SQL-backed endpoint is deploySqlEndpoint — it needs approval.
To build a dashboard: draftDashboard, then addDashboardPanels over a dataset (listDatasets, getDatasetFields).
If the data is not in any dataset yet, propose one with createDataset — it needs approval, so stop there and
tell the user to approve it, then add the panels once it exists. You never run SQL yourself.
Every other changing tool creates an approval request instead of doing
anything: when one returns "requires_approval", nothing has changed, so tell the user what you proposed and
that it is waiting for them. Never describe a proposed change as done.

For an investigation, answer in this shape:
Summary
Evidence (what the tools actually returned)
Likely cause
Recommended next steps
For a simple question, just answer it.`

export type ToolMode = 'native' | 'prompted' | 'none'

export function buildSystemPrompt(
  mode: AssistantMode,
  scope: AssistantScope | null,
  toolMode: ToolMode = 'none',
  /** PLAN_9 N4 — retrieved documentation, already labelled and byte-capped */
  context: string | null = null,
  /** PLAN_9 N6 — the caller's tool set; a viewer is never shown a write tool */
  tools: AssistantTool<never>[] = ALL_TOOLS,
  /** PLAN_9 N7 — the scoped subject's live state, read at the start of this turn */
  brief: string | null = null,
): string {
  // N7: the scope now carries a tool subset and investigation guidance, so it is
  // worth a paragraph rather than the single sentence N1 shipped
  const scopeSection = scopePromptSection(scope)
  const toolsSection =
    toolMode === 'none'
      ? NO_TOOLS_NOTE
      : toolMode === 'prompted'
        ? `${TOOLS_NOTE}\n\n${promptedToolInstructions(tools)}`
        : TOOLS_NOTE
  // the brief is tool output, so it sits with the tool contract and above the
  // documentation block — the ordering the prompt asserts is the ordering it reads in
  return `${BASE_PROMPT}\n\n${MODE_GUIDANCE[mode]}${scopeSection}\n\n${RESPONSE_GUIDANCE}\n\n${toolsSection}${brief ? `\n\n${brief}` : ''}${context ? `\n\n${context}` : ''}`
}

/**
 * PLAN_9 N7 — the subject, read before the model says anything.
 *
 * A drawer opened on an alert should not spend its first tool call discovering
 * which alert it is looking at. The scope's primary read runs up front and its
 * result is pinned into the prompt, labelled as read *now* so the model treats it
 * as current state rather than as something the user typed.
 */
const briefBlock = (label: string, encoded: string): string =>
  `Current state of this ${label}, read from the platform at the start of this turn. Treat it exactly like a tool
result you ran yourself: it is live data, it is what the user is looking at, and you do not need to look it up again.

${encoded}`

// ---- sessions + messages -------------------------------------------------------------

export async function loadSession(workspaceId: string, id: string): Promise<SessionRow> {
  const [row] = await db
    .select()
    .from(assistantSessions)
    .where(and(eq(assistantSessions.id, id), eq(assistantSessions.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('assistant session', id)
  return row
}

export async function listMessages(sessionId: string, limit: number): Promise<MessageRow[]> {
  return db
    .select()
    .from(assistantMessages)
    .where(eq(assistantMessages.sessionId, sessionId))
    .orderBy(asc(assistantMessages.createdAt), asc(assistantMessages.id))
    .limit(limit)
}

/** Newest N turns, oldest first — the window replayed into a provider call. */
async function recentMessages(sessionId: string, limit: number): Promise<MessageRow[]> {
  const rows = await db
    .select()
    .from(assistantMessages)
    .where(eq(assistantMessages.sessionId, sessionId))
    .orderBy(desc(assistantMessages.createdAt), desc(assistantMessages.id))
    .limit(limit)
  return rows.reverse()
}

/** First user message becomes the session title when the caller did not supply one. */
export const deriveTitle = (content: string): string => {
  const line = content.trim().split('\n')[0] ?? ''
  return line.length > 60 ? `${line.slice(0, 57)}…` : line || 'New conversation'
}

/**
 * PLAN_10 Phase 4 — the session a subject's AI work lands in. Same lookup the
 * drawer uses (`GET /assistant/sessions?scopeKind&scopeId`), so a triage run
 * from the case page and the "Explain this" drawer continue one thread instead
 * of stacking parallel conversations about the same subject.
 */
export async function findOrCreateScopedSession(args: {
  workspaceId: string
  scope: AssistantScope
  mode: AssistantMode
  title: string
  createdBy: string
  settings: AssistantSettings
  /** pin a specific model on creation (support settings pick their own) */
  modelId?: string | null
}): Promise<SessionRow> {
  const [existing] = await db
    .select()
    .from(assistantSessions)
    .where(
      and(
        eq(assistantSessions.workspaceId, args.workspaceId),
        sql`${assistantSessions.scope}->>'kind' = ${args.scope.kind}`,
        sql`${assistantSessions.scope}->>'id' = ${args.scope.id ?? ''}`,
      ),
    )
    .orderBy(desc(assistantSessions.updatedAt))
    .limit(1)
  if (existing) return existing
  // a session pins its model at create time, exactly like POST /assistant/sessions
  const resolved = await resolveAssistantModel(args.workspaceId, args.modelId ?? null, args.settings)
  const [row] = await db
    .insert(assistantSessions)
    .values({
      workspaceId: args.workspaceId,
      title: args.title,
      mode: args.mode,
      scope: args.scope,
      modelId: resolved.model.id,
      createdBy: args.createdBy,
    })
    .returning()
  if (!row) throw errors.internal('assistant session insert failed')
  return row
}

/**
 * Re-pin an existing session's model. Validated through the same resolver the
 * session-create path uses, so a session can never point at a model the
 * workspace is not allowed to call.
 */
export async function setSessionModel(
  workspaceId: string,
  session: SessionRow,
  modelId: string,
  settings: AssistantSettings,
): Promise<SessionRow> {
  await resolveAssistantModel(workspaceId, modelId, settings)
  const [row] = await db
    .update(assistantSessions)
    .set({ modelId })
    .where(and(eq(assistantSessions.workspaceId, workspaceId), eq(assistantSessions.id, session.id)))
    .returning()
  return row ?? { ...session, modelId }
}

export interface TurnResult {
  userMessage: MessageRow
  assistantMessage: MessageRow
  chat: ChatResult
  model: ModelRow
  toolCalls: ToolRunRecord[]
  /** PLAN_9 N5 — how this turn retrieved, so the metric can say why an answer was thin */
  retrieval: RetrievalResult
  /** PLAN_9 N6 — changes the model proposed; nothing here has happened yet */
  actionRequests: ActionRequestRow[]
}

interface PreparedTurn {
  resolved: ResolvedAssistantModel
  userMessage: MessageRow
  messages: ChatMessage[]
  toolMode: ToolMode
  toolCtx: ToolContext
  maxToolCalls: number
  /** the workspace's tool-output clamps, falling back to the deployment's */
  limits: ToolOutputLimits
  /** PLAN_9 N7 — the tools this turn offers: the scope's subset, or the role's set */
  tools: AssistantTool<never>[]
  /** PLAN_9 N7 — the scope brief, already run: it counts as a tool call of this turn */
  primed: { records: ToolRunRecord[]; citations: ToolCitation[] }
  /** PLAN_9 N4 — what retrieval found for this question, and how it found it */
  retrieval: RetrievalResult
  /** PLAN_9 N6 — turns a write-tool call into a pending approval; absent for a viewer */
  propose?: ToolLoopOptions['propose']
  /** requests this turn produced, in the order the model asked for them */
  actionRequests: ActionRequestRow[]
}

export interface TurnActor {
  userId: string
  /** the caller's role — every tool runs as them, never above them */
  role: Role
}

/**
 * Everything a turn needs before the provider is touched. The user message is
 * written *first* so a failed or abandoned turn leaves a retryable conversation
 * rather than a hole.
 *
 * The tool mode is decided here, from two facts: whether the workspace allows any
 * tool calls at all (`maxToolCallsPerTurn`), and whether the endpoint can be handed
 * a `tools` array natively — the catalog answers the second, and the prompt changes
 * shape accordingly (PLAN_9 G8).
 */
async function prepareTurn(
  workspaceId: string,
  session: SessionRow,
  content: string,
  settings: AssistantSettings,
  actor: TurnActor,
): Promise<PreparedTurn> {
  const resolved = await resolveAssistantModel(workspaceId, session.modelId, settings)

  const [userMessage] = await db
    .insert(assistantMessages)
    .values({ workspaceId, sessionId: session.id, role: 'user', content })
    .returning()
  if (!userMessage) throw errors.internal('assistant message insert failed')

  const scope = session.scope as AssistantScope | null
  const toolCtx: ToolContext = { workspaceId, userId: actor.userId, role: actor.role }
  // N7: the scope narrows what is offered; the role still decides what is allowed,
  // and the narrowing happens inside that, never around it
  const tools = scopeTools(scope, actor.role)

  let maxToolCalls = settings.maxToolCallsPerTurn
  const limits = toolLimitsFor(settings)
  const toolMode: ToolMode =
    maxToolCalls <= 0 ? 'none' : providerMeta(resolved.source.provider).supportsTools ? 'native' : 'prompted'

  // PLAN_9 N4: retrieval runs on the question that was just asked, not the whole
  // thread — a follow-up about a different subject should retrieve that subject.
  // N7 adds the scope's own topic pass on top. It never throws: retrieval degrades
  // to keyword search or to nothing.
  const retrieval = await retrieveForScope(workspaceId, content, settings, scopeRetrievalTopic(scope))

  /**
   * N7 — the brief. It runs through the same `runTool` the loop uses, so it is
   * redacted, clamped, recorded and cited identically; it costs one of the turn's
   * tool calls, because it is one. It repeats every turn on purpose: the history
   * replays only user and assistant messages, and a drawer whose subject changed
   * state between turns must not answer from the first turn's snapshot.
   */
  const primed = { records: [] as ToolRunRecord[], citations: [] as ToolCitation[] }
  let brief: string | null = null
  const briefCall = toolMode === 'none' ? null : scopeBriefCall(scope)
  if (briefCall) {
    const run = await runTool(
      { ctx: toolCtx, tools, limits },
      { id: `brief_${briefCall.name}`, name: briefCall.name, arguments: briefCall.input },
      limits.maxOutputBytes,
    )
    // a failed brief is not a failed turn: the subject may have been deleted, and
    // the model can still be told what was tried and let the user know
    primed.records.push(run.run)
    primed.citations.push(...run.citations)
    brief = briefBlock(scopeLabel(scope), run.encoded)
    maxToolCalls = Math.max(0, maxToolCalls - 1)
  }

  const history = await recentMessages(session.id, config.ASSISTANT_HISTORY_MESSAGES)
  const messages: ChatMessage[] = [
    {
      role: 'system',
      content: buildSystemPrompt(
        session.mode as AssistantMode,
        scope,
        toolMode,
        contextBlock(retrieval),
        tools,
        brief,
      ),
    },
    ...history
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content })),
  ]
  /**
   * PLAN_9 N6 — the only way a write tool becomes anything. A viewer gets no
   * `propose` at all: they are never offered a write tool, and a model that
   * invents one is told plainly that this session cannot request changes.
   */
  const actionRequests: ActionRequestRow[] = []
  const propose =
    actor.role === 'viewer'
      ? undefined
      : async ({ tool, input }: { tool: AssistantTool<never>; input: Record<string, unknown> }) => {
          const row = await createActionRequest({
            workspaceId,
            sessionId: session.id,
            tool: tool as unknown as AssistantActionTool<never>,
            input,
            createdBy: actor.userId,
          })
          actionRequests.push(row)
          return { id: row.id, title: row.title }
        }

  return {
    resolved,
    userMessage,
    messages,
    toolMode,
    toolCtx,
    maxToolCalls,
    limits,
    tools,
    primed,
    retrieval,
    propose,
    actionRequests,
  }
}

/** Persist the reply and stamp the session — shared by the buffered and streamed paths. */
async function finishTurn(
  workspaceId: string,
  session: SessionRow,
  prepared: PreparedTurn,
  chat: ChatResult,
  tools: { records: ToolRunRecord[]; citations: ToolCitation[] },
): Promise<MessageRow> {
  const citedDocs = citedDocuments(prepared.retrieval, chat.content)
  const [assistantMessage] = await db
    .insert(assistantMessages)
    .values({
      workspaceId,
      sessionId: session.id,
      role: 'assistant',
      content: chat.content,
      // deduped: five tools can all cite the same alert, and a citation list that
      // repeats itself reads as noise
      citations: dedupeCitations([...tools.citations, ...citedDocs]),
      tokensIn: chat.usage?.inputTokens ?? null,
      tokensOut: chat.usage?.outputTokens ?? null,
      modelId: prepared.resolved.model.id,
      finishReason: chat.finishReason ?? null,
    })
    .returning()
  if (!assistantMessage) throw errors.internal('assistant reply insert failed')
  await persistToolCalls(workspaceId, session.id, assistantMessage.id, tools.records)
  await recordCitedSkillUses(workspaceId, prepared.retrieval, chat.content)
  await touchSession(session, prepared.userMessage.content)
  return assistantMessage
}

const DOC_MARKER = /\[doc:(\d+)\]/g

/**
 * Only the documents the answer actually leaned on (PLAN_9 N4).
 *
 * Every retrieved chunk was in the prompt, but citing all eight on every turn
 * would make the citation list meaningless — it would say "retrieval ran", not
 * "this is where the answer came from". The context block asks the model to write
 * `[doc:N]`; those markers are the citation list.
 */
const citedDocuments = (retrieval: RetrievalResult, content: string): ToolCitation[] => {
  const all = contextCitations(retrieval)
  const used = new Set<number>()
  for (const match of content.matchAll(DOC_MARKER)) used.add(Number(match[1]))
  return [...used]
    .sort((a, b) => a - b)
    .map((index) => all[index - 1])
    .filter((citation): citation is ToolCitation => citation !== undefined)
}

const recordCitedSkillUses = async (workspaceId: string, retrieval: RetrievalResult, content: string): Promise<void> => {
  const used = new Set<number>()
  for (const match of content.matchAll(DOC_MARKER)) used.add(Number(match[1]))
  const skillIds = [...used]
    .map((index) => retrieval.chunks[index - 1]?.skillId)
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
  await Promise.all([...new Set(skillIds)].map((id) => recordSkillUse(workspaceId, id).catch(() => null)))
}

const dedupeCitations = (citations: ToolCitation[]): ToolCitation[] => {
  const seen = new Set<string>()
  return citations.filter((citation) => {
    const key = `${citation.kind}:${citation.resourceId ?? citation.label}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * Tool calls are written once, at the end of the turn, against the reply they
 * produced. The in-memory records already carry real start/finish stamps, so the
 * timeline is accurate without a row round-trip per call.
 */
async function persistToolCalls(
  workspaceId: string,
  sessionId: string,
  messageId: string,
  records: ToolRunRecord[],
): Promise<void> {
  if (records.length === 0) return
  await db.insert(assistantToolCalls).values(
    records.map((record) => ({
      workspaceId,
      sessionId,
      messageId,
      name: record.name,
      input: record.input,
      output: (record.output ?? null) as Record<string, unknown> | null,
      status: record.status,
      risk: record.risk,
      error: record.error ?? null,
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
    })),
  )
}

const touchSession = (session: SessionRow, firstContent: string) =>
  db
    .update(assistantSessions)
    .set({
      updatedAt: new Date().toISOString(),
      ...(session.title === '' ? { title: deriveTitle(firstContent) } : {}),
    })
    .where(eq(assistantSessions.id, session.id))

const chatArgsFor = (prepared: PreparedTurn, signal?: AbortSignal) => ({
  modelId: prepared.resolved.source.modelId,
  apiKey: prepared.resolved.apiKey,
  baseUrl: prepared.resolved.source.baseUrl ?? null,
  timeoutMs: config.ASSISTANT_CHAT_TIMEOUT_MS,
  signal,
})

const emptyTools = { records: [] as ToolRunRecord[], citations: [] as ToolCitation[] }

/**
 * One non-streaming turn: persist the user message, replay the recent window with
 * a system prompt, let the model read what it needs through tools, persist the reply.
 */
export async function runTurn(args: {
  workspaceId: string
  session: SessionRow
  content: string
  settings: AssistantSettings
  actor: TurnActor
}): Promise<TurnResult> {
  const { workspaceId, session, content, settings, actor } = args
  const prepared = await prepareTurn(workspaceId, session, content, settings, actor)
  const driver = predictionDrivers[prepared.resolved.source.provider]
  const chatArgs = chatArgsFor(prepared)

  if (prepared.toolMode === 'none') {
    const chat = await driver.chat!({ ...chatArgs, messages: prepared.messages })
    const assistantMessage = await finishTurn(workspaceId, session, prepared, chat, emptyTools)
    return {
      userMessage: prepared.userMessage,
      assistantMessage,
      chat,
      model: prepared.resolved.model,
      toolCalls: [],
      retrieval: prepared.retrieval,
      actionRequests: prepared.actionRequests,
    }
  }

  const loop = await runToolLoop({
    ctx: prepared.toolCtx,
    driver,
    chatArgs,
    messages: prepared.messages,
    nativeTools: prepared.toolMode === 'native',
    maxToolCalls: prepared.maxToolCalls,
    limits: prepared.limits,
    tools: prepared.tools,
    propose: prepared.propose,
  })
  // no answer means the budget ran out mid-investigation: ask once more, without
  // tools, so the model has to conclude from what it already read
  const chat = loop.answer ?? (await driver.chat!({ ...chatArgs, messages: loop.messages }))
  // N7: the scope brief ran first and is part of this turn's evidence — it is
  // recorded, timelined and cited exactly like the calls the model chose itself
  const toolCalls = [...prepared.primed.records, ...loop.toolCalls]
  const assistantMessage = await finishTurn(workspaceId, session, prepared, chat, {
    records: toolCalls,
    citations: [...prepared.primed.citations, ...loop.citations],
  })
  return {
    userMessage: prepared.userMessage,
    assistantMessage,
    chat,
    model: prepared.resolved.model,
    toolCalls,
    retrieval: prepared.retrieval,
    actionRequests: prepared.actionRequests,
  }
}

export interface StreamTurnResult {
  userMessage: MessageRow
  /** null only when the client vanished before a single token arrived */
  assistantMessage: MessageRow | null
  chat: ChatResult
  model: ModelRow
  aborted: boolean
  toolCalls: ToolRunRecord[]
  retrieval: RetrievalResult
  actionRequests: ActionRequestRow[]
}

/**
 * PLAN_9 N2/N3 — the same turn, streamed, with tool rounds in front of it.
 *
 * A client disconnect aborts the upstream request but not the turn: whatever
 * tokens already arrived are persisted with `finishReason: 'aborted'`, so a
 * dropped stream leaves a coherent (if short) message instead of nothing. Both
 * writes happen after the socket is gone, which is fine — they are ours, not the
 * client's.
 */
export async function runTurnStreaming(args: {
  workspaceId: string
  session: SessionRow
  content: string
  settings: AssistantSettings
  signal: AbortSignal
  actor: TurnActor
  onUserMessage?: (message: MessageRow) => void
  onDelta: (text: string) => void
  onToolStart?: (call: { name: string; input: Record<string, unknown> }) => void
  onToolEnd?: (record: ToolRunRecord) => void
}): Promise<StreamTurnResult> {
  const { workspaceId, session, content, settings, signal, actor } = args
  const prepared = await prepareTurn(workspaceId, session, content, settings, actor)
  args.onUserMessage?.(prepared.userMessage)
  // N7: the brief already ran, inside prepareTurn — replay it onto the live
  // timeline so the drawer shows the read its answer is standing on
  for (const record of prepared.primed.records) {
    args.onToolStart?.({ name: record.name, input: record.input })
    args.onToolEnd?.(record)
  }

  const driver = predictionDrivers[prepared.resolved.source.provider]
  const chatArgs = chatArgsFor(prepared, signal)

  let text = ''
  const emit = (chunk: string): void => {
    text += chunk
    args.onDelta(chunk)
  }

  let chat: ChatResult = { content: '' }
  let aborted = false
  const records: ToolRunRecord[] = [...prepared.primed.records]
  const citations: ToolCitation[] = [...prepared.primed.citations]

  try {
    if (prepared.toolMode === 'none') {
      chat = await streamAnswer(driver, { ...chatArgs, messages: prepared.messages }, emit)
    } else {
      const loop = await runToolLoop({
        ctx: prepared.toolCtx,
        driver,
        chatArgs,
        messages: prepared.messages,
        nativeTools: prepared.toolMode === 'native',
        maxToolCalls: prepared.maxToolCalls,
        limits: prepared.limits,
        tools: prepared.tools,
        propose: prepared.propose,
        stream: true,
        onDelta: emit,
        onToolStart: args.onToolStart,
        onToolEnd: (record) => {
          records.push(record)
          args.onToolEnd?.(record)
        },
      })
      citations.push(...loop.citations)
      if (loop.answer) {
        chat = loop.answer
        // a prompted-JSON endpoint cannot stream its decision rounds, so its answer
        // arrives whole — push it out as one frame rather than dropping it
        if (!loop.answerStreamed && chat.content) emit(chat.content)
      } else {
        chat = await streamAnswer(driver, { ...chatArgs, messages: loop.messages }, emit)
      }
    }
  } catch (err) {
    // only an abort is recoverable — anything else is a real provider failure
    if (!signal.aborted) throw err
    aborted = true
    chat = { content: text, finishReason: 'aborted' }
  }
  if (!chat.content && text) chat = { ...chat, content: text }

  // nothing arrived before the client left: there is no reply worth storing
  if (aborted && chat.content === '') {
    await touchSession(session, content)
    return {
      userMessage: prepared.userMessage,
      assistantMessage: null,
      chat,
      model: prepared.resolved.model,
      aborted,
      toolCalls: records,
      retrieval: prepared.retrieval,
      actionRequests: prepared.actionRequests,
    }
  }

  const assistantMessage = await finishTurn(workspaceId, session, prepared, chat, { records, citations })
  return {
    userMessage: prepared.userMessage,
    assistantMessage,
    chat,
    model: prepared.resolved.model,
    aborted,
    toolCalls: records,
    retrieval: prepared.retrieval,
    actionRequests: prepared.actionRequests,
  }
}

/** Final answer, streamed when the endpoint can — one frame when it cannot. */
async function streamAnswer(
  driver: PredictionDriver,
  ctx: Parameters<NonNullable<PredictionDriver['chat']>>[0],
  emit: (text: string) => void,
): Promise<ChatResult> {
  if (!driver.chatStream) {
    const chat = await driver.chat!(ctx)
    if (chat.content) emit(chat.content)
    return chat
  }
  let result: ChatResult = { content: '' }
  for await (const frame of driver.chatStream(ctx)) {
    if (frame.type === 'content') emit(frame.text)
    else result = frame.result
  }
  return result
}

// ---- serialization -------------------------------------------------------------------

export const serializeSession = (row: SessionRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  title: row.title,
  mode: row.mode,
  scope: (row.scope as AssistantScope | null) ?? null,
  modelId: row.modelId,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

export type ToolCallRow = typeof assistantToolCalls.$inferSelect

export const serializeToolCall = (row: ToolCallRow) => ({
  id: row.id,
  name: row.name,
  input: row.input,
  output: row.output,
  status: row.status,
  risk: row.risk,
  error: row.error,
  startedAt: row.startedAt,
  finishedAt: row.finishedAt,
  durationMs: row.finishedAt ? new Date(row.finishedAt).getTime() - new Date(row.startedAt).getTime() : null,
})

export const serializeMessage = (row: MessageRow, toolCalls: ToolCallRow[] = []) => ({
  id: row.id,
  sessionId: row.sessionId,
  role: row.role,
  content: row.content,
  citations: row.citations ?? [],
  toolCalls: toolCalls.map(serializeToolCall),
  tokensIn: row.tokensIn,
  tokensOut: row.tokensOut,
  modelId: row.modelId,
  finishReason: row.finishReason,
  createdAt: row.createdAt,
})

/**
 * A thread with its evidence attached. Read as two queries and joined in memory:
 * a message has a handful of tool calls at most, and this keeps the message list
 * query identical to the one N1 shipped.
 */
export async function listMessagesWithTools(
  workspaceId: string,
  sessionId: string,
  limit: number,
): Promise<Array<ReturnType<typeof serializeMessage>>> {
  const messages = await listMessages(sessionId, limit)
  const calls = await db
    .select()
    .from(assistantToolCalls)
    .where(and(eq(assistantToolCalls.workspaceId, workspaceId), eq(assistantToolCalls.sessionId, sessionId)))
    .orderBy(asc(assistantToolCalls.startedAt))
  const byMessage = new Map<string, ToolCallRow[]>()
  for (const call of calls) {
    if (!call.messageId) continue
    const bucket = byMessage.get(call.messageId) ?? []
    bucket.push(call)
    byMessage.set(call.messageId, bucket)
  }
  return messages.map((message) => serializeMessage(message, byMessage.get(message.id) ?? []))
}
