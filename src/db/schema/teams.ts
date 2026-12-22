import { sql } from 'drizzle-orm'
import { boolean, index, integer, jsonb, pgSchema, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

/**
 * docs/TEAMS.md — teams, module access, ownership, per-object grants, on-call.
 *
 * Three concepts kept apart (§3): a TEAM is who belongs together and grants
 * nothing by itself; a GRANT is what someone may use, and only matters where a
 * module (or an object) has been restricted; an OWNER is who is responsible,
 * and never hides anything from anyone.
 *
 * `module`, `level`, `subject_kind` and `resource_type` are text, validated by
 * the app (`src/lib/modules.ts`), so adding a module is a code change and never
 * a migration — the `platform` viz-type precedent.
 */

const dbSchema = pgSchema('ibrahim')

const id = () => uuid('id').primaryKey().$defaultFn(newId)
const createdAt = () => timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow()
const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true, mode: 'string' })
    .notNull()
    .defaultNow()
    .$onUpdateFn(() => new Date().toISOString())

export const teams = dbSchema.table(
  'teams',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    /** 'manual' | 'scim' — a synced team's membership belongs to the identity provider (TM4) */
    source: text('source').notNull().default('manual'),
    /** the identity provider's group id for a synced team */
    externalId: text('external_id'),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('teams_ws_slug_idx').on(t.workspaceId, t.slug),
    uniqueIndex('teams_ws_external_idx').on(t.workspaceId, t.externalId).where(sql`${t.externalId} IS NOT NULL`),
  ],
)

export const teamMembers = dbSchema.table(
  'team_members',
  {
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    userId: uuid('user_id').notNull(),
    /** 'maintainer' | 'member' */
    teamRole: text('team_role').notNull().default('member'),
    addedBy: uuid('added_by'),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.userId] }), index('team_members_user_idx').on(t.userId)],
)

/** Which modules are restricted at all. An absent row is an OPEN module (D2). */
export const moduleSettings = dbSchema.table(
  'module_settings',
  {
    workspaceId: uuid('workspace_id').notNull(),
    module: text('module').notNull(),
    restricted: boolean('restricted').notNull().default(false),
    updatedBy: uuid('updated_by'),
    updatedAt: updatedAt(),
  },
  (t) => [primaryKey({ columns: [t.workspaceId, t.module] })],
)

/** Who may use a restricted module, and how far. Grants only widen, within the role ceiling (D1). */
export const moduleGrants = dbSchema.table(
  'module_grants',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    /** 'team' | 'user' */
    subjectKind: text('subject_kind').notNull(),
    subjectId: uuid('subject_id').notNull(),
    module: text('module').notNull(),
    /** 'view' | 'operate' | 'manage' */
    level: text('level').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('module_grants_subject_idx').on(t.workspaceId, t.subjectKind, t.subjectId, t.module),
    index('module_grants_ws_module_idx').on(t.workspaceId, t.module),
  ],
)

/** One owning team per object. Ownership is not access (§3). */
export const resourceOwners = dbSchema.table(
  'resource_owners',
  {
    workspaceId: uuid('workspace_id').notNull(),
    resourceType: text('resource_type').notNull(),
    resourceId: text('resource_id').notNull(),
    teamId: uuid('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.resourceType, t.resourceId] }),
    index('resource_owners_team_idx').on(t.teamId),
  ],
)

/**
 * TM3 — per-object access. An object with NO rows is open to whoever the module
 * lets in (the dashboard-grant rule); the first row restricts it to its grantees.
 */
export const resourceGrants = dbSchema.table(
  'resource_grants',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    resourceType: text('resource_type').notNull(),
    resourceId: text('resource_id').notNull(),
    subjectKind: text('subject_kind').notNull(),
    subjectId: uuid('subject_id').notNull(),
    level: text('level').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'string' }),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('resource_grants_subject_idx').on(
      t.workspaceId,
      t.resourceType,
      t.resourceId,
      t.subjectKind,
      t.subjectId,
    ),
    index('resource_grants_ws_type_idx').on(t.workspaceId, t.resourceType),
  ],
)

/**
 * TM4 — one rotation per team. Who is on call is COMPUTED from the rotation,
 * the start and the hand-off interval, with overrides on top; nothing is stored
 * per shift, so a schedule never needs a sweep to stay current.
 */
export const teamOncallSchedules = dbSchema.table(
  'team_oncall_schedules',
  {
    teamId: uuid('team_id')
      .primaryKey()
      .references(() => teams.id, { onDelete: 'cascade' }),
    workspaceId: uuid('workspace_id').notNull(),
    /** ordered user ids — each must be a member of the team */
    rotation: uuid('rotation').array().notNull().default(sql`'{}'::uuid[]`),
    handoffHours: integer('handoff_hours').notNull().default(168),
    startsAt: timestamp('starts_at', { withTimezone: true, mode: 'string' }).notNull(),
    /** `{ userId, from, to }[]` — a covered shift; the latest-starting override wins */
    overrides: jsonb('overrides').notNull().default([]),
    updatedBy: uuid('updated_by'),
    updatedAt: updatedAt(),
  },
  (t) => [index('team_oncall_ws_idx').on(t.workspaceId)],
)
