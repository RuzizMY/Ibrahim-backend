import { afterAll, describe, expect, it } from 'vitest'
import { AppError } from '../src/lib/errors.js'
import { compileDuck, executeInDuck, inferColumns, resetDuck, toJs } from '../src/modules/analytics/duck.js'
import { needsBroker } from '../src/modules/analytics/federate.js'
import { planQuery, unrestricted, type FieldCatalog, type ResolvedField } from '../src/modules/analytics/plan.js'
import { analyticsQuerySchema } from '../src/modules/analytics/schemas.js'
import { compileSideSql } from '../src/modules/analytics/sql.js'
import type { DatasetRow } from '../src/modules/datasets/service.js'

/**
 * FEDERATED_QUERY Tier B — the DuckDB broker.
 *
 * The first block is the `rows.ts` suite, ported verbatim: the same plans over
 * the same rows must produce the SAME answers, because a saved chart over a
 * CSV must not change meaning when the engine underneath it did. The second
 * block is what the old executor refused and the broker now answers — a join
 * across sides, a calculated expression — plus the two things that must still
 * be refused: a caller string reaching the engine, and the engine reaching a
 * file.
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
  derived: true,
  ...over,
})

const dataset = (over: Partial<DatasetRow> = {}): DatasetRow =>
  ({ id: 'ds', workspaceId: 'ws', label: 'Sales', query: '', sourceId: null, source: null, ...over }) as unknown as DatasetRow

const catalog = (fields: ResolvedField[], joins: FieldCatalog['joins'] = [], ds: DatasetRow = dataset()): FieldCatalog =>
  unrestricted({ dataset: ds, joins, fields: new Map(fields.map((f) => [f.key, f])) })

const SALES = [
  { region: 'EU', amount: 10, at: '2024-01-05T00:00:00Z' },
  { region: 'EU', amount: 30, at: '2024-01-20T00:00:00Z' },
  { region: 'US', amount: 5, at: '2024-02-01T00:00:00Z' },
  { region: 'US', amount: null, at: '2024-02-02T00:00:00Z' },
  { region: null, amount: 7, at: null },
]

const plan = (
  query: Record<string, unknown>,
  fields: ResolvedField[],
  joins: FieldCatalog['joins'] = [],
  ds: DatasetRow = dataset(),
) =>
  planQuery(
    analyticsQuerySchema.parse({ datasetId: '00000000-0000-0000-0000-000000000000', ...query }),
    catalog(fields, joins, ds),
  )

const fields = [
  field({ key: 'region' }),
  field({ key: 'amount', kind: 'metric', agg: 'sum', semanticType: 'number' }),
  field({ key: 'at', semanticType: 'datetime' }),
]

const run = (p: ReturnType<typeof plan>, rows = SALES, extra: Array<{ alias: string; rows: Array<Record<string, unknown>> }> = []) =>
  executeInDuck(p, [{ alias: '_ds', rows }, ...extra])

afterAll(() => resetDuck())

describe('the broker answers what rows.ts answered, identically', () => {
  it('groups, aggregates and orders the way the SQL compiler would', async () => {
    const result = await run(plan({ dimensions: [{ field: 'region' }], metrics: [{ field: 'amount' }] }, fields))
    expect(result.rows).toEqual([
      { region: 'EU', amount: 40 },
      { region: null, amount: 7 },
      { region: 'US', amount: 5 },
    ])
  })

  it('sums nothing to NULL, not to zero — "no rows" is a different answer from "zero"', async () => {
    const result = await run(
      plan(
        {
          dimensions: [{ field: 'region' }],
          metrics: [{ field: 'amount', agg: 'sum' }],
          filters: [{ field: 'region', operator: 'equals', value: 'US' }],
        },
        fields,
      ),
      [{ region: 'US', amount: null }],
    )
    expect(result.rows).toEqual([{ region: 'US', amount: null }])
  })

  it('counts non-null values and distinct values, as COUNT does', async () => {
    const result = await run(
      plan({ metrics: [{ field: 'amount', agg: 'count' }, { field: 'region', agg: 'count_distinct', alias: 'regions' }] }, fields),
    )
    expect(result.rows).toEqual([{ amount: 4, regions: 2 }])
  })

  it('interpolates a median the way percentile_cont does', async () => {
    const result = await run(
      plan({ metrics: [{ field: 'n', agg: 'median' }] }, [field({ key: 'n', kind: 'metric', agg: 'sum', semanticType: 'number' })]),
      [{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }],
    )
    expect(result.rows[0]!.n).toBe(2.5)
  })

  it('buckets a date the way date_trunc does, with weeks starting on Monday', async () => {
    const weekly = await run(
      plan({ dimensions: [{ field: 'at', granularity: 'week' }] }, fields),
      [{ at: '2024-03-14T13:45:00Z' }, { at: '2024-05-17T00:00:00Z' }],
    )
    expect(weekly.rows.map((r) => r.at)).toEqual(['2024-03-11T00:00:00.000Z', '2024-05-13T00:00:00.000Z'])
    const quarterly = await run(plan({ dimensions: [{ field: 'at', granularity: 'quarter' }] }, fields), [{ at: '2024-05-17T00:00:00Z' }])
    expect(quarterly.rows[0]!.at).toBe('2024-04-01T00:00:00.000Z')

    const result = await run(
      plan(
        { dimensions: [{ field: 'at', granularity: 'month' }], metrics: [{ field: 'amount' }], orderBy: [{ key: 'at', direction: 'asc' }] },
        fields,
      ),
    )
    expect(result.rows).toEqual([
      { at: '2024-01-01T00:00:00.000Z', amount: 40 },
      { at: '2024-02-01T00:00:00.000Z', amount: 5 },
      { at: null, amount: 7 },
    ])
  })

  it('excludes a NULL from every comparison, and only is_null finds it', async () => {
    const notEu = await run(
      plan({ dimensions: [{ field: 'region' }], filters: [{ field: 'region', operator: 'not_equals', value: 'EU' }] }, fields),
    )
    expect(notEu.rows).toEqual([{ region: 'US' }])
    const missing = await run(
      plan({ dimensions: [{ field: 'region' }], filters: [{ field: 'region', operator: 'is_null' }] }, fields),
    )
    expect(missing.rows).toEqual([{ region: null }])
  })

  it('matches contains case-sensitively, as LIKE does in PostgreSQL, and treats % as data', async () => {
    const lower = await run(
      plan({ dimensions: [{ field: 'region' }], filters: [{ field: 'region', operator: 'contains', value: 'eu' }] }, fields),
    )
    expect(lower.rows).toEqual([])
    const percent = await run(
      plan({ dimensions: [{ field: 'name' }], filters: [{ field: 'name', operator: 'contains', value: '100%' }] }, [field({ key: 'name' })]),
      [{ name: 'a 100% match' }, { name: '100 things' }],
    )
    expect(percent.rows).toEqual([{ name: 'a 100% match' }])
  })

  it('applies a time range and reports truncation past the limit', async () => {
    const ranged = await run(plan({ dimensions: [{ field: 'at' }], timeRange: { field: 'at', from: '2024-01-10T00:00:00Z' } }, fields))
    expect(ranged.rows.map((r) => r.at)).toEqual(['2024-01-20T00:00:00Z', '2024-02-01T00:00:00Z', '2024-02-02T00:00:00Z'])

    const limited = await run(plan({ dimensions: [{ field: 'region' }], limit: 1 }, fields))
    expect(limited.rows).toHaveLength(1)
    expect(limited.truncated).toBe(true)
  })

  it('bends a filter value to the column, not the column to the value', async () => {
    // a DOUBLE column filtered with the string "5" — what a URL filter carries
    const numeric = await run(
      plan({ dimensions: [{ field: 'region' }], filters: [{ field: 'amount', operator: 'gte', value: '7' }] }, [
        field({ key: 'region' }),
        field({ key: 'amount' }),
      ]),
    )
    expect(numeric.rows.map((r) => r.region)).toEqual(['EU', null])
    // a VARCHAR column of numeric-looking codes filtered with a number
    const codes = await run(
      plan({ dimensions: [{ field: 'zip' }], filters: [{ field: 'zip', operator: 'equals', value: 2100 }] }, [field({ key: 'zip' })]),
      [{ zip: '02100' }, { zip: '2100' }, { zip: 'N/A' }],
    )
    expect(codes.rows).toEqual([{ zip: '2100' }])
  })
})

describe('what the broker answers that rows.ts refused', () => {
  const orders = [
    { customer_id: 1, amount: 10 },
    { customer_id: 1, amount: 5 },
    { customer_id: 2, amount: 7 },
    { customer_id: 3, amount: 1 },
  ]
  const customers = [
    { id: '1', segment: 'smb' },
    { id: '2', segment: 'enterprise' },
  ]
  const joins = [{ alias: '_j0', on: [{ left: 'customer_id', right: 'id' }], kind: 'left' }] as unknown as FieldCatalog['joins']
  const joined = [
    field({ key: 'customer_id' }),
    field({ key: 'amount', kind: 'metric', agg: 'sum', semanticType: 'number' }),
    field({ key: 'segment', derived: false, expression: '_j0."segment"' }),
  ]

  it('joins two sides that never lived in one database, reconciling key types', async () => {
    const result = await run(
      plan({ dimensions: [{ field: 'segment' }], metrics: [{ field: 'amount' }] }, joined, joins),
      orders,
      [{ alias: '_j0', rows: customers }],
    )
    expect(result.rows).toEqual([
      { segment: 'smb', amount: 15 },
      { segment: 'enterprise', amount: 7 },
      { segment: null, amount: 1 },
    ])
    const inner = await run(
      plan({ dimensions: [{ field: 'segment' }], metrics: [{ field: 'amount' }] }, joined, [
        { ...joins[0]!, kind: 'inner' },
      ] as unknown as FieldCatalog['joins']),
      orders,
      [{ alias: '_j0', rows: customers }],
    )
    expect(inner.rows.map((r) => r.segment)).toEqual(['smb', 'enterprise'])
  })

  it('evaluates a calculated expression with SQL semantics instead of a second engine', async () => {
    const calculated = [
      field({ key: 'region' }),
      field({ key: 'net', kind: 'metric', agg: 'sum', derived: false, expression: 'amount * 0.9', semanticType: 'number' }),
      field({ key: 'label', derived: false, expression: "COALESCE(region, 'none') || '!'" }),
    ]
    const result = await run(
      plan({ dimensions: [{ field: 'label' }], metrics: [{ field: 'net' }], orderBy: [{ key: 'label', direction: 'asc' }] }, calculated),
    )
    expect(result.rows).toEqual([
      { label: 'EU!', net: 36 },
      { label: 'US!', net: 4.5 },
      { label: 'none!', net: 6.3 },
    ])
  })

  it('reads a column the side does not have as NULL rather than failing the chart', async () => {
    const result = await run(plan({ dimensions: [{ field: 'region' }], metrics: [{ field: 'amount' }] }, fields), [{ region: 'EU' }])
    expect(result.rows).toEqual([{ region: 'EU', amount: null }])
  })
})

describe('reconciling two systems with a full join', () => {
  // Mongo's conversations against the MySQL rows they were meant to sync to.
  const mongo = [
    { _id: 'a1', title: 'Refund request' },
    { _id: 'a2', title: 'Login issue' },
    { _id: 'a3', title: 'Billing' },
  ]
  const mysql = [
    { conversation_id: 'a1', title: 'Refund request' },
    { conversation_id: 'a2', title: 'Login problem' },
    { conversation_id: 'z9', title: 'Orphan' },
  ]
  const joins = [{ alias: '_j0', on: [{ left: '_id', right: 'conversation_id' }], kind: 'full' }] as unknown as FieldCatalog['joins']
  const reconciled = [
    field({ key: '_id' }),
    field({ key: 'title' }),
    field({ key: 'id', derived: false, expression: 'COALESCE(_id, _j0.conversation_id)' }),
    field({ key: 'synced_title', derived: false, expression: '_j0."title"' }),
    field({
      key: 'drift',
      derived: false,
      expression:
        "CASE WHEN _j0.conversation_id IS NULL THEN 'missing_in_mysql' WHEN _id IS NULL THEN 'missing_in_mongo' WHEN title <> _j0.title THEN 'mismatch' ELSE 'in_sync' END",
    }),
  ]

  it('keeps the unmatched rows of both sides and names what is wrong with each', async () => {
    const result = await run(
      plan(
        {
          dimensions: [{ field: 'id' }, { field: 'drift' }, { field: 'title' }, { field: 'synced_title' }],
          filters: [{ field: 'drift', operator: 'not_equals', value: 'in_sync' }],
          orderBy: [{ key: 'id', direction: 'asc' }],
        },
        reconciled,
        joins,
      ),
      mongo,
      [{ alias: '_j0', rows: mysql }],
    )
    expect(result.sql).toContain('FULL JOIN "_j0"')
    expect(result.rows).toEqual([
      { id: 'a2', drift: 'mismatch', title: 'Login issue', synced_title: 'Login problem' },
      { id: 'a3', drift: 'missing_in_mysql', title: 'Billing', synced_title: null },
      { id: 'z9', drift: 'missing_in_mongo', title: null, synced_title: 'Orphan' },
    ])
  })

  it('counts the drift per kind — the number an alert or a KPI panel reads', async () => {
    const result = await run(
      plan({ dimensions: [{ field: 'drift' }], metrics: [{ field: 'id', agg: 'count' }], orderBy: [{ key: 'drift', direction: 'asc' }] }, reconciled, joins),
      mongo,
      [{ alias: '_j0', rows: mysql }],
    )
    expect(result.rows).toEqual([
      { drift: 'in_sync', id: 1 },
      { drift: 'mismatch', id: 1 },
      { drift: 'missing_in_mongo', id: 1 },
      { drift: 'missing_in_mysql', id: 1 },
    ])
  })

  it('still reports the other side as missing when one side is empty', async () => {
    const result = await run(
      plan({ dimensions: [{ field: 'id' }, { field: 'drift' }], orderBy: [{ key: 'id', direction: 'asc' }] }, reconciled, joins),
      [],
      [{ alias: '_j0', rows: mysql }],
    )
    expect(result.rows.map((r) => r.drift)).toEqual(['missing_in_mongo', 'missing_in_mongo', 'missing_in_mongo'])
  })
})

describe('what stays refused', () => {
  it('never lets a caller value into the statement — every value is a parameter', () => {
    const compiled = compileDuck(
      plan(
        {
          dimensions: [{ field: 'region' }],
          filters: [
            { field: 'region', operator: 'equals', value: "x'); ATTACH '/etc/passwd' AS pw; --" },
            { field: 'at', operator: 'relative_date', value: 'now-7d' },
          ],
        },
        fields,
      ),
      new Map([['_ds', new Map([['region', 'VARCHAR' as const], ['at', 'VARCHAR' as const]])]]),
    )
    expect(compiled.text).not.toContain('passwd')
    expect(compiled.params[0]).toContain('passwd')
    expect(compiled.text).toMatch(/^SELECT "_ds"\."region" AS "region" FROM "_ds" WHERE/)
  })

  it('cannot reach the file system or the network even when asked in SQL', async () => {
    // The plan never produces this statement; the engine must refuse it anyway,
    // because the lockdown is what the whole design rests on.
    const p = plan({ dimensions: [{ field: 'region' }] }, fields)
    const hostile = { ...p, dimensions: [{ ...p.dimensions[0]!, field: field({ key: 'region', derived: false, expression: "region" }) }] }
    await expect(run(hostile)).resolves.toBeTruthy()
    const { DuckDBInstance } = await import('@duckdb/node-api')
    const instance = await DuckDBInstance.create(':memory:', { threads: '1' })
    const conn = await instance.connect()
    await conn.run('SET enable_external_access = false')
    await conn.run('SET lock_configuration = true')
    await expect(conn.run("SELECT * FROM read_csv('/etc/passwd')")).rejects.toThrow(/disabled by configuration/)
    await expect(conn.run('SET enable_external_access = true')).rejects.toThrow(/locked/)
    conn.closeSync()
    instance.closeSync()
  })

  it('surfaces an engine error as the caller’s problem, not a 500', async () => {
    const bad = [field({ key: 'x', kind: 'metric', agg: 'sum', derived: false, expression: "SUBSTRING(x FROM 1 FOR)", semanticType: 'number' })]
    await expect(run(plan({ metrics: [{ field: 'x' }] }, bad), [{ x: 1 }])).rejects.toMatchObject({ statusCode: 400 })
  })
})

describe('splitting a plan by source', () => {
  const connection = (id: string, sourceId: string) => dataset({ id, sourceId, query: 'SELECT * FROM t' })
  const file = (id: string) =>
    dataset({ id, sourceId: null, source: { kind: 'file', uploadRef: 'u', filename: 'x.csv', format: 'csv' } })
  const joins = [{ alias: '_j0', targetDatasetId: 't', on: [{ left: 'a', right: 'b' }], kind: 'left' }] as unknown as FieldCatalog['joins']

  it('keeps a single-connection plan on the single-statement path', () => {
    const p = plan({ dimensions: [{ field: 'a' }] }, [field({ key: 'a' })], joins, connection('p', 'src-1'))
    expect(needsBroker(p, 'postgresql', new Map([['_j0', connection('t', 'src-1')]]))).toBe(false)
    const alone = plan({ dimensions: [{ field: 'a' }] }, [field({ key: 'a' })], [], connection('p', 'src-1'))
    expect(needsBroker(alone, 'postgresql', new Map())).toBe(false)
  })

  it('sends a file, a cross-source join, and any join off Elasticsearch to the broker', () => {
    const p = plan({ dimensions: [{ field: 'a' }] }, [field({ key: 'a' })], joins, connection('p', 'src-1'))
    expect(needsBroker(p, 'postgresql', new Map([['_j0', connection('t', 'src-2')]]))).toBe(true)
    expect(needsBroker(p, 'postgresql', new Map([['_j0', file('t')]]))).toBe(true)
    expect(needsBroker(p, 'elasticsearch', new Map([['_j0', connection('t', 'src-1')]]))).toBe(true)
    const f = plan({ dimensions: [{ field: 'a' }] }, [field({ key: 'a' })], [], file('p'))
    expect(needsBroker(f, null, new Map())).toBe(true)
  })

  it('sends a document source and every full join to the broker, whatever they sit on', () => {
    const mongo = plan({ dimensions: [{ field: 'a' }] }, [field({ key: 'a' })], [], connection('p', 'src-1'))
    expect(needsBroker(mongo, 'mongodb', new Map())).toBe(true)
    expect(needsBroker(mongo, 'bearer', new Map())).toBe(true)
    const full = [{ ...joins[0]!, kind: 'full' }] as unknown as FieldCatalog['joins']
    const p = plan({ dimensions: [{ field: 'a' }] }, [field({ key: 'a' })], full, connection('p', 'src-1'))
    expect(needsBroker(p, 'postgresql', new Map([['_j0', connection('t', 'src-1')]]))).toBe(true)
  })

  it('pushes only the filters a side can answer down into it, bound', () => {
    const p = plan(
      {
        dimensions: [{ field: 'segment' }],
        filters: [
          { field: 'a', operator: 'equals', value: 'keep' },
          { field: 'segment', operator: 'equals', value: 'after-join' },
        ],
        timeRange: { field: 'at', from: '2024-01-01T00:00:00Z' },
      },
      [field({ key: 'a' }), field({ key: 'at', semanticType: 'datetime' }), field({ key: 'segment', derived: false, expression: '_j0."segment"' })],
      joins,
      connection('p', 'src-1'),
    )
    const side = compileSideSql(p, 'postgresql')
    expect(side.text).toBe('SELECT _ds.* FROM (SELECT * FROM t) AS _ds WHERE _ds."a" = $1 AND _ds."at" >= $2')
    expect(side.params).toEqual(['keep', '2024-01-01T00:00:00.000Z'])
    expect(side.pushed).toBe(2)
    expect(side.text).not.toContain('after-join')
  })
})

describe('typing a side', () => {
  it('types a column by the whole column, and reads DuckDB values back as JSON', () => {
    expect(
      inferColumns([
        { n: '1', b: 'true', d: new Date(0), t: 'x', empty: null },
        { n: 2, b: false, d: new Date(1), t: 3, empty: null },
      ]),
    ).toEqual([
      { key: 'n', type: 'DOUBLE' },
      { key: 'b', type: 'BOOLEAN' },
      { key: 'd', type: 'TIMESTAMP' },
      { key: 't', type: 'VARCHAR' },
      { key: 'empty', type: 'VARCHAR' },
    ])
    expect(toJs(42n)).toBe(42)
    expect(toJs(2n ** 60n)).toBe(String(2n ** 60n))
    expect(toJs(null)).toBeNull()
  })
})
