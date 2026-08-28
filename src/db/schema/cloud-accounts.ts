import { index, jsonb, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

// §4.5 all app tables isolated in the `ibrahim` Postgres schema (shared Supabase DB)
const dbSchema = pgSchema('ibrahim')

// §14.2 cloud provider accounts. Non-secret config is jsonb here; credential
// material lives in the vault under (ownerType 'cloud', accountId, key) and is
// NEVER stored in this table. `provider` is immutable after create.

const id = () => uuid('id').primaryKey().$defaultFn(newId)
const createdAt = () => timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow()
const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true, mode: 'string' })
    .notNull()
    .defaultNow()
    .$onUpdateFn(() => new Date().toISOString())

export const cloudAccountStatusEnum = dbSchema.enum('cloud_account_status', ['connected', 'error', 'unknown'])

export const cloudAccounts = dbSchema.table(
  'cloud_accounts',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    provider: text('provider').notNull(), // aws | gcp | azure | digitalocean | linode | cloudflare
    config: jsonb('config').notNull().default({}), // non-secret fields ONLY (§3.3)
    status: cloudAccountStatusEnum('status').notNull().default('unknown'),
    statusMessage: text('status_message'),
    lastCheckedAt: timestamp('last_checked_at', { withTimezone: true, mode: 'string' }),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('cloud_accounts_ws_created_idx').on(t.workspaceId, t.createdAt)],
)
