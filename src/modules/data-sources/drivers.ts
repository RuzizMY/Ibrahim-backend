import { Client as EsClient } from '@elastic/elasticsearch'
import { createConnection as createMysqlConnection, createPool as createMysqlPool, type Pool as MysqlPool } from 'mysql2/promise'
import { MongoClient } from 'mongodb'
import postgres from 'postgres'
import { pingEngine } from './engines.js'
import { READONLY_SQL_ENGINES } from './registry.js'

/**
 * Per-type connection drivers (§5.2): ping for test/health, client factories
 * for pooled introspection/query use (§5.3, plan 03). TLS options honor
 * sslMode/sslVerify/ssl config (§22.3).
 */

export type Config = Record<string, string>
export type Secrets = Record<string, string>

export interface PingResult {
  ok: boolean
  latencyMs: number
  message: string
}

const PING_TIMEOUT_MS = 5_000

// --- client factories ---------------------------------------------------

export function buildEsClient(config: Config, secrets: Secrets): EsClient {
  const auth = secrets.apiKey
    ? { apiKey: secrets.apiKey }
    : config.username
      ? { username: config.username, password: secrets.password ?? '' }
      : undefined
  return new EsClient({
    node: config.url,
    auth,
    tls: config.sslVerify === 'false' ? { rejectUnauthorized: false } : undefined,
    requestTimeout: PING_TIMEOUT_MS,
  })
}

interface PgParams {
  host: string
  port: number
  database: string
  username: string
  password: string
  /** '' and 'disable' both mean no TLS; everything else maps 1:1 onto postgres-js */
  sslMode: string
  /**
   * postgres-js prepares statements by default. Supavisor's transaction mode
   * (port 6543) multiplexes one server connection across clients, so a prepared
   * statement outlives the client that named it and the next use of that name
   * fails — the whole point of naming it. Session mode keeps the connection and
   * keeps the preparing.
   */
  prepare: boolean
}

const SUPABASE_TRANSACTION_PORT = 6543

function buildPg(p: PgParams, max: number): postgres.Sql {
  return postgres({
    host: p.host,
    port: p.port,
    database: p.database,
    username: p.username,
    password: p.password,
    ssl: p.sslMode === 'disable' || !p.sslMode ? false : (p.sslMode as 'allow' | 'prefer' | 'require' | 'verify-full'),
    prepare: p.prepare,
    max,
    idle_timeout: 60, // seconds — idle eviction
    connect_timeout: PING_TIMEOUT_MS / 1000,
    onnotice: () => {},
  })
}

/** postgres-js tagged-template client; sslMode maps 1:1 onto its ssl option */
export function buildPgClient(config: Config, secrets: Secrets, max = 3): postgres.Sql {
  return buildPg(
    {
      host: config.host ?? '',
      port: Number(config.port ?? 5432),
      database: config.database ?? '',
      username: config.username ?? '',
      password: secrets.password ?? '',
      sslMode: config.sslMode ?? '',
      prepare: true,
    },
    max,
  )
}

/** `https://<ref>.supabase.co` → `<ref>`. A self-hosted URL has no ref, so it needs an explicit host. */
export function supabaseProjectRef(projectUrl: string): string | null {
  let host: string
  try {
    host = new URL(projectUrl).hostname.toLowerCase()
  } catch {
    return null
  }
  const suffix = '.supabase.co'
  if (!host.endsWith(suffix)) return null
  const ref = host.slice(0, -suffix.length)
  return /^[a-z0-9-]+$/.test(ref) ? ref : null
}

const PG_SSL_MODES = new Set(['disable', 'allow', 'prefer', 'require', 'verify-full'])

const isPoolerHost = (host: string): boolean => host.includes('pooler.supabase.com')

/**
 * Supavisor reads the TENANT out of the username, so on a pooler host the user is
 * `postgres.<ref>` and a bare `postgres` is answered with "Tenant or user not
 * found" — a message that names neither the username nor the pooler.
 *
 * A bare `postgres` against a pooler cannot work as written, so completing it is
 * repairing an impossible value rather than overriding a choice; anything else,
 * including a custom user that already carries a dot, is left exactly as typed.
 */
function poolerUsername(host: string, username: string, ref: string | null): string {
  const typed = username.trim()
  if (!isPoolerHost(host) || !ref) return typed || 'postgres'
  if (!typed || typed === 'postgres') return `postgres.${ref}`
  return typed
}

/**
 * The connection string Supabase prints. It is parsed rather than passed
 * through because postgres-js would take a URL as a whole and we still need the
 * port to decide `prepare`. `sslmode=no-verify` — which Supabase's own snippets
 * sometimes carry — becomes `require`: postgres-js's `require` encrypts without
 * validating the chain, which is what `no-verify` asks for.
 *
 * `fallbackSslMode` is the form's own SSL Mode, used when the URI says nothing.
 * Hosted Supabase always terminates TLS so the stored default is `require`, but a
 * SELF-HOSTED stack does not — its Postgres container speaks plaintext — and a
 * hard-coded `require` here would override the dropdown the operator just set,
 * leaving them with a TLS error and no control that changes it.
 */
function parsePgUrl(raw: string, fallbackSslMode?: string, ref: string | null = null): PgParams {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('databaseUrl is not a URL')
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error(`databaseUrl must be a postgres:// connection string, not ${url.protocol.replace(':', '')}://`)
  }
  if (!url.hostname) throw new Error('databaseUrl has no host')
  const port = Number(url.port || 5432)
  const sslParam = url.searchParams.get('sslmode')
  // explicit in the URI wins; then the form; then encrypt
  const sslMode = sslParam && PG_SSL_MODES.has(sslParam)
    ? sslParam
    : sslParam // a mode we do not model (no-verify, verify-ca) still means "encrypt"
      ? 'require'
      : fallbackSslMode && PG_SSL_MODES.has(fallbackSslMode)
        ? fallbackSslMode
        : 'require'
  // Supabase prints the URI with the password left as `[YOUR-PASSWORD]`. Passed
  // through it authenticates as that literal and comes back as "password
  // authentication failed", which sends somebody to rotate a password that was
  // never wrong — so it is refused by name here instead.
  const password = decodeURIComponent(url.password)
  if (/^\[.*\]$/.test(password)) {
    throw new Error(`databaseUrl still contains the ${password} placeholder — replace it with the database password`)
  }
  if (!password) throw new Error('databaseUrl carries no password')
  return {
    host: url.hostname,
    port,
    database: decodeURIComponent(url.pathname.replace(/^\//, '')) || 'postgres',
    username: poolerUsername(url.hostname, decodeURIComponent(url.username), ref),
    password,
    sslMode,
    prepare: port !== SUPABASE_TRANSACTION_PORT,
  }
}

/**
 * Which credential to read. The stored `connectionMode` is the form's own answer
 * and is authoritative — reading whichever secret happens to be present would
 * mean a connection string abandoned in the vault outranks the host somebody is
 * editing now, with nothing on screen saying so. Absent (every row stored before
 * the toggle) falls back to that older inference, so no stored source moves.
 */
function supabaseConnectionMode(config: Config, secrets: Secrets): 'url' | 'fields' {
  if (config.connectionMode === 'url' || config.connectionMode === 'fields') return config.connectionMode
  return (secrets.databaseUrl ?? '').trim() ? 'url' : 'fields'
}

export function supabasePgParams(config: Config, secrets: Secrets): PgParams {
  const url = (secrets.databaseUrl ?? '').trim()
  const projectRef = supabaseProjectRef(config.projectUrl ?? '')
  if (supabaseConnectionMode(config, secrets) === 'url') {
    if (!url) {
      throw new Error(
        'this source is set to connect with a connection string, but none is stored — paste one, or switch it to host and password',
      )
    }
    return parsePgUrl(url, config.sslMode, projectRef)
  }

  const ref = projectRef
  const host = (config.host ?? '').trim() || (ref ? `db.${ref}.supabase.co` : '')
  if (!host) {
    throw new Error(
      'a supabase source needs the databaseUrl connection string, or a database host — projectUrl is not a <ref>.supabase.co URL, so the host cannot be derived from it',
    )
  }
  if (!secrets.password) {
    throw new Error('a supabase source needs the database password, or the databaseUrl connection string')
  }
  const port = Number(config.port || 5432)
  return {
    host,
    port,
    database: (config.database ?? '').trim() || 'postgres',
    username: poolerUsername(host, config.username ?? '', ref),
    password: secrets.password,
    sslMode: config.sslMode || 'require',
    prepare: port !== SUPABASE_TRANSACTION_PORT,
  }
}

export function buildSupabaseClient(config: Config, secrets: Secrets, max = 3): postgres.Sql {
  return buildPg(supabasePgParams(config, secrets), max)
}

/**
 * Node reports a Postgres server that has no TLS as "Client network socket
 * disconnected before secure TLS connection was established" — a socket-level
 * message that names neither Postgres nor TLS termination, and reads like a
 * network fault. A self-hosted Supabase stack is exactly this case: its Postgres
 * container speaks plaintext while our stored default is `require`, so the
 * likeliest cause is knowable and worth saying instead of leaving somebody to
 * debug their firewall.
 */
const TLS_HANDSHAKE_FAILURES =
  /socket disconnected before secure TLS|ECONNRESET|EPROTO|wrong version number|sslv3 alert|packet length too long/i

/**
 * Supavisor answers an unknown tenant with "Tenant or user not found" and says
 * nothing about where a tenant comes from. It comes from the username, and the
 * two ways to get it wrong need different answers: on a hosted pooler the ref is
 * knowable and the message names it, while a SELF-HOSTED pooler's tenant is the
 * operator's `POOLER_TENANT_ID` — which we cannot know, so the message says where
 * to look and offers the simpler route of bypassing the pooler entirely.
 */
const TENANT_FAILURE = /tenant or user not found/i

function explainConnectFailure(err: unknown, params: PgParams, ref: string | null): never {
  const message = err instanceof Error ? err.message : String(err)

  if (params.sslMode !== 'disable' && TLS_HANDSHAKE_FAILURES.test(message)) {
    throw new Error(
      `${message} — ${params.host}:${params.port} closed the connection during the TLS handshake. A self-hosted Supabase does not terminate TLS on Postgres: set SSL Mode to "disable", or add ?sslmode=disable to the connection string.`,
    )
  }

  if (TENANT_FAILURE.test(message)) {
    const hosted = isPoolerHost(params.host)
    const fix = hosted
      ? ref
        ? `the username must be "postgres.${ref}", not "${params.username}"`
        : `the username must be "postgres.<project-ref>", not "${params.username}" — the ref is the subdomain of your project URL`
      : `a self-hosted pooler's tenant is POOLER_TENANT_ID from your stack's .env, so the username is "postgres.<POOLER_TENANT_ID>" — or connect to the db container on port 5432 and skip the pooler`
    throw new Error(`${message} — the pooler reads its tenant from the username: ${fix}.`)
  }

  throw err
}

export function buildMysqlPool(config: Config, secrets: Secrets, max = 3): MysqlPool {
  return createMysqlPool({
    host: config.host,
    port: Number(config.port ?? 3306),
    database: config.database,
    user: config.username,
    password: secrets.password ?? '',
    ssl: config.ssl === 'true' ? {} : undefined,
    connectionLimit: max,
    maxIdle: 1,
    idleTimeout: 60_000,
    connectTimeout: PING_TIMEOUT_MS,
  })
}

export function buildMongoClient(config: Config, secrets: Secrets, max = 3): MongoClient {
  const uri = secrets.uri
  if (!uri) throw new Error('mongodb source requires the `uri` secret')
  return new MongoClient(uri, {
    maxPoolSize: max,
    maxIdleTimeMS: 60_000,
    serverSelectionTimeoutMS: PING_TIMEOUT_MS,
    authSource: config.authSource || undefined,
    tls: config.ssl === 'true' ? true : undefined,
    ...(config.username ? { auth: { username: config.username, password: secrets.password ?? '' } } : {}),
  })
}

// --- ping ---------------------------------------------------------------

/**
 * What a ping may need beyond the connector itself. `workspaceId` scopes the egress
 * guard: a ping that fetches a user-typed host (a Jira Data Center site) must be
 * checked against THIS workspace's allow-list, never run unguarded.
 */
export interface PingContext {
  workspaceId?: string
  /** the stored connector being checked, absent for a form test before save */
  sourceId?: string
}

async function pingByType(type: string, config: Config, secrets: Secrets, ctx: PingContext): Promise<string> {
  switch (type) {
    case 'elasticsearch': {
      const client = buildEsClient(config, secrets)
      try {
        const health = await client.cluster.health()
        return `cluster ${health.cluster_name}: ${health.status}`
      } finally {
        await client.close()
      }
    }
    case 'postgresql':
    case 'cockroachdb':
    case 'timescaledb': {
      const sql = buildPgClient(config, secrets, 1)
      try {
        await sql`SELECT 1`
        return 'SELECT 1 ok'
      } finally {
        await sql.end({ timeout: 1 })
      }
    }
    case 'supabase': {
      // The SQL wire is what every query path here uses, so it is what `test`
      // has to prove — an anon key that authenticates against PostgREST would
      // say nothing about whether a dataset can read a row.
      const params = supabasePgParams(config, secrets)
      const sql = buildPg(params, 1)
      try {
        await sql`SELECT 1`
        const tls = params.sslMode === 'disable' ? 'no TLS' : params.sslMode
        const mode = params.prepare ? 'session' : 'transaction pooler'
        return `SELECT 1 ok — ${params.username}@${params.host}:${params.port}/${params.database} (${mode}, ${tls})`
      } catch (err) {
        explainConnectFailure(err, params, supabaseProjectRef(config.projectUrl ?? ''))
      } finally {
        await sql.end({ timeout: 1 })
      }
    }
    case 'mysql':
    case 'mariadb': {
      const conn = await createMysqlConnection({
        host: config.host,
        port: Number(config.port ?? 3306),
        database: config.database,
        user: config.username,
        password: secrets.password ?? '',
        ssl: config.ssl === 'true' ? {} : undefined,
        connectTimeout: PING_TIMEOUT_MS,
      })
      try {
        await conn.query('SELECT 1')
        return 'SELECT 1 ok'
      } finally {
        await conn.end()
      }
    }
    case 'mssql':
    case 'oracle':
    case 'firebird':
    case 'sql_account': {
      return pingEngine(READONLY_SQL_ENGINES[type]!, config, secrets)
    }
    case 'mongodb': {
      const client = buildMongoClient(config, secrets, 1)
      try {
        await client.db(config.database || undefined).command({ ping: 1 })
        return 'ping ok'
      } finally {
        await client.close()
      }
    }
    case 'bearer': {
      const baseUrl = config.baseUrl
      if (!baseUrl) throw new Error('bearer source requires baseUrl')
      const headers: Record<string, string> = {}
      if (secrets.token) {
        headers[config.headerName || 'Authorization'] = `${config.prefix || 'Bearer'} ${secrets.token}`.trim()
      }
      const res = await fetch(baseUrl, {
        method: 'HEAD',
        headers,
        signal: AbortSignal.timeout(PING_TIMEOUT_MS),
        redirect: 'manual',
      })
      if (res.status >= 500) throw new Error(`HTTP ${res.status}`)
      return `HTTP ${res.status}`
    }
    case 'telegram': {
      if (!secrets.botToken) throw new Error('telegram source requires the `botToken` secret')
      const res = await fetch(`https://api.telegram.org/bot${secrets.botToken}/getMe`, {
        signal: AbortSignal.timeout(PING_TIMEOUT_MS),
      })
      const body = (await res.json()) as { ok: boolean; result?: { username?: string }; description?: string }
      if (!body.ok) throw new Error(body.description ?? `HTTP ${res.status}`)
      return `bot @${body.result?.username ?? 'unknown'}`
    }
    case 'email_smtp': {
      // lazy import: senders.ts imports this module for its Config types
      const { buildSmtpTransport } = await import('./senders.js')
      const transport = buildSmtpTransport(config, secrets)
      try {
        await transport.verify() // connect + STARTTLS + AUTH, no mail sent
        return `smtp ${config.host}:${config.port ?? 587} ok`
      } finally {
        transport.close()
      }
    }
    case 'resend': {
      if (!secrets.apiKey) throw new Error('resend source requires the `apiKey` secret')
      const res = await fetch('https://api.resend.com/domains', {
        headers: { authorization: `Bearer ${secrets.apiKey}` },
        signal: AbortSignal.timeout(PING_TIMEOUT_MS),
      })
      if (res.status === 401 || res.status === 403) throw new Error('invalid Resend API key')
      if (!res.ok) throw new Error(`resend HTTP ${res.status}`)
      const body = (await res.json().catch(() => ({}))) as { data?: unknown[] }
      return `api key ok (${body.data?.length ?? 0} verified domains)`
    }
    case 'google_drive': {
      if (!secrets.serviceAccountJson) throw new Error('a Google Drive source requires the `serviceAccountJson` secret')
      // lazy import: google.ts reaches the vault and the sources table, and this
      // module is imported by senders.ts for its Config types.
      const { parseServiceAccount, mintAccessToken, googleGet } = await import('./google.js')
      const sa = parseServiceAccount(secrets.serviceAccountJson)
      const token = await mintAccessToken(sa)
      // A service account starts with access to nothing, so counting files is
      // the only ping that distinguishes "connected" from "connected and able
      // to read something" — the second is what the user came for.
      const listed = await googleGet<{ files?: unknown[] }>(
        'https://www.googleapis.com/drive/v3/files?pageSize=1&fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true',
        token,
        'Drive',
      )
      const shared = (listed.files ?? []).length
      return shared > 0
        ? `service account ${sa.clientEmail} ok`
        : `service account ${sa.clientEmail} authenticated, but no file is shared with it yet`
    }
    case 'jira': {
      // lazy: the tracker module reaches the vault and the support tables
      if (!ctx.workspaceId) throw new Error('a Jira test needs a workspace (egress is checked per workspace)')
      const { jiraProvider } = await import('../trackers/jira/provider.js')
      const result = await jiraProvider.test({ workspaceId: ctx.workspaceId, connectorId: ctx.sourceId, config, secrets })
      return result.summary
    }
    case 'notion': {
      if (!ctx.workspaceId) throw new Error('a Notion test needs a workspace (egress is checked per workspace)')
      const { notionProvider } = await import('../trackers/notion/provider.js')
      const result = await notionProvider.test({ workspaceId: ctx.workspaceId, connectorId: ctx.sourceId, config, secrets })
      return result.summary
    }
    case 'clickup': {
      if (!ctx.workspaceId) throw new Error('a ClickUp test needs a workspace (egress is checked per workspace)')
      const { clickupProvider } = await import('../trackers/clickup/provider.js')
      const result = await clickupProvider.test({ workspaceId: ctx.workspaceId, connectorId: ctx.sourceId, config, secrets })
      return result.summary
    }
    default:
      throw new Error(`No driver for connector type "${type}" yet`)
  }
}

/** Never throws — test/health surfaces { ok:false } instead (NFR 7.3). */
export async function pingConnector(
  type: string,
  config: Config,
  secrets: Secrets,
  ctx: PingContext = {},
): Promise<PingResult> {
  const started = Date.now()
  try {
    const message = await pingByType(type, config, secrets, ctx)
    return { ok: true, latencyMs: Date.now() - started, message }
  } catch (err) {
    return { ok: false, latencyMs: Date.now() - started, message: errorMessage(err) }
  }
}

/** Driver errors often bury the useful part (AggregateError, cause chains, bare codes). */
function errorMessage(err: unknown): string {
  if (err instanceof AggregateError && err.errors.length > 0) return errorMessage(err.errors[0])
  if (err instanceof Error) {
    if ((err.message === 'fetch failed' || !err.message) && err.cause) return errorMessage(err.cause)
    if (err.message) return err.message
    const code = (err as { code?: string }).code
    return code ?? err.name
  }
  return String(err)
}
