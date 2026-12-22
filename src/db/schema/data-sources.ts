import { customType, index, integer, jsonb, pgEnum, pgSchema, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

// §4.5 all app tables isolated in the `ibrahim` Postgres schema (shared Supabase DB)
const dbSchema = pgSchema('ibrahim')

// §5.4 connector + vault tables

const id = () => uuid('id').primaryKey().$defaultFn(newId)
const createdAt = () => timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow()
const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true, mode: 'string' })
    .notNull()
    .defaultNow()
    .$onUpdateFn(() => new Date().toISOString())

const bytea = customType<{ data: Buffer }>({
  dataType: () => 'bytea',
})

export const dataSourceStatusEnum = dbSchema.enum('data_source_status', ['connected', 'error', 'unknown'])

export const dataSources = dbSchema.table(
  'data_sources',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    type: text('type').notNull(),
    category: text('category').notNull(), // data | notification | git — derived from type
    config: jsonb('config').notNull().default({}), // non-secret fields ONLY (§3.3)
    status: dataSourceStatusEnum('status').notNull().default('unknown'),
    statusMessage: text('status_message'),
    lastCheckedAt: timestamp('last_checked_at', { withTimezone: true, mode: 'string' }),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('data_sources_ws_slug_idx').on(t.workspaceId, t.slug),
    index('data_sources_ws_created_idx').on(t.workspaceId, t.createdAt),
  ],
)

// §3.3 / §22.1 secrets vault — ciphertext is an AES-256-GCM envelope
// (per-secret data key wrapped by a versioned master key); plaintext never stored
export const secrets = dbSchema.table(
  'secrets',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    ownerType: text('owner_type').notNull(), // 'data_source' | 'pipeline' | ... (§13.4 reuses)
    ownerId: uuid('owner_id').notNull(),
    key: text('key').notNull(), // e.g. 'password', 'apiKey'
    ciphertext: bytea('ciphertext').notNull(),
    keyVersion: integer('key_version').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('secrets_owner_key_idx').on(t.ownerType, t.ownerId, t.key),
    index('secrets_ws_idx').on(t.workspaceId),
  ],
)
