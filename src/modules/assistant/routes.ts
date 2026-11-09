import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify'
import { filterToolsByAccess } from './tool-modules.js'
import { and, asc, desc, eq, ilike, or, sql } from 'drizzle-orm'
import { v7 as newId } from 'uuid'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import {
  assistantActionRequests,
  assistantContextDocuments,
  assistantContextSources,
  assistantMessages,
  assistantSkills,
  assistantSessions,
  assistantToolCalls,
} from '../../db/schema.js'
import { writeAudit } from '../../lib/audit.js'
import { AppError, errors } from '../../lib/errors.js'
import { writeSseHead } from '../../lib/sse.js'
import {
  actionRequestQuerySchema,
  createContextSourceSchema,
  contextListQuerySchema,
  contextSearchSchema,
  rejectActionSchema,
  createSkillSchema,
  patchSkillSchema,
  skillFeedbackSchema,
  skillListQuerySchema,
  statsQuerySchema,
  createDocumentSchema,
  patchContextSourceSchema,
  patchDocumentVisibilitySchema,
  createMessageSchema,
  createSessionSchema,
  listQuerySchema,
  patchSessionSchema,
  putSettingsSchema,
  sessionListQuerySchema,
  toolsQuerySchema,
} from './schemas.js'
import { SCOPE_RECIPES, scopeTools, serializeRecipe } from './scope.js'
import {
  contextStatus,
  deleteDocumentsBySourceId,
  deleteDocument,
  indexDocument,
  resolveEmbedder,
  retrieveContext,
  serializeDocument,
} from './context.js'
import { claimIndexRun, docRoots, listContextSources, readIndexRun } from './indexer.js'
import {
  approveActionRequest,
  listActionRequests,
  loadActionRequest,
  rejectActionRequest,
  serializeActionRequest,
} from './action-requests.js'
import { assistantStats, recordAssistantMessage, recordToolCalls } from './metrics.js'
import { getQueue } from '../../queue/index.js'
import {
  loadSession,
  loadSettings,
  listMessagesWithTools,
  resolveAssistantModel,
  runTurn,
  runTurnStreaming,
  saveSettings,
  serializeMessage,
  serializeSession,
  type StreamTurnResult,
  type TurnActor,
  type TurnResult,
} from './service.js'
import { deploymentToolLimits } from './executor.js'
import { toolDefinitions, toolsFor } from './tools.js'
import {
  createSkill,
  deleteSkill,
  listSkills,
  recordSkillFeedback,
  serializeSkill,
  updateSkill,
} from './skills.js'

/**
 * PLAN_9 N1 — assistant sessions, messages and workspace settings.
 *
 * The assistant has no authority of its own: every route runs the same
 * workspace scoping and role checks the rest of the platform runs, and the model
 * it talks to is a `models` row the caller can already see.
 */
export async function assistantRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:assistant')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:assistant')]
  const admin: preHandlerHookHandler[] = [app.requireRole('admin'), app.requireScope('write:assistant')]

  const audit = (
    req: { workspaceId?: string | null; auth: { userId: string } | null; ip: string },
    action: string,
    id: string,
    metadata?: Record<string, unknown>,
  ) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action,
      resourceType: 'assistant_session',
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  /**
   * Per-workspace kill switch (G13): an admin turning the assistant off closes
   * every path that talks to a model, while the settings routes stay reachable so
   * it can be turned back on. Plugin-scoped, so it touches no other module.
   */
  app.addHook('preHandler', async (req) => {
    // settings stay reachable so it can be turned back on, and stats stay reachable
    // because the first thing an admin does after disabling it is look at why (N5)
    if (req.url.includes('/assistant/settings') || req.url.includes('/assistant/stats')) return
    if (!req.workspaceId) return
    const settings = await loadSettings(req.workspaceId)
    if (!settings.enabled) {
      throw errors.conflict('assistant_disabled', 'The assistant is disabled for this workspace')
    }
  })

  /** Tools run as the caller, never above them (PLAN_9 §17). */
  const actorOf = (req: FastifyRequest): TurnActor => ({
    userId: req.auth!.userId,
    role: req.memberRole ?? 'viewer',
  })

  const serializeContextSource = (row: typeof assistantContextSources.$inferSelect) => ({
    id: row.id,
    name: row.name,
    kind: row.kind,
    source: row.source,
    memoryTier: row.memoryTier,
    enabled: row.enabled,
    visibility: row.visibility,
    pinned: row.pinned,
    priority: row.priority,
    staleAfterDays: row.staleAfterDays,
    reindexEveryHours: row.reindexEveryHours,
    config: row.config,
    lastIndexedAt: row.lastIndexedAt,
    lastError: row.lastError,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  })

  const auditSkill = (
    req: FastifyRequest,
    action: string,
    skill: typeof assistantSkills.$inferSelect,
    metadata?: Record<string, unknown>,
  ) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action,
      resourceType: 'assistant_skill',
      resourceId: skill.id,
      metadata,
      ip: req.ip,
    })

  /**
   * PLAN_9 N5 — one place that closes out a turn: the audit trail (§17 "every tool
   * call must be audit logged") and the metric documents (§15).
   *
   * Both paths — buffered and streamed — go through here, because a turn that only
   * gets recorded when it happens to be buffered is not observability.
   */
  const recordTurn = async (
    req: FastifyRequest,
    session: { id: string; mode: string },
    turn: TurnResult | StreamTurnResult,
    opts: { durationMs: number; streamed: boolean; aborted?: boolean; failed?: boolean },
  ): Promise<void> => {
    const messageId = turn.assistantMessage?.id ?? null
    const source = turn.model.source as { provider?: string }
    await audit(req, 'assistant.message', session.id, {
      messageId,
      modelId: turn.model.id,
      tokensIn: turn.chat.usage?.inputTokens,
      tokensOut: turn.chat.usage?.outputTokens,
      durationMs: opts.durationMs,
      stream: opts.streamed,
      aborted: opts.aborted ?? false,
      retrieval: turn.retrieval.mode,
      tools: turn.toolCalls.map((call) => call.name),
    })
    // one audit row per tool call: "listAlerts ran, as this user, at this time,
    // and failed" is the record §17 asks for, and a turn-level list is not it
    await Promise.all(
      turn.toolCalls.map((call) =>
        writeAudit({
          workspaceId: req.workspaceId!,
          actorId: req.auth!.userId,
          action: 'assistant.tool_call',
          resourceType: 'assistant_tool_call',
          resourceId: session.id,
          metadata: {
            messageId,
            name: call.name,
            risk: call.risk,
            status: call.status,
            durationMs: call.durationMs,
            error: call.error ?? null,
            input: call.input,
          },
          ip: req.ip,
        }),
      ),
    )
    recordAssistantMessage({
      workspaceId: req.workspaceId!,
      sessionId: session.id,
      messageId,
      modelId: turn.model.id,
      mode: session.mode,
      provider: source.provider ?? 'unknown',
      durationMs: opts.durationMs,
      status: opts.failed ? 500 : 200,
      tokensIn: turn.chat.usage?.inputTokens ?? null,
      tokensOut: turn.chat.usage?.outputTokens ?? null,
      toolCalls: turn.toolCalls.length,
      streamed: opts.streamed,
      aborted: opts.aborted ?? false,
      retrieval: turn.retrieval.mode,
      retrievalDegraded: turn.retrieval.degraded,
      contextChunks: turn.retrieval.chunks.length,
    })
    recordToolCalls(
      { workspaceId: req.workspaceId!, sessionId: session.id, messageId, modelId: turn.model.id },
      turn.toolCalls,
    )
  }

  // ---- tool catalogue (§7) ------------------------------------------------------

  /** What the assistant can read, and at what risk — rendered in the UI, not just the prompt. */
  app.get('/assistant/tools', { preHandler: read }, async (req) => {
    const { scope } = toolsQuerySchema.parse(req.query ?? {})
    const role = req.memberRole ?? 'viewer'
    // a viewer is shown exactly the tools a turn would offer them: reads only.
    // N7: with a scope, the same narrowing a scoped turn applies — so a drawer can
    // tell the user what it can actually reach, not what the page assistant can
    return { items: toolDefinitions(filterToolsByAccess(scope ? scopeTools({ kind: scope }, role) : toolsFor(role), req.access)) }
  })

  /**
   * PLAN_9 N7 — the scope catalogue: what each contextual entry point will be able
   * to read, and which subject it reads first. Role-aware, because the answer for a
   * viewer is a shorter list than the answer for an editor.
   */
  app.get('/assistant/scopes', { preHandler: read }, async (req) => {
    const role = req.memberRole ?? 'viewer'
    return { items: Object.values(SCOPE_RECIPES).map((recipe) => serializeRecipe(recipe, role)) }
  })

  // ---- settings (§14) ---------------------------------------------------------

  /**
   * The workspace's settings, plus the deployment's own tool-output numbers.
   *
   * Those three are `null` on the row whenever the workspace follows the
   * deployment, and a settings screen that can only say "null" is useless — it has
   * to show what following actually means here. They are configuration, not a
   * secret, and the caller can already read every tool result they bound.
   */
  app.get('/assistant/settings', { preHandler: read }, async (req) => ({
    ...(await loadSettings(req.workspaceId!)),
    deploymentDefaults: deploymentToolLimits(),
  }))

  app.put('/assistant/settings', { preHandler: admin }, async (req) => {
    const body = putSettingsSchema.parse(req.body)
    const next = await saveSettings(req.workspaceId!, body)
    // a model pointed at here must be one the assistant can actually use — fail
    // now rather than at the first message
    if (next.defaultModelId) await resolveAssistantModel(req.workspaceId!, next.defaultModelId, next)
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'assistant.settings.update',
      resourceType: 'assistant_settings',
      resourceId: req.workspaceId!,
      metadata: { enabled: next.enabled, defaultModelId: next.defaultModelId },
      ip: req.ip,
    })
    return { ...next, deploymentDefaults: deploymentToolLimits() }
  })

  // ---- sessions ---------------------------------------------------------------

  app.get('/assistant/sessions', { preHandler: read }, async (req) => {
    const { limit, scopeKind, scopeId } = sessionListQuerySchema.parse(req.query)
    const conds = [eq(assistantSessions.workspaceId, req.workspaceId!)]
    // N7: a contextual drawer asks for the conversation about *this* subject, so
    // reopening it continues the thread instead of stacking empty sessions
    if (scopeKind) conds.push(sql`${assistantSessions.scope}->>'kind' = ${scopeKind}`)
    if (scopeId) conds.push(sql`${assistantSessions.scope}->>'id' = ${scopeId}`)
    const rows = await db
      .select()
      .from(assistantSessions)
      .where(and(...conds))
      .orderBy(desc(assistantSessions.updatedAt), desc(assistantSessions.id))
      .limit(limit)
    return { items: rows.map(serializeSession) }
  })

  app.post('/assistant/sessions', { preHandler: write }, async (req, reply) => {
    const body = createSessionSchema.parse(req.body)
    const settings = await loadSettings(req.workspaceId!)
    const resolved = await resolveAssistantModel(req.workspaceId!, body.modelId ?? null, settings)

    const [row] = await db
      .insert(assistantSessions)
      .values({
        workspaceId: req.workspaceId!,
        // empty title is the "name me from the first message" marker
        title: body.title ?? '',
        mode: body.mode,
        scope: body.scope ?? null,
        modelId: resolved.model.id,
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('assistant session insert failed')
    await audit(req, 'assistant.session.create', row.id, { mode: body.mode, modelId: resolved.model.id })
    return reply.status(201).send(serializeSession(row))
  })

  app.get('/assistant/sessions/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return serializeSession(await loadSession(req.workspaceId!, id))
  })

  app.patch('/assistant/sessions/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchSessionSchema.parse(req.body)
    const existing = await loadSession(req.workspaceId!, id)
    if (body.modelId) {
      await resolveAssistantModel(req.workspaceId!, body.modelId, await loadSettings(req.workspaceId!))
    }
    /**
     * N7 — a drawer may be re-pointed at another subject of the same kind, but the
     * kind itself is fixed: it selects the tool set, so changing it would silently
     * turn an existing thread into a different sort of conversation, with a history
     * that was answered under other tools. That is a new session.
     */
    const currentKind = (existing.scope as { kind?: string } | null)?.kind
    if (body.scope && currentKind && body.scope.kind !== currentKind) {
      throw errors.conflict(
        'scope_kind_immutable',
        `This conversation is scoped to a ${currentKind} — start a new one to ask about a ${body.scope.kind}`,
      )
    }
    const [row] = await db
      .update(assistantSessions)
      .set({
        ...(body.title ? { title: body.title } : {}),
        ...(body.mode ? { mode: body.mode } : {}),
        ...(body.modelId ? { modelId: body.modelId } : {}),
        ...(body.scope ? { scope: body.scope } : {}),
      })
      .where(and(eq(assistantSessions.id, id), eq(assistantSessions.workspaceId, req.workspaceId!)))
      .returning()
    await audit(req, 'assistant.session.update', id)
    return serializeSession(row!)
  })

  app.delete('/assistant/sessions/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await loadSession(req.workspaceId!, id)
    await db.delete(assistantActionRequests).where(eq(assistantActionRequests.sessionId, id))
    await db.delete(assistantToolCalls).where(eq(assistantToolCalls.sessionId, id))
    await db.delete(assistantMessages).where(eq(assistantMessages.sessionId, id))
    await db
      .delete(assistantSessions)
      .where(and(eq(assistantSessions.id, id), eq(assistantSessions.workspaceId, req.workspaceId!)))
    await audit(req, 'assistant.session.delete', id)
    return reply.status(204).send()
  })

  // ---- action requests (§9.3, N6) --------------------------------------------------

  /**
   * Proposed changes. Reading them is a viewer right — knowing what the assistant
   * wants to do to your workspace is not privileged — but deciding is not.
   */
  app.get('/assistant/action-requests', { preHandler: read }, async (req) => {
    const query = actionRequestQuerySchema.parse(req.query ?? {})
    const rows = await listActionRequests(req.workspaceId!, query)
    return { items: rows.map(serializeActionRequest) }
  })

  app.get('/assistant/action-requests/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return serializeActionRequest(await loadActionRequest(req.workspaceId!, id))
  })

  /**
   * Approve and execute. The route gate is editor; the *request's* own risk decides
   * the real floor (admin for `dangerous`), and the owning module's service function
   * re-checks the approver's role once more. Three gates, none of them this row.
   */
  app.post('/assistant/action-requests/:id/approve', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const row = await approveActionRequest(req.workspaceId!, id, { userId: req.auth!.userId, ip: req.ip })
    // a module refusal is a decided-and-failed request, not a 500: the decision
    // happened, the change did not, and both facts belong in the response
    return reply.status(row.status === 'failed' ? 409 : 200).send(serializeActionRequest(row))
  })

  app.post('/assistant/action-requests/:id/reject', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = rejectActionSchema.parse(req.body ?? {})
    return serializeActionRequest(
      await rejectActionRequest(req.workspaceId!, id, { userId: req.auth!.userId, ip: req.ip }, body.reason),
    )
  })

  // ---- health (§15, N5) ----------------------------------------------------------

  /**
   * Requests, latency, tool failure rate and token spend, aggregated out of the
   * `ibrahim-metrics` datastream the turn path already writes to. Read-only and
   * viewer-visible: knowing the assistant is slow is not privileged information.
   */
  app.get('/assistant/stats', { preHandler: read }, async (req) => {
    const { range } = statsQuerySchema.parse(req.query ?? {})
    return assistantStats(req.workspaceId!, range)
  })

  // ---- context / RAG (§11, N4) --------------------------------------------------

  /** What the assistant knows, how it was indexed, and whether retrieval is degraded. */
  app.get('/assistant/context/status', { preHandler: read }, async (req) => {
    const settings = await loadSettings(req.workspaceId!)
    const [status, lastRun, sources] = await Promise.all([
      contextStatus(req.workspaceId!, settings),
      readIndexRun(req.workspaceId!),
      listContextSources(req.workspaceId!),
    ])
    return {
      ...status,
      lastRun,
      docRoots: docRoots(),
      sources: sources.map(serializeContextSource),
      // an operator needs to see *why* retrieval is keyword-only before they
      // conclude the assistant simply does not know something
      retrieval: settings.maxContextChunks <= 0 ? 'off' : settings.embeddingModelId ? 'hybrid' : 'lexical',
      maxContextChunks: settings.maxContextChunks,
    }
  })

  app.get('/assistant/context/sources', { preHandler: read }, async (req) => {
    const rows = await db
      .select()
      .from(assistantContextSources)
      .where(eq(assistantContextSources.workspaceId, req.workspaceId!))
      .orderBy(asc(assistantContextSources.name))
    return { items: rows.map(serializeContextSource) }
  })

  app.post('/assistant/context/sources', { preHandler: write }, async (req, reply) => {
    const body = createContextSourceSchema.parse(req.body)
    const [row] = await db
      .insert(assistantContextSources)
      .values({
        workspaceId: req.workspaceId!,
        name: body.name,
        kind: body.kind,
        source: body.source,
        memoryTier: body.memoryTier,
        enabled: body.enabled,
        visibility: body.visibility,
        pinned: body.pinned,
        priority: body.priority,
        staleAfterDays: body.staleAfterDays,
        reindexEveryHours: body.reindexEveryHours,
        config: body.config,
        createdBy: req.auth!.userId,
      })
      .returning()
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'assistant.context.source.create',
      resourceType: 'assistant_context_source',
      resourceId: row!.id,
      metadata: { kind: body.kind, source: body.source, memoryTier: body.memoryTier, priority: body.priority },
      ip: req.ip,
    })
    return reply.status(201).send(serializeContextSource(row!))
  })

  app.patch('/assistant/context/sources/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const patch = patchContextSourceSchema.parse(req.body)
    const [current] = await db
      .select()
      .from(assistantContextSources)
      .where(and(eq(assistantContextSources.workspaceId, req.workspaceId!), eq(assistantContextSources.id, id)))
      .limit(1)
    if (!current) throw errors.notFound('context source', id)
    const next = createContextSourceSchema.parse({
      name: patch.name ?? current.name,
      kind: patch.kind ?? current.kind,
      source: patch.source ?? current.source,
      memoryTier: patch.memoryTier ?? current.memoryTier,
      enabled: patch.enabled ?? current.enabled,
      visibility: patch.visibility ?? current.visibility,
      pinned: patch.pinned ?? current.pinned,
      priority: patch.priority ?? current.priority,
      staleAfterDays: 'staleAfterDays' in patch ? patch.staleAfterDays : current.staleAfterDays,
      reindexEveryHours: 'reindexEveryHours' in patch ? patch.reindexEveryHours : current.reindexEveryHours,
      config: patch.config ?? current.config,
    })
    const [row] = await db
      .update(assistantContextSources)
      .set({ ...next, updatedAt: new Date().toISOString() })
      .where(and(eq(assistantContextSources.workspaceId, req.workspaceId!), eq(assistantContextSources.id, id)))
      .returning()
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'assistant.context.source.update',
      resourceType: 'assistant_context_source',
      resourceId: id,
      metadata: {
        kind: next.kind,
        source: next.source,
        memoryTier: next.memoryTier,
        enabled: next.enabled,
        priority: next.priority,
        pinned: next.pinned,
        visibility: next.visibility,
      },
      ip: req.ip,
    })
    return serializeContextSource(row!)
  })

  app.delete('/assistant/context/sources/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const [row] = await db
      .delete(assistantContextSources)
      .where(and(eq(assistantContextSources.workspaceId, req.workspaceId!), eq(assistantContextSources.id, id)))
      .returning()
    if (!row) throw errors.notFound('context source', id)
    const removed = await deleteDocumentsBySourceId(req.workspaceId!, id)
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'assistant.context.source.delete',
      resourceType: 'assistant_context_source',
      resourceId: id,
      metadata: { removed },
      ip: req.ip,
    })
    return { removed }
  })

  /**
   * Kick off an index pass. Enqueued rather than run inline: embedding a repo on a
   * local model takes minutes, and an HTTP request is the wrong place to hold it.
   */
  app.post('/assistant/context/reindex', { preHandler: write }, async (req, reply) => {
    if (!(await claimIndexRun(req.workspaceId!))) {
      throw errors.conflict('index_already_running', 'An index run is already in progress for this workspace')
    }
    await getQueue('assistant-jobs').add('assistant-index', {
      meta: { workspaceId: req.workspaceId!, enqueuedAt: new Date().toISOString() },
      task: 'index',
    })
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'assistant.context.reindex',
      resourceType: 'assistant_context',
      resourceId: req.workspaceId!,
      ip: req.ip,
    })
    return reply.status(202).send({ status: 'queued', docRoots: docRoots() })
  })

  app.get('/assistant/context/documents', { preHandler: read }, async (req) => {
    const { source, q, limit } = contextListQuerySchema.parse(req.query)
    const conds = [eq(assistantContextDocuments.workspaceId, req.workspaceId!)]
    if (source) conds.push(eq(assistantContextDocuments.source, source))
    if (q) conds.push(or(ilike(assistantContextDocuments.title, `%${q}%`), ilike(assistantContextDocuments.path, `%${q}%`))!)
    const rows = await db
      .select()
      .from(assistantContextDocuments)
      .where(and(...conds))
      .orderBy(asc(assistantContextDocuments.path), asc(assistantContextDocuments.chunkIndex))
      .limit(limit)
    return { items: rows.map(serializeDocument) }
  })

  /**
   * A hand-written note (runbook, incident write-up, schema explanation). Indexed
   * immediately and synchronously — it is one document, and the author should see
   * whether embedding it worked rather than discovering it three turns later.
   */
  app.post('/assistant/context/documents', { preHandler: write }, async (req, reply) => {
    const body = createDocumentSchema.parse(req.body)
    const settings = await loadSettings(req.workspaceId!)
    const path = `note:${newId()}`
    const memoryTier =
      body.memoryTier ??
      (body.source === 'runbook' ? 'procedural' : body.source === 'incident' ? 'episodic' : body.source === 'schema' ? 'semantic' : 'working')

    let embedder = null
    let degraded: string | undefined
    if (settings.embeddingModelId) {
      try {
        embedder = await resolveEmbedder(req.workspaceId!, settings)
      } catch (err) {
        // stored without a vector: it is still lexically retrievable, and the
        // response says so instead of reporting a clean success
        degraded = err instanceof Error ? err.message : 'embedding failed'
      }
    }
    const report = await indexDocument(
      req.workspaceId!,
      {
        source: body.source,
        path,
        title: body.title,
        text: body.content,
        metadata: { authoredBy: req.auth!.userId, visibility: body.visibility, memoryTier },
      },
      embedder,
    )
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'assistant.context.document.create',
      resourceType: 'assistant_context',
      resourceId: path,
      metadata: { source: body.source, chunks: report.chunks, visibility: body.visibility, memoryTier },
      ip: req.ip,
    })
    return reply.status(201).send({ path, title: body.title, source: body.source, visibility: body.visibility, ...report, degraded })
  })

  /**
   * PLAN_10 Phase 7 — publish an indexed document to the customer portal, or pull
   * it back. Applied to every chunk of the document, because visibility is a
   * property of the article and a half-published one would leak its tail.
   */
  app.patch('/assistant/context/documents/:id/visibility', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchDocumentVisibilitySchema.parse(req.body)
    const [row] = await db
      .select()
      .from(assistantContextDocuments)
      .where(and(eq(assistantContextDocuments.id, id), eq(assistantContextDocuments.workspaceId, req.workspaceId!)))
      .limit(1)
    if (!row) throw errors.notFound('context document', id)
    if (!row.path) throw errors.badRequest('no_path', 'This document predates path tracking and cannot be published')

    const updated = await db
      .update(assistantContextDocuments)
      .set({ metadata: sql`${assistantContextDocuments.metadata} || ${JSON.stringify({ visibility: body.visibility })}::jsonb` })
      .where(
        and(
          eq(assistantContextDocuments.workspaceId, req.workspaceId!),
          eq(assistantContextDocuments.path, row.path),
        ),
      )
      .returning({ id: assistantContextDocuments.id })
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'assistant.context.document.visibility',
      resourceType: 'assistant_context',
      resourceId: row.path,
      metadata: { visibility: body.visibility, chunks: updated.length },
      ip: req.ip,
    })
    return { path: row.path, visibility: body.visibility, chunks: updated.length }
  })

  /** Deletes the whole document the chunk belongs to — a half-deleted doc retrieves badly. */
  app.delete('/assistant/context/documents/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const [row] = await db
      .select()
      .from(assistantContextDocuments)
      .where(and(eq(assistantContextDocuments.id, id), eq(assistantContextDocuments.workspaceId, req.workspaceId!)))
      .limit(1)
    if (!row) throw errors.notFound('context document', id)
    const removed = row.path
      ? await deleteDocument(req.workspaceId!, row.path)
      : (await db.delete(assistantContextDocuments).where(eq(assistantContextDocuments.id, id)).returning()).length
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'assistant.context.document.delete',
      resourceType: 'assistant_context',
      resourceId: row.path ?? id,
      metadata: { chunks: removed },
      ip: req.ip,
    })
    return reply.status(200).send({ removed })
  })

  /**
   * Run retrieval without spending a turn. This is how an operator answers "does
   * the assistant actually know this?" — and the mode it reports is the same one
   * the turn would use.
   */
  app.post('/assistant/context/search', { preHandler: read }, async (req) => {
    const body = contextSearchSchema.parse(req.body)
    const settings = await loadSettings(req.workspaceId!)
    const result = await retrieveContext(req.workspaceId!, body.query, {
      ...settings,
      maxContextChunks: body.limit ?? settings.maxContextChunks,
    })
    return result
  })

  // ---- skills / procedural memory ------------------------------------------------

  app.get('/assistant/skills', { preHandler: read }, async (req) => {
    const query = skillListQuerySchema.parse(req.query ?? {})
    return { items: (await listSkills(req.workspaceId!, query)).map(serializeSkill) }
  })

  app.post('/assistant/skills', { preHandler: write }, async (req, reply) => {
    const body = createSkillSchema.parse(req.body)
    const row = await createSkill(req.workspaceId!, body, req.auth!.userId)
    await auditSkill(req, 'assistant.skill.create', row, { status: row.status, tags: row.tags })
    return reply.status(201).send(serializeSkill(row))
  })

  app.patch('/assistant/skills/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchSkillSchema.parse(req.body)
    const settings = await loadSettings(req.workspaceId!)
    const row = await updateSkill(req.workspaceId!, id, body, req.auth!.userId, settings)
    await auditSkill(req, 'assistant.skill.update', row, { status: row.status })
    return serializeSkill(row)
  })

  app.post('/assistant/skills/:id/publish', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const settings = await loadSettings(req.workspaceId!)
    const row = await updateSkill(req.workspaceId!, id, { status: 'published' }, req.auth!.userId, settings)
    await auditSkill(req, 'assistant.skill.publish', row, { confidence: row.confidence })
    return serializeSkill(row)
  })

  app.post('/assistant/skills/:id/archive', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const settings = await loadSettings(req.workspaceId!)
    const row = await updateSkill(req.workspaceId!, id, { status: 'archived' }, req.auth!.userId, settings)
    await auditSkill(req, 'assistant.skill.archive', row)
    return serializeSkill(row)
  })

  app.post('/assistant/skills/:id/feedback', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = skillFeedbackSchema.parse(req.body)
    const row = await recordSkillFeedback(req.workspaceId!, id, body.outcome)
    await auditSkill(req, 'assistant.skill.feedback', row, { outcome: body.outcome })
    return serializeSkill(row)
  })

  app.delete('/assistant/skills/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await deleteSkill(req.workspaceId!, id)
    await writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action: 'assistant.skill.delete',
      resourceType: 'assistant_skill',
      resourceId: id,
      ip: req.ip,
    })
    return reply.status(204).send()
  })

  // ---- messages ---------------------------------------------------------------

  /**
   * SSE turn. Written by hand rather than through the realtime hub: this is a
   * per-request stream with no channel, no fan-out and no replay, and it must
   * survive the client hanging up mid-answer.
   */
  const streamTurn = async (req: FastifyRequest, reply: FastifyReply, sessionId: string): Promise<void> => {
    const body = createMessageSchema.parse(req.body)
    const session = await loadSession(req.workspaceId!, sessionId)
    const settings = await loadSettings(req.workspaceId!)

    const controller = new AbortController()
    reply.hijack()
    writeSseHead(reply)

    const send = (event: string, data: unknown): void => {
      if (!reply.raw.writableEnded) reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    }
    // a local model can sit silent for a long time before the first token — keep
    // the socket, and any proxy in front of it, from calling the turn dead
    const heartbeat = setInterval(() => {
      if (!reply.raw.writableEnded) reply.raw.write(': hb\n\n')
    }, config.REALTIME_HEARTBEAT_MS)
    // the ServerResponse is what actually reports a hang-up here: the request was
    // fully consumed when fastify parsed the JSON body, so its own 'close' has
    // already gone by. Aborting after a normal end() is a no-op.
    reply.raw.on('close', () => controller.abort())

    const started = Date.now()
    try {
      const turn = await runTurnStreaming({
        workspaceId: req.workspaceId!,
        session,
        content: body.content,
        settings,
        signal: controller.signal,
        actor: actorOf(req),
        onUserMessage: (message) => send('message', serializeMessage(message)),
        onDelta: (text) => send('delta', { text }),
        // the tool timeline is live: a local model can spend a while between the
        // decision to read something and the answer that uses it
        onToolStart: (call) => send('tool_call', call),
        onToolEnd: (record) =>
          send('tool_result', {
            name: record.name,
            status: record.status,
            durationMs: record.durationMs,
            error: record.error ?? null,
          }),
      })
      if (turn.assistantMessage) send('message', serializeMessage(turn.assistantMessage))
      // N6: a proposal is the point of the turn that made it — it goes out as its
      // own frame so the composer can render an approve/reject card immediately
      for (const request of turn.actionRequests) send('action_request', serializeActionRequest(request))
      send('done', { latencyMs: Date.now() - started, aborted: turn.aborted })
      await recordTurn(req, session, turn, {
        durationMs: Date.now() - started,
        streamed: true,
        aborted: turn.aborted,
      })
    } catch (err) {
      // headers are already out, so a failure is an SSE frame, not a status code
      req.log.error({ err }, 'assistant stream turn failed')
      send(
        'error',
        err instanceof AppError
          ? { code: err.code, message: err.message }
          : { code: 'internal_error', message: 'Assistant turn failed' },
      )
    } finally {
      clearInterval(heartbeat)
      if (!reply.raw.writableEnded) reply.raw.end()
    }
  }

  app.get('/assistant/sessions/:id/messages', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const { limit } = listQuerySchema.parse(req.query)
    await loadSession(req.workspaceId!, id)
    return { items: await listMessagesWithTools(req.workspaceId!, id, limit) }
  })

  /**
   * One turn, buffered or streamed (`?stream=true`).
   *
   * The streamed form is a POST with a body, so it cannot be an `EventSource` and
   * does not use the realtime ticket flow — the browser reads it with `fetch`.
   * Frames: `message` (each persisted row, user first), `delta`, `error`, `done`.
   */
  app.post('/assistant/sessions/:id/messages', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const { stream } = (req.query ?? {}) as { stream?: string }
    if (stream === 'true' || stream === '1') {
      return streamTurn(req, reply, id)
    }
    const body = createMessageSchema.parse(req.body)
    const session = await loadSession(req.workspaceId!, id)
    const settings = await loadSettings(req.workspaceId!)

    const started = Date.now()
    const turn = await runTurn({
      workspaceId: req.workspaceId!,
      session,
      content: body.content,
      settings,
      actor: actorOf(req),
    })

    await recordTurn(req, session, turn, { durationMs: Date.now() - started, streamed: false })
    return reply.status(201).send({
      message: serializeMessage(turn.assistantMessage),
      userMessage: serializeMessage(turn.userMessage),
      actionRequests: turn.actionRequests.map(serializeActionRequest),
      latencyMs: Date.now() - started,
    })
  })
}
