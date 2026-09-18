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
