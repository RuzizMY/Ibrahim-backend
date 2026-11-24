import { and, count as countFn, eq, type InferInsertModel, type InferSelectModel, type SQL } from 'drizzle-orm'
import type { PgColumn, PgTable, SelectedFields } from 'drizzle-orm/pg-core'
import { errors } from '../lib/errors.js'
import { db } from './index.js'

/**
 * The scoped data-access layer (docs/PLAN.md §4.3, Step 1.2).
 *
 * `forWorkspace(wsId)` hands out query helpers for tables that carry a
 * `workspace_id` column, and every one of them is pinned to that workspace:
 * select / update / delete always AND `workspace_id = $ws` into the WHERE, insert
 * always SETS it (whatever the caller passed), and update can never move a row to
 * another workspace. A table without `workspace_id` is refused — by the type, and
 * again at runtime for a caller that cast its way past the type.
 *
 * It is a layer, not a wall: it lives in the same process as the bug, so a raw
 * `db` query can still leak. That is why raw `db` is banned in module code by the
 * `no-restricted-imports` lint rule (Step 1.3) and why the cross-tenant route
 * suite (`test/cross-tenant.test.ts`) stays as the net under it.
 *
 *   const s = scopedDb(req)
 *   const [target] = await s.select(deployTargets, eq(deployTargets.id, id))
 *   await s.update(deployTargets, { name }, eq(deployTargets.id, id))
 *
 * For a query the helpers cannot express (a join, a subquery) use `s.where(t, …)`
 * with `s.exec`: it returns the workspace condition for that table AND'd with yours,
 * so the scope is still written for you — but a join must scope EVERY workspace
 * table it reads.
 */

/** Anything with a `workspace_id` column — the only tables this layer will touch. */
export type WorkspaceTable = PgTable & { workspaceId: PgColumn }

/** `db` itself or the `tx` a `db.transaction` callback receives. */
export type Executor = typeof db | Parameters<Parameters<(typeof db)['transaction']>[0]>[0]

/**
 * What an insert may carry: everything but the workspace, which the layer sets.
 * (A key-remapping mapped type, not `Omit`: `Omit` over drizzle's insert model
 * drops every optional column.)
 */
export type ScopedInsert<T extends WorkspaceTable> = {
  [K in keyof InferInsertModel<T> as K extends 'workspaceId' ? never : K]: InferInsertModel<T>[K]
}
/** What an update may change: never the workspace. */
export type ScopedSet<T extends WorkspaceTable> = Partial<ScopedInsert<T>>

function assertWorkspaceTable(table: PgTable): asserts table is WorkspaceTable {
  if (!(table as unknown as { workspaceId?: unknown }).workspaceId) {
    throw new Error('forWorkspace: this table has no workspace_id column and is not reachable through the scoped layer')
  }
}

export class ScopedDb {
  constructor(
    readonly workspaceId: string,
    /** The executor underneath — for a statement on a table WITHOUT workspace_id inside a scoped transaction. */
    readonly exec: Executor = db,
  ) {
    if (!workspaceId) throw new Error('forWorkspace: a workspace id is required')
  }

  private scope(table: WorkspaceTable, extra?: SQL): SQL {
    assertWorkspaceTable(table)
    return and(eq(table.workspaceId, this.workspaceId), extra)!
  }

  /** The workspace condition for `table`, AND'd with yours — for joins and subqueries. */
  where(table: WorkspaceTable, ...conds: Array<SQL | undefined>): SQL {
    return this.scope(table, conds.length ? and(...conds) : undefined)
  }

  /** Every column of the rows matching `where`, in this workspace. Chain `.orderBy/.limit/.offset`. */
  select<T extends WorkspaceTable>(table: T, where?: SQL) {
    return this.exec.select().from(table).where(this.scope(table, where))
  }

  /** The chosen columns of the rows matching `where`, in this workspace. */
  pick<T extends WorkspaceTable, F extends SelectedFields>(fields: F, table: T, where?: SQL) {
    return this.exec.select(fields).from(table).where(this.scope(table, where))
  }

  /** The first matching row, or `undefined`. */
  async first<T extends WorkspaceTable>(table: T, where?: SQL): Promise<InferSelectModel<T> | undefined> {
    const rows = (await this.exec.select().from(table).where(this.scope(table, where)).limit(1)) as InferSelectModel<T>[]
    return rows[0]
  }

  /** The first matching row, or a 404 naming `resource`. */
  async get<T extends WorkspaceTable>(table: T, where: SQL, resource: string, id?: string): Promise<InferSelectModel<T>> {
    const row = await this.first(table, where)
    if (!row) throw errors.notFound(resource, id)
    return row
  }

  async count(table: WorkspaceTable, where?: SQL): Promise<number> {
    const [row] = await this.exec.select({ n: countFn() }).from(table).where(this.scope(table, where))
    return Number(row?.n ?? 0)
  }

  /** Insert with `workspace_id` set to this workspace — a value the caller passed is overwritten. */
  insert<T extends WorkspaceTable>(table: T, values: ScopedInsert<T> | ScopedInsert<T>[]) {
    assertWorkspaceTable(table)
    const pin = (v: ScopedInsert<T>) => ({ ...v, workspaceId: this.workspaceId })
    return this.exec.insert(table).values((Array.isArray(values) ? values.map(pin) : pin(values)) as never)
  }

  /** Update rows matching `where` in this workspace. A `workspaceId` in `set` is dropped. */
  update<T extends WorkspaceTable>(table: T, set: ScopedSet<T>, where: SQL) {
    const clean = { ...(set as Record<string, unknown>) }
    delete clean.workspaceId
    return this.exec
      .update(table)
      .set(clean as never)
      .where(this.scope(table, where))
  }

  /** Delete rows matching `where` in this workspace. `where` is required: no accidental wipe. */
  delete<T extends WorkspaceTable>(table: T, where: SQL) {
    return this.exec.delete(table).where(this.scope(table, where))
  }

  /** Run `fn` in a transaction with a scoped layer bound to it. */
  transaction<R>(fn: (s: ScopedDb) => Promise<R>): Promise<R> {
    return (this.exec as typeof db).transaction((tx) => fn(new ScopedDb(this.workspaceId, tx)))
  }
}

export type Scoped = ScopedDb

export function forWorkspace(workspaceId: string, exec: Executor = db): ScopedDb {
  return new ScopedDb(workspaceId, exec)
}

/**
 * The scoped layer for a request's workspace. Throws `workspace_required` when the
 * request carries none — every route reaching for workspace data needs one, and
 * `requireRole` has already checked membership by the time a handler runs.
 */
export function scopedDb(req: { workspaceId: string | null }, exec: Executor = db): ScopedDb {
  if (!req.workspaceId) throw errors.badRequest('workspace_required', 'X-Workspace-Id header is required')
  return new ScopedDb(req.workspaceId, exec)
}
