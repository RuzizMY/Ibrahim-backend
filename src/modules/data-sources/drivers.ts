import { Client as EsClient } from '@elastic/elasticsearch'
import { createConnection as createMysqlConnection, createPool as createMysqlPool, type Pool as MysqlPool } from 'mysql2/promise'
import { MongoClient } from 'mongodb'
import postgres from 'postgres'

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

/** postgres-js tagged-template client; sslMode maps 1:1 onto its ssl option */
export function buildPgClient(config: Config, secrets: Secrets, max = 3): postgres.Sql {
  return postgres({
    host: config.host,
    port: Number(config.port ?? 5432),
    database: config.database,
    username: config.username,
    password: secrets.password ?? '',
    ssl: config.sslMode === 'disable' || !config.sslMode ? false : (config.sslMode as 'allow' | 'prefer' | 'require' | 'verify-full'),
    max,
    idle_timeout: 60, // seconds — idle eviction
    connect_timeout: PING_TIMEOUT_MS / 1000,
    onnotice: () => {},
  })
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

async function pingByType(type: string, config: Config, secrets: Secrets): Promise<string> {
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
    case 'postgresql': {
      const sql = buildPgClient(config, secrets, 1)
      try {
        await sql`SELECT 1`
        return 'SELECT 1 ok'
      } finally {
        await sql.end({ timeout: 1 })
      }
    }
    case 'mysql': {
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
    case 'mongodb': {
      const client = buildMongoClient(config, secrets, 1)
      try {
        await client.db(config.database).command({ ping: 1 })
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
    default:
      throw new Error(`No driver for connector type "${type}" yet`)
  }
}

/** Never throws — test/health surfaces { ok:false } instead (NFR 7.3). */
export async function pingConnector(type: string, config: Config, secrets: Secrets): Promise<PingResult> {
  const started = Date.now()
  try {
    const message = await pingByType(type, config, secrets)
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
