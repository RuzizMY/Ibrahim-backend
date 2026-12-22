import { boolean, index, integer, jsonb, pgSchema, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

const dbSchema = pgSchema('ibrahim')

// PLAN_10 Phase 1 — Support Operations domain: customers, cases, conversation
// messages, immutable case timeline, tasks and SLA policies. Status/type/priority
// live as free text validated at the route layer (the sets will grow — a migration
// per new value would be pure friction, same call as assistant.ts). Channel/evidence
// tables arrive in their own phases; nothing here is widened to hold them early.

const id = () => uuid('id').primaryKey().$defaultFn(newId)
const createdAt = () => timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow()
const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true, mode: 'string' })
    .notNull()
    .defaultNow()
    .$onUpdateFn(() => new Date().toISOString())

/** External requester organisation/person — NOT a workspace member. */
export const supportCustomers = dbSchema.table(
  'support_customers',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    email: text('email'),
    phone: text('phone'),
    company: text('company'),
    /** id in the tenant's own system, for API/SDK identity matching */
    externalId: text('external_id'),
    /** 'standard' | 'enterprise' — drives SLA/priority policy later */
    tier: text('tier').notNull().default('standard'),
    notes: text('notes').notNull().default(''),
    metadata: jsonb('metadata').notNull().default({}),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('support_customers_ws_created_idx').on(t.workspaceId, t.createdAt),
    index('support_customers_ws_email_idx').on(t.workspaceId, t.email),
  ],
)

/** Additional people at a customer who can open/receive case communication. */
export const supportContacts = dbSchema.table(
  'support_contacts',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    customerId: uuid('customer_id').notNull(),
    name: text('name').notNull(),
    email: text('email'),
    phone: text('phone'),
    role: text('role').notNull().default(''),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('support_contacts_customer_idx').on(t.customerId, t.createdAt)],
)

/** Per-workspace monotonic case number (SUP-<n>). Bumped inside the insert tx. */
export const supportCaseCounters = dbSchema.table('support_case_counters', {
  workspaceId: uuid('workspace_id').primaryKey(),
  next: integer('next').notNull().default(1),
})

export const supportCases = dbSchema.table(
  'support_cases',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    /** display number within the workspace — rendered SUP-<number> */
    number: integer('number').notNull(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    /** 'ticket' | 'incident' | 'problem' | 'service_request' | 'question' | 'bug' | 'security' */
    type: text('type').notNull().default('ticket'),
    /** 'new' | 'triaged' | 'assigned' | 'investigating' | 'waiting_customer' |
     *  'waiting_engineering' | 'waiting_approval' | 'resolved' | 'closed' | 'cancelled' */
    status: text('status').notNull().default('new'),
    /** 'P1' | 'P2' | 'P3' | 'P4' */
    priority: text('priority').notNull().default('P3'),
    /** 'critical' | 'high' | 'medium' | 'low' */
    severity: text('severity').notNull().default('medium'),
    /** which door the case came through: 'manual' | 'api' | 'email' | 'portal' | ... (grows with channel phases) */
    channel: text('channel').notNull().default('manual'),
    customerId: uuid('customer_id'),
    contactId: uuid('contact_id'),
    /**
     * The reporter's id in the EMBEDDER's system, stamped only when a widget's
     * identity signature verified it. This is what the widget's "my requests"
     * list filters by — an unverified `user.id` never lands here, because a
     * value anybody can type must not decide whose cases somebody reads.
     */
    reporterExternalId: text('reporter_external_id'),
    /** outward links into existing Ibrahim modules — referenced, never duplicated */
    applicationId: uuid('application_id'),
    serviceId: uuid('service_id'),
    /** workspace member the case is assigned to */
    assigneeId: uuid('assignee_id'),
    tags: jsonb('tags').notNull().default([]),
    /** SLA snapshot, stamped from the matching policy at create/priority change */
    slaPolicyId: uuid('sla_policy_id'),
    firstResponseDueAt: timestamp('first_response_due_at', { withTimezone: true, mode: 'string' }),
    resolutionDueAt: timestamp('resolution_due_at', { withTimezone: true, mode: 'string' }),
    firstResponseAt: timestamp('first_response_at', { withTimezone: true, mode: 'string' }),
    /** PLAN_10 Phase 5 — breach stamps: the SLA sweep marks each clock once, so
     *  `sla.breached` fires exactly one workflow fan-out per clock per case */
    firstResponseBreachedAt: timestamp('first_response_breached_at', { withTimezone: true, mode: 'string' }),
    resolutionBreachedAt: timestamp('resolution_breached_at', { withTimezone: true, mode: 'string' }),
    resolvedAt: timestamp('resolved_at', { withTimezone: true, mode: 'string' }),
    closedAt: timestamp('closed_at', { withTimezone: true, mode: 'string' }),
    resolutionSummary: text('resolution_summary').notNull().default(''),
    metadata: jsonb('metadata').notNull().default({}),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('support_cases_ws_number_idx').on(t.workspaceId, t.number),
    index('support_cases_ws_created_idx').on(t.workspaceId, t.createdAt),
    index('support_cases_ws_status_idx').on(t.workspaceId, t.status),
    index('support_cases_ws_assignee_idx').on(t.workspaceId, t.assigneeId),
    index('support_cases_ws_customer_idx').on(t.workspaceId, t.customerId),
    index('support_cases_ws_reporter_idx')
      .on(t.workspaceId, t.reporterExternalId, t.createdAt)
      .where(sql`${t.reporterExternalId} is not null`),
  ],
)

/**
 * Conversation + internal notes on a case. `workspaceId` carried on the child
 * (repo convention) so a tenant filter never needs a join. Attachments are
 * metadata only — bytes live in object storage (Phase 2).
 */
export const supportCaseMessages = dbSchema.table(
  'support_case_messages',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    caseId: uuid('case_id').notNull(),
    /** 'inbound' (from customer) | 'outbound' (to customer) | 'internal' (agent note) */
    direction: text('direction').notNull().default('internal'),
    /** 'customer' | 'agent' | 'system' | 'bot' */
    authorType: text('author_type').notNull().default('agent'),
    /** member id for agents, contact/customer id for customers */
    authorId: uuid('author_id'),
    authorName: text('author_name').notNull().default(''),
    body: text('body').notNull(),
    /** channel this message travelled on — 'manual', or a channel kind once adapters carry it */
    channel: text('channel').notNull().default('manual'),
    /** Phase 3 — the support_channels row that carried this message, when any did */
    channelId: uuid('channel_id'),
    /** Phase 3 — provider message id (telegram msg id, slack ts, email Message-ID) for dedup + threading */
    externalId: text('external_id'),
    /** [{ name, contentType, size, storageKey }] — metadata only */
    attachments: jsonb('attachments').notNull().default([]),
    metadata: jsonb('metadata').notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [
    index('support_case_messages_case_created_idx').on(t.caseId, t.createdAt),
    // webhook retries must not duplicate messages — one provider id per channel
    uniqueIndex('support_case_messages_channel_external_idx')
      .on(t.channelId, t.externalId)
      .where(sql`${t.externalId} is not null`),
  ],
)

/**
 * Immutable audit timeline — append-only, no update/delete route exists.
 * One row per significant change; old/new values ride in `data`.
 */
export const supportCaseEvents = dbSchema.table(
  'support_case_events',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    caseId: uuid('case_id').notNull(),
    /** 'case.created' | 'case.status_changed' | 'case.assigned' | 'message.added' | 'task.created' | ... */
    type: text('type').notNull(),
    /** member who acted; null for system/automation */
    actorId: uuid('actor_id'),
    actorName: text('actor_name').notNull().default(''),
    message: text('message').notNull().default(''),
    data: jsonb('data').notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [index('support_case_events_case_created_idx').on(t.caseId, t.createdAt)],
)

export const supportCaseTasks = dbSchema.table(
  'support_case_tasks',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    caseId: uuid('case_id').notNull(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    /** 'open' | 'in_progress' | 'done' | 'cancelled' */
    status: text('status').notNull().default('open'),
    /** 'P1' | 'P2' | 'P3' | 'P4' */
    priority: text('priority').notNull().default('P3'),
    assigneeId: uuid('assignee_id'),
    dueAt: timestamp('due_at', { withTimezone: true, mode: 'string' }),
    /** task ids this one waits on */
    dependsOn: jsonb('depends_on').notNull().default([]),
    createdBy: uuid('created_by'),
    completedBy: uuid('completed_by'),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'string' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('support_case_tasks_case_created_idx').on(t.caseId, t.createdAt)],
)

/** Case ↔ case / outward-resource relationships (related, duplicate, links to logs/traces/deployments in later phases). */
export const supportCaseLinks = dbSchema.table(
  'support_case_links',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    caseId: uuid('case_id').notNull(),
    /** 'related' | 'duplicate_of' | 'parent_of' | 'child_of' | 'caused_by' */
    kind: text('kind').notNull().default('related'),
    /**
     * 'case' | 'log' | 'trace' | 'deployment' | 'alert' | 'application' | 'service' |
     * 'pod' | 'dashboard' | 'commit'
     */
    targetType: text('target_type').notNull().default('case'),
    targetId: text('target_id').notNull(),
    note: text('note').notNull().default(''),
    /**
     * PLAN_10 Phase 6 — the snapshot taken when the link was made: service name,
     * message excerpt, status, the resource's own timestamp. A log line rolls off
     * the retention window long before the case closes, and a linked panel that
     * renders nothing once the document is gone is worse than one that says what
     * was linked and when. `at` drives the technical timeline's ordering.
     */
    data: jsonb('data').notNull().default({}),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
  },
  (t) => [
    index('support_case_links_case_idx').on(t.caseId, t.createdAt),
    // one link per (case, kind of thing, id) — re-linking updates the snapshot
    uniqueIndex('support_case_links_case_target_idx').on(t.caseId, t.targetType, t.targetId),
    // TRACKER_SYNC.md §5.4 — an inbound tracker event names a RECORD, not a case
    index('support_case_links_target_idx').on(t.targetType, t.targetId),
  ],
)

/**
 * PLAN_10 Phase 2 — technical evidence attached to a case. `payload` holds the
 * structured diagnostic report (page, browser, console, errors, network) after
 * server-side redaction. Screenshot bytes live in object storage under
 * `screenshotKey`; only when S3 is not configured does a small data URL ride
 * inline in the payload (dev fallback).
 */
export const supportCaseEvidence = dbSchema.table(
  'support_case_evidence',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    caseId: uuid('case_id').notNull(),
    /** 'browser_report' | 'attachment' | 'note' — grows with later phases */
    kind: text('kind').notNull().default('browser_report'),
    /** which door it came through: 'browser_sdk' | 'api' | 'agent' */
    source: text('source').notNull().default('api'),
    /** one-line description shown in the evidence list */
    summary: text('summary').notNull().default(''),
    payload: jsonb('payload').notNull().default({}),
    /**
     * PLAN_10 Phase 8 — when the redacted payload is larger than
     * `SUPPORT_EVIDENCE_INLINE_MAX_BYTES`, the full document goes to object
     * storage and `payload` keeps a bounded excerpt. A diagnostic report from a
     * chatty page is genuinely large, and a transactional row is the wrong place
     * for it: it is read rarely, never queried into, and would bloat every
     * `select *` on the case.
     */
    payloadKey: text('payload_key'),
    /** { name, email, externalId } of the reporting end user, if known */
    reporter: jsonb('reporter').notNull().default({}),
    screenshotKey: text('screenshot_key'),
    createdAt: createdAt(),
  },
  (t) => [index('support_case_evidence_case_created_idx').on(t.caseId, t.createdAt)],
)

/**
 * SLA policy — per-priority first-response / resolution targets in minutes.
 * `targets` = { P1: { firstResponseMinutes, resolutionMinutes }, P2: {...}, ... }.
 * The matching policy is snapshotted onto the case as due-at columns, so editing
 * a policy never rewrites history on open cases.
 */
export const supportSlaPolicies = dbSchema.table(
  'support_sla_policies',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    targets: jsonb('targets').notNull().default({}),
    /** the default policy stamped on new cases with no explicit policy */
    isDefault: boolean('is_default').notNull().default(false),
    enabled: boolean('enabled').notNull().default(true),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('support_sla_policies_ws_idx').on(t.workspaceId, t.createdAt)],
)

/**
 * PLAN_10 Phase 3 — a connected support source. The credential/config for
 * outbound delivery lives on the linked dataSources row (`sourceId`) — this
 * table never stores secrets. `webhookToken` is the inbound door: the provider
 * POSTs to /hooks/support/<token>, same plaintext-token-column model as
 * pipelines' project webhooks.
 */
export const supportChannels = dbSchema.table(
  'support_channels',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    /** 'email' | 'telegram' | 'slack' | 'whatsapp' | 'teams' */
    kind: text('kind').notNull(),
    /** data_sources row used for outbound sends — the only credential store */
    sourceId: uuid('source_id'),
    enabled: boolean('enabled').notNull().default(true),
    /** non-secret per-kind knobs: defaultPriority, whatsapp verifyToken, slack channel, ... */
    config: jsonb('config').notNull().default({}),
    /** inbound webhook path token — lookup by column, never logged */
    webhookToken: text('webhook_token').notNull(),
    lastEventAt: timestamp('last_event_at', { withTimezone: true, mode: 'string' }),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('support_channels_token_idx').on(t.webhookToken),
    index('support_channels_ws_created_idx').on(t.workspaceId, t.createdAt),
  ],
)

/**
 * Phase 3 — identity map from a provider-side conversation to a case, so an
 * existing thread lands on its existing case and a reply knows where to go.
 * `externalId` is the provider conversation key (telegram chat id, slack
 * channel:thread_ts, whatsapp phone, email root Message-ID); `address` is
 * whatever the adapter needs to deliver a reply (chatId / channel+threadTs /
 * phone / from+subject+lastMessageId).
 */
export const supportConversations = dbSchema.table(
  'support_conversations',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    channelId: uuid('channel_id').notNull(),
    caseId: uuid('case_id').notNull(),
    customerId: uuid('customer_id'),
    externalId: text('external_id').notNull(),
    address: jsonb('address').notNull().default({}),
    lastInboundAt: timestamp('last_inbound_at', { withTimezone: true, mode: 'string' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('support_conversations_channel_external_idx').on(t.channelId, t.externalId),
    index('support_conversations_case_idx').on(t.caseId, t.createdAt),
    index('support_conversations_ws_idx').on(t.workspaceId, t.createdAt),
  ],
)

/**
 * PLAN_10 Phase 7 — per-workspace customer portal configuration.
 *
 * One row per workspace, created on first read. Everything here is deliberately
 * about what the *customer* sees: the portal never exposes internal notes,
 * technical evidence, linked logs/traces/deployments or AI reasoning, and no flag
 * on this row can turn that on — the customer-safe serializers simply do not
 * carry those fields. What the flags decide is the narrower question of which
 * safe surfaces are offered at all.
 */
export const supportPortalSettings = dbSchema.table('support_portal_settings', {
  workspaceId: uuid('workspace_id').primaryKey(),
  enabled: boolean('enabled').notNull().default(false),
  /** shown in the portal header — the tenant's own name, not "Ibrahim" */
  brandName: text('brand_name').notNull().default(''),
  /** hex accent, validated at the route layer */
  brandColor: text('brand_color').notNull().default(''),
  welcomeMessage: text('welcome_message').notNull().default(''),
  /** may a signed-in customer open a new case from the portal? */
  allowCaseCreation: boolean('allow_case_creation').notNull().default(true),
  /** may they see the case's task checklist (titles + done state only)? */
  showTasks: boolean('show_tasks').notNull().default(false),
  /** expose the portal-visible knowledge articles for search */
  knowledgeEnabled: boolean('knowledge_enabled').notNull().default(true),
  /** support_channels row (kind 'email') the sign-in link is delivered through */
  loginChannelId: uuid('login_channel_id'),
  /** minutes a magic link stays valid */
  linkTtlMinutes: integer('link_ttl_minutes').notNull().default(30),
  updatedBy: uuid('updated_by'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
})

/**
 * A single-use portal sign-in link. Only the hash is stored, the same shape as
 * `api_tokens` — a database read can never reconstruct a live link. Consumed on
 * first verify (`usedAt`), so a forwarded email is worth one sign-in at most.
 */
export const supportPortalTokens = dbSchema.table(
  'support_portal_tokens',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    customerId: uuid('customer_id').notNull(),
    contactId: uuid('contact_id'),
    /** the address the link was sent to — the identity the session is bound to */
    email: text('email').notNull(),
    tokenHash: text('token_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true, mode: 'string' }),
    requestedIp: text('requested_ip').notNull().default(''),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('support_portal_tokens_hash_idx').on(t.tokenHash),
    index('support_portal_tokens_ws_email_idx').on(t.workspaceId, t.email, t.createdAt),
  ],
)

/**
 * PLAN_10 Phase 8 — workspace-level support policy.
 *
 * One row per workspace, materialised on first read, same shape as the portal
 * settings beside it. Retention defaults to **forever**: a sweep that quietly
 * deleted a support history nobody asked it to delete is the worst bug this
 * table could have, so every window is opt-in and zero means keep.
 */
export const supportSettings = dbSchema.table('support_settings', {
  workspaceId: uuid('workspace_id').primaryKey(),
  /** delete technical evidence (and its stored objects) older than this. 0 = keep forever */
  evidenceRetentionDays: integer('evidence_retention_days').notNull().default(0),
  /** delete closed/cancelled cases and everything hanging off them. 0 = keep forever */
  closedCaseRetentionDays: integer('closed_case_retention_days').notNull().default(0),
  /**
   * Refuse inbound provider webhooks that carry no verifiable signature. Off by
   * default because turning it on retroactively would silently break every
   * channel connected before Phase 8; the channel list shows which doors are
   * unverified so the choice is an informed one.
   */
  requireWebhookSignature: boolean('require_webhook_signature').notNull().default(false),
  /**
   * Model the support domain's own AI analyses (triage, summary, correlation,
   * knowledge drafts) run on. Null = fall back to the workspace assistant's
   * default model. A support workspace often wants a cheaper or a stricter model
   * than the one an engineer chats to, and this is the only knob for that — the
   * kill switch, the cloud-model gate and the credential still come from the
   * assistant settings, so there is no second AI configuration.
   */
  supportModelId: uuid('support_model_id'),
  updatedBy: uuid('updated_by'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
})

/**
 * A configured browser widget: the floating button's "my requests" list and its
 * suggestions (a labelled form that starts one workflow). The identity signing
 * secret lives in the vault under (support_widget, id) — the row's id IS the
 * reference, the dashboard-embed precedent.
 */
export const supportWidgets = dbSchema.table(
  'support_widgets',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    /** pins the widget to one application: reports and the case list are scoped to it */
    applicationId: uuid('application_id'),
    enabled: boolean('enabled').notNull().default(true),
    /** [{ id, label, description, workflowId, fields: [{ name, label, type, required, options, placeholder }] }] */
    suggestions: jsonb('suggestions').notNull().default([]),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('support_widgets_ws_created_idx').on(t.workspaceId, t.createdAt)],
)
