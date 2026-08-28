import { index, pgSchema, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

// §4.5 all app tables isolated in the `ibrahim` Postgres schema (shared Supabase DB)
const dbSchema = pgSchema('ibrahim')

// §22.4 SSRF workspace-level allowlist override — hosts here may resolve to
// private ranges (HTTP proxy, webhooks, API builder all consult this table).

export const egressAllowlist = dbSchema.table(
  'egress_allowlist',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    /** hostname (exact, case-insensitive), IP literal, or CIDR block */
    host: text('host').notNull(),
    createdBy: uuid('created_by'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('egress_allowlist_ws_host_idx').on(t.workspaceId, t.host),
    index('egress_allowlist_ws_idx').on(t.workspaceId),
  ],
)
