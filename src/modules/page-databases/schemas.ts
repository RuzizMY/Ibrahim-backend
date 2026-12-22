import { z } from 'zod'
import { pageIconSchema } from '../pages/schemas.js'

/**
 * NOTION_STYLE.md milestone 3 — page database request schemas and the typed
 * property model. This file is the API contract the frontend mirrors in
 * lib/api/page-databases.ts.
 */

export const PROPERTY_TYPES = [
  'text',
  'number',
  'select',
  'multiSelect',
  'status',
  'date',
  'person',
  'checkbox',
  'url',
  'email',
  'phone',
  'relation',
  'rollup',
] as const
export type PropertyType = (typeof PROPERTY_TYPES)[number]

export const VIEW_TYPES = ['table', 'board', 'calendar', 'timeline', 'list', 'gallery'] as const
export type ViewType = (typeof VIEW_TYPES)[number]

export const ROLLUP_FUNCTIONS = [
  'count',
  'countValues',
  'countEmpty',
  'countNotEmpty',
  'sum',
  'average',
  'min',
  'max',
  'earliest',
  'latest',
  'percentChecked',
  'showOriginal',
] as const
export type RollupFunction = (typeof ROLLUP_FUNCTIONS)[number]

export const OPTION_COLORS = ['default', 'gray', 'brown', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'red'] as const

export const selectOptionSchema = z.object({
  /** stable id — cells store this, so renaming an option never rewrites rows; minted when omitted */
  id: z.string().min(1).max(64).optional(),
  name: z.string().min(1).max(200),
  color: z.enum(OPTION_COLORS).default('default'),
  /** status only: which lane the option belongs to */
  group: z.enum(['todo', 'inProgress', 'complete']).optional(),
})
export type SelectOption = z.infer<typeof selectOptionSchema> & { id: string }

/** Per-type config. Unknown keys are stripped; fields a type does not use are ignored. */
export const propertyConfigSchema = z
  .object({
    options: z.array(selectOptionSchema).max(200).optional(),
    /** number */
    format: z.enum(['number', 'percent', 'currency', 'integer']).optional(),
    currency: z.string().max(8).optional(),
    /** date */
    includeTime: z.boolean().optional(),
    /** relation: rows come from this database (same workspace) */
    databaseId: z.string().uuid().optional(),
    /** rollup */
    relationPropertyId: z.string().uuid().optional(),
    targetPropertyId: z.string().uuid().optional(),
    function: z.enum(ROLLUP_FUNCTIONS).optional(),
  })
  .strip()
export type PropertyConfig = z.infer<typeof propertyConfigSchema>

// ── filters & sorts ─────────────────────────────────────────────────────────

export const FILTER_OPERATORS = [
  'equals',
  'notEquals',
  'contains',
  'notContains',
  'startsWith',
  'endsWith',
  'in',
  'notIn',
  'greaterThan',
  'greaterThanOrEqual',
  'lessThan',
  'lessThanOrEqual',
  'before',
  'after',
  'onOrBefore',
  'onOrAfter',
  'withinPastDays',
  'withinNextDays',
  'isEmpty',
  'isNotEmpty',
] as const
export type FilterOperator = (typeof FILTER_OPERATORS)[number]

/**
 * `property` is a property id, or a pseudo-property: `title`, `createdAt`,
 * `updatedAt`. The value `"@me"` on a person filter means the caller.
 */
export const filterConditionSchema = z.object({
  property: z.string().min(1).max(64),
  operator: z.enum(FILTER_OPERATORS),
  value: z.unknown().optional(),
})
export type FilterCondition = z.infer<typeof filterConditionSchema>

export type FilterNode = FilterCondition | { and: FilterNode[] } | { or: FilterNode[] }

export const filterNodeSchema: z.ZodType<FilterNode> = z.lazy(() =>
  z.union([
    z.object({ and: z.array(filterNodeSchema).max(50) }),
    z.object({ or: z.array(filterNodeSchema).max(50) }),
    filterConditionSchema,
  ]),
)

export const sortSchema = z.object({
  property: z.string().min(1).max(64),
  direction: z.enum(['asc', 'desc']).default('asc'),
})
export type Sort = z.infer<typeof sortSchema>

export const viewConfigSchema = z
  .object({
    filter: filterNodeSchema.nullable().optional(),
    sorts: z.array(sortSchema).max(10).optional(),
    /** board: lane property (select/status/person/checkbox) */
    groupByPropertyId: z.string().max(64).nullable().optional(),
    /** calendar / timeline */
    datePropertyId: z.string().max(64).nullable().optional(),
    /** timeline: bar end; falls back to the date property's own end */
    endDatePropertyId: z.string().max(64).nullable().optional(),
    visiblePropertyIds: z.array(z.string().max(64)).max(200).optional(),
    propertyWidths: z.record(z.number().int().min(40).max(1200)).optional(),
    /** gallery / board: show the cover image */
    showCover: z.boolean().optional(),
  })
  .strip()
export type ViewConfig = z.infer<typeof viewConfigSchema>

// ── requests ────────────────────────────────────────────────────────────────

export const propertyInputSchema = z.object({
  name: z.string().min(1).max(200),
  type: z.enum(PROPERTY_TYPES),
  config: propertyConfigSchema.default({}),
})

export const viewInputSchema = z.object({
  name: z.string().min(1).max(200),
  type: z.enum(VIEW_TYPES),
  config: viewConfigSchema.default({}),
})

export const createDatabaseSchema = z.object({
  /** turn an existing page into a database host; otherwise a new page is created */
  pageId: z.string().uuid().optional(),
  parentId: z.string().uuid().nullish(),
  title: z.string().max(2000).optional(),
  icon: pageIconSchema.nullish(),
  inline: z.boolean().default(false),
  properties: z.array(propertyInputSchema).max(100).optional(),
  views: z.array(viewInputSchema).max(50).optional(),
})

export const patchDatabaseSchema = z.object({ inline: z.boolean().optional() })

export const patchPropertySchema = z
  .object({
    name: z.string().min(1).max(200).optional(),
    type: z.enum(PROPERTY_TYPES).optional(),
    config: propertyConfigSchema.optional(),
    beforeId: z.string().uuid().optional(),
    afterId: z.string().uuid().optional(),
  })
  .refine((b) => Object.keys(b).length > 0, { message: 'empty patch' })

export const patchViewSchema = z
  .object({
    name: z.string().min(1).max(200).optional(),
    type: z.enum(VIEW_TYPES).optional(),
    config: viewConfigSchema.optional(),
    beforeId: z.string().uuid().optional(),
    afterId: z.string().uuid().optional(),
  })
  .refine((b) => Object.keys(b).length > 0, { message: 'empty patch' })

/** keyed by property id; `null` clears the cell */
export const cellValuesSchema = z.record(z.string().uuid(), z.unknown())

export const createRowSchema = z.object({
  title: z.string().max(2000).optional(),
  icon: pageIconSchema.nullish(),
  properties: cellValuesSchema.default({}),
  beforeId: z.string().uuid().optional(),
  afterId: z.string().uuid().optional(),
})

export const patchRowSchema = z
  .object({
    title: z.string().max(2000).optional(),
    icon: pageIconSchema.nullish(),
    properties: cellValuesSchema.optional(),
  })
  .refine((b) => Object.keys(b).length > 0, { message: 'empty patch' })

export const queryDatabaseSchema = z.object({
  /** start from a saved view's filter/sorts; the fields below override it */
  viewId: z.string().uuid().optional(),
  filter: filterNodeSchema.nullable().optional(),
  sorts: z.array(sortSchema).max(10).optional(),
  /** calendar/timeline window: rows whose date range overlaps [from, to] */
  range: z
    .object({
      propertyId: z.string().max(64).optional(),
      endPropertyId: z.string().max(64).optional(),
      from: z.string().datetime({ offset: true }).or(z.string().date()),
      to: z.string().datetime({ offset: true }).or(z.string().date()),
    })
    .optional(),
  search: z.string().max(200).optional(),
  limit: z.number().int().min(1).max(500).default(100),
  cursor: z.string().max(200).optional(),
})
export type QueryInput = z.infer<typeof queryDatabaseSchema>

// ── workspace templates ─────────────────────────────────────────────────────

export const createTemplateSchema = z.object({
  pageId: z.string().uuid(),
  name: z.string().min(1).max(200),
  description: z.string().max(2000).default(''),
  category: z.string().min(1).max(64).regex(/^[a-z0-9-]+$/).default('custom'),
  icon: pageIconSchema.nullish(),
  tags: z.array(z.string().min(1).max(40)).max(20).default([]),
  includeChildren: z.boolean().default(true),
  /** copy row pages of databases along with their schema */
  includeRows: z.boolean().default(true),
  note: z.string().max(500).optional(),
})

export const patchTemplateSchema = z
  .object({
    name: z.string().min(1).max(200).optional(),
    description: z.string().max(2000).optional(),
    category: z.string().min(1).max(64).regex(/^[a-z0-9-]+$/).optional(),
    icon: pageIconSchema.nullish(),
    tags: z.array(z.string().min(1).max(40)).max(20).optional(),
  })
  .refine((b) => Object.keys(b).length > 0, { message: 'empty patch' })

/** re-capture the source (or another) page as a new version */
export const newTemplateVersionSchema = z.object({
  pageId: z.string().uuid().optional(),
  includeChildren: z.boolean().default(true),
  includeRows: z.boolean().default(true),
  note: z.string().max(500).optional(),
})

// ── actions & automations ───────────────────────────────────────────────────

/**
 * A value resolved at run time: `me` = the acting user, `creator` = the row's
 * creator, `today` (± offsetDays, in `timezone`) and `now` for dates.
 */
export const dynamicValueSchema = z.object({
  $: z.enum(['me', 'creator', 'today', 'now']),
  offsetDays: z.number().int().min(-3650).max(3650).optional(),
})
export type DynamicValue = z.infer<typeof dynamicValueSchema>

export const MUTATION_OPS = ['set', 'clear', 'add', 'remove', 'toggle', 'increment'] as const

/**
 * One property change. `propertyId` may be the pseudo-property `title`.
 * - set: value (literal or dynamic) replaces the cell
 * - clear: empties it
 * - add / remove: multiSelect, person, relation — merge ids in or out
 * - toggle: checkbox
 * - increment: number, by `value` (default 1)
 */
export const mutationSchema = z.object({
  propertyId: z.string().min(1).max(64),
  op: z.enum(MUTATION_OPS).default('set'),
  value: z.unknown().optional(),
})
export type Mutation = z.infer<typeof mutationSchema>

export const MAX_ACTION_ROWS = 1000

export const actionTargetSchema = z
  .object({
    rowIds: z.array(z.string().uuid()).max(MAX_ACTION_ROWS).optional(),
    /** every row matching this filter (and the view's, if viewId is given) */
    filter: filterNodeSchema.nullable().optional(),
    viewId: z.string().uuid().optional(),
  })
  .refine((t) => t.rowIds !== undefined || t.filter !== undefined || t.viewId !== undefined, {
    message: 'target needs rowIds, filter or viewId',
  })

export const databaseActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('updateRows'), target: actionTargetSchema, set: z.array(mutationSchema).min(1).max(50) }),
  z.object({
    type: z.literal('createRow'),
    title: z.string().max(2000).optional(),
    set: z.array(mutationSchema).max(50).default([]),
  }),
  z.object({ type: z.literal('duplicateRows'), target: actionTargetSchema }),
  z.object({ type: z.literal('archiveRows'), target: actionTargetSchema }),
])
export type DatabaseAction = z.infer<typeof databaseActionSchema>

export const runActionSchema = z.object({
  action: databaseActionSchema,
  /** IANA zone for `today`; defaults to UTC */
  timezone: z.string().max(64).optional(),
})

export const AUTOMATION_TRIGGERS = ['rowCreated', 'propertyChanged'] as const

export const automationTriggerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('rowCreated') }),
  z.object({
    type: z.literal('propertyChanged'),
    propertyId: z.string().min(1).max(64),
    /** fire only when the new value equals (or, for lists, contains) this */
    to: z.unknown().optional(),
  }),
])
export type AutomationTrigger = z.infer<typeof automationTriggerSchema>

export const automationInputSchema = z.object({
  name: z.string().min(1).max(200),
  enabled: z.boolean().default(true),
  trigger: automationTriggerSchema,
  /** optional extra condition the row must match after the change */
  condition: filterNodeSchema.nullable().default(null),
  actions: z.array(mutationSchema).min(1).max(20),
  timezone: z.string().max(64).optional(),
})

export const patchAutomationSchema = z
  .object({
    name: z.string().min(1).max(200).optional(),
    enabled: z.boolean().optional(),
    trigger: automationTriggerSchema.optional(),
    condition: filterNodeSchema.nullable().optional(),
    actions: z.array(mutationSchema).min(1).max(20).optional(),
    timezone: z.string().max(64).nullable().optional(),
  })
  .refine((b) => Object.keys(b).length > 0, { message: 'empty patch' })
