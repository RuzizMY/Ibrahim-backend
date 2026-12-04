import { doublePrecision, index, jsonb, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core'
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

/**
 * One server the platform was asked to create (or to tear down) in a customer's cloud
 * account. The first cloud WRITE path: every create and every terminate is a request
 * that an admin approves (`approval`), and nothing in the cloud changes before that.
 *
 * status:
 *   pending_create → creating → running            the happy path
 *   pending_create → rejected                      an admin said no; nothing was made
 *   creating       → failed                        the create was refused; cleanup ran
 *   running        → pending_terminate → terminating → terminated
 *   pending_terminate → running                    a teardown was rejected
 *
 * `instance_id` / `security_group_id` name what exists in the cloud; both carry the
 * `ibrahim:managed` tag the role's policy is scoped to, so an orphan is always findable.
 */
export const cloudServers = dbSchema.table(
  'cloud_servers',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    cloudAccountId: uuid('cloud_account_id').notNull(),
    applicationId: uuid('application_id'),
    environmentId: uuid('environment_id'),
    /** the Capacity Report the server was created from, when it was */
    reportId: uuid('report_id'),
    provider: text('provider').notNull(),
    region: text('region').notNull(),
    instanceType: text('instance_type').notNull(),
    name: text('name').notNull(),
    status: text('status').notNull(),
    /** the price catalog entry, read when requested — null when the catalog has none */
    priceId: text('price_id'),
    monthlyUsd: doublePrecision('monthly_usd'),
    instanceId: text('instance_id'),
    securityGroupId: text('security_group_id'),
    publicIp: text('public_ip'),
    /** the infra node the server enrolls as (created when the create is approved) */
    nodeId: uuid('node_id'),
    /** what the last preflight read: quota, usage, offering, network */
    preflight: jsonb('preflight'),
    /** { action, requestedBy, requestedAt, decidedBy?, decidedAt?, decision?, solo? } */
    approval: jsonb('approval'),
    error: text('error'),
    /**
     * docs/PLAN.md §7A N3 — hours the server runs (`{ days, onHour, offHour, timezone }`);
     * null = always on. Written only by an approved `schedule` cost action.
     */
    schedule: jsonb('schedule'),
    /**
     * docs/BARE_HOST.md C1 — `{ preset, harden, ssh: { mode, cidr?, publicKey? } }`, chosen in
     * the wizard and approved with the request; null = a B0 request (no SSH, no preset).
     */
    setup: jsonb('setup'),
    requestedBy: uuid('requested_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('cloud_servers_ws_created_idx').on(t.workspaceId, t.createdAt),
    index('cloud_servers_ws_app_idx').on(t.workspaceId, t.applicationId),
    index('cloud_servers_instance_idx').on(t.cloudAccountId, t.instanceId),
  ],
)
