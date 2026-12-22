import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { randomBytes } from 'node:crypto'
import { and, asc, desc, eq, ilike, inArray, isNull, lt, or } from 'drizzle-orm'
import { db } from '../../db/index.js'
import {
  supportCases,
  supportCaseEvents,
  supportCaseLinks,
  supportCaseMessages,
  supportCaseTasks,
  supportChannels,
  supportContacts,
  supportConversations,
  supportCustomers,
  supportSettings,
  supportSlaPolicies,
} from '../../db/schema/support.js'
import { workflowRuns, workflows } from '../../db/schema/workflows.js'
import { enqueueWorkflowRun } from '../workflows/scheduling.js'
import { config as appConfig } from '../../config.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, toPage } from '../../lib/pagination.js'
import {
  caseSortColumn,
  compileCaseFilters,
  parseCaseFilters,
  reporterUserCond,
} from './case-filters.js'
import { z } from 'zod'
import { loadSource, loadSourceSecrets } from '../data-sources/service.js'
import { sendNotificationDetailed } from '../data-sources/senders.js'
import {
  CASE_PRIORITIES,
  CASE_SEVERITIES,
  CASE_STATUSES,
  CASE_TYPES,
  CHANNEL_SOURCE_TYPES,
  OPEN_STATUSES,
  createCaseSchema,
  createChannelSchema,
  createContactSchema,
  createCustomerSchema,
  createLinkSchema,
  createMessageSchema,
  createSlaPolicySchema,
  createTaskSchema,
  patchCaseSchema,
  patchChannelSchema,
  patchContactSchema,
  patchCustomerSchema,
  patchSlaPolicySchema,
  patchSupportSettingsSchema,
  patchTaskSchema,
  testChannelSchema,
  type CasePriority,
  type ChannelKind,
} from './schemas.js'
import { supportEvidenceRoutes } from './evidence-routes.js'
import { supportWidgetRoutes } from './widget-routes.js'
import { supportChannelWebhookRoutes } from './channel-webhooks.js'
import { notifyTrackers } from '../trackers/outbound.js'
import { supportAiRoutes } from './ai-routes.js'
import { autoLinkCommitTokens, supportCorrelationRoutes } from './correlation-routes.js'
import { hasCommitToken } from './commit-tokens.js'
import { supportPortalRoutes } from './portal-routes.js'
import { assertSupportModel, loadSupportSettings, serializeSupportSettings } from './settings.js'
import { SIGNING_SECRET_KEY } from './webhook-verify.js'
import { vault } from '../../lib/vault.js'
import { deliverReply, isChannelReadOnly, loadChannel } from './channels.js'
import { caseEventPayload, fireSupportWorkflows } from './workflow-triggers.js'
import {
  type CaseRow,
  type CaseTaskRow,
  type ContactRow,
  type CustomerRow,
  type SlaPolicyRow,
  defaultSlaPolicy,
  loadCase,
  loadContact,
  loadCustomer,
  loadSlaPolicy,
  loadTask,
  nextCaseNumber,
  recordCaseEvent,
  slaDueTimes,
  slaState,
  userName,
} from './service.js'

/** PLAN_10 Phase 1 — support domain HTTP surface. Reads Viewer+, writes Editor+, case delete Admin+. */

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

const customerListSchema = listQuerySchema.extend({ q: z.string().max(200).optional() })

const caseListSchema = listQuerySchema.extend({
  q: z.string().max(300).optional(),
  status: z.enum(CASE_STATUSES).optional(),
  open: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
  type: z.enum(CASE_TYPES).optional(),
  priority: z.enum(CASE_PRIORITIES).optional(),
  assigneeId: z.string().uuid().optional(),
  unassigned: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
  customerId: z.string().uuid().optional(),
  applicationId: z.string().uuid().optional(),
  severity: z.enum(CASE_SEVERITIES).optional(),
  channel: z.string().max(40).optional(),
  /** the reporting end user's own id — matched through evidence or the customer */
  reporterUserId: z.string().max(200).optional(),
  /** shared <FilterBar /> conditions, JSON-encoded: [{column, op, value}] */
  filters: z.string().max(4000).optional(),
  sort: z.string().max(64).optional(),
  order: z.enum(['asc', 'desc']).optional(),
  /** cursor paging is only valid in the default order; a custom sort pages by offset */
  offset: z.coerce.number().int().min(0).max(100_000).optional(),
})

const serializeCustomer = (row: CustomerRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  name: row.name,
  email: row.email,
  phone: row.phone,
  company: row.company,
  externalId: row.externalId,
  tier: row.tier,
  notes: row.notes,
  metadata: row.metadata,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

const serializeContact = (row: ContactRow) => ({
  id: row.id,
  customerId: row.customerId,
  name: row.name,
  email: row.email,
  phone: row.phone,
  role: row.role,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

const serializeCase = (row: CaseRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  number: row.number,
  key: `SUP-${row.number}`,
  title: row.title,
  description: row.description,
  type: row.type,
  status: row.status,
  priority: row.priority,
  severity: row.severity,
  channel: row.channel,
  customerId: row.customerId,
  contactId: row.contactId,
  applicationId: row.applicationId,
  serviceId: row.serviceId,
  assigneeId: row.assigneeId,
  tags: row.tags,
  slaPolicyId: row.slaPolicyId,
  firstResponseDueAt: row.firstResponseDueAt,
  resolutionDueAt: row.resolutionDueAt,
  firstResponseAt: row.firstResponseAt,
  resolvedAt: row.resolvedAt,
  closedAt: row.closedAt,
  resolutionSummary: row.resolutionSummary,
  metadata: row.metadata,
  sla: slaState(row),
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

const serializeTask = (row: CaseTaskRow) => ({
  id: row.id,
  caseId: row.caseId,
  title: row.title,
  description: row.description,
  status: row.status,
  priority: row.priority,
  assigneeId: row.assigneeId,
  dueAt: row.dueAt,
  dependsOn: row.dependsOn,
  createdBy: row.createdBy,
  completedBy: row.completedBy,
  completedAt: row.completedAt,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

const serializePolicy = (row: SlaPolicyRow) => ({
  id: row.id,
  name: row.name,
  description: row.description,
  targets: row.targets,
  isDefault: row.isDefault,
  enabled: row.enabled,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

function cursorConds<T extends { createdAt: any; id: any }>(table: T, cursor: string | undefined) {
  if (!cursor) return []
  const c = decodeCursor(cursor)
  return [or(lt(table.createdAt, c.createdAt), and(eq(table.createdAt, c.createdAt), lt(table.id, c.id)))!]
}

export async function supportRoutes(app: FastifyInstance): Promise<void> {
  // Phase 2 — evidence store + browser diagnostics ingest (same scope, same plugin)
  await supportEvidenceRoutes(app)
  // widgets — the SDK's "my requests" list and its workflow suggestions
  await supportWidgetRoutes(app)
  // Phase 3 — provider webhook doors (token-in-path auth, no session).
  // Phase 8: registered as a plugin, not called inline — it installs a raw-buffer
  // content-type parser for HMAC verification, and that must not escape into the
  // JSON routes below.
  await app.register(supportChannelWebhookRoutes)
  // Phase 4 — AI triage / summary / correlation / investigation / knowledge draft
  await supportAiRoutes(app)
  // Phase 6 — observability + deployment correlation, links, technical timeline
  await supportCorrelationRoutes(app)
  // Phase 7 — customer portal (own cookie + session) and its staff-side settings
  await supportPortalRoutes(app)

  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:support')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:support')]
  const admin: preHandlerHookHandler[] = [app.requireRole('admin'), app.requireScope('write:support')]

  const audit = (req: any, action: string, resourceType: string, resourceId: string, metadata?: Record<string, unknown>) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth?.userId ?? null,
      action,
      resourceType,
      resourceId,
      metadata,
      ip: req.ip,
    })

  // ---------- customers ----------

  app.get('/support/customers', { preHandler: read }, async (req) => {
    const query = customerListSchema.parse(req.query)
    const conds = [eq(supportCustomers.workspaceId, req.workspaceId!), ...cursorConds(supportCustomers, query.cursor)]
    if (query.q) {
      const like = `%${query.q}%`
      conds.push(
        or(
          ilike(supportCustomers.name, like),
          ilike(supportCustomers.email, like),
          ilike(supportCustomers.company, like),
        )!,
      )
    }
    const rows = await db
      .select()
      .from(supportCustomers)
      .where(and(...conds))
      .orderBy(desc(supportCustomers.createdAt), desc(supportCustomers.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { items: page.items.map(serializeCustomer), nextCursor: page.nextCursor }
  })

  app.post('/support/customers', { preHandler: write }, async (req, reply) => {
    const body = createCustomerSchema.parse(req.body)
    const [row] = await db
      .insert(supportCustomers)
      .values({ workspaceId: req.workspaceId!, ...body, createdBy: req.auth!.userId })
      .returning()
    if (!row) throw errors.internal('customer insert failed')
    await audit(req, 'support_customer.create', 'support_customer', row.id, { name: row.name })
    return reply.status(201).send(serializeCustomer(row))
  })

  app.get('/support/customers/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const row = await loadCustomer(req.workspaceId!, id)
    const contacts = await db
      .select()
      .from(supportContacts)
      .where(and(eq(supportContacts.customerId, id), eq(supportContacts.workspaceId, req.workspaceId!)))
      .orderBy(asc(supportContacts.createdAt))
    return { ...serializeCustomer(row), contacts: contacts.map(serializeContact) }
  })

  app.patch('/support/customers/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchCustomerSchema.parse(req.body)
    const existing = await loadCustomer(req.workspaceId!, id)
    if (Object.keys(body).length === 0) return serializeCustomer(existing)
    const [row] = await db
      .update(supportCustomers)
      .set(body)
      .where(and(eq(supportCustomers.id, id), eq(supportCustomers.workspaceId, req.workspaceId!)))
      .returning()
    await audit(req, 'support_customer.update', 'support_customer', id, { fields: Object.keys(body) })
    return serializeCustomer(row ?? existing)
  })

  app.delete('/support/customers/:id', { preHandler: admin }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await loadCustomer(req.workspaceId!, id)
    const ws = eq(supportContacts.workspaceId, req.workspaceId!)
    await db.delete(supportContacts).where(and(eq(supportContacts.customerId, id), ws))
    await db
      .delete(supportCustomers)
      .where(and(eq(supportCustomers.id, id), eq(supportCustomers.workspaceId, req.workspaceId!)))
    await audit(req, 'support_customer.delete', 'support_customer', id)
    return reply.status(204).send()
  })

  app.post('/support/customers/:id/contacts', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await loadCustomer(req.workspaceId!, id)
    const body = createContactSchema.parse(req.body)
    const [row] = await db
      .insert(supportContacts)
      .values({ workspaceId: req.workspaceId!, customerId: id, ...body })
      .returning()
    if (!row) throw errors.internal('contact insert failed')
    return reply.status(201).send(serializeContact(row))
  })

  app.patch('/support/contacts/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchContactSchema.parse(req.body)
    const existing = await loadContact(req.workspaceId!, id)
    if (Object.keys(body).length === 0) return serializeContact(existing)
    const [row] = await db
      .update(supportContacts)
      .set(body)
      .where(and(eq(supportContacts.id, id), eq(supportContacts.workspaceId, req.workspaceId!)))
      .returning()
    return serializeContact(row ?? existing)
  })

  app.delete('/support/contacts/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await loadContact(req.workspaceId!, id)
    await db
      .delete(supportContacts)
      .where(and(eq(supportContacts.id, id), eq(supportContacts.workspaceId, req.workspaceId!)))
    return reply.status(204).send()
  })

  // ---------- cases ----------

  app.get('/support/cases', { preHandler: read }, async (req) => {
    const query = caseListSchema.parse(req.query)
    // a custom sort invalidates the (created_at, id) cursor, so those two never
    // combine: sorted pages walk by offset and report nextCursor: null
    const sortColumn = caseSortColumn(query.sort)
    const conds = [
      eq(supportCases.workspaceId, req.workspaceId!),
      ...(sortColumn ? [] : cursorConds(supportCases, query.cursor)),
    ]
    // free text now spans the title, the body and the SUP-n number, because a
    // search bar that only reads titles silently misses the case someone quoted
    if (query.q) {
      const text = `%${query.q}%`
      const digits = query.q.replace(/^\s*sup-?/i, '').trim()
      const numberMatch = /^\d+$/.test(digits) ? [eq(supportCases.number, Number(digits))] : []
      conds.push(
        or(ilike(supportCases.title, text), ilike(supportCases.description, text), ...numberMatch)!,
      )
    }
    if (query.status) conds.push(eq(supportCases.status, query.status))
    if (query.open) conds.push(inArray(supportCases.status, OPEN_STATUSES))
    if (query.type) conds.push(eq(supportCases.type, query.type))
    if (query.priority) conds.push(eq(supportCases.priority, query.priority))
    if (query.severity) conds.push(eq(supportCases.severity, query.severity))
    if (query.channel) conds.push(eq(supportCases.channel, query.channel))
    if (query.assigneeId) conds.push(eq(supportCases.assigneeId, query.assigneeId))
    if (query.unassigned) conds.push(and(inArray(supportCases.status, OPEN_STATUSES), isNull(supportCases.assigneeId))!)
    if (query.customerId) conds.push(eq(supportCases.customerId, query.customerId))
    if (query.applicationId) conds.push(eq(supportCases.applicationId, query.applicationId))
    if (query.reporterUserId) conds.push(reporterUserCond(req.workspaceId!, query.reporterUserId))
    conds.push(...compileCaseFilters(parseCaseFilters(query.filters)))

    const direction = query.order === 'asc' ? asc : desc
    const rows = await db
      .select()
      .from(supportCases)
      .where(and(...conds))
      .orderBy(
        // id is the tiebreak in both modes, so a page boundary is deterministic
        ...(sortColumn ? [direction(sortColumn), desc(supportCases.id)] : [direction(supportCases.createdAt), desc(supportCases.id)]),
      )
      .limit(query.limit + 1)
      .offset(query.offset ?? 0)
    const page = toPage(rows, query.limit)
    const more = rows.length > query.limit
    return {
      items: page.items.map(serializeCase),
      // an ascending or re-sorted list has no valid (created_at, id) cursor
      nextCursor: sortColumn || query.order === 'asc' ? null : page.nextCursor,
      nextOffset: more ? (query.offset ?? 0) + query.limit : null,
    }
  })

  app.post('/support/cases', { preHandler: write }, async (req, reply) => {
    const body = createCaseSchema.parse(req.body)
    if (body.customerId) await loadCustomer(req.workspaceId!, body.customerId)
    if (body.contactId) {
      const contact = await loadContact(req.workspaceId!, body.contactId)
      if (body.customerId && contact.customerId !== body.customerId) {
        throw errors.badRequest('contact_customer_mismatch', 'Contact does not belong to the given customer')
      }
    }
    const policy = body.slaPolicyId
      ? await loadSlaPolicy(req.workspaceId!, body.slaPolicyId)
      : await defaultSlaPolicy(req.workspaceId!)
    const anchor = new Date().toISOString()
    const dues = slaDueTimes(policy, body.priority, anchor)
    const number = await nextCaseNumber(req.workspaceId!)
    const [row] = await db
      .insert(supportCases)
      .values({
        workspaceId: req.workspaceId!,
        number,
        ...body,
        status: body.assigneeId && body.status === 'new' ? 'assigned' : body.status,
        slaPolicyId: policy?.id ?? null,
        ...dues,
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('case insert failed')
    const actorName = await userName(req.auth!.userId)
    await recordCaseEvent({
      workspaceId: req.workspaceId!,
      caseId: row.id,
      type: 'case.created',
      actorId: req.auth!.userId,
      actorName,
      message: `Case created via ${row.channel}`,
      data: { priority: row.priority, type: row.type, status: row.status },
    })
    await audit(req, 'support_case.create', 'support_case', row.id, { number: row.number, title: row.title })
    // Phase 5 — fan out to workflows subscribed to case.created
    await fireSupportWorkflows(app.redis, req.workspaceId!, caseEventPayload('case.created', row))
    return reply.status(201).send(serializeCase(row))
  })

  app.get('/support/cases/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return serializeCase(await loadCase(req.workspaceId!, id))
  })

  app.patch('/support/cases/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchCaseSchema.parse(req.body)
    const existing = await loadCase(req.workspaceId!, id)
    if (Object.keys(body).length === 0) return serializeCase(existing)
    if (body.customerId) await loadCustomer(req.workspaceId!, body.customerId)
    if (body.contactId) await loadContact(req.workspaceId!, body.contactId)

    const patch: Record<string, unknown> = { ...body }

    // status side effects: stamp resolution/closure once, never un-stamp history
    if (body.status && body.status !== existing.status) {
      if (body.status === 'resolved' && !existing.resolvedAt) patch.resolvedAt = new Date().toISOString()
      if (body.status === 'closed' && !existing.closedAt) patch.closedAt = new Date().toISOString()
    }

    // priority or policy change → re-stamp SLA due times anchored at creation
    const priorityChanged = body.priority !== undefined && body.priority !== existing.priority
    const policyChanged = body.slaPolicyId !== undefined && body.slaPolicyId !== existing.slaPolicyId
    if (priorityChanged || policyChanged) {
      const policyId = body.slaPolicyId !== undefined ? body.slaPolicyId : existing.slaPolicyId
      const policy = policyId ? await loadSlaPolicy(req.workspaceId!, policyId) : null
      const dues = slaDueTimes(policy, (body.priority ?? existing.priority) as CasePriority, existing.createdAt)
      patch.firstResponseDueAt = dues.firstResponseDueAt
      patch.resolutionDueAt = dues.resolutionDueAt
    }

    const [row] = await db
      .update(supportCases)
      .set(patch)
      .where(and(eq(supportCases.id, id), eq(supportCases.workspaceId, req.workspaceId!)))
      .returning()
    const updated = row ?? existing

    const actorName = await userName(req.auth!.userId)
    const changes: Array<{ type: string; message: string; data: Record<string, unknown> }> = []
    if (body.status && body.status !== existing.status)
      changes.push({
        type: 'case.status_changed',
        message: `Status ${existing.status} → ${body.status}`,
        data: { from: existing.status, to: body.status },
      })
    if (priorityChanged)
      changes.push({
        type: 'case.priority_changed',
        message: `Priority ${existing.priority} → ${body.priority}`,
        data: { from: existing.priority, to: body.priority },
      })
    if (body.assigneeId !== undefined && body.assigneeId !== existing.assigneeId) {
      const toName = body.assigneeId ? await userName(body.assigneeId) : ''
      changes.push({
        type: 'case.assigned',
        message: body.assigneeId ? `Assigned to ${toName || body.assigneeId}` : 'Unassigned',
        data: { from: existing.assigneeId, to: body.assigneeId },
      })
    }
    if (body.severity && body.severity !== existing.severity)
      changes.push({
        type: 'case.severity_changed',
        message: `Severity ${existing.severity} → ${body.severity}`,
        data: { from: existing.severity, to: body.severity },
      })
    if (body.type && body.type !== existing.type)
      changes.push({
        type: 'case.type_changed',
        message: `Type ${existing.type} → ${body.type}`,
        data: { from: existing.type, to: body.type },
      })
    if (changes.length === 0)
      changes.push({ type: 'case.updated', message: 'Case updated', data: { fields: Object.keys(body) } })
    // A resolution summary may name the commits that fixed it. No outbound guard
    // here — this field IS portal-visible, and `portalCase` strips the tokens;
    // refusing the write instead would make the field useless for its purpose.
    if (typeof body.resolutionSummary === 'string') await autoLinkCommitTokens(req, id, body.resolutionSummary)
    for (const change of changes) {
      await recordCaseEvent({
        workspaceId: req.workspaceId!,
        caseId: id,
        actorId: req.auth!.userId,
        actorName,
        ...change,
      })
    }
    await audit(req, 'support_case.update', 'support_case', id, { fields: Object.keys(body) })
    // TRACKER_SYNC §7 — after the write, best-effort: a tracker never costs a case update
    if (body.status && body.status !== existing.status) await notifyTrackers(req.workspaceId!, id, { type: 'status', status: body.status })
    if (priorityChanged) await notifyTrackers(req.workspaceId!, id, { type: 'priority', priority: body.priority! })
    // Phase 5 — fan out to workflows subscribed to case.updated. Workflow-made
    // edits mutate through the support executor (no HTTP), so this cannot loop.
    await fireSupportWorkflows(
      app.redis,
      req.workspaceId!,
      caseEventPayload('case.updated', updated, { changes: changes.map((c) => c.type), fields: Object.keys(body) }),
    )
    return serializeCase(updated)
  })

  app.delete('/support/cases/:id', { preHandler: admin }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await loadCase(req.workspaceId!, id)
    const ws = req.workspaceId!
    await db.delete(supportCaseMessages).where(and(eq(supportCaseMessages.caseId, id), eq(supportCaseMessages.workspaceId, ws)))
    await db.delete(supportCaseEvents).where(and(eq(supportCaseEvents.caseId, id), eq(supportCaseEvents.workspaceId, ws)))
    await db.delete(supportCaseTasks).where(and(eq(supportCaseTasks.caseId, id), eq(supportCaseTasks.workspaceId, ws)))
    await db.delete(supportCaseLinks).where(and(eq(supportCaseLinks.caseId, id), eq(supportCaseLinks.workspaceId, ws)))
    await db.delete(supportCases).where(and(eq(supportCases.id, id), eq(supportCases.workspaceId, ws)))
    await audit(req, 'support_case.delete', 'support_case', id)
    return reply.status(204).send()
  })

  // ---------- messages ----------

  app.get('/support/cases/:id/messages', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    await loadCase(req.workspaceId!, id)
    const rows = await db
      .select()
      .from(supportCaseMessages)
      .where(and(eq(supportCaseMessages.caseId, id), eq(supportCaseMessages.workspaceId, req.workspaceId!)))
      .orderBy(asc(supportCaseMessages.createdAt), asc(supportCaseMessages.id))
      .limit(500)
    return { items: rows }
  })

  app.post('/support/cases/:id/messages', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const existing = await loadCase(req.workspaceId!, id)
    const body = createMessageSchema.parse(req.body)
    if (body.channelId && body.direction !== 'outbound') {
      throw errors.badRequest('invalid_channel_use', 'channelId is only valid on outbound replies')
    }
    // A hard refusal rather than a silent strip: an agent must never believe they
    // sent a commit reference they did not send. The delivery and portal layers
    // strip as well, but that is defence in depth for bodies arriving elsewhere.
    if (body.direction !== 'internal' && hasCommitToken(body.body)) {
      throw errors.badRequest(
        'commit_token_outbound',
        'Commit references are internal-only and cannot be sent to a customer',
      )
    }

    // Phase 3 — deliver through the original channel first; the message row is
    // only written once the provider accepted it, so a failed send is retryable
    let channelKind: string = 'manual'
    let externalId: string | null = null
    let deliveryDetail: string | null = null
    if (body.channelId) {
      const channel = await loadChannel(req.workspaceId!, body.channelId)
      const { result } = await deliverReply(req.workspaceId!, channel, existing, body.body)
      channelKind = channel.kind
      externalId = result.providerMessageId
      deliveryDetail = result.detail
    }

    const actorName = await userName(req.auth!.userId)
    const [row] = await db
      .insert(supportCaseMessages)
      .values({
        workspaceId: req.workspaceId!,
        caseId: id,
        direction: body.direction,
        authorType: 'agent',
        authorId: req.auth!.userId,
        authorName: actorName,
        body: body.body,
        channel: channelKind,
        channelId: body.channelId ?? null,
        externalId,
        attachments: body.attachments,
        ...(deliveryDetail ? { metadata: { delivery: deliveryDetail } } : {}),
      })
      .returning()
    if (!row) throw errors.internal('message insert failed')

    // the first outbound reply satisfies the first-response SLA clock
    if (body.direction === 'outbound' && !existing.firstResponseAt) {
      await db
        .update(supportCases)
        .set({ firstResponseAt: row.createdAt })
        .where(and(eq(supportCases.id, id), eq(supportCases.workspaceId, req.workspaceId!)))
    }
    // after the note is safely written — a provider stall must not cost it
    if (body.direction === 'internal') await autoLinkCommitTokens(req, id, body.body)
    // TRACKER_SYNC §7.1 — an internal note is mirrored as a comment on linked records
    if (body.direction === 'internal') await notifyTrackers(req.workspaceId!, id, { type: 'note', messageId: row.id })
    await recordCaseEvent({
      workspaceId: req.workspaceId!,
      caseId: id,
      type: 'message.added',
      actorId: req.auth!.userId,
      actorName,
      message:
        body.direction === 'internal'
          ? 'Internal note added'
          : body.channelId
            ? `Reply sent via ${channelKind}`
            : `Message sent (${body.direction})`,
      data: { direction: body.direction, messageId: row.id, ...(body.channelId ? { channelId: body.channelId } : {}) },
    })
    return reply.status(201).send(row)
  })

  // ---------- timeline ----------

  app.get('/support/cases/:id/timeline', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    await loadCase(req.workspaceId!, id)
    const rows = await db
      .select()
      .from(supportCaseEvents)
      .where(and(eq(supportCaseEvents.caseId, id), eq(supportCaseEvents.workspaceId, req.workspaceId!)))
      .orderBy(asc(supportCaseEvents.createdAt), asc(supportCaseEvents.id))
      .limit(1000)
    return { items: rows }
  })

  // ---------- workflows on a case (PLAN_10 Phase 5) ----------

  /**
   * The runs this case started, resolved from the immutable timeline — the
   * `workflow.started` entries carry the run ids, and the live status comes
   * from `workflow_runs`. No new linking table: the timeline is the link.
   */
  app.get('/support/cases/:id/workflow-runs', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    await loadCase(req.workspaceId!, id)
    const events = await db
      .select()
      .from(supportCaseEvents)
      .where(
        and(
          eq(supportCaseEvents.caseId, id),
          eq(supportCaseEvents.workspaceId, req.workspaceId!),
          eq(supportCaseEvents.type, 'workflow.started'),
        ),
      )
      .orderBy(desc(supportCaseEvents.createdAt), desc(supportCaseEvents.id))
      .limit(100)
    const started = events
      .map((event) => event.data as { runId?: string; workflowId?: string; workflowName?: string; event?: string })
      .filter((data) => typeof data.runId === 'string')
    if (started.length === 0) return { items: [] }

    const runs = await db
      .select({
        id: workflowRuns.id,
        workflowId: workflowRuns.workflowId,
        status: workflowRuns.status,
        trigger: workflowRuns.trigger,
        startedAt: workflowRuns.startedAt,
        finishedAt: workflowRuns.finishedAt,
        durationMs: workflowRuns.durationMs,
        error: workflowRuns.error,
        createdAt: workflowRuns.createdAt,
      })
      .from(workflowRuns)
      .where(
        and(
          eq(workflowRuns.workspaceId, req.workspaceId!),
          inArray(workflowRuns.id, started.map((data) => data.runId!)),
        ),
      )
    const runById = new Map(runs.map((run) => [run.id, run]))
    return {
      items: started.map((data) => ({
        runId: data.runId!,
        workflowId: data.workflowId ?? null,
        workflowName: data.workflowName ?? '',
        event: data.event ?? null,
        run: runById.get(data.runId!) ?? null,
      })),
    }
  })

  /** Run a workflow against this case by hand — the case payload is the run ctx. */
  app.post('/support/cases/:id/run-workflow', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const body = z.object({ workflowId: z.string().uuid() }).parse(req.body)
    const row = await loadCase(req.workspaceId!, id)
    const [wf] = await db
      .select()
      .from(workflows)
      .where(and(eq(workflows.id, body.workflowId), eq(workflows.workspaceId, req.workspaceId!)))
      .limit(1)
    if (!wf) throw errors.notFound('workflow', body.workflowId)
    if (wf.status !== 'active') throw errors.badRequest('workflow_paused', 'Workflow is paused — resume it first')

    const { runId, status } = await enqueueWorkflowRun(app.redis, wf, {
      trigger: 'support',
      ctx: caseEventPayload('manual', row),
    })
    if (status !== 'skipped') {
      const actorName = await userName(req.auth!.userId)
      await recordCaseEvent({
        workspaceId: req.workspaceId!,
        caseId: id,
        type: 'workflow.started',
        actorId: req.auth!.userId,
        actorName,
        message: `Workflow "${wf.name}" started manually`,
        data: { workflowId: wf.id, workflowName: wf.name, runId, event: 'manual' },
      })
    }
    await audit(req, 'support_case.run_workflow', 'support_case', id, { workflowId: wf.id, runId, status })
    return reply.status(201).send({ runId, status })
  })

  // ---------- tasks ----------

  app.get('/support/cases/:id/tasks', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    await loadCase(req.workspaceId!, id)
    const rows = await db
      .select()
      .from(supportCaseTasks)
      .where(and(eq(supportCaseTasks.caseId, id), eq(supportCaseTasks.workspaceId, req.workspaceId!)))
      .orderBy(asc(supportCaseTasks.createdAt))
      .limit(500)
    return { items: rows.map(serializeTask) }
  })

  app.post('/support/cases/:id/tasks', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await loadCase(req.workspaceId!, id)
    const body = createTaskSchema.parse(req.body)
    const [row] = await db
      .insert(supportCaseTasks)
      .values({ workspaceId: req.workspaceId!, caseId: id, ...body, createdBy: req.auth!.userId })
      .returning()
    if (!row) throw errors.internal('task insert failed')
    await recordCaseEvent({
      workspaceId: req.workspaceId!,
      caseId: id,
      type: 'task.created',
      actorId: req.auth!.userId,
      actorName: await userName(req.auth!.userId),
      message: `Task created: ${row.title}`,
      data: { taskId: row.id },
    })
    return reply.status(201).send(serializeTask(row))
  })

  app.patch('/support/case-tasks/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchTaskSchema.parse(req.body)
    const existing = await loadTask(req.workspaceId!, id)
    if (Object.keys(body).length === 0) return serializeTask(existing)
    const patch: Record<string, unknown> = { ...body }
    if (body.status === 'done' && existing.status !== 'done') {
      patch.completedAt = new Date().toISOString()
      patch.completedBy = req.auth!.userId
    }
    const [row] = await db
      .update(supportCaseTasks)
      .set(patch)
      .where(and(eq(supportCaseTasks.id, id), eq(supportCaseTasks.workspaceId, req.workspaceId!)))
      .returning()
    const updated = row ?? existing
    if (body.status && body.status !== existing.status) {
      await recordCaseEvent({
        workspaceId: req.workspaceId!,
        caseId: existing.caseId,
        type: body.status === 'done' ? 'task.completed' : 'task.updated',
        actorId: req.auth!.userId,
        actorName: await userName(req.auth!.userId),
        message: `Task "${existing.title}" → ${body.status}`,
        data: { taskId: id, from: existing.status, to: body.status },
      })
    }
    return serializeTask(updated)
  })

  app.delete('/support/case-tasks/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const existing = await loadTask(req.workspaceId!, id)
    await db
      .delete(supportCaseTasks)
      .where(and(eq(supportCaseTasks.id, id), eq(supportCaseTasks.workspaceId, req.workspaceId!)))
    await recordCaseEvent({
      workspaceId: req.workspaceId!,
      caseId: existing.caseId,
      type: 'task.deleted',
      actorId: req.auth!.userId,
      actorName: await userName(req.auth!.userId),
      message: `Task deleted: ${existing.title}`,
      data: { taskId: id },
    })
    return reply.status(204).send()
  })

  // ---------- links ----------

  app.get('/support/cases/:id/links', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    await loadCase(req.workspaceId!, id)
    const rows = await db
      .select()
      .from(supportCaseLinks)
      .where(and(eq(supportCaseLinks.caseId, id), eq(supportCaseLinks.workspaceId, req.workspaceId!)))
      .orderBy(desc(supportCaseLinks.createdAt))
      .limit(200)
    return { items: rows }
  })

  app.post('/support/cases/:id/links', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await loadCase(req.workspaceId!, id)
    const body = createLinkSchema.parse(req.body)
    if (body.targetType === 'case') {
      if (body.targetId === id) throw errors.badRequest('self_link', 'A case cannot link to itself')
      await loadCase(req.workspaceId!, body.targetId)
    }
    // (case, targetType, targetId) is unique since Phase 6 — re-linking the same
    // target updates the existing row rather than failing on the constraint
    const [row] = await db
      .insert(supportCaseLinks)
      .values({ workspaceId: req.workspaceId!, caseId: id, ...body, createdBy: req.auth!.userId })
      .onConflictDoUpdate({
        target: [supportCaseLinks.caseId, supportCaseLinks.targetType, supportCaseLinks.targetId],
        set: { kind: body.kind, note: body.note },
      })
      .returning()
    if (!row) throw errors.internal('link insert failed')
    await recordCaseEvent({
      workspaceId: req.workspaceId!,
      caseId: id,
      type: 'case.linked',
      actorId: req.auth!.userId,
      actorName: await userName(req.auth!.userId),
      message: `Linked ${body.kind} ${body.targetType} ${body.targetId}`,
      data: { linkId: row.id, ...body },
    })
    return reply.status(201).send(row)
  })

  app.delete('/support/case-links/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const [row] = await db
      .select()
      .from(supportCaseLinks)
      .where(and(eq(supportCaseLinks.id, id), eq(supportCaseLinks.workspaceId, req.workspaceId!)))
      .limit(1)
    if (!row) throw errors.notFound('case link', id)
    await db
      .delete(supportCaseLinks)
      .where(and(eq(supportCaseLinks.id, id), eq(supportCaseLinks.workspaceId, req.workspaceId!)))
    return reply.status(204).send()
  })

  // ---------- SLA policies ----------

  app.get('/support/sla-policies', { preHandler: read }, async (req) => {
    const rows = await db
      .select()
      .from(supportSlaPolicies)
      .where(eq(supportSlaPolicies.workspaceId, req.workspaceId!))
      .orderBy(desc(supportSlaPolicies.createdAt))
      .limit(200)
    return { items: rows.map(serializePolicy) }
  })

  app.post('/support/sla-policies', { preHandler: write }, async (req, reply) => {
    const body = createSlaPolicySchema.parse(req.body)
    if (body.isDefault) {
      await db
        .update(supportSlaPolicies)
        .set({ isDefault: false })
        .where(and(eq(supportSlaPolicies.workspaceId, req.workspaceId!), eq(supportSlaPolicies.isDefault, true)))
    }
    const [row] = await db
      .insert(supportSlaPolicies)
      .values({ workspaceId: req.workspaceId!, ...body, createdBy: req.auth!.userId })
      .returning()
    if (!row) throw errors.internal('SLA policy insert failed')
    await audit(req, 'support_sla_policy.create', 'support_sla_policy', row.id, { name: row.name })
    return reply.status(201).send(serializePolicy(row))
  })

  app.patch('/support/sla-policies/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchSlaPolicySchema.parse(req.body)
    const existing = await loadSlaPolicy(req.workspaceId!, id)
    if (Object.keys(body).length === 0) return serializePolicy(existing)
    if (body.isDefault) {
      await db
        .update(supportSlaPolicies)
        .set({ isDefault: false })
        .where(and(eq(supportSlaPolicies.workspaceId, req.workspaceId!), eq(supportSlaPolicies.isDefault, true)))
    }
    const [row] = await db
      .update(supportSlaPolicies)
      .set(body)
      .where(and(eq(supportSlaPolicies.id, id), eq(supportSlaPolicies.workspaceId, req.workspaceId!)))
      .returning()
    await audit(req, 'support_sla_policy.update', 'support_sla_policy', id, { fields: Object.keys(body) })
    return serializePolicy(row ?? existing)
  })

  app.delete('/support/sla-policies/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await loadSlaPolicy(req.workspaceId!, id)
    await db
      .delete(supportSlaPolicies)
      .where(and(eq(supportSlaPolicies.id, id), eq(supportSlaPolicies.workspaceId, req.workspaceId!)))
    await audit(req, 'support_sla_policy.delete', 'support_sla_policy', id)
    return reply.status(204).send()
  })

  // ---------- channels (Phase 3) ----------

  /**
   * PLAN_10 Phase 8 — can this channel's inbound webhooks be authenticated?
   *
   * Read from the vault's key *index*, never by decrypting: whether a secret
   * exists is not itself a secret, and the plaintext has no business being read
   * to render a badge. The generic email door signs with the channel's own
   * webhook token, so it is always capable.
   */
  const signatureCapable = async (row: typeof supportChannels.$inferSelect): Promise<boolean> => {
    const key = SIGNING_SECRET_KEY[row.kind as ChannelKind]
    if (key === null) return true
    if (!row.sourceId) return false
    const keys = await vault.listKeys('data_source', row.sourceId).catch(() => [])
    return keys.some((entry) => entry.key === key)
  }

  const serializeChannel = async (row: typeof supportChannels.$inferSelect) => ({
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    kind: row.kind,
    sourceId: row.sourceId,
    enabled: row.enabled,
    config: row.config,
    webhookUrl: `${appConfig.PUBLIC_URL}/api/v1/hooks/support/${row.webhookToken}`,
    lastEventAt: row.lastEventAt,
    /** Phase 8: false → this door accepts unsigned deliveries; the UI warns */
    signatureVerified: await signatureCapable(row),
    /** which vault key on the connector would authenticate it */
    signingSecretKey: SIGNING_SECRET_KEY[row.kind as ChannelKind],
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  })

  /** a channel's connector must be a type that can actually carry its kind */
  const assertSourceCompatible = async (workspaceId: string, kind: ChannelKind, sourceId: string) => {
    const source = await loadSource(workspaceId, sourceId)
    if (!CHANNEL_SOURCE_TYPES[kind]?.includes(source.type)) {
      throw errors.badRequest(
        'wrong_source_type',
        `A ${kind} channel needs a ${CHANNEL_SOURCE_TYPES[kind]?.join(' / ')} connector, not ${source.type}`,
      )
    }
  }

  app.get('/support/channels', { preHandler: read }, async (req) => {
    const rows = await db
      .select()
      .from(supportChannels)
      .where(eq(supportChannels.workspaceId, req.workspaceId!))
      .orderBy(desc(supportChannels.createdAt))
      .limit(100)
    return { items: await Promise.all(rows.map(serializeChannel)) }
  })

  app.post('/support/channels', { preHandler: write }, async (req, reply) => {
    const body = createChannelSchema.parse(req.body)
    if (body.sourceId) await assertSourceCompatible(req.workspaceId!, body.kind, body.sourceId)
    const [row] = await db
      .insert(supportChannels)
      .values({
        workspaceId: req.workspaceId!,
        name: body.name,
        kind: body.kind,
        sourceId: body.sourceId ?? null,
        enabled: body.enabled,
        config: body.config,
        webhookToken: 'sch_' + randomBytes(24).toString('base64url'),
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('channel insert failed')
    await audit(req, 'support_channel.create', 'support_channel', row.id, { name: row.name, kind: row.kind })
    return reply.status(201).send(await serializeChannel(row))
  })

  app.patch('/support/channels/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchChannelSchema.parse(req.body)
    const existing = await loadChannel(req.workspaceId!, id)
    if (Object.keys(body).length === 0) return serializeChannel(existing)
    if (body.sourceId) await assertSourceCompatible(req.workspaceId!, existing.kind as ChannelKind, body.sourceId)
    const [row] = await db
      .update(supportChannels)
      .set(body)
      .where(and(eq(supportChannels.id, id), eq(supportChannels.workspaceId, req.workspaceId!)))
      .returning()
    await audit(req, 'support_channel.update', 'support_channel', id, { fields: Object.keys(body) })
    return serializeChannel(row ?? existing)
  })

  app.delete('/support/channels/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await loadChannel(req.workspaceId!, id)
    // conversations die with the door; messages keep their historical channel kind
    await db
      .delete(supportConversations)
      .where(and(eq(supportConversations.channelId, id), eq(supportConversations.workspaceId, req.workspaceId!)))
    await db
      .delete(supportChannels)
      .where(and(eq(supportChannels.id, id), eq(supportChannels.workspaceId, req.workspaceId!)))
    await audit(req, 'support_channel.delete', 'support_channel', id)
    return reply.status(204).send()
  })

  /** send a test message through the channel's connector — delivery failure is a result, not a 500 */
  app.post('/support/channels/:id/test', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = testChannelSchema.parse(req.body ?? {})
    const channel = await loadChannel(req.workspaceId!, id)
    if (isChannelReadOnly(channel)) {
      throw errors.badRequest('channel_read_only', `Channel "${channel.name}" is read-only`)
    }
    if (!channel.sourceId) {
      throw errors.badRequest('channel_not_configured', 'Channel has no connector to send through')
    }
    const source = await loadSource(req.workspaceId!, channel.sourceId)
    const secrets = await loadSourceSecrets(source.id)
    const started = Date.now()
    try {
      const result = await sendNotificationDetailed(source.type, source.config as Record<string, string>, secrets, {
        subject: 'Ibrahim support channel test',
        text: body.message ?? `Test message from support channel "${channel.name}".`,
      })
      await audit(req, 'support_channel.test', 'support_channel', id, { ok: true })
      return { ok: true, latencyMs: Date.now() - started, message: result.detail }
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - started, message: err instanceof Error ? err.message : String(err) }
    }
  })

  /** conversations a case has per channel — drives the reply composer's channel picker */
  app.get('/support/cases/:id/conversations', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    await loadCase(req.workspaceId!, id)
    const rows = await db
      .select({
        id: supportConversations.id,
        channelId: supportConversations.channelId,
        externalId: supportConversations.externalId,
        lastInboundAt: supportConversations.lastInboundAt,
        createdAt: supportConversations.createdAt,
        channelName: supportChannels.name,
        channelKind: supportChannels.kind,
        channelEnabled: supportChannels.enabled,
      })
      .from(supportConversations)
      .leftJoin(supportChannels, eq(supportChannels.id, supportConversations.channelId))
      .where(and(eq(supportConversations.caseId, id), eq(supportConversations.workspaceId, req.workspaceId!)))
      .orderBy(desc(supportConversations.createdAt))
      .limit(50)
    return { items: rows }
  })

  // ---------- workspace support settings (Phase 8) ----------

  app.get('/support/settings', { preHandler: read }, async (req) => {
    return serializeSupportSettings(await loadSupportSettings(req.workspaceId!))
  })

  /**
   * Retention and webhook policy are admin-only: both can destroy data or shut a
   * live channel, and neither is an everyday editing action.
   */
  app.patch('/support/settings', { preHandler: admin }, async (req) => {
    const body = patchSupportSettingsSchema.parse(req.body)
    const existing = await loadSupportSettings(req.workspaceId!)
    if (Object.keys(body).length === 0) return serializeSupportSettings(existing)
    // a model that cannot answer is caught here, not at the next case's triage
    if (body.supportModelId) await assertSupportModel(req.workspaceId!, body.supportModelId)
    const [row] = await db
      .update(supportSettings)
      .set({ ...body, updatedBy: req.auth!.userId })
      .where(eq(supportSettings.workspaceId, req.workspaceId!))
      .returning()
    await audit(req, 'support_settings.update', 'support_settings', req.workspaceId!, { fields: Object.keys(body), ...body })
    return serializeSupportSettings(row ?? existing)
  })

  // ---------- overview ----------

  /** Inbox/dashboard aggregates, computed over the workspace's open cases. */
  app.get('/support/overview', { preHandler: read }, async (req) => {
    const rows = await db
      .select({
        id: supportCases.id,
        status: supportCases.status,
        priority: supportCases.priority,
        assigneeId: supportCases.assigneeId,
        firstResponseDueAt: supportCases.firstResponseDueAt,
        resolutionDueAt: supportCases.resolutionDueAt,
        firstResponseAt: supportCases.firstResponseAt,
        resolvedAt: supportCases.resolvedAt,
        closedAt: supportCases.closedAt,
        createdAt: supportCases.createdAt,
      })
      .from(supportCases)
      .where(and(eq(supportCases.workspaceId, req.workspaceId!), inArray(supportCases.status, OPEN_STATUSES)))
      .limit(5000)

    const now = Date.now()
    const byStatus: Record<string, number> = {}
    const byPriority: Record<string, number> = {}
    let unassigned = 0
    let slaBreached = 0
    let slaAtRisk = 0
    for (const row of rows) {
      byStatus[row.status] = (byStatus[row.status] ?? 0) + 1
      byPriority[row.priority] = (byPriority[row.priority] ?? 0) + 1
      if (!row.assigneeId) unassigned += 1
      const frDue = row.firstResponseDueAt ? new Date(row.firstResponseDueAt).getTime() : null
      const resDue = row.resolutionDueAt ? new Date(row.resolutionDueAt).getTime() : null
      const frOpen = frDue !== null && !row.firstResponseAt
      const resOpen = resDue !== null && !row.resolvedAt
      if ((frOpen && now > frDue) || (resOpen && now > resDue)) slaBreached += 1
      else if (
        (frOpen && frDue - now < 30 * 60_000) ||
        (resOpen && resDue - now < 30 * 60_000)
      )
        slaAtRisk += 1
    }
    return { open: rows.length, unassigned, slaBreached, slaAtRisk, byStatus, byPriority }
  })
}
