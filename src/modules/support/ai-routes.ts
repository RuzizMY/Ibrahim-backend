import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify'
import { writeAudit } from '../../lib/audit.js'
import { config } from '../../config.js'
import {
  runCaseCorrelation,
  runCaseInvestigation,
  runCaseKnowledgeDraft,
  runCaseSummary,
  runCaseTriage,
} from './ai.js'
import { loadCase } from './service.js'

/**
 * PLAN_10 Phase 4 — AI on a case, through the assistant, never beside it.
 *
 * Triage, summary, correlation and the knowledge draft are one-shot structured
 * calls whose results are *analysis*, stored on the case's `metadata.ai` and
 * applied only when a human acts on them through the same routes they would use
 * by hand (PATCH the case, POST a link, POST a context document). Investigation
 * is different: it is a real turn in the case's `support_case`-scoped assistant
 * session, so it can read evidence through the tool registry as the caller, its
 * conclusions are cited, and the "Explain this" drawer continues the thread.
 *
 * Every analysis itself lives in `ai.ts` — all five are also reachable from a
 * workflow's `support_ai` task, and one implementation is the only way the two
 * paths can be guaranteed to do the same thing. These routes are the HTTP,
 * rate-limit and audit shell around them.
 */


export async function supportAiRoutes(app: FastifyInstance): Promise<void> {
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:support')]

  /**
   * PLAN_10 Phase 8 — every route in this file spends a model call, and several
   * spend a whole assistant turn with tool reads behind it. The per-workspace
   * read budget bounds one turn; this bounds how many turns a caller can start.
   */
  const aiLimit = {
    rateLimit: {
      max: config.SUPPORT_AI_RATE_LIMIT,
      timeWindow: '1 minute',
      keyGenerator: (req: any) => `supai:${req.workspaceId ?? 'none'}:${req.auth?.userId ?? req.ip}`,
    },
  }

  const audit = (req: FastifyRequest, action: string, caseId: string, metadata?: Record<string, unknown>) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth?.userId ?? null,
      action,
      resourceType: 'support_case',
      resourceId: caseId,
      metadata,
      ip: req.ip,
    })

  /**
   * AI triage: classification with reasons and confidence. Analysis only — the
   * agent applies it through the ordinary case PATCH, so authorization and the
   * timeline treat an accepted AI suggestion exactly like a manual edit.
   */
  app.post('/support/cases/:id/triage', { preHandler: write, config: aiLimit }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadCase(req.workspaceId!, id)
    const triage = await runCaseTriage(req.workspaceId!, row)
    await audit(req, 'support_case.ai_triage', id, { confidence: triage.confidence })
    return { triage }
  })

  /** AI summary of conversation + evidence, with conclusions separated into FACT / INFERENCE / RECOMMENDATION. */
  app.post('/support/cases/:id/ai-summary', { preHandler: write, config: aiLimit }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadCase(req.workspaceId!, id)
    const summary = await runCaseSummary(req.workspaceId!, row)
    await audit(req, 'support_case.ai_summary', id)
    return { summary }
  })

  /**
   * Correlation: deterministic candidate selection first (same customer /
   * application / channel, title-word overlap, recency), then the model ranks
   * only those candidates. Linking is a human act through the existing case-link
   * route — high-impact merges are never automatic.
   */
  app.post('/support/cases/:id/correlate', { preHandler: write, config: aiLimit }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadCase(req.workspaceId!, id)
    const correlation = await runCaseCorrelation(req.workspaceId!, row)
    if (correlation.candidates > 0) {
      await audit(req, 'support_case.ai_correlate', id, {
        candidates: correlation.candidates,
        related: correlation.related.length,
      })
    }
    return correlation
  })

  /**
   * Investigation: a real turn in the case's scoped assistant session. The model
   * reads through the tool registry (evidence, logs, traces, deployments, past
   * cases) as the caller, the answer is cited, and the drawer continues the thread.
   */
  app.post('/support/cases/:id/investigate', { preHandler: write, config: aiLimit }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const row = await loadCase(req.workspaceId!, id)
    const result = await runCaseInvestigation({
      workspaceId: req.workspaceId!,
      row,
      actor: { userId: req.auth!.userId, role: req.memberRole ?? 'viewer' },
    })
    await audit(req, 'support_case.ai_investigate', id, {
      sessionId: result.sessionId,
      toolCalls: result.toolCalls.length,
    })
    return reply.status(201).send(result)
  })

  /**
   * Knowledge proposal from a resolved case. A draft only — publishing it is the
   * human's act, through the existing assistant context-document route, so the
   * approval gate is the same one every hand-written runbook goes through.
   */
  app.post('/support/cases/:id/propose-knowledge', { preHandler: write, config: aiLimit }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadCase(req.workspaceId!, id)
    const draft = await runCaseKnowledgeDraft(req.workspaceId!, row)
    await audit(req, 'support_case.ai_propose_knowledge', id, { title: draft.title })
    return { draft }
  })
}
