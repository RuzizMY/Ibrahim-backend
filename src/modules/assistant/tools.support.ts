import { and, desc, eq, ilike, inArray, or } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import {
  supportCaseEvents,
  supportCaseEvidence,
  supportCaseMessages,
  supportCases,
  supportCustomers,
} from '../../db/schema/support.js'
import { config } from '../../config.js'
import {
  CASE_PRIORITIES,
  CASE_STATUSES,
  OPEN_STATUSES,
} from '../support/schemas.js'
import { loadCase, slaState } from '../support/service.js'
import type { AssistantTool } from './tools.js'

/**
 * PLAN_10 Phase 4 — support case reads for the assistant. Same contract as every
 * other tool file: run as the caller, read through the support module's own
 * loaders, keep list projections compact. Case text was redacted at write time
 * (ingest + SDK paths), and the executor's redactAndClamp runs over everything
 * returned here anyway — defense in depth, not the primary barrier.
 */

// local copies on purpose — tools.ts imports this file, not the other way around
const clampLimit = (value: number | undefined, fallback = 20): number =>
  Math.min(value ?? fallback, config.ASSISTANT_MAX_TOOL_RESULTS)

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: false,
})

const limitField = (description: string) => ({
  type: 'integer',
  minimum: 1,
  maximum: config.ASSISTANT_MAX_TOOL_RESULTS,
  description,
})

const clip = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text

const caseHref = (id: string) => `/support/cases/${id}`

// ---- getSupportCase --------------------------------------------------------------

const getSupportCaseInput = z.object({ caseId: z.string().uuid() })

const getSupportCase: AssistantTool<z.infer<typeof getSupportCaseInput>> = {
  name: 'getSupportCase',
  description:
    'One support case: classification, status, SLA state, customer, tags, resolution and any stored AI analysis.',
  risk: 'read',
  input: getSupportCaseInput,
  parameters: objectSchema(
    { caseId: { type: 'string', description: 'the case id (uuid), from searchSupportCases or the session scope' } },
    ['caseId'],
  ),
  async run(ctx, input) {
    const row = await loadCase(ctx.workspaceId, input.caseId)
    let customer: { name: string; email: string | null; company: string | null; tier: string } | null = null
    if (row.customerId) {
      const [c] = await db
        .select({
          name: supportCustomers.name,
          email: supportCustomers.email,
          company: supportCustomers.company,
          tier: supportCustomers.tier,
        })
        .from(supportCustomers)
        .where(and(eq(supportCustomers.id, row.customerId), eq(supportCustomers.workspaceId, ctx.workspaceId)))
        .limit(1)
      customer = c ?? null
    }
    const ai = (row.metadata as { ai?: Record<string, unknown> }).ai
    return {
      id: row.id,
      key: `SUP-${row.number}`,
      title: row.title,
      description: clip(row.description, 2_000),
      type: row.type,
      status: row.status,
      priority: row.priority,
      severity: row.severity,
      channel: row.channel,
      customer,
      applicationId: row.applicationId,
      serviceId: row.serviceId,
      assigneeId: row.assigneeId,
      tags: row.tags,
      sla: slaState(row),
      firstResponseAt: row.firstResponseAt,
      resolvedAt: row.resolvedAt,
      resolutionSummary: clip(row.resolutionSummary, 1_000),
      createdAt: row.createdAt,
      ...(ai ? { aiAnalysis: ai } : {}),
    }
  },
  cite: (input, output) => [
    {
      kind: 'case',
      label: String((output as { key?: string }).key ?? 'case'),
      href: caseHref(input.caseId),
      resourceId: input.caseId,
    },
  ],
}

// ---- listCaseMessages ------------------------------------------------------------

const listCaseMessagesInput = z.object({
  caseId: z.string().uuid(),
  limit: z.coerce.number().int().min(1).transform((n) => Math.min(n, 200)).optional(),
})

const listCaseMessages: AssistantTool<z.infer<typeof listCaseMessagesInput>> = {
  name: 'listCaseMessages',
  description:
    'The conversation on a case, oldest first: customer messages, agent replies and internal notes, with the channel each travelled on.',
  risk: 'read',
  input: listCaseMessagesInput,
  parameters: objectSchema(
    {
      caseId: { type: 'string', description: 'the case id' },
      limit: limitField('how many of the most recent messages to return (default 30)'),
    },
    ['caseId'],
  ),
  async run(ctx, input) {
    await loadCase(ctx.workspaceId, input.caseId)
    const rows = await db
      .select()
      .from(supportCaseMessages)
      .where(and(eq(supportCaseMessages.caseId, input.caseId), eq(supportCaseMessages.workspaceId, ctx.workspaceId)))
      .orderBy(desc(supportCaseMessages.createdAt), desc(supportCaseMessages.id))
      .limit(clampLimit(input.limit, 30))
    return {
      items: rows.reverse().map((row) => ({
        direction: row.direction,
        author: row.authorName || row.authorType,
        channel: row.channel,
        body: clip(row.body, 1_200),
        createdAt: row.createdAt,
      })),
    }
  },
  cite: (input) => [{ kind: 'case', label: 'conversation', href: caseHref(input.caseId), resourceId: input.caseId }],
}

// ---- listCaseEvidence ------------------------------------------------------------

const listCaseEvidenceInput = z.object({
  caseId: z.string().uuid(),
  limit: z.coerce.number().int().min(1).transform((n) => Math.min(n, 50)).optional(),
})

const listCaseEvidence: AssistantTool<z.infer<typeof listCaseEvidenceInput>> = {
  name: 'listCaseEvidence',
  description:
    'Technical evidence attached to a case: browser reports with the page URL, JavaScript errors and failed network requests the reporter’s browser captured.',
  risk: 'read',
  input: listCaseEvidenceInput,
  parameters: objectSchema(
    {
      caseId: { type: 'string', description: 'the case id' },
      limit: limitField('how many evidence records to return (default 10)'),
    },
    ['caseId'],
  ),
  async run(ctx, input) {
    await loadCase(ctx.workspaceId, input.caseId)
    const rows = await db
      .select()
      .from(supportCaseEvidence)
      .where(and(eq(supportCaseEvidence.caseId, input.caseId), eq(supportCaseEvidence.workspaceId, ctx.workspaceId)))
      .orderBy(desc(supportCaseEvidence.createdAt))
      .limit(clampLimit(input.limit, 10))
    return {
      items: rows.map((row) => {
        const payload = row.payload as {
          page?: { url?: unknown }
          errors?: Array<{ message?: unknown }>
          network?: Array<{ method?: unknown; url?: unknown; status?: unknown; error?: unknown }>
          console?: unknown[]
        }
        const failedRequests = (payload.network ?? [])
          .filter((r) => Number(r.status) >= 400 || r.error)
          .slice(0, 5)
          .map((r) => ({ method: r.method, url: r.url, status: r.status, error: r.error }))
        return {
          kind: row.kind,
          source: row.source,
          summary: clip(row.summary, 300),
          pageUrl: typeof payload.page?.url === 'string' ? payload.page.url : null,
          errorCount: (payload.errors ?? []).length,
          topErrors: (payload.errors ?? []).slice(0, 5).map((e) => clip(String(e.message ?? ''), 300)),
          failedRequests,
          consoleEntries: (payload.console ?? []).length,
          hasScreenshot: !!row.screenshotKey,
          createdAt: row.createdAt,
        }
      }),
    }
  },
  cite: (input) => [
    { kind: 'case', label: 'technical evidence', href: caseHref(input.caseId), resourceId: input.caseId },
  ],
}

// ---- getCaseTimeline -------------------------------------------------------------

const getCaseTimelineInput = z.object({
  caseId: z.string().uuid(),
  limit: z.coerce.number().int().min(1).transform((n) => Math.min(n, 200)).optional(),
})

const getCaseTimeline: AssistantTool<z.infer<typeof getCaseTimelineInput>> = {
  name: 'getCaseTimeline',
  description: 'The immutable audit timeline of a case: every status change, assignment, message and evidence event.',
  risk: 'read',
  input: getCaseTimelineInput,
  parameters: objectSchema(
    {
      caseId: { type: 'string', description: 'the case id' },
      limit: limitField('how many of the most recent events to return (default 40)'),
    },
    ['caseId'],
  ),
  async run(ctx, input) {
    await loadCase(ctx.workspaceId, input.caseId)
    const rows = await db
      .select()
      .from(supportCaseEvents)
      .where(and(eq(supportCaseEvents.caseId, input.caseId), eq(supportCaseEvents.workspaceId, ctx.workspaceId)))
      .orderBy(desc(supportCaseEvents.createdAt), desc(supportCaseEvents.id))
      .limit(clampLimit(input.limit, 40))
    return {
      items: rows.reverse().map((row) => ({
        type: row.type,
        actor: row.actorName || 'system',
        message: clip(row.message, 300),
        createdAt: row.createdAt,
      })),
    }
  },
}

// ---- searchSupportCases ----------------------------------------------------------

const searchSupportCasesInput = z.object({
  q: z.string().max(300).optional(),
  status: z.enum(CASE_STATUSES).optional(),
  open: z.coerce.boolean().optional(),
  priority: z.enum(CASE_PRIORITIES).optional(),
  customerId: z.string().uuid().optional(),
  applicationId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).transform((n) => Math.min(n, 100)).optional(),
})

const searchSupportCases: AssistantTool<z.infer<typeof searchSupportCasesInput>> = {
  name: 'searchSupportCases',
  description:
    'Search the workspace’s support cases by title text, status, priority, customer or application — for finding related or similar past cases and what resolved them.',
  risk: 'read',
  input: searchSupportCasesInput,
  parameters: objectSchema({
    q: { type: 'string', description: 'words from the title, e.g. "checkout 500" or "login timeout"' },
    status: { type: 'string', enum: [...CASE_STATUSES], description: 'exact status filter' },
    open: { type: 'boolean', description: 'true = only open cases' },
    priority: { type: 'string', enum: [...CASE_PRIORITIES] },
    customerId: { type: 'string', description: 'restrict to one customer' },
    applicationId: { type: 'string', description: 'restrict to one application' },
    limit: limitField('how many cases to return (default 15)'),
  }),
  async run(ctx, input) {
    const conds = [eq(supportCases.workspaceId, ctx.workspaceId)]
    if (input.q) {
      const tokens = input.q.split(/\s+/).filter((t) => t.length > 2).slice(0, 5)
      if (tokens.length > 0) {
        conds.push(or(...tokens.map((t) => ilike(supportCases.title, `%${t}%`)))!)
      }
    }
    if (input.status) conds.push(eq(supportCases.status, input.status))
    if (input.open) conds.push(inArray(supportCases.status, OPEN_STATUSES))
    if (input.priority) conds.push(eq(supportCases.priority, input.priority))
    if (input.customerId) conds.push(eq(supportCases.customerId, input.customerId))
    if (input.applicationId) conds.push(eq(supportCases.applicationId, input.applicationId))
    const rows = await db
      .select()
      .from(supportCases)
      .where(and(...conds))
      .orderBy(desc(supportCases.createdAt), desc(supportCases.id))
      .limit(clampLimit(input.limit, 15))
    return {
      items: rows.map((row) => ({
        id: row.id,
        key: `SUP-${row.number}`,
        title: clip(row.title, 160),
        status: row.status,
        priority: row.priority,
        channel: row.channel,
        customerId: row.customerId,
        resolutionSummary: clip(row.resolutionSummary, 300),
        createdAt: row.createdAt,
      })),
    }
  },
  cite: (_input, output) =>
    ((output as { items: Array<{ id: string; key: string }> }).items ?? []).slice(0, 5).map((item) => ({
      kind: 'case' as const,
      label: item.key,
      href: caseHref(item.id),
      resourceId: item.id,
    })),
}

export const ASSISTANT_SUPPORT_TOOLS = [
  getSupportCase,
  listCaseMessages,
  listCaseEvidence,
  getCaseTimeline,
  searchSupportCases,
] as unknown as AssistantTool<never>[]
