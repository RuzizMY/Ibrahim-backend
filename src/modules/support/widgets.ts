import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { supportWidgets } from '../../db/schema/support.js'
import { errors } from '../../lib/errors.js'
import { vault } from '../../lib/vault.js'

/**
 * Support widgets — what the floating button can do beyond "type the problem".
 *
 * Two things, and one rule under both. A widget lists the reporter's own
 * requests, and it offers SUGGESTIONS: a labelled form whose values start one
 * workflow. The rule is that the ingest token proves nothing about WHO is
 * asking — it ships inside customer-facing JavaScript, so anybody can read it
 * out of the page. A user id typed into `init()` is therefore a claim, and both
 * features refuse to act on a claim: the embedder's SERVER signs the id with the
 * widget's secret (HMAC-SHA256, hex) and the page passes that signature along.
 * No signature, no case list and no workflow — the plain problem report still
 * works, because that door was always anonymous.
 */

export type WidgetRow = typeof supportWidgets.$inferSelect

const IDENTITY_SECRET = 'identitySecret'

/** A field name becomes `ctx.input.<name>`, so it is an identifier and nothing else. */
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

export const WIDGET_FIELD_TYPES = ['text', 'textarea', 'number', 'select'] as const

const fieldSchema = z
  .object({
    name: z.string().regex(FIELD_NAME, 'letters, digits and underscores, not starting with a digit'),
    label: z.string().trim().min(1).max(80),
    type: z.enum(WIDGET_FIELD_TYPES).default('text'),
    required: z.boolean().default(true),
    placeholder: z.string().max(120).default(''),
    options: z.array(z.string().trim().min(1).max(200)).max(50).default([]),
  })
  .refine((f) => f.type !== 'select' || f.options.length > 0, 'a select field needs at least one option')

const suggestionSchema = z
  .object({
    /** kept across edits so a stored case still finds the suggestion it was made from */
    id: z
      .string()
      .regex(/^[a-z0-9][a-z0-9_-]{0,39}$/)
      .optional(),
    label: z.string().trim().min(1).max(80),
    description: z.string().max(300).default(''),
    workflowId: z.string().uuid(),
    fields: z.array(fieldSchema).max(20).default([]),
  })
  .refine((s) => new Set(s.fields.map((f) => f.name)).size === s.fields.length, 'field names must be unique')

const suggestionsSchema = z
  .array(suggestionSchema)
  .max(20)
  .transform((list) => list.map((s) => ({ ...s, id: s.id ?? randomBytes(6).toString('hex') })))
  .refine((list) => new Set(list.map((s) => s.id)).size === list.length, 'suggestion ids must be unique')

export type WidgetSuggestion = z.infer<typeof suggestionsSchema>[number]
export type WidgetField = WidgetSuggestion['fields'][number]

export const createWidgetSchema = z.object({
  name: z.string().trim().min(1).max(120),
  applicationId: z.string().uuid().nullish(),
  enabled: z.boolean().default(true),
  suggestions: suggestionsSchema.default([]),
})

export const patchWidgetSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    applicationId: z.string().uuid().nullable(),
    enabled: z.boolean(),
    suggestions: suggestionsSchema,
  })
  .partial()

const widgetUserSchema = z
  .object({
    id: z.string().min(1).max(200).optional(),
    email: z.string().max(320).optional(),
    name: z.string().max(200).optional(),
  })
  .default({})

const identity = {
  widgetId: z.string().uuid(),
  user: widgetUserSchema,
  userHash: z.string().max(128).nullish(),
}

export const widgetConfigBodySchema = z.object(identity)

export const widgetCasesBodySchema = z.object({
  ...identity,
  /** narrows an unpinned widget's list; a pinned widget ignores it */
  applicationId: z.string().uuid().nullish(),
})

export const widgetRunBodySchema = z.object({
  ...identity,
  suggestionId: z.string().max(40),
  applicationId: z.string().uuid().nullish(),
  input: z.record(z.string().max(64), z.union([z.string().max(10_000), z.number(), z.boolean(), z.null()])).default({}),
  note: z.string().max(5_000).default(''),
  /** the reporter's earlier case this one was copied from */
  replicateOf: z.string().uuid().nullish(),
})

export const widgetSuggestions = (row: WidgetRow): WidgetSuggestion[] => (row.suggestions as WidgetSuggestion[]) ?? []

/** Staff view. The secret is never here — it is shown once, when minted. */
export const serializeWidget = (row: WidgetRow) => ({
  id: row.id,
  name: row.name,
  applicationId: row.applicationId,
  enabled: row.enabled,
  suggestions: widgetSuggestions(row),
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

/** What the page gets: a form to draw. Never the workflow behind it. */
export const publicSuggestion = (s: WidgetSuggestion) => ({
  id: s.id,
  label: s.label,
  description: s.description,
  fields: s.fields.map((f) => ({
    name: f.name,
    label: f.label,
    type: f.type,
    required: f.required,
    placeholder: f.placeholder,
    options: f.options,
  })),
})

export async function loadWidget(workspaceId: string, id: string): Promise<WidgetRow> {
  const [row] = await db
    .select()
    .from(supportWidgets)
    .where(and(eq(supportWidgets.id, id), eq(supportWidgets.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('widget', id)
  return row
}

/** Mint (or replace) the identity secret. The caller shows it once. */
export async function mintWidgetSecret(workspaceId: string, widgetId: string): Promise<string> {
  const secret = 'swg_' + randomBytes(32).toString('base64url')
  await vault.put(workspaceId, 'support_widget', widgetId, IDENTITY_SECRET, secret)
  return secret
}

export const removeWidgetSecret = (widgetId: string) => vault.removeAll('support_widget', widgetId)

/** hex HMAC-SHA256 of the user id — what the embedder's server computes */
export const signWidgetUser = (secret: string, userId: string): string =>
  createHmac('sha256', secret).update(userId, 'utf8').digest('hex')

/** Compare without leaking where the two differ. */
export function identityMatches(secret: string, userId: string, userHash: string): boolean {
  const expected = Buffer.from(signWidgetUser(secret, userId), 'utf8')
  const given = Buffer.from(userHash.trim().toLowerCase(), 'utf8')
  return expected.length === given.length && timingSafeEqual(expected, given)
}

/** True only when the embedder's server signed exactly this user id for this widget. */
export async function widgetUserVerified(
  widget: WidgetRow,
  userId: string | undefined,
  userHash: string | null | undefined,
): Promise<boolean> {
  if (!userId || !userHash) return false
  const secret = await vault.get('support_widget', widget.id, IDENTITY_SECRET)
  return secret ? identityMatches(secret, userId, userHash) : false
}

/** The reading and the workflow doors: a claim is not enough. */
export async function requireWidgetUser(
  widget: WidgetRow,
  userId: string | undefined,
  userHash: string | null | undefined,
): Promise<string> {
  if (!widget.enabled) throw errors.forbidden('This widget is disabled')
  if (!(await widgetUserVerified(widget, userId, userHash))) {
    throw errors.unauthorized('identity_unverified: sign user.id with the widget secret and pass it as userHash')
  }
  return userId!
}

export type WidgetInput = Record<string, string | number>

/**
 * A submitted form against the fields the suggestion declares. Everything is
 * refused rather than repaired: an undeclared key would reach the workflow as a
 * `ctx.input` nobody configured, and a missing required one would run an UPDATE
 * with an empty value.
 */
export function resolveWidgetInput(
  suggestion: WidgetSuggestion,
  raw: Record<string, string | number | boolean | null>,
): WidgetInput {
  const declared = new Set(suggestion.fields.map((f) => f.name))
  const unknown = Object.keys(raw).filter((k) => !declared.has(k))
  if (unknown.length > 0) {
    throw errors.badRequest('input_unknown', `This request takes no "${unknown[0]}"`, { fields: unknown })
  }
  const out: WidgetInput = {}
  for (const field of suggestion.fields) {
    const given = raw[field.name]
    const text = given === null || given === undefined ? '' : String(given).trim()
    if (!text) {
      if (field.required) throw errors.badRequest('input_required', `${field.label} is required`, { field: field.name })
      continue
    }
    if (field.type === 'number') {
      const n = Number(text)
      if (!Number.isFinite(n)) throw errors.badRequest('input_invalid', `${field.label} must be a number`, { field: field.name })
      out[field.name] = n
    } else if (field.type === 'select') {
      if (!field.options.includes(text)) {
        throw errors.badRequest('input_invalid', `${field.label} must be one of the listed options`, { field: field.name })
      }
      out[field.name] = text
    } else {
      const max = field.type === 'textarea' ? 10_000 : 2_000
      if (text.length > max) throw errors.badRequest('input_invalid', `${field.label} is too long`, { field: field.name })
      out[field.name] = text
    }
  }
  return out
}

/** The case body for a suggestion request — the labels a person reads, not the field names. */
export function describeWidgetInput(suggestion: WidgetSuggestion, input: WidgetInput, note: string): string {
  const lines = suggestion.fields
    .filter((f) => input[f.name] !== undefined)
    .map((f) => `${f.label}: ${input[f.name]}`)
  return [note.trim(), lines.join('\n')].filter(Boolean).join('\n\n')
}
