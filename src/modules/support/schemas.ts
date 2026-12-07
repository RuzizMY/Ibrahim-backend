import { z } from 'zod'

// PLAN_10 Phase 1 — support domain constants + request shapes. The DB stores
// these sets as free text; this file is the single place they are validated.

export const CASE_TYPES = ['ticket', 'incident', 'problem', 'service_request', 'question', 'bug', 'security'] as const
export type CaseType = (typeof CASE_TYPES)[number]

export const CASE_STATUSES = [
  'new',
  'triaged',
  'assigned',
  'investigating',
  'waiting_customer',
  'waiting_engineering',
  'waiting_approval',
  'resolved',
  'closed',
  'cancelled',
] as const
export type CaseStatus = (typeof CASE_STATUSES)[number]

/** statuses that count as "open" for inbox/overview aggregation */
export const OPEN_STATUSES: CaseStatus[] = [
  'new',
  'triaged',
  'assigned',
  'investigating',
  'waiting_customer',
  'waiting_engineering',
  'waiting_approval',
]

export const CASE_PRIORITIES = ['P1', 'P2', 'P3', 'P4'] as const
export type CasePriority = (typeof CASE_PRIORITIES)[number]

export const CASE_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const
export type CaseSeverity = (typeof CASE_SEVERITIES)[number]

/** doors a case/message can come through — grows with the channel phases */
// `alert` (DATADOG_IMPLT_2 O4) — an incident an alert rule opened
export const CASE_CHANNELS = ['manual', 'api', 'email', 'portal', 'web_chat', 'browser_sdk', 'slack', 'telegram', 'whatsapp', 'teams', 'alert'] as const
export type CaseChannel = (typeof CASE_CHANNELS)[number]

export const MESSAGE_DIRECTIONS = ['inbound', 'outbound', 'internal'] as const

/**
 * PLAN_10 Phase 5 — the support domain events a workflow can subscribe to.
 * Kept here (a leaf module) so both the workflow trigger schema and the
 * emission points import one list without an import cycle.
 */
export const SUPPORT_TRIGGER_EVENTS = [
  'case.created',
  'case.updated',
  'message.received',
  'sla.breached',
  'diagnostic.received',
] as const
export type SupportTriggerEvent = (typeof SUPPORT_TRIGGER_EVENTS)[number]
export const TASK_STATUSES = ['open', 'in_progress', 'done', 'cancelled'] as const
export const LINK_KINDS = ['related', 'duplicate_of', 'parent_of', 'child_of', 'caused_by'] as const
export const LINK_TARGET_TYPES = [
  'case',
  'incident',
  'deployment',
  'trace',
  'log',
  'alert',
  // PLAN_10 Phase 6 — the rest of the technical surface a case can point at
  'application',
  'service',
  'pod',
  'dashboard',
  /** a git commit — `targetId` is `<projectId>:<sha>`, since a sha alone repeats across repos */
  'commit',
] as const

const attachmentSchema = z.object({
  name: z.string().min(1).max(300),
  contentType: z.string().max(200).default('application/octet-stream'),
  size: z.number().int().min(0).default(0),
  storageKey: z.string().max(1000).optional(),
  url: z.string().max(2000).optional(),
})

export const createCustomerSchema = z.object({
  name: z.string().min(1).max(200),
  email: z.string().email().max(320).nullish(),
  phone: z.string().max(50).nullish(),
  company: z.string().max(200).nullish(),
  externalId: z.string().max(200).nullish(),
  tier: z.enum(['standard', 'enterprise']).default('standard'),
  notes: z.string().max(10_000).default(''),
  metadata: z.record(z.unknown()).default({}),
})
export const patchCustomerSchema = createCustomerSchema.partial()

export const createContactSchema = z.object({
  name: z.string().min(1).max(200),
  email: z.string().email().max(320).nullish(),
  phone: z.string().max(50).nullish(),
  role: z.string().max(120).default(''),
})
export const patchContactSchema = createContactSchema.partial()

export const createCaseSchema = z.object({
  title: z.string().min(1).max(300),
  description: z.string().max(50_000).default(''),
  type: z.enum(CASE_TYPES).default('ticket'),
  status: z.enum(CASE_STATUSES).default('new'),
  priority: z.enum(CASE_PRIORITIES).default('P3'),
  severity: z.enum(CASE_SEVERITIES).default('medium'),
  channel: z.enum(CASE_CHANNELS).default('manual'),
  customerId: z.string().uuid().nullish(),
  contactId: z.string().uuid().nullish(),
  applicationId: z.string().uuid().nullish(),
  serviceId: z.string().uuid().nullish(),
  assigneeId: z.string().uuid().nullish(),
  slaPolicyId: z.string().uuid().nullish(),
  tags: z.array(z.string().min(1).max(60)).default([]),
  metadata: z.record(z.unknown()).default({}),
})

export const patchCaseSchema = createCaseSchema
  .omit({ channel: true })
  .extend({ resolutionSummary: z.string().max(50_000) })
  .partial()

export const createMessageSchema = z.object({
  body: z.string().min(1).max(100_000),
  direction: z.enum(MESSAGE_DIRECTIONS).default('internal'),
  attachments: z.array(attachmentSchema).default([]),
  /** Phase 3 — outbound replies name the channel to deliver through; omitted = platform-only note/reply */
  channelId: z.string().uuid().nullish(),
})

export const createTaskSchema = z.object({
  title: z.string().min(1).max(300),
  description: z.string().max(10_000).default(''),
  priority: z.enum(CASE_PRIORITIES).default('P3'),
  assigneeId: z.string().uuid().nullish(),
  dueAt: z.string().datetime({ offset: true }).nullish(),
  dependsOn: z.array(z.string().uuid()).default([]),
})

export const patchTaskSchema = createTaskSchema.partial().extend({
  status: z.enum(TASK_STATUSES).optional(),
})

export const createLinkSchema = z.object({
  kind: z.enum(LINK_KINDS).default('related'),
  targetType: z.enum(LINK_TARGET_TYPES).default('case'),
  targetId: z.string().min(1).max(200),
  note: z.string().max(2000).default(''),
})

const slaTargetSchema = z.object({
  firstResponseMinutes: z.number().int().min(1).max(60 * 24 * 30),
  resolutionMinutes: z.number().int().min(1).max(60 * 24 * 90),
})

export const createSlaPolicySchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(2000).default(''),
  /** partial per-priority map — a priority with no entry has no SLA */
  targets: z.object({ P1: slaTargetSchema, P2: slaTargetSchema, P3: slaTargetSchema, P4: slaTargetSchema }).partial().default({}),
  isDefault: z.boolean().default(false),
  enabled: z.boolean().default(true),
})
export const patchSlaPolicySchema = createSlaPolicySchema.partial()

export type SlaTargets = z.infer<typeof createSlaPolicySchema>['targets']

// ── PLAN_10 Phase 2 — evidence + browser diagnostics ────────────────────────

export const EVIDENCE_KINDS = ['browser_report', 'attachment', 'note'] as const

/** agent-side manual evidence attach */
export const createEvidenceSchema = z.object({
  kind: z.enum(EVIDENCE_KINDS).default('note'),
  summary: z.string().max(500).default(''),
  payload: z.record(z.unknown()).default({}),
})

/**
 * What the browser SDK ships. Everything is bounded: a hostile page holds the
 * ingest token, so the payload is treated as untrusted input end to end.
 */
// ── PLAN_10 Phase 3 — channel adapters ──────────────────────────────────────

/** kinds a support_channels row can be — each maps to compatible connector types */
export const CHANNEL_KINDS = ['email', 'telegram', 'slack', 'whatsapp', 'teams'] as const
export type ChannelKind = (typeof CHANNEL_KINDS)[number]

/** which dataSources connector types can carry outbound sends for a channel kind */
export const CHANNEL_SOURCE_TYPES: Record<ChannelKind, readonly string[]> = {
  email: ['email_smtp', 'resend'],
  telegram: ['telegram'],
  slack: ['slack'],
  whatsapp: ['whatsapp'],
  teams: ['teams'],
}

export const createChannelSchema = z.object({
  name: z.string().min(1).max(120),
  kind: z.enum(CHANNEL_KINDS),
  sourceId: z.string().uuid().nullish(),
  enabled: z.boolean().default(true),
  /** non-secret knobs only — secrets live on the connector in the vault; readOnly/inboundOnly block outbound sends */
  config: z.record(z.string().max(2000)).default({}),
})

export const patchChannelSchema = createChannelSchema.omit({ kind: true }).partial()

export const testChannelSchema = z
  .object({ message: z.string().max(2000).optional() })
  .default({})

export const browserReportSchema = z.object({
  description: z.string().max(50_000).default(''),
  applicationId: z.string().uuid().nullish(),
  caseId: z.string().uuid().nullish(),
  /** a configured widget, and the embedder-signed proof of `user.id` — see widgets.ts */
  widgetId: z.string().uuid().nullish(),
  userHash: z.string().max(128).nullish(),
  user: z
    .object({
      id: z.string().max(200).optional(),
      email: z.string().max(320).optional(),
      name: z.string().max(200).optional(),
    })
    .default({}),
  page: z.record(z.unknown()).default({}),
  browser: z.record(z.unknown()).default({}),
  console: z.array(z.record(z.unknown())).max(500).default([]),
  errors: z.array(z.record(z.unknown())).max(100).default([]),
  network: z.array(z.record(z.unknown())).max(300).default([]),
  /** data URL (png/jpeg), capped ~3MB — bytes go to object storage, not Postgres */
  screenshot: z.string().max(4_000_000).nullish(),
  metadata: z.record(z.unknown()).default({}),
  /**
   * docs/ANALYTICS.md R3 — `Rum.getSessionId()` when rum.js runs on the page. An unknown
   * shape is dropped rather than refusing the report: the report matters more than the link.
   */
  rumSessionId: z
    .string()
    .max(64)
    .nullish()
    .transform((v) => (v && /^[A-Za-z0-9-]{8,64}$/.test(v) ? v : null)),
})
export type BrowserReport = z.infer<typeof browserReportSchema>

// ── PLAN_10 Phase 8 — workspace support policy ──────────────────────────────

/**
 * Retention windows are in days, `0` meaning keep forever. The upper bound is
 * ten years: a number larger than that is a typo, not a policy, and a typo here
 * is the difference between "keep a decade" and "keep nothing".
 */
export const patchSupportSettingsSchema = z
  .object({
    evidenceRetentionDays: z.number().int().min(0).max(3650),
    closedCaseRetentionDays: z.number().int().min(0).max(3650),
    requireWebhookSignature: z.boolean(),
    /** null clears the override and falls back to the assistant default model */
    supportModelId: z.string().uuid().nullable(),
  })
  .partial()
