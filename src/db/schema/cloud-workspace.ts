import { boolean, doublePrecision, index, jsonb, pgSchema, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

// §4.5 all app tables isolated in the `ibrahim` Postgres schema (shared Supabase DB)
const dbSchema = pgSchema('ibrahim')

const createdAt = () => timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow()
const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true, mode: 'string' })
    .notNull()
    .defaultNow()
    .$onUpdateFn(() => new Date().toISOString())

// docs/CLOUD.md Phase 2 — a saved Cloud view: which tab, narrowed to which
// accounts, regions, resource types and tags (environment · application ·
// owner are TAG filters — the platform does not invent an owner model a cloud
// account never told it about). `shared` = visible to the whole workspace;
// otherwise only to its author.
export const cloudSavedViews = dbSchema.table(
  'cloud_saved_views',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    /** overview | architecture | resources | costs | compare */
    tab: text('tab').notNull().default('overview'),
    /** { accountIds, regions, types, tags: [{key, value}], problemsOnly } — validated by the route */
    filters: jsonb('filters').notNull().default({}),
    shared: boolean('shared').notNull().default(true),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('cloud_saved_views_ws_idx').on(t.workspaceId, t.updatedAt),
    uniqueIndex('cloud_saved_views_ws_name_idx').on(t.workspaceId, t.name),
  ],
)

// docs/CLOUD.md Phase 5 — the review state of one recommendation or finding.
// Keyed by a FINGERPRINT the server derives from what the finding is about
// (account · kind · resource), never by a row id the overview would have to
// keep stable: the findings are recomputed on every read, and a state row is
// what survives between reads. No row = `open`. A dismissal can carry an
// expiry, after which the finding counts again — a "not now" that silently
// became "never" is how real waste hides.
export const cloudRecommendationStates = dbSchema.table(
  'cloud_recommendation_states',
  {
    id: uuid('id').primaryKey().$defaultFn(newId),
    workspaceId: uuid('workspace_id').notNull(),
    fingerprint: text('fingerprint').notNull(),
    accountId: uuid('account_id'),
    resourceId: text('resource_id'),
    /** the finding's area or signal kind, kept so a stale row is still legible */
    kind: text('kind').notNull(),
    /** the sentence the decision was made about, as it read at the time */
    title: text('title').notNull(),
    /** open | approved | assigned | dismissed | done */
    state: text('state').notNull().default('open'),
    assigneeId: uuid('assignee_id'),
    note: text('note').notNull().default(''),
    /** dismissed until — null with state=dismissed means "for good" */
    snoozedUntil: timestamp('snoozed_until', { withTimezone: true, mode: 'string' }),
    decidedBy: uuid('decided_by'),
    decidedAt: timestamp('decided_at', { withTimezone: true, mode: 'string' }),
    /** A reviewed change is planned, implemented, then verified — never implied by a dismissal. */
    scheduledFor: timestamp('scheduled_for', { withTimezone: true, mode: 'string' }),
    implementedAt: timestamp('implemented_at', { withTimezone: true, mode: 'string' }),
    verifiedAt: timestamp('verified_at', { withTimezone: true, mode: 'string' }),
    /** Snapshot what was expected and what the provider bill later proved. */
    estimatedMonthlySaving: doublePrecision('estimated_monthly_saving'),
    realizedMonthlySaving: doublePrecision('realized_monthly_saving'),
    savingCurrency: text('saving_currency'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('cloud_rec_states_ws_fp_idx').on(t.workspaceId, t.fingerprint),
    index('cloud_rec_states_ws_state_idx').on(t.workspaceId, t.state),
    index('cloud_rec_states_assignee_idx').on(t.assigneeId),
  ],
)
