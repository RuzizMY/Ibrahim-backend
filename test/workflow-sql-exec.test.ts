import { describe, expect, it } from 'vitest'
import { validateDag } from '../src/modules/workflows/compile.js'
import { taskRunSchema, type TaskSpec } from '../src/modules/workflows/schemas.js'
import { bindSqlExec, sqlExecIssues } from '../src/modules/workflows/sql-exec.js'

const scope: Record<string, unknown> = { 'ctx.input.id': 'u1', 'ctx.input.name': "x'; DROP TABLE t; --", 'ctx.input.obj': { a: 1 } }
const resolve = (path: string) => scope[path]

describe('sql_exec binding', () => {
  it('binds every reference as a parameter — a hostile value never reaches the text', () => {
    const bound = bindSqlExec('UPDATE t SET name = {{ctx.input.name}} WHERE id = {{ ctx.input.id }};', 'postgresql', resolve)
    expect(bound.query).toBe('UPDATE t SET name = $1 WHERE id = $2')
    expect(bound.params).toEqual(["x'; DROP TABLE t; --", 'u1'])
    expect(bound.refs).toEqual(['ctx.input.name', 'ctx.input.id'])
  })

  it('uses ? for mysql and serializes an object value', () => {
    const bound = bindSqlExec('INSERT INTO t (id, doc) VALUES ({{ctx.input.id}}, {{ctx.input.obj}})', 'mysql', resolve)
    expect(bound.query).toBe('INSERT INTO t (id, doc) VALUES (?, ?)')
    expect(bound.params).toEqual(['u1', '{"a":1}'])
  })

  it('fails on a reference with no value instead of binding NULL', () => {
    expect(() => bindSqlExec('UPDATE t SET name = {{ctx.input.missing}} WHERE id = {{ctx.input.id}}', 'postgresql', resolve)).toThrow(
      /no value for \{\{ctx\.input\.missing\}\}/,
    )
  })

  it('binds an explicit null', () => {
    const bound = bindSqlExec('UPDATE t SET name = {{n}} WHERE id = {{ctx.input.id}}', 'postgresql', (p) => (p === 'n' ? null : resolve(p)))
    expect(bound.params).toEqual([null, 'u1'])
  })

  it('refuses a literal ? against mysql', () => {
    expect(() => bindSqlExec("UPDATE t SET q = 'why?' WHERE id = {{ctx.input.id}}", 'mysql', resolve)).toThrow(/literal "\?"/)
  })
})

describe('sql_exec statement rules', () => {
  it('accepts a plain bound statement, string literals and comments included', () => {
    expect(sqlExecIssues("UPDATE t SET status = 'done; really' /* a; b */ WHERE id = {{ctx.input.id}} -- trailing")).toEqual([])
    expect(sqlExecIssues("DELETE FROM t WHERE note = 'it''s' AND id = {{ctx.input.id}}")).toEqual([])
  })

  it('refuses a reference inside quotes', () => {
    const issues = sqlExecIssues("UPDATE t SET name = '{{ctx.input.name}}' WHERE id = {{ctx.input.id}}")
    expect(issues.join(' ')).toMatch(/inside quotes/)
  })

  it('refuses reads, DDL, several statements and a missing WHERE', () => {
    expect(sqlExecIssues('SELECT 1').join(' ')).toMatch(/INSERT, UPDATE or DELETE/)
    expect(sqlExecIssues('DROP TABLE t').join(' ')).toMatch(/INSERT, UPDATE or DELETE/)
    expect(sqlExecIssues('UPDATE t SET a = 1 WHERE id = 1; DELETE FROM t WHERE id = 2').join(' ')).toMatch(/single statement/)
    expect(sqlExecIssues('UPDATE t SET a = 1').join(' ')).toMatch(/without a WHERE/)
    expect(sqlExecIssues("DELETE FROM t -- where id = 1").join(' ')).toMatch(/without a WHERE/)
    expect(sqlExecIssues('INSERT INTO t (a) VALUES (1)')).toEqual([])
  })

  it('refuses hand-written placeholders and backslashes in strings', () => {
    expect(sqlExecIssues('UPDATE t SET a = $1 WHERE id = 1').join(' ')).toMatch(/\$1-style/)
    expect(sqlExecIssues("UPDATE t SET a = 'it\\'s' WHERE id = 1").join(' ')).toMatch(/backslash/)
  })

  it('is enforced when a graph is saved', () => {
    const run = taskRunSchema.parse({
      kind: 'sql_exec',
      sourceId: '019f4ba4-1cd2-7778-881c-2b21e13b28fb',
      sql: "UPDATE t SET name = '{{ctx.input.input2}}' WHERE k = '{{ctx.input.input1}}'",
    })
    const issues = validateDag([{ id: 'a', needs: [], run } as unknown as TaskSpec])
    expect(issues.map((i) => i.message).join(' ')).toMatch(/inside quotes/)
  })
})
