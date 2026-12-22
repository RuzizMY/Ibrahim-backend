import { z } from 'zod'
import { errors } from '../../lib/errors.js'
import type { CreateDashboardInput, DashboardPageDef, PanelDef } from './schemas.js'

/**
 * PLAN_12 D6 §24 — dashboard templates.
 *
 * Definitions in code, the way pipeline templates already work, and
 * deliberately **not** a table: a template has no per-workspace state, it is
 * read far more often than it changes, and a row would mean migrating nine
 * dashboards' worth of JSON every time a panel type gains a config key.
 *
 * A template does not name columns — it names ROLES ("the date this happened",
 * "the amount"), and instantiating binds each role to a semantic field the
 * caller chooses. That is what makes one Sales template work over anybody's
 * schema, and it is why the template ships against the D0 semantic layer rather
 * than against SQL.
 *
 * Every panel a template produces is an ordinary inline panel with an ordinary
 * D0 query model, so a template dashboard is indistinguishable from a
 * hand-built one the moment it exists. There is no "template mode" to get stuck
 * in, and no second renderer.
 */

export interface TemplateRole {
  key: string
  label: string
  description: string
  kind: 'dimension' | 'metric'
  /** a role the template cannot draw without */
  required: boolean
  /** hint for the picker; not enforced, because a currency may be typed as number */
  semanticType?: 'date' | 'datetime' | 'text' | 'number' | 'currency'
}

export interface DashboardTemplate {
  key: string
  name: string
  description: string
  category: string
  roles: TemplateRole[]
}

type Binding = Record<string, string>

/** The roles nearly every business template needs: when it happened, and how much. */
const TIME_ROLE: TemplateRole = {
  key: 'time',
  label: 'Date',
  description: 'The date each row happened on — trends are grouped by it',
  kind: 'dimension',
  required: true,
  semanticType: 'date',
}

const role = (over: Partial<TemplateRole> & { key: string; label: string; description: string }): TemplateRole => ({
  kind: 'metric',
  required: true,
  ...over,
})

// ── panel builders ──────────────────────────────────────────────────────────

let panelSeq = 0
const panelId = (prefix: string): string => `${prefix}-${(panelSeq += 1).toString(36)}`

interface Layout {
  x: number
  y: number
  w: number
  h: number
}

const kpi = (title: string, datasetId: string, metric: string, layout: Layout): PanelDef =>
  ({
    id: panelId('kpi'),
    title,
    layout,
    inline: {
      type: 'kpi',
      queryMode: 'dataset',
      datasetId,
      xKey: '',
      seriesKeys: [metric],
      query: { dimensions: [], metrics: [{ field: metric }], filters: [], orderBy: [], limit: 1 },
      config: {},
    },
  }) as unknown as PanelDef

const trend = (
  title: string,
  datasetId: string,
  time: string,
  metrics: string[],
  layout: Layout,
  type: 'line' | 'area' | 'bar' = 'line',
): PanelDef =>
  ({
    id: panelId('trend'),
    title,
    layout,
    inline: {
      type,
      queryMode: 'dataset',
      datasetId,
      xKey: time,
      seriesKeys: metrics,
      query: {
        dimensions: [{ field: time, granularity: 'day' }],
        metrics: metrics.map((field) => ({ field })),
        filters: [],
        orderBy: [{ key: time, direction: 'asc' }],
        limit: 365,
      },
      config: {},
    },
  }) as unknown as PanelDef

const breakdown = (
  title: string,
  datasetId: string,
  dimension: string,
  metric: string,
  layout: Layout,
  type: 'bar' | 'donut' | 'leaderboard' = 'bar',
): PanelDef =>
  ({
    id: panelId('breakdown'),
    title,
    layout,
    inline: {
      type,
      queryMode: 'dataset',
      datasetId,
      xKey: dimension,
      seriesKeys: [metric],
      query: {
        dimensions: [{ field: dimension }],
        metrics: [{ field: metric }],
        filters: [],
        orderBy: [{ key: metric, direction: 'desc' }],
        limit: 10,
      },
      config: {},
    },
  }) as unknown as PanelDef

const table = (
  title: string,
  datasetId: string,
  dimensions: string[],
  metrics: string[],
  layout: Layout,
): PanelDef =>
  ({
    id: panelId('table'),
    title,
    layout,
    inline: {
      type: 'table',
      queryMode: 'dataset',
      datasetId,
      xKey: dimensions[0] ?? '',
      seriesKeys: metrics,
      query: {
        dimensions: dimensions.map((field) => ({ field })),
        metrics: metrics.map((field) => ({ field })),
        filters: [],
        orderBy: metrics[0] ? [{ key: metrics[0], direction: 'desc' }] : [],
        limit: 100,
      },
      config: {},
    },
  }) as unknown as PanelDef

/**
 * The standard shape: a KPI strip, a trend, a breakdown, a table.
 *
 * Nine templates that each invented their own layout would be nine layouts to
 * maintain and no reason for the difference. What actually varies between Sales
 * and HR is which roles a reader is asked to bind and what the panels are
 * called — so that is all that varies here.
 */
function standardPages(args: {
  datasetId: string
  binding: Binding
  titles: { primary: string; secondary?: string; trend: string; breakdown: string; table: string }
  hasSecondary: boolean
  hasCategory: boolean
}): DashboardPageDef[] {
  const { datasetId, binding } = args
  const time = binding.time!
  const primary = binding.primary!
  const secondary = binding.secondary
  const category = binding.category

  const panels: PanelDef[] = [
    kpi(args.titles.primary, datasetId, primary, { x: 0, y: 0, w: 3, h: 3 }),
    ...(args.hasSecondary && secondary
      ? [kpi(args.titles.secondary ?? 'Secondary', datasetId, secondary, { x: 3, y: 0, w: 3, h: 3 })]
      : []),
    trend(args.titles.trend, datasetId, time, [primary, ...(args.hasSecondary && secondary ? [secondary] : [])], {
      x: 0,
      y: 3,
      w: 12,
      h: 7,
    }),
    ...(args.hasCategory && category
      ? [breakdown(args.titles.breakdown, datasetId, category, primary, { x: 0, y: 10, w: 6, h: 7 })]
      : []),
    table(
      args.titles.table,
      datasetId,
      [args.hasCategory && category ? category : time],
      [primary, ...(args.hasSecondary && secondary ? [secondary] : [])],
      { x: args.hasCategory && category ? 6 : 0, y: 10, w: args.hasCategory && category ? 6 : 12, h: 7 },
    ),
  ]

  return [{ id: 'overview', name: 'Overview', order: 0, panels }]
}

const CATEGORY_ROLE = (label: string, description: string): TemplateRole =>
  role({ key: 'category', label, description, kind: 'dimension', required: false, semanticType: 'text' })

interface TemplateDef extends DashboardTemplate {
  titles: { primary: string; secondary?: string; trend: string; breakdown: string; table: string }
}

/**
 * The nine §24 names. Each is a set of roles and a set of labels, because that
 * is genuinely the difference between them — pretending otherwise by writing
 * nine bespoke layouts would be nine chances to drift.
 */
const TEMPLATES: TemplateDef[] = [
  {
    key: 'sales',
    name: 'Sales',
    description: 'Revenue and orders over time, with the top products or regions',
    category: 'Business',
    roles: [
      TIME_ROLE,
      role({ key: 'primary', label: 'Revenue', description: 'The amount each row is worth', semanticType: 'currency' }),
      role({ key: 'secondary', label: 'Orders', description: 'How many orders each row represents', required: false }),
      CATEGORY_ROLE('Product or region', 'What to break revenue down by'),
    ],
    titles: {
      primary: 'Revenue',
      secondary: 'Orders',
      trend: 'Revenue over time',
      breakdown: 'Top by revenue',
      table: 'Detail',
    },
  },
  {
    key: 'marketing',
    name: 'Marketing',
    description: 'Sessions and conversions by channel',
    category: 'Business',
    roles: [
      TIME_ROLE,
      role({ key: 'primary', label: 'Sessions', description: 'Visits, sessions or impressions' }),
      role({ key: 'secondary', label: 'Conversions', description: 'Sign-ups, leads or purchases', required: false }),
      CATEGORY_ROLE('Channel', 'Campaign, source or medium'),
    ],
    titles: {
      primary: 'Sessions',
      secondary: 'Conversions',
      trend: 'Traffic over time',
      breakdown: 'By channel',
      table: 'Channel detail',
    },
  },
  {
    key: 'finance',
    name: 'Finance',
    description: 'Income against expense, by account',
    category: 'Business',
    roles: [
      TIME_ROLE,
      role({ key: 'primary', label: 'Income', description: 'Money in', semanticType: 'currency' }),
      role({ key: 'secondary', label: 'Expense', description: 'Money out', required: false, semanticType: 'currency' }),
      CATEGORY_ROLE('Account', 'Cost centre, account or category'),
    ],
    titles: {
      primary: 'Income',
      secondary: 'Expense',
      trend: 'Income and expense',
      breakdown: 'By account',
      table: 'Ledger summary',
    },
  },
  {
    key: 'hr',
    name: 'HR',
    description: 'Headcount and attrition by department',
    category: 'People',
    roles: [
      TIME_ROLE,
      role({ key: 'primary', label: 'Headcount', description: 'People counted by each row' }),
      role({ key: 'secondary', label: 'Leavers', description: 'Departures', required: false }),
      CATEGORY_ROLE('Department', 'Team, department or location'),
    ],
    titles: {
      primary: 'Headcount',
      secondary: 'Leavers',
      trend: 'Headcount over time',
      breakdown: 'By department',
      table: 'Department detail',
    },
  },
  {
    key: 'inventory',
    name: 'Inventory',
    description: 'Stock on hand and movement by item',
    category: 'Operations',
    roles: [
      TIME_ROLE,
      role({ key: 'primary', label: 'Quantity on hand', description: 'Units held' }),
      role({ key: 'secondary', label: 'Units moved', description: 'Received or shipped', required: false }),
      CATEGORY_ROLE('Item or warehouse', 'What to break stock down by'),
    ],
    titles: {
      primary: 'On hand',
      secondary: 'Moved',
      trend: 'Stock over time',
      breakdown: 'By item',
      table: 'Stock detail',
    },
  },
  {
    key: 'support',
    name: 'Support',
    description: 'Ticket volume and resolution time by queue',
    category: 'Operations',
    roles: [
      TIME_ROLE,
      role({ key: 'primary', label: 'Tickets', description: 'Cases opened' }),
      role({
        key: 'secondary',
        label: 'Resolution time',
        description: 'Average hours to resolve',
        required: false,
      }),
      CATEGORY_ROLE('Queue', 'Queue, priority or assignee'),
    ],
    titles: {
      primary: 'Tickets',
      secondary: 'Resolution time',
      trend: 'Tickets over time',
      breakdown: 'By queue',
      table: 'Queue detail',
    },
  },
  {
    key: 'devops',
    name: 'DevOps',
    description: 'Deployment frequency and failure rate by service',
    category: 'Engineering',
    roles: [
      TIME_ROLE,
      role({ key: 'primary', label: 'Deployments', description: 'Releases shipped' }),
      role({ key: 'secondary', label: 'Failures', description: 'Failed or rolled back', required: false }),
      CATEGORY_ROLE('Service', 'Application, service or environment'),
    ],
    titles: {
      primary: 'Deployments',
      secondary: 'Failures',
      trend: 'Deployments over time',
      breakdown: 'By service',
      table: 'Service detail',
    },
  },
  {
    key: 'model-monitoring',
    name: 'Model monitoring',
    description: 'Prediction volume and error rate by model',
    category: 'Engineering',
    roles: [
      TIME_ROLE,
      role({ key: 'primary', label: 'Predictions', description: 'Calls served' }),
      role({ key: 'secondary', label: 'Errors', description: 'Failed calls', required: false }),
      CATEGORY_ROLE('Model', 'Model, version or endpoint'),
    ],
    titles: {
      primary: 'Predictions',
      secondary: 'Errors',
      trend: 'Predictions over time',
      breakdown: 'By model',
      table: 'Model detail',
    },
  },
  {
    key: 'saas',
    name: 'SaaS',
    description: 'Recurring revenue and active accounts by plan',
    category: 'Business',
    roles: [
      TIME_ROLE,
      role({ key: 'primary', label: 'MRR', description: 'Recurring revenue', semanticType: 'currency' }),
      role({ key: 'secondary', label: 'Active accounts', description: 'Paying customers', required: false }),
      CATEGORY_ROLE('Plan', 'Plan, tier or segment'),
    ],
    titles: {
      primary: 'MRR',
      secondary: 'Active accounts',
      trend: 'MRR over time',
      breakdown: 'By plan',
      table: 'Plan detail',
    },
  },
]

export const listTemplates = (): DashboardTemplate[] =>
  TEMPLATES.map(({ key, name, description, category, roles }) => ({ key, name, description, category, roles }))

export const loadTemplate = (key: string): TemplateDef => {
  const found = TEMPLATES.find((t) => t.key === key)
  if (!found) throw errors.notFound('dashboard template', key)
  return found
}

export const instantiateTemplateSchema = z.object({
  datasetId: z.string().uuid(),
  /** role key → semantic field key */
  bindings: z.record(z.string().max(64), z.string().max(128)),
  name: z.string().min(1).max(255).optional(),
})

export interface InstantiateArgs {
  template: TemplateDef
  datasetId: string
  bindings: Binding
  name?: string
  /** the caller's readable fields, so a binding cannot name one they may not read */
  available: Map<string, { kind: 'dimension' | 'metric' }>
}

/**
 * Turn a template and a binding into an ordinary dashboard input.
 *
 * Every bound field is checked against the caller's OWN field catalog, which is
 * already masked by D5 — so a template can never be the way somebody reaches a
 * column a policy hid from them. Binding a metric where a dimension belongs is
 * refused here rather than at first render, because a dashboard that only fails
 * when opened is a worse answer than a form that will not submit.
 */
export function instantiateTemplate(args: InstantiateArgs): CreateDashboardInput {
  const { template, bindings, available } = args

  for (const role of template.roles) {
    const bound = bindings[role.key]
    if (!bound) {
      if (role.required) throw errors.badRequest('missing_binding', `${template.name} needs a field for "${role.label}"`)
      continue
    }
    const field = available.get(bound)
    if (!field) {
      throw errors.badRequest('unknown_field', `"${bound}" is not a field you can read on this dataset`)
    }
    if (field.kind !== role.kind) {
      throw errors.badRequest(
        'wrong_field_kind',
        `"${role.label}" needs a ${role.kind}, and "${bound}" is a ${field.kind}`,
      )
    }
  }

  const pages = standardPages({
    datasetId: args.datasetId,
    binding: bindings,
    titles: template.titles,
    hasSecondary: !!bindings.secondary,
    hasCategory: !!bindings.category,
  })

  return {
    name: args.name ?? template.name,
    description: template.description,
    tags: ['template', template.key],
    variables: [],
    pages,
    panels: pages.flatMap((p) => p.panels),
    filters: [],
    refreshInterval: null,
    timeRange: { type: 'relative', value: '30d' },
  } as unknown as CreateDashboardInput
}
