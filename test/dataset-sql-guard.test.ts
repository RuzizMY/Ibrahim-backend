import { describe, expect, it } from 'vitest'
import { AppError } from '../src/lib/errors.js'
import { assertReadOnlySql, blankLiterals } from '../src/modules/datasets/sql-guard.js'

/**
 * The static read-only check the assistant's `createDataset` runs before a human
 * is asked to approve SQL the model wrote. Not the boundary (query-proxy's
 * read-only transaction is) — the point is that an approver only ever reads a
 * plain SELECT, and a model gets a reason it can act on.
 */

const code = (fn: () => unknown): string => {
  try {
    fn()
  } catch (err) {
    expect(err).toBeInstanceOf(AppError)
    return (err as AppError).code
  }
  throw new Error('expected a refusal')
}

describe('assertReadOnlySql — what passes', () => {
  it.each([
    ['SELECT id, name FROM applications'],
    ['select * from applications order by created_at desc limit 50;'],
    ['WITH recent AS (SELECT * FROM applications) SELECT * FROM recent'],
    ['(SELECT 1)'],
    ["SELECT * FROM t WHERE note = 'please DELETE me; now'"],
    ['SELECT "update", "set" FROM t'],
    ['SELECT start_date, updated_at, created_by FROM t'],
    ['SELECT replace(name, \'a\', \'b\') FROM t'],
    ['SELECT 1 -- DROP TABLE t; trailing comment'],
    ['SELECT /* INSERT; */ 1'],
    ['SELECT * FROM t WHERE id = {{update}}'],
  ])('%s', (sql) => {
    expect(() => assertReadOnlySql(sql, 'postgresql')).not.toThrow()
  })

  it('passes mysql backticks, # comments and backslash escapes', () => {
    expect(() => assertReadOnlySql("SELECT `delete` FROM t WHERE a = 'it\\'s; DROP' # ; drop", 'mysql')).not.toThrow()
  })

  it('passes pg dollar quotes and E-strings, and leaves $1 alone', () => {
    expect(() => assertReadOnlySql("SELECT $$ ; DELETE $$, E'a\\'; b', $1::int", 'postgresql')).not.toThrow()
  })

  it('returns the statement without trailing semicolons', () => {
    expect(assertReadOnlySql('  SELECT 1 ;; ', 'mysql')).toBe('SELECT 1')
  })
})

describe('assertReadOnlySql — what is refused', () => {
  it.each([
    ['', 'empty_query'],
    ['SELECT 1; SELECT 2', 'multi_statement'],
    ["SELECT 1; DELETE FROM t WHERE x = ';'", 'multi_statement'],
    ['DELETE FROM t', 'not_a_select'],
    ['SHOW TABLES', 'not_a_select'],
    ['EXPLAIN ANALYZE SELECT 1', 'not_a_select'],
    ['WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d', 'sql_not_read_only'],
    ['SELECT * INTO new_table FROM t', 'sql_not_read_only'],
    ['SELECT * FROM t FOR UPDATE', 'sql_not_read_only'],
    ['SELECT pg_sleep(10)', 'sql_denied_function'],
    ["SELECT pg_read_file('/etc/passwd')", 'sql_denied_function'],
    ["SELECT * FROM dblink('host=x', 'select 1') AS t(a int)", 'sql_denied_function'],
    ["SELECT set_config('x', 'y', false)", 'sql_denied_function'],
    ["SELECT nextval('seq')", 'sql_denied_function'],
    ["SELECT 'unterminated", 'sql_unterminated'],
    ['SELECT /* open', 'sql_unterminated'],
  ])('%s → %s', (sql, expected) => {
    expect(code(() => assertReadOnlySql(sql, 'postgresql'))).toBe(expected)
  })

  it.each([
    ['SELECT SLEEP(5)', 'sql_denied_function'],
    ['SELECT BENCHMARK(1000000, MD5(1))', 'sql_denied_function'],
    ["SELECT LOAD_FILE('/etc/passwd')", 'sql_denied_function'],
    ["SELECT * FROM t INTO OUTFILE '/tmp/x'", 'sql_not_read_only'],
    ['SELECT * FROM t LOCK IN SHARE MODE', 'sql_not_read_only'],
    ["SELECT GET_LOCK('a', 10)", 'sql_denied_function'],
  ])('mysql: %s → %s', (sql, expected) => {
    expect(code(() => assertReadOnlySql(sql, 'mysql'))).toBe(expected)
  })

  it('does not let a mysql # comment hide a pg statement, or the reverse', () => {
    // `#` is not a comment in postgres, so the DELETE is code there
    expect(code(() => assertReadOnlySql('SELECT 1 # ; DELETE FROM t', 'postgresql'))).toBe('multi_statement')
  })
})

describe('blankLiterals', () => {
  it('keeps offsets: output is exactly as long as the input', () => {
    const sql = "SELECT 'a', \"b\", /* c */ 1 -- d"
    expect(blankLiterals(sql, 'postgresql')).toHaveLength(sql.length)
  })
})
