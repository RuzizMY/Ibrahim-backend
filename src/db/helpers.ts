import { text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { newId } from '../lib/ids.js'

/**
 * Common entity envelope columns (§3.2): id, workspaceId, createdAt, updatedAt, createdBy.
 * Feature schemas spread these into their tables.
 */
export const entityColumns = {
  id: uuid('id').primaryKey().$defaultFn(newId),
  workspaceId: uuid('workspace_id').notNull(),
  createdBy: uuid('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
    .notNull()
    .defaultNow()
    .$onUpdateFn(() => new Date().toISOString()),
}

/** Per-workspace unique, human-readable slug column (§3.1). */
export const slugColumn = () => text('slug').notNull()
