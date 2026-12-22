import { PgDialect } from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'
import { convertCell, normalizeCell, pruneOptions } from '../src/modules/page-databases/cells.js'
import { compileFilter, compileSorts, computeRollup, type QueryProperty } from '../src/modules/page-databases/query.js'
import { getTemplate, remapViewConfig, renderTemplate } from '../src/modules/pages/templates.js'

/**
 * NOTION_STYLE.md milestone 3 — the pure halves of page databases: cell
 * validation/projection, the filter/sort compiler, rollup math, and template
 * rendering of databases. No Postgres needed.
 */

const dialect = new PgDialect()
const render = (s: Parameters<PgDialect['sqlToQuery']>[0]) => dialect.sqlToQuery(s)

const opts = [
  { id: 'a', name: 'Todo', color: 'gray' as const },
  { id: 'b', name: 'Doing', color: 'blue' as const },
  { id: 'c', name: 'Done', color: 'green' as const },
]
const status: QueryProperty = { id: '11111111-1111-4111-8111-111111111111', name: 'Status', type: 'status', config: { options: opts } }
const tags: QueryProperty = { id: '22222222-2222-4222-8222-222222222222', name: 'Tags', type: 'multiSelect', config: { options: opts } }
const est: QueryProperty = { id: '33333333-3333-4333-8333-333333333333', name: 'Est', type: 'number', config: {} }
const due: QueryProperty = { id: '44444444-4444-4444-8444-444444444444', name: 'Due', type: 'date', config: {} }
const done: QueryProperty = { id: '55555555-5555-4555-8555-555555555555', name: 'Done', type: 'checkbox', config: {} }
const owner: QueryProperty = { id: '66666666-6666-4666-8666-666666666666', name: 'Owner', type: 'person', config: {} }
const roll: QueryProperty = { id: '77777777-7777-4777-8777-777777777777', name: 'Roll', type: 'rollup', config: {} }
const props = [status, tags, est, due, done, owner, roll]

describe('cells — normalize and project', () => {
  it('projects each type into its typed column', () => {
    expect(normalizeCell(est, 4.5)).toMatchObject({ value: 4.5, numberValue: 4.5 })
    expect(normalizeCell(status, 'b')).toMatchObject({ value: 'b', textValue: 'b' })
    expect(normalizeCell(tags, ['a', 'c', 'a'])).toMatchObject({ value: ['a', 'c'], textValue: 'a,c' })
    expect(normalizeCell(done, false)).toMatchObject({ value: false, boolValue: false })
    expect(normalizeCell(due, { start: '2026-09-01', end: '2026-09-03' })).toMatchObject({
      value: { start: '2026-09-01', end: '2026-09-03' },
      dateValue: '2026-09-01T00:00:00.000Z',
      dateEndValue: '2026-09-03T00:00:00.000Z',
    })
  })

  it('clears on empty values and rejects bad ones', () => {
    expect(normalizeCell(status, null)).toBeNull()
    expect(normalizeCell(tags, [])).toBeNull()
    expect(() => normalizeCell(status, 'nope')).toThrow(/unknown option/)
    expect(() => normalizeCell(est, '4')).toThrow(/number/)
    expect(() => normalizeCell(due, { start: '2026-09-05', end: '2026-09-01' })).toThrow(/before start/)
    expect(() => normalizeCell(roll, 1)).toThrow(/read-only/)
  })

  it('converts across types best-effort and prunes removed options', () => {
    const text = { id: 't', type: 'text', config: {} }
    expect(convertCell(status, text, 'b')?.value).toBe('Doing')
    expect(convertCell(text, status, 'done')?.value).toBe('c')
    expect(convertCell(text, est, 'abc')).toBeNull()
    expect(convertCell(tags, status, ['c'])?.value).toBe('c')

    const narrowed = { ...tags, config: { options: [opts[0]!] } }
    expect(pruneOptions(narrowed, ['a', 'b'])).toMatchObject({ changed: true, next: { value: ['a'] } })
    expect(pruneOptions(narrowed, ['a'])).toMatchObject({ changed: false })
  })
})

describe('query — filter compiler', () => {
  it('compiles nested AND/OR with Notion negative semantics', () => {
    const q = render(
      compileFilter(
        {
          and: [
            { property: status.id, operator: 'notEquals', value: 'c' },
            { or: [{ property: est.id, operator: 'greaterThan', value: 3 }, { property: 'title', operator: 'contains', value: '50%' }] },
          ],
        },
        props,
        'me',
      ),
    )
    expect(q.sql).toMatch(/NOT EXISTS .*c\.text_value = \$\d/)
    expect(q.sql).toContain('c.number_value >')
    expect(q.sql).toContain(' OR ')
    // LIKE metacharacters in user input are escaped
    expect(q.params).toContain('%50\\%%')
  })

  it('resolves @me and treats an unset checkbox as unchecked', () => {
    const me = render(compileFilter({ property: owner.id, operator: 'contains', value: '@me' }, props, 'user-1'))
    expect(me.params).toContain('["user-1"]')
    const unchecked = render(compileFilter({ property: done.id, operator: 'equals', value: false }, props, 'u'))
    expect(unchecked.sql).toMatch(/^NOT EXISTS/)
  })

  it('rejects unknown properties, wrong operators and rollups', () => {
    expect(() => compileFilter({ property: 'nope', operator: 'equals', value: 1 }, props, 'u')).toThrow(/unknown property/)
    expect(() => compileFilter({ property: est.id, operator: 'contains', value: 1 }, props, 'u')).toThrow(/does not apply/)
    expect(() => compileFilter({ property: roll.id, operator: 'equals', value: 1 }, props, 'u')).toThrow(/rollup/)
    expect(() => compileFilter({ property: due.id, operator: 'before', value: 'x' }, props, 'u')).toThrow(/ISO date/)
  })

  it('caps conditions', () => {
    const many = { and: Array.from({ length: 51 }, () => ({ property: 'title', operator: 'isEmpty' as const })) }
    expect(() => compileFilter(many, props, 'u')).toThrow(/at most/)
  })

  it('sorts select/status by option order, nulls last', () => {
    const { joins, order } = compileSorts([{ property: status.id, direction: 'asc' }], props)
    expect(joins).toHaveLength(1)
    const q = render(order[0]!)
    expect(q.sql).toMatch(/CASE s0\.text_value WHEN \$1 THEN \$2::int/)
    expect(q.sql).toContain('NULLS LAST')
    expect(() => compileSorts([{ property: roll.id, direction: 'asc' }], props)).toThrow(/rollup/)
  })
})

describe('query — rollups', () => {
  it('aggregates target values', () => {
    expect(computeRollup('count', 'number', [1, undefined, 3])).toBe(3)
    expect(computeRollup('countNotEmpty', 'number', [1, undefined, 3])).toBe(2)
    expect(computeRollup('sum', 'number', [1, undefined, 3])).toBe(4)
    expect(computeRollup('average', 'number', [1, 3])).toBe(2)
    expect(computeRollup('percentChecked', 'checkbox', [true, false, undefined, true])).toBe(0.5)
    expect(computeRollup('latest', 'date', [{ start: '2026-01-02' }, { start: '2025-12-31' }])).toBe('2026-01-02')
    expect(computeRollup('showOriginal', 'multiSelect', [['a'], ['b', 'c']])).toEqual(['a', 'b', 'c'])
    expect(computeRollup('max', 'number', [])).toBeNull()
  })
})

describe('templates — databases render with every reference resolved', () => {
  it('projects-tasks: ids minted, keys rewritten, rows attached', () => {
    const plan = renderTemplate(getTemplate('projects-tasks'))
    const hosts = plan.filter((p) => p.database)
    expect(hosts).toHaveLength(2)
    const [projects, tasks] = hosts as [(typeof plan)[number], (typeof plan)[number]]
    const taskProps = new Map(tasks.database!.properties.map((p) => [p.name, p.id]))

    // relation → the tasks database; rollup → relation + a task property
    const relation = projects.database!.properties.find((p) => p.type === 'relation')!
    expect(relation.config.databaseId).toBe(tasks.database!.id)
    const rollup = projects.database!.properties.find((p) => p.name === 'Total estimate')!
    expect(rollup.config).toMatchObject({ relationPropertyId: relation.id, targetPropertyId: taskProps.get('Estimate (h)'), function: 'sum' })

    // view configs reference property ids, filters keep pseudo/@me values
    const board = tasks.database!.views.find((v) => v.type === 'board')!
    expect(board.config.groupByPropertyId).toBe(taskProps.get('Status'))
    const mine = tasks.database!.views.find((v) => v.name === 'My open tasks')!
    expect(JSON.stringify(mine.config)).toContain(taskProps.get('Assignee')!)
    expect(JSON.stringify(mine.config)).toContain('@me')

    // rows: relation cells point at planned row page ids
    const proj1 = plan.find((p) => p.title === 'Website relaunch')!
    expect(proj1.rowOf).toBe(projects.database!.id)
    const rel = proj1.cells![relation.id] as string[]
    expect(rel).toHaveLength(2)
    for (const id of rel) expect(plan.find((p) => p.id === id)?.rowOf).toBe(tasks.database!.id)

    // the root's database blocks point at real database ids
    const dbBlocks = plan[0]!.blocks.filter((b) => b.type === 'database')
    expect(dbBlocks.map((b) => b.props.databaseId)).toEqual([projects.database!.id, tasks.database!.id])
  })

  it('remapViewConfig round-trips every reference field', () => {
    const cfg = {
      filter: { or: [{ property: 'k1', operator: 'isEmpty' }, { and: [{ property: 'title', operator: 'isEmpty' }] }] },
      sorts: [{ property: 'k2', direction: 'desc' }],
      groupByPropertyId: 'k1',
      datePropertyId: 'k2',
      visiblePropertyIds: ['k1', 'title'],
      propertyWidths: { k1: 120 },
    }
    const to = new Map([['k1', 'id1'], ['k2', 'id2']])
    const back = new Map([['id1', 'k1'], ['id2', 'k2']])
    const there = remapViewConfig(cfg, (r) => to.get(r) ?? r)
    expect(JSON.stringify(there)).not.toMatch(/"k[12]"/)
    expect(remapViewConfig(there, (r) => back.get(r) ?? r)).toEqual(cfg)
  })
})
