import { describe, expect, it } from 'vitest'
import { AppError } from '../src/lib/errors.js'
import { compileEs, flattenEs } from '../src/modules/analytics/es.js'
import { qualifyExpression, validateExpression } from '../src/modules/analytics/expr.js'
import { planQuery, type FieldCatalog, type ResolvedField } from '../src/modules/analytics/plan.js'
import { EMPTY_EFFECT } from '../src/modules/analytics/policy.js'
import { analyticsQuerySchema } from '../src/modules/analytics/schemas.js'
import { compileSql, resolveTimeToken } from '../src/modules/analytics/sql.js'
import type { DatasetRow } from '../src/modules/datasets/service.js'

/**
 * PLAN_12 D0 — the planner and the dialect compilers.
 *
 * Everything here is pure: a catalog is built by hand, so the whole query model
 * is exercised without a database, a data source or a running server. What the
 * suite is really asserting is that **no caller-supplied value ever reaches the
 * statement text** and that anything the planner cannot express is refused
 * rather than approximated.
 */

const field = (over: Partial<ResolvedField> & { key: string }): ResolvedField => ({
  label: over.key,
  kind: 'dimension',
  expression: over.key,
  agg: null,
  percentile: null,
  semanticType: 'text',
  format: null,
  sensitive: false,
  hidden: false,
  derived: false,
  ...over,
})

const dataset = (over: Partial<DatasetRow> = {}): DatasetRow =>
  ({
    id: 'ds-1',
    workspaceId: 'ws-1',
    label: 'Sales',
    sourceId: 'src-1',
    query: 'SELECT * FROM sales',
    fields: [],
    cache: null,
    refreshedAt: null,
    createdBy: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  }) as DatasetRow

const catalog = (over: Partial<FieldCatalog> = {}): FieldCatalog => ({
  dataset: dataset(),
  joins: [],
  masked: new Set(),
  policy: EMPTY_EFFECT,
  fields: new Map([
    ['month', field({ key: 'month', semanticType: 'date', expression: 'created_at' })],
    ['branch', field({ key: 'branch' })],
    ['status', field({ key: 'status' })],
    ['customer', field({ key: 'customer' })],
    ['revenue', field({ key: 'revenue', kind: 'metric', agg: 'sum', semanticType: 'currency' })],
    ['latency', field({ key: 'latency', kind: 'metric', agg: 'avg', semanticType: 'number' })],
    [
      'margin',
      field({
        key: 'margin',
        kind: 'metric',
        agg: 'sum',
        expression: 'revenue - cost',
        semanticType: 'currency',
      }),
    ],
  ]),
  ...over,
})

const query = (over: Record<string, unknown>) => analyticsQuerySchema.parse({ datasetId: crypto.randomUUID(), ...over })

const expectRefusal = (fn: () => unknown, code: string): void => {
  try {
    fn()
    throw new Error(`expected ${code}, but the call succeeded`)
  } catch (err) {
    expect(err).toBeInstanceOf(AppError)
    expect((err as AppError).code).toBe(code)
  }
}

describe('planner', () => {
  it('resolves dimensions and metrics against the semantic layer', () => {
    const plan = planQuery(
      query({ dimensions: [{ field: 'month', granularity: 'month' }], metrics: [{ field: 'revenue' }] }),
      catalog(),
    )
    expect(plan.dimensions[0]!.alias).toBe('month')
    expect(plan.dimensions[0]!.granularity).toBe('month')
    expect(plan.metrics[0]!.agg).toBe('sum')
  })

  it('refuses a field the dataset does not have', () => {
    expectRefusal(() => planQuery(query({ metrics: [{ field: 'profit' }] }), catalog()), 'unknown_field')
  })

  it('refuses a metric used to group rows', () => {
    expectRefusal(
      () => planQuery(query({ dimensions: [{ field: 'revenue' }] }), catalog()),
      'field_is_metric',
    )
  })

  it('allows a dimension as a metric when the query says how to aggregate it', () => {
    const plan = planQuery(
      query({ metrics: [{ field: 'customer', agg: 'count_distinct', alias: 'customers' }] }),
      catalog(),
    )
    expect(plan.metrics[0]!.agg).toBe('count_distinct')
  })

  it('refuses a dimension used as a metric with no aggregation', () => {
    expectRefusal(() => planQuery(query({ metrics: [{ field: 'branch' }] }), catalog()), 'missing_aggregation')
  })

  it('refuses a granularity on a non-date field', () => {
    expectRefusal(
      () => planQuery(query({ dimensions: [{ field: 'branch', granularity: 'month' }] }), catalog()),
      'invalid_granularity',
    )
  })

  it('refuses filtering on an aggregated value rather than silently filtering raw rows', () => {
    expectRefusal(
      () =>
        planQuery(
          query({ metrics: [{ field: 'revenue' }], filters: [{ field: 'revenue', operator: 'gt', value: 10 }] }),
          catalog(),
        ),
      'metric_filter_unsupported',
    )
  })

  it('refuses ordering by something the query does not select', () => {
    expectRefusal(
      () =>
        planQuery(
          query({ metrics: [{ field: 'revenue' }], orderBy: [{ key: 'latency', direction: 'desc' }] }),
          catalog(),
        ),
      'invalid_order',
    )
  })

  it('refuses a filter whose value does not fit its operator', () => {
    expectRefusal(
      () =>
        planQuery(
          query({ metrics: [{ field: 'revenue' }], filters: [{ field: 'branch', operator: 'in', value: 'KL' }] }),
          catalog(),
        ),
      'invalid_filter',
    )
    expectRefusal(
      () =>
        planQuery(
          query({
            metrics: [{ field: 'revenue' }],
            filters: [{ field: 'branch', operator: 'is_null', value: 'KL' }],
          }),
          catalog(),
        ),
      'invalid_filter',
    )
  })

  it('refuses two columns claiming the same output name', () => {
    expectRefusal(
      () =>
        planQuery(
          query({ dimensions: [{ field: 'branch' }, { field: 'status', alias: 'branch' }] }),
          catalog(),
        ),
      'duplicate_alias',
    )
  })
})

describe('sql compiler', () => {
  it('binds every filter value and never inlines one', () => {
    const plan = planQuery(
      query({
        dimensions: [{ field: 'branch' }],
        metrics: [{ field: 'revenue' }],
        filters: [
          { field: 'status', operator: 'equals', value: "COMPLETED'; DROP TABLE sales--" },
          { field: 'branch', operator: 'in', value: ['KL', 'JB'] },
        ],
      }),
      catalog(),
    )
    const { text, params } = compileSql(plan, 'postgresql')
    expect(text).not.toContain('DROP TABLE')
    expect(params).toContain("COMPLETED'; DROP TABLE sales--")
    expect(text).toContain('$1')
    expect(text).toContain('IN ($2, $3)')
    expect(params).toHaveLength(3)
  })

  it('groups by position and orders by the first metric when nothing else is asked', () => {
    const plan = planQuery(
      query({ dimensions: [{ field: 'branch' }], metrics: [{ field: 'revenue' }] }),
      catalog(),
    )
    const { text } = compileSql(plan, 'postgresql')
    expect(text).toContain('SUM(_ds."revenue") AS "revenue"')
    expect(text).toContain('GROUP BY 1')
    expect(text).toContain('ORDER BY "revenue" DESC')
    expect(text).toContain('LIMIT 500')
  })

  it('truncates dates per dialect', () => {
    const plan = planQuery(
      query({ dimensions: [{ field: 'month', granularity: 'month' }], metrics: [{ field: 'revenue' }] }),
      catalog(),
    )
    expect(compileSql(plan, 'postgresql').text).toContain(`date_trunc('month', _ds."created_at")`)
    expect(compileSql(plan, 'mysql').text).toContain("DATE_FORMAT(_ds.`created_at`, '%Y-%m-01')")
  })

  it('numbers dataset variables before filter values so both bind correctly', () => {
    const plan = planQuery(
      query({
        dimensions: [{ field: 'branch' }],
        metrics: [{ field: 'revenue' }],
        filters: [{ field: 'status', operator: 'equals', value: 'COMPLETED' }],
        variables: { region: 'APAC' },
      }),
      catalog({ dataset: dataset({ query: 'SELECT * FROM sales WHERE region = $region' }) }),
    )
    const { text, params } = compileSql(plan, 'postgresql')
    expect(text).toContain('region = $1')
    expect(params).toEqual(['APAC', 'COMPLETED'])
  })

  it('treats % and _ in a filter value as data, not wildcards', () => {
    const plan = planQuery(
      query({
        metrics: [{ field: 'revenue' }],
        filters: [{ field: 'branch', operator: 'contains', value: '100%_off' }],
      }),
      catalog(),
    )
    const { params } = compileSql(plan, 'postgresql')
    expect(params[0]).toBe('%100\\%\\_off%')
  })

  it('qualifies a calculated expression so a join cannot make it ambiguous', () => {
    const plan = planQuery(query({ metrics: [{ field: 'margin' }] }), catalog())
    expect(compileSql(plan, 'postgresql').text).toContain('SUM(_ds."revenue" - _ds."cost")')
  })

  it('compiles a declared join into the FROM clause', () => {
    const joined = catalog({
      joins: [
        {
          id: 'j-1',
          workspaceId: 'ws-1',
          datasetId: 'ds-1',
          targetDatasetId: 'ds-2',
          alias: '_j0',
          kind: 'left',
          on: [{ left: 'customer_id', right: 'id' }],
          createdBy: null,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    })
    joined.fields.set('segment', field({ key: 'segment', expression: '_j0."segment"' }))
    const plan = planQuery(
      query({ dimensions: [{ field: 'segment' }], metrics: [{ field: 'revenue' }] }),
      joined,
    )
    const { text } = compileSql(plan, 'postgresql', { joinQueries: new Map([['_j0', 'SELECT * FROM customers']]) })
    expect(text).toContain('LEFT JOIN (SELECT * FROM customers) AS _j0 ON _ds."customer_id" = _j0."id"')
    expect(text).toContain('_j0."segment" AS "segment"')
  })

  it('refuses a percentile on MySQL instead of approximating one', () => {
    const plan = planQuery(query({ metrics: [{ field: 'latency', agg: 'median' }] }), catalog())
    expect(compileSql(plan, 'postgresql').text).toContain('percentile_cont(0.5) WITHIN GROUP')
    expectRefusal(() => compileSql(plan, 'mysql'), 'unsupported_aggregation')
  })

  it('resolves relative time tokens', () => {
    const now = new Date('2026-09-01T00:00:00.000Z')
    expect(resolveTimeToken('now', now).toISOString()).toBe('2026-09-01T00:00:00.000Z')
    expect(resolveTimeToken('now-7d', now).toISOString()).toBe('2026-08-25T00:00:00.000Z')
    expect(resolveTimeToken('now-3M', now).toISOString()).toBe('2026-06-01T00:00:00.000Z')
    expectRefusal(() => resolveTimeToken('yesterday'), 'invalid_time')
  })

  it('binds time-range bounds', () => {
    const plan = planQuery(
      query({
        metrics: [{ field: 'revenue' }],
        timeRange: { field: 'month', from: 'now-30d', to: 'now' },
      }),
      catalog(),
    )
    const { text, params } = compileSql(plan, 'postgresql', { now: new Date('2026-09-01T00:00:00.000Z') })
    expect(text).toContain('_ds."created_at" >= $1')
    expect(params).toEqual(['2026-08-02T00:00:00.000Z', '2026-09-01T00:00:00.000Z'])
  })
})

describe('expression validator', () => {
  it('accepts arithmetic, CASE and allow-listed scalar functions', () => {
    expect(validateExpression('revenue - cost').identifiers).toEqual(['revenue', 'cost'])
    expect(validateExpression("CASE WHEN revenue > 10000 THEN 'Enterprise' ELSE 'Standard' END").identifiers).toEqual([
      'revenue',
    ])
    expect(validateExpression('ROUND(COALESCE(revenue, 0), 2)').identifiers).toEqual(['revenue'])
  })

  it('refuses a second statement, a comment or an unknown function', () => {
    expectRefusal(() => validateExpression('revenue; DROP TABLE sales'), 'invalid_expression')
    expectRefusal(() => validateExpression('revenue -- comment'), 'invalid_expression')
    expectRefusal(() => validateExpression('pg_sleep(10)'), 'invalid_expression')
    expectRefusal(() => validateExpression('(SELECT max(x) FROM other)'), 'invalid_expression')
  })

  it('refuses an aggregate, because the field declares its own', () => {
    expectRefusal(() => validateExpression('SUM(revenue)'), 'invalid_expression')
  })

  it('refuses a join alias the dataset does not declare', () => {
    expectRefusal(() => validateExpression('_j0."segment"'), 'invalid_expression')
    expect(validateExpression('_j0."segment"', { allowedAliases: ['_j0'] }).aliases).toEqual(['_j0'])
  })

  it('qualifies and quotes every identifier it emits', () => {
    const quote = (identifier: string) => `"${identifier}"`
    expect(qualifyExpression('revenue - cost', { table: '_ds', quote })).toBe('_ds."revenue" - _ds."cost"')
    expect(qualifyExpression('ROUND(revenue, 2)', { table: '_ds', quote })).toBe('ROUND(_ds."revenue", 2)')
  })
})

describe('elasticsearch adapter', () => {
  const esCatalog = () =>
    catalog({
      dataset: dataset({ query: JSON.stringify({ index: 'orders' }) }),
      fields: new Map([
        ['branch', field({ key: 'branch' })],
        ['created_at', field({ key: 'created_at', semanticType: 'datetime' })],
        ['revenue', field({ key: 'revenue', kind: 'metric', agg: 'sum' })],
        ['margin', field({ key: 'margin', kind: 'metric', agg: 'sum', expression: 'revenue - cost' })],
      ]),
    })

  it('compiles group-bys to nested aggregations', () => {
    const plan = planQuery(
      query({
        dimensions: [{ field: 'branch' }, { field: 'created_at', granularity: 'day' }],
        metrics: [{ field: 'revenue' }],
      }),
      esCatalog(),
    )
    const { request, dimensionAliases } = compileEs(plan)
    expect(dimensionAliases).toEqual(['branch', 'created_at'])
    const aggs = request.aggs as Record<string, { terms: { field: string }; aggs: Record<string, unknown> }>
    expect(aggs.branch!.terms.field).toBe('branch')
    const inner = aggs.branch!.aggs as Record<string, { date_histogram: { calendar_interval: string } }>
    expect(inner.created_at!.date_histogram.calendar_interval).toBe('day')
  })

  it('refuses what Elasticsearch cannot express instead of approximating it', () => {
    expectRefusal(
      () => compileEs(planQuery(query({ metrics: [{ field: 'margin' }] }), esCatalog())),
      'unsupported_on_elasticsearch',
    )
    expectRefusal(
      () => compileEs(planQuery(query({ metrics: [{ field: 'revenue' }], offset: 10 }), esCatalog())),
      'unsupported_on_elasticsearch',
    )
  })

  it('flattens the bucket tree into rows', () => {
    const plan = planQuery(
      query({ dimensions: [{ field: 'branch' }], metrics: [{ field: 'revenue' }] }),
      esCatalog(),
    )
    const rows = flattenEs(
      {
        branch: {
          buckets: [
            { key: 'KL', doc_count: 3, revenue: { value: 120 } },
            { key: 'JB', doc_count: 1, revenue: { value: 40 } },
          ],
        },
      },
      plan,
      ['branch'],
    )
    expect(rows).toEqual([
      { branch: 'KL', revenue: 120 },
      { branch: 'JB', revenue: 40 },
    ])
  })
})
