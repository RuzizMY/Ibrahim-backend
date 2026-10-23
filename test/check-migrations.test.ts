import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BASELINE, checkMigrationSql, migrationFiles, splitStatements } from '../scripts/check-migrations.js'

const rules = (sql: string) => checkMigrationSql('t.sql', sql).map((f) => f.rule)

describe('check-migrations', () => {
  it('splits on ; and drizzle breakpoints but not inside strings or dollar quotes', () => {
    const parts = splitStatements(
      `CREATE TABLE a (x text DEFAULT 'a;b');\n--> statement-breakpoint\nDO $$ BEGIN PERFORM 1; END $$;\nSELECT 1`,
    )
    expect(parts).toHaveLength(3)
  })

  it('fails a plain CREATE INDEX on an existing table and the missing lock_timeout', () => {
    expect(rules(`CREATE INDEX "x_idx" ON "ibrahim"."audit_logs" ("created_at");`)).toEqual([
      'index-not-concurrent',
      'lock-timeout',
    ])
  })

  it('allows indexes on a table created in the same file', () => {
    expect(rules(`CREATE TABLE IF NOT EXISTS "ibrahim"."t" (id text);\nCREATE INDEX t_idx ON "ibrahim"."t" (id);`)).toEqual(
      [],
    )
  })

  it('CONCURRENTLY is refused inside drizzle’s transaction', () => {
    expect(rules(`SET LOCAL lock_timeout = '5s';\nCREATE INDEX CONCURRENTLY x ON t (a);`)).toEqual([
      'concurrently-in-transaction',
    ])
  })

  it('a prebuilt-concurrently index passes when it is IF NOT EXISTS', () => {
    expect(
      rules(`-- check-migrations: prebuilt-concurrently\nCREATE INDEX IF NOT EXISTS x ON "ibrahim"."audit_logs" (a);`),
    ).toEqual([])
    expect(rules(`-- check-migrations: prebuilt-concurrently\nCREATE INDEX x ON audit_logs (a);`)).toEqual([
      'index-not-concurrent',
    ])
  })

  it('flags NOT NULL without default, volatile defaults, SET NOT NULL, type changes, validated constraints, drops', () => {
    const sql = [
      `SET LOCAL lock_timeout = '5s'`,
      `ALTER TABLE "ibrahim"."users" ADD COLUMN "a" text NOT NULL`,
      `ALTER TABLE users ADD COLUMN b uuid DEFAULT gen_random_uuid()`,
      `ALTER TABLE users ALTER COLUMN c SET NOT NULL`,
      `ALTER TABLE users ALTER COLUMN d TYPE bigint`,
      `ALTER TABLE users ADD CONSTRAINT fk FOREIGN KEY (w) REFERENCES workspaces(id)`,
      `ALTER TABLE users DROP COLUMN e`,
      `DROP TABLE old_things`,
    ].join(';\n')
    expect(rules(sql)).toEqual([
      'add-column-not-null',
      'volatile-default',
      'set-not-null',
      'alter-column-type',
      'constraint-not-valid',
      'destructive',
      'destructive',
    ])
  })

  it('passes the safe shapes', () => {
    const sql = [
      `SET LOCAL lock_timeout = '5s'`,
      `ALTER TABLE "ibrahim"."pipeline_runs" ADD COLUMN IF NOT EXISTS "environment" text`,
      `ALTER TABLE users ADD COLUMN f boolean NOT NULL DEFAULT false`,
      `ALTER TABLE users ADD CONSTRAINT fk FOREIGN KEY (w) REFERENCES workspaces(id) NOT VALID`,
      `ALTER TABLE users VALIDATE CONSTRAINT fk`,
    ].join(';\n')
    expect(rules(sql)).toEqual([])
  })

  it('honours allow / allow-file directives', () => {
    expect(rules(`SET LOCAL lock_timeout = '1s';\n-- check-migrations: allow destructive\nDROP TABLE x;`)).toEqual([])
    expect(rules(`-- check-migrations: allow-file lock-timeout destructive\nALTER TABLE x DROP COLUMN y;`)).toEqual([])
  })

  it('only migrations after the baseline are checked by default', () => {
    const dir = join(process.cwd(), 'drizzle')
    const files = migrationFiles(dir, BASELINE)
    expect(files.every((f) => Number(f.slice(0, 4)) > BASELINE)).toBe(true)
    // the baseline file itself exists and is out of scope
    expect(readFileSync(join(dir, migrationFiles(dir, null).find((f) => f.startsWith(String(BASELINE).padStart(4, '0')))!), 'utf8')).toBeTruthy()
  })
})
