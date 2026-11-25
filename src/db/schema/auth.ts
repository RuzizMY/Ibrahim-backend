import { index, jsonb, pgEnum, pgSchema, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

// §4.5 all app tables isolated in the `ibrahim` Postgres schema (shared Supabase DB)
const dbSchema = pgSchema('ibrahim')

// §4.5 platform DB tables

export const roleEnum = dbSchema.enum('workspace_role', ['owner', 'admin', 'editor', 'viewer'])

const id = () => uuid('id').primaryKey().$defaultFn(newId)
const createdAt = () => timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow()

export const users = dbSchema.table('users', {
  id: id(),
  email: text('email').notNull().unique(),
  passwordHash: text('password_hash'), // null for OIDC-only accounts
  name: text('name').notNull(),
  avatarUrl: text('avatar_url'),
  preferences: jsonb('preferences').notNull().default({}),
  /**
   * docs/TEAMS.md TM4 — set on a team's SERVICE ACCOUNT: a user row that cannot
   * sign in (no password, an `.invalid` address no identity provider issues),
   * exists so a team-owned API token has an owner that outlives any one person.
   */
  serviceTeamId: uuid('service_team_id'),
  createdAt: createdAt(),
})

export const oauthAccounts = dbSchema.table(
  'oauth_accounts',
  {
    provider: text('provider').notNull(),
    providerUserId: text('provider_user_id').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.provider, t.providerUserId] })],
)

export const workspaces = dbSchema.table('workspaces', {
  id: id(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  createdAt: createdAt(),
})

export const workspaceMembers = dbSchema.table(
  'workspace_members',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: roleEnum('role').notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.userId] })],
)

export const apiTokens = dbSchema.table(
  'api_tokens',
  {
    id: id(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    tokenHash: text('token_hash').notNull(),
    scopes: text('scopes').array().notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true, mode: 'string' }),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'string' }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('api_tokens_hash_idx').on(t.tokenHash)],
)

// §22.10: append-only — application code must never UPDATE or DELETE this table
export const auditLogs = dbSchema.table(
  'audit_logs',
  {
    // monthly RANGE partitions on created_at (migration 0104) → the PK carries the partition key
    id: uuid('id').notNull().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    actorId: uuid('actor_id'),
    action: text('action').notNull(),
    resourceType: text('resource_type').notNull(),
    resourceId: text('resource_id'),
    metadata: jsonb('metadata'),
    ip: text('ip'),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.id, t.createdAt] }),
    index('audit_logs_ws_created_idx').on(t.workspaceId, t.createdAt),
    // P1 retention sweep — oldest rows across every workspace
    index('audit_logs_created_idx').on(t.createdAt),
  ],
)
