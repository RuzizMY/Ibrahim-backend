import { z } from 'zod'

/**
 * Connector type registry (§5.1). Config schemas must match frontend
 * `DEFAULT_FORMS` exactly — non-secret fields only; secret fields are declared
 * separately and stored in the vault. All config values normalize to strings
 * (spec: `config: Record<string, string>`).
 */

export type ConnectorCategory = 'data' | 'notification' | 'git' | 'integration' | 'tracker'

const str = (dflt = '') => z.string().default(dflt)
/** boolean-ish field normalized to 'true' | 'false' */
const boolStr = (dflt: 'true' | 'false') =>
  z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .default(dflt)
    .transform(String)
const portStr = (dflt: string) =>
  z
    .union([z.string().regex(/^\d+$/, 'port must be numeric'), z.number().int()])
    .default(dflt)
    .transform(String)

export interface ConnectorSpec {
  category: ConnectorCategory
  config: z.ZodType<Record<string, string>, z.ZodTypeDef, unknown>
  secretKeys: readonly string[]
  /** drivers land in later plans for extensible types */
  hasDriver: boolean
}

/** open config for registered-but-driverless types (slack etc. — drivers in later plans) */
const passthroughConfig = z.record(z.string()).default({})
/** a JSON object carried in a string — connector config is flat strings */
const jsonObjectStr = (name: string) =>
  z
    .string()
    .max(20_000)
    .default('')
    .refine((s) => {
      if (!s) return true
      try {
        const v = JSON.parse(s)
        return !!v && typeof v === 'object' && !Array.isArray(v)
      } catch {
        return false
      }
    }, `${name} must be a JSON object`)

/** shared by `postgresql` and the connectors that speak its wire protocol */
const pgWireConfig = (port: string, sslMode: 'prefer' | 'require') =>
  z
    .object({
      host: z.string().min(1),
      port: portStr(port),
      database: z.string().min(1),
      username: z.string().min(1),
      sslMode: z.enum(['disable', 'allow', 'prefer', 'require', 'verify-full']).default(sslMode),
    })
    .strict()

/** shared by `mysql` and the connectors that speak its wire protocol */
const mysqlWireConfig = z
  .object({
    host: z.string().min(1),
    port: portStr('3306'),
    database: z.string().min(1),
    username: z.string().min(1),
    ssl: boolStr('false'),
  })
  .strict()

/** Firebird, and SQL Account which is a Firebird database under another name */
const firebirdConfig = z
  .object({
    host: z.string().min(1),
    port: portStr('3050'),
    /** a path on the SERVER (`C:\\eStream\\SQLAccounting\\DB\\ACC-0001.FDB`) or an alias from its databases.conf */
    database: z.string().min(1),
    username: str('SYSDBA'),
    charset: str('UTF8'),
  })
  .strict()

export const CONNECTOR_REGISTRY: Record<string, ConnectorSpec> = {
  elasticsearch: {
    category: 'data',
    config: z
      .object({
        url: z.string().url(),
        username: str(),
        indexPrefix: str(),
        sslVerify: boolStr('true'),
      })
      .strict(),
    secretKeys: ['password', 'apiKey'],
    hasDriver: true,
  },
  postgresql: {
    category: 'data',
    config: pgWireConfig('5432', 'prefer'),
    secretKeys: ['password'],
    hasDriver: true,
  },
  mysql: {
    category: 'data',
    config: mysqlWireConfig,
    secretKeys: ['password'],
    hasDriver: true,
  },
  /**
   * Wire-compatible engines. Each is a name and a default port over a driver
   * that already exists — the pool reports the base kind and `SQL_SOURCE_DIALECTS`
   * maps the dialect, so nothing downstream learns a new type.
   */
  mariadb: {
    category: 'data',
    config: mysqlWireConfig,
    secretKeys: ['password'],
    hasDriver: true,
  },
  cockroachdb: {
    category: 'data',
    config: pgWireConfig('26257', 'require'),
    secretKeys: ['password'],
    hasDriver: true,
  },
  timescaledb: {
    category: 'data',
    config: pgWireConfig('5432', 'prefer'),
    secretKeys: ['password'],
    hasDriver: true,
  },
  /**
   * Engines with a SQL of their own. They are queried read-only and
   * introspected (`READONLY_SQL_ENGINES`), but are NOT in `SQL_SOURCE_DIALECTS`:
   * every compiler behind that map — datasets, analytics, the API builder, the
   * app installer — writes Postgres or MySQL, and none of them is true here.
   */
  mssql: {
    category: 'data',
    config: z
      .object({
        host: z.string().min(1),
        port: portStr('1433'),
        database: z.string().min(1),
        username: z.string().min(1),
        encrypt: boolStr('true'),
        /** a self-signed certificate — the default on an on-premises SQL Server */
        trustServerCertificate: boolStr('false'),
      })
      .strict(),
    secretKeys: ['password'],
    hasDriver: true,
  },
  oracle: {
    category: 'data',
    config: z
      .object({
        host: z.string().min(1),
        port: portStr('1521'),
        /** the service name (`ORCLPDB1`, `FREEPDB1`), not a SID */
        serviceName: z.string().min(1),
        username: z.string().min(1),
      })
      .strict(),
    secretKeys: ['password'],
    hasDriver: true,
  },
  firebird: {
    category: 'data',
    config: firebirdConfig,
    secretKeys: ['password'],
    hasDriver: true,
  },
  /** SQL Account (E Stream) keeps each company in a Firebird `.FDB` file. */
  sql_account: {
    category: 'data',
    config: firebirdConfig,
    secretKeys: ['password'],
    hasDriver: true,
  },
  mongodb: {
    category: 'data',
    config: z
      .object({
        // Optional: blank means "the database named in the connection URI" (mongodb://…/<db>).
        database: str(),
        authSource: str('admin'),
        username: str(),
        ssl: boolStr('false'),
      })
      .strict(),
    secretKeys: ['uri', 'password'],
    hasDriver: true,
  },
  bearer: {
    category: 'data',
    config: z
      .object({
        name: str(),
        baseUrl: z.string().url(),
        headerName: str('Authorization'),
        prefix: str('Bearer'),
      })
      .strict(),
    // `signingSecret` (optional) — HMAC key for X-Ibrahim-Signature when this source is
    // an alert channel / webhook target (src/lib/webhook-signing.ts)
    secretKeys: ['token', 'signingSecret'],
    hasDriver: true,
  },
  aws_s3: {
    category: 'data',
    config: z
      .object({
        bucket: z.string().min(1),
        region: str('us-east-1'),
        prefix: str(),
        endpoint: str(),
        forcePathStyle: boolStr('false'),
      })
      .strict(),
    secretKeys: ['accessKeyId', 'secretAccessKey', 'sessionToken'],
    hasDriver: false,
  },
  cloudflare_r2: {
    category: 'data',
    config: z
      .object({
        accountId: z.string().min(1),
        bucket: z.string().min(1),
        prefix: str(),
        endpoint: str(),
        // the settings form shows both for every object store; .strict() refused them
        region: str('auto'),
        forcePathStyle: boolStr('true'),
      })
      .strict(),
    secretKeys: ['accessKeyId', 'secretAccessKey'],
    hasDriver: false,
  },
  minio: {
    category: 'data',
    config: z
      .object({
        endpoint: z.string().url(),
        bucket: z.string().min(1),
        region: str('us-east-1'),
        prefix: str(),
        forcePathStyle: boolStr('true'),
        sslVerify: boolStr('true'),
      })
      .strict(),
    secretKeys: ['accessKeyId', 'secretAccessKey'],
    hasDriver: false,
  },
  /**
   * Supabase as a SQL source. Supabase IS Postgres, so this type carries no
   * second driver, no second dialect and no second pool kind: `pools.ts` builds
   * a postgres-js client and reports `kind: 'postgresql'`, which is what lets
   * the query proxy, datasets, analytics, deployed endpoints and state-machine
   * actions work here without any of them knowing this type exists.
   *
   * `connectionMode` decides which credential is read, and it is the FORM's
   * answer rather than an inference: `url` is the connection string Supabase
   * prints — the only shape carrying a pooler host, since the pooler's region
   * cannot be derived from `projectUrl` — and `fields` is host/username plus a
   * password, defaulting to the direct host derived from the project ref. An
   * inferred precedence ("a stored URL wins") is what made this confusing and is
   * also a live hazard: a connection string left in the vault from an earlier
   * attempt would silently outrank the host somebody is editing now. Absent, it
   * still reads that way, so nothing stored before this changes meaning.
   *
   * `anonKey`/`serviceRoleKey` are stored for the PostgREST, auth and storage
   * surfaces; nothing queries with them, because a second read path to the same
   * database is a second set of rules to keep in step.
   */
  supabase: {
    category: 'data',
    config: z
      .object({
        projectUrl: z.string().url(),
        /** which credential to read; absent = whichever is stored, URL first */
        connectionMode: z.enum(['url', 'fields']).optional(),
        /** blank = derived as `db.<ref>.supabase.co` (direct; IPv6-only on new projects) */
        host: str(),
        port: portStr('5432'),
        database: str('postgres'),
        /** blank = `postgres`, or `postgres.<ref>` when the host is a pooler */
        username: str(),
        sslMode: z.enum(['disable', 'allow', 'prefer', 'require', 'verify-full']).default('require'),
      })
      .strict(),
    secretKeys: ['anonKey', 'serviceRoleKey', 'databaseUrl', 'password'],
    hasDriver: true,
  },
  /**
   * Google Drive / Sheets as a dataset source. The credential is a
   * service-account key: no OAuth redirect, no refresh token, and a token can
   * be minted on a schedule with nobody there to consent — consent was the file
   * being shared with `clientEmail`, once, by a human. `clientEmail` is config
   * rather than a secret because it is the address a user has to share TO, so
   * hiding it would hide the setup step.
   */
  google_drive: {
    category: 'data',
    config: z
      .object({
        clientEmail: str(),
        projectId: str(),
        /** optional: the folder the file picker starts in */
        folderId: str(),
      })
      .strict(),
    secretKeys: ['serviceAccountJson'],
    hasDriver: true,
  },
  telegram: {
    category: 'notification',
    config: z
      .object({
        chatId: str(),
        parseMode: z.enum(['HTML', 'MarkdownV2', 'none']).default('HTML'),
        webhookUrl: str(),
      })
      .strict(),
    // `webhookSecretToken` is the value passed to Telegram's setWebhook
    // `secret_token`; PLAN_10 Phase 8 verifies the header it echoes back
    secretKeys: ['botToken', 'webhookSecretToken'],
    hasDriver: true,
  },
  email_smtp: {
    category: 'notification',
    config: z
      .object({
        host: z.string().min(1),
        port: portStr('587'),
        username: str(),
        /** implicit TLS (port 465). false = plain + STARTTLS upgrade */
        secure: boolStr('false'),
        rejectUnauthorized: boolStr('true'),
        fromEmail: z.string().email(),
        fromName: str(),
        /** default recipients, comma-separated — overridable per send */
        toEmail: str(),
      })
      .strict(),
    secretKeys: ['password'],
    hasDriver: true,
  },
  resend: {
    category: 'notification',
    config: z
      .object({
        fromEmail: z.string().email(),
        fromName: str(),
        toEmail: str(),
        replyTo: str(),
      })
      .strict(),
    secretKeys: ['apiKey'],
    hasDriver: true,
  },
  // TRACKER_SYNC.md — external issue trackers a case can be mirrored into. One
  // connector per Jira site; Cloud and Data Center differ in auth, REST version and
  // rich-text format, so `deployment` is the form's answer rather than a guess from
  // the hostname (a Data Center site can live on any host). `priorityP1..P4` are
  // Jira priority ids — config is flat strings, so the map is four fields.
  jira: {
    category: 'tracker',
    config: z
      .object({
        deployment: z.enum(['cloud', 'datacenter']).default('cloud'),
        siteUrl: z
          .string()
          .url()
          .transform((u) => u.replace(/\/+$/, '')),
        /** Cloud only: the account the API token belongs to (basic auth user) */
        email: str(),
        /**
         * docs/CONNECT_APPS.md §4.3 — set by "Connect with Jira" (OAuth 3LO): the site's
         * Atlassian cloud id. Calls then go through api.atlassian.com with a refreshed
         * bearer token instead of email + API token; `siteUrl` stays for links.
         */
        cloudId: str(),
        siteName: str(),
        connectedVia: str(),
        defaultProjectKey: str(),
        defaultIssueTypeId: str(),
        priorityP1: str(),
        priorityP2: str(),
        priorityP3: str(),
        priorityP4: str(),
        sync: jsonObjectStr('sync'),
      })
      .strict()
      .superRefine((c, ctx) => {
        if (c.deployment === 'cloud' && !c.siteUrl.startsWith('https://')) {
          ctx.addIssue({ code: 'custom', path: ['siteUrl'], message: 'a Jira Cloud site URL must be https' })
        }
        if (c.deployment === 'cloud' && !c.email && !c.cloudId) {
          ctx.addIssue({ code: 'custom', path: ['email'], message: 'Jira Cloud authenticates as email + API token' })
        }
      }),
    // `apiToken` for Cloud (basic auth), `personalAccessToken` for Data Center (bearer)
    // `webhookToken` is the door's path token, `webhookSecret` the HMAC key (TRACKER_SYNC §5.1)
    secretKeys: ['apiToken', 'personalAccessToken', 'webhookToken', 'webhookSecret'],
    hasDriver: true,
  },
  // NOTION.md §4 — one connector per Notion internal integration (so per Notion
  // workspace). The integration reaches only what was shared with it. `roles` is a
  // JSON object in a string — data source id → which property plays which role —
  // because config is flat strings; the tracker module validates its content
  // against the live schema when it is saved (`PUT /trackers/:id/targets/settings`).
  // `priorityP1..P4` are option names (or ids) of the priority property.
  notion: {
    category: 'tracker',
    config: z
      .object({
        defaultDataSourceId: str(),
        roles: jsonObjectStr('roles'),
        sync: jsonObjectStr('sync'),
        /** NOTION.md §8 — where a postmortem is published: a page (it becomes a sub-page) or a database */
        postmortemParent: z.string().max(500).default(''),
        postmortemParentKind: z.enum(['page', 'data_source']).default('page'),
        postmortemIncludeNotes: boolStr('false'),
        postmortemIncludeCustomer: boolStr('false'),
        /** docs/CONNECT_APPS.md §4.4 — set by "Connect with Notion": the Notion workspace the bot lives in */
        notionWorkspaceId: str(),
        workspaceName: str(),
        botId: str(),
        connectedVia: str(),
        priorityP1: str(),
        priorityP2: str(),
        priorityP3: str(),
        priorityP4: str(),
      })
      .strict(),
    secretKeys: ['integrationToken', 'webhookToken', 'webhookSecret'],
    hasDriver: true,
  },
  // CLICKUP.md §3 — one connector per ClickUp workspace ("team"). `teamId` may stay
  // blank while the token sees exactly one. `caseLinkFields` is list id → URL
  // custom field id as a JSON string, written through the tracker settings route.
  // `priorityP1..P4` are ClickUp's fixed priority ids (1 Urgent … 4 Low); blank
  // means the obvious P1→1 … P4→4.
  clickup: {
    category: 'tracker',
    config: z
      .object({
        teamId: z.string().regex(/^\d{0,30}$/, 'a ClickUp workspace id is numeric').default(''),
        defaultListId: z.string().regex(/^\d{0,30}$/, 'a ClickUp list id is numeric').default(''),
        caseLinkFields: jsonObjectStr('caseLinkFields'),
        sync: jsonObjectStr('sync'),
        /** the webhook we registered through ClickUp's API — what Re-register deletes first */
        webhookId: str(),
        /** docs/CONNECT_APPS.md §4.5 — set by "Connect with ClickUp" */
        workspaceName: str(),
        connectedVia: str(),
        priorityP1: str(),
        priorityP2: str(),
        priorityP3: str(),
        priorityP4: str(),
      })
      .strict(),
    secretKeys: ['apiToken', 'webhookToken', 'webhookSecret'],
    hasDriver: true,
  },
  // extensible types (§5.1) — accepted by CRUD now, drivers in later plans
  // `signingSecret` authenticates Slack's inbound events (PLAN_10 Phase 8)
  slack: { category: 'notification', config: passthroughConfig, secretKeys: ['webhookUrl', 'botToken', 'signingSecret'], hasDriver: false },
  pagerduty: { category: 'notification', config: passthroughConfig, secretKeys: ['routingKey'], hasDriver: false },
  github: { category: 'git', config: passthroughConfig, secretKeys: ['token'], hasDriver: false },
  gitlab: { category: 'git', config: passthroughConfig, secretKeys: ['token'], hasDriver: false },
  bitbucket: { category: 'git', config: passthroughConfig, secretKeys: ['token', 'appPassword'], hasDriver: false },
  // §18.1 third-party connections (plan 14 task 3) — config-only for now; deep
  // drivers land as channels/features need them
  stripe: { category: 'integration', config: passthroughConfig, secretKeys: ['apiKey', 'webhookSecret'], hasDriver: false },
  apache_fineract: {
    category: 'integration',
    config: z
      .object({
        baseUrl: z.string().url(),
        tenantId: str('default'),
        apiBasePath: str('/fineract-provider/api/v1'),
        authMode: z.enum(['basic', 'oauth2', 'bearer']).default('basic'),
      })
      .strict(),
    secretKeys: ['username', 'password', 'clientId', 'clientSecret', 'accessToken'],
    hasDriver: false,
  },
  twilio: { category: 'notification', config: passthroughConfig, secretKeys: ['accountSid', 'authToken'], hasDriver: false },
  sendgrid: { category: 'notification', config: passthroughConfig, secretKeys: ['apiKey'], hasDriver: false },
  salesforce: { category: 'integration', config: passthroughConfig, secretKeys: ['clientId', 'clientSecret', 'refreshToken'], hasDriver: false },
  // `appSecret` is the Meta app secret behind X-Hub-Signature-256 (PLAN_10 Phase 8)
  whatsapp: { category: 'notification', config: passthroughConfig, secretKeys: ['accessToken', 'phoneNumberId', 'appSecret'], hasDriver: false },
  // PLAN_10 Phase 3 — Microsoft Teams incoming webhook (support channels + notifications)
  // `securityToken` is the outgoing-webhook HMAC key Teams issues (PLAN_10 Phase 8)
  teams: { category: 'notification', config: passthroughConfig, secretKeys: ['webhookUrl', 'securityToken'], hasDriver: false },
}

export type ConnectorType = keyof typeof CONNECTOR_REGISTRY

export const CONNECTOR_TYPES = Object.keys(CONNECTOR_REGISTRY) as ConnectorType[]

export function connectorSpec(type: string): ConnectorSpec | null {
  return CONNECTOR_REGISTRY[type] ?? null
}

/**
 * Connector types that speak a SQL wire protocol, mapped to the dialect their
 * SQL is written in. Every "is this queryable / which dialect" gate in the
 * platform reads this map instead of testing for a type by name, so a
 * Postgres-shaped connector is added here and nowhere else — and "queryable"
 * and "which dialect" cannot drift apart, which is exactly what they did while
 * fifteen call sites each spelled `['postgresql', 'mysql']` for themselves.
 */
export const SQL_SOURCE_DIALECTS: Record<string, 'postgresql' | 'mysql'> = {
  postgresql: 'postgresql',
  mysql: 'mysql',
  supabase: 'postgresql',
  mariadb: 'mysql',
  cockroachdb: 'postgresql',
  timescaledb: 'postgresql',
}

export type SqlSourceDialect = 'postgresql' | 'mysql'

export const SQL_SOURCE_TYPES: string[] = Object.keys(SQL_SOURCE_DIALECTS)

/** The dialect to compile for, or null when the type is not a SQL source at all. */
export function sqlDialectOf(type: string): SqlSourceDialect | null {
  return SQL_SOURCE_DIALECTS[type] ?? null
}

/**
 * Connector types queried through `engines.ts`: read-only statements and schema
 * introspection, in the engine's own SQL. Kept apart from `SQL_SOURCE_DIALECTS`
 * so "can run a SELECT" never reads as "the platform can compile SQL for it".
 */
export type ReadonlySqlEngine = 'mssql' | 'oracle' | 'firebird'

export const READONLY_SQL_ENGINES: Record<string, ReadonlySqlEngine> = {
  mssql: 'mssql',
  oracle: 'oracle',
  firebird: 'firebird',
  sql_account: 'firebird',
}

/** Everything a SQL console can be pointed at — a statement in, rows out. */
export const SQL_CONSOLE_TYPES: string[] = [...SQL_SOURCE_TYPES, ...Object.keys(READONLY_SQL_ENGINES)]

export function isSqlConsoleType(type: string): boolean {
  return SQL_CONSOLE_TYPES.includes(type)
}
