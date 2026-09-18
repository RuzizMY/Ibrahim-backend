import { and, eq } from 'drizzle-orm'
import type { Job } from 'bullmq'
import { pino } from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { appInstalls } from '../../db/schema/apps.js'
import { dataSources } from '../../db/schema/data-sources.js'
import { emitEvent } from '../../events/index.js'
import { errors } from '../../lib/errors.js'
import { guardedFetch } from '../../lib/ssrf.js'
import { getQueue } from '../../queue/index.js'
import type { QueuePayloads } from '../../queue/types.js'
import { bindQuery } from '../api-builder/service.js'
import { loadSource, loadSourceSecrets, type DataSourceRow } from '../data-sources/service.js'
import { queryProxy } from '../query-proxy/service.js'
import { dialectForSourceType, type AppInstallRow } from './service.js'

const log = pino({ name: 'fineract-streams', level: config.LOG_LEVEL })

const APP_ID = 'apache-fineract'
const SCHEDULER_ID = 'fineract-streams'
const DEFAULT_BATCH_SIZE = 25
const MAX_BATCH_SIZE = 100
const IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/

interface StreamEvent {
  id: string
  source_type: string
  source_ref: string | null
  event_type: string
  aggregate_type: string
  aggregate_id: string | null
  idempotency_key: string | null
  payload: unknown
  target_endpoint: string
  status: string
}

interface ApiMapping {
  event_type: string
  fineract_resource: string
  fineract_method: string
  fineract_path: string
  transform: unknown
  enabled: boolean
}

interface TransformSpec {
  body?: unknown
  query?: Record<string, unknown>
  headers?: Record<string, unknown>
  path?: unknown
  method?: unknown
  connectorId?: unknown
  targetDataSourceId?: unknown
}

interface DeliveryRequest {
  connectorId: string
  method: string
  path: string
  query: Record<string, string>
  headers: Record<string, string>
  body: unknown
}

const nowIso = (): string => new Date().toISOString()

function quote(ident: string, dialect: 'postgresql' | 'mysql'): string {
  if (!IDENTIFIER_RE.test(ident)) throw errors.badRequest('bad_identifier', `invalid identifier "${ident}"`)
  return dialect === 'postgresql' ? `"${ident}"` : `\`${ident}\``
}

function q(schema: string, table: string, dialect: 'postgresql' | 'mysql'): string {
  return `${quote(schema, dialect)}.${quote(table, dialect)}`
}

function rowsToObjects<T>(columns: Array<{ name: string }>, rows: unknown[][]): T[] {
  return rows.map((row) => Object.fromEntries(columns.map((col, i) => [col.name, row[i]])) as T)
}

async function sqlRead<T>(
  install: AppInstallRow,
  query: string,
  values: Record<string, unknown>,
  dialect: 'postgresql' | 'mysql',
): Promise<T[]> {
  const bound = bindQuery(query, values, dialect)
  const result = await queryProxy.sql.execute(install.workspaceId, install.dataSourceId, {
    query: bound.query,
    params: bound.params,
    maxRows: MAX_BATCH_SIZE,
  })
  return rowsToObjects<T>(result.columns, result.rows as unknown[][])
}

async function sqlWrite(
  install: AppInstallRow,
  query: string,
  values: Record<string, unknown>,
  dialect: 'postgresql' | 'mysql',
): Promise<number> {
  const bound = bindQuery(query, values, dialect)
  const result = await queryProxy.sql.write(install.workspaceId, install.dataSourceId, [
    { query: bound.query, params: bound.params },
  ])
  return result.affected
}

function parseJsonish(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  if (!trimmed || !/^[{["-]|\d|true$|false$|null$/.test(trimmed)) return value
  try {
    return JSON.parse(trimmed)
  } catch {
    return value
  }
}

function getPath(root: unknown, path: string): unknown {
  if (!path.startsWith('$.')) return undefined
  const parts = path.slice(2).split('.').filter(Boolean)
  let cur = root
  for (const part of parts) {
    if (cur === null || typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur
}

function resolveTemplate(value: unknown, ctx: Record<string, unknown>): unknown {
  if (typeof value === 'string') {
    if (value.startsWith('$.')) return getPath(ctx, value)
    return value.replace(/\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g, (_m, key: string) => {
      const found = getPath(ctx, `$.${key}`)
      return found === undefined || found === null ? '' : String(found)
    })
  }
  if (Array.isArray(value)) return value.map((v) => resolveTemplate(v, ctx))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveTemplate(v, ctx)]))
  }
  return value
}

function normalizeTransform(raw: unknown): TransformSpec {
  const parsed = parseJsonish(raw)
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as TransformSpec) : {}
}

function stringRecord(value: unknown, ctx: Record<string, unknown>): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => {
      const resolved = resolveTemplate(v, ctx)
      return [k, resolved === undefined || resolved === null ? '' : String(resolved)]
    }),
  )
}

async function connectorFor(
  workspaceId: string,
  preferredId: string | null,
): Promise<DataSourceRow> {
  if (preferredId) {
    const source = await loadSource(workspaceId, preferredId)
    if (source.type !== 'apache_fineract') {
      throw errors.badRequest('wrong_source_type', 'Fineract delivery requires an apache_fineract connector')
    }
    return source
  }
  const [source] = await db
    .select()
    .from(dataSources)
    .where(and(eq(dataSources.workspaceId, workspaceId), eq(dataSources.type, 'apache_fineract')))
    .limit(1)
  if (!source) {
    throw errors.badRequest('missing_fineract_connector', 'Create an apache_fineract connector before delivering events')
  }
  return source
}

function buildDelivery(event: StreamEvent, mapping: ApiMapping | null): Omit<DeliveryRequest, 'connectorId'> & {
  preferredConnectorId: string | null
} {
  const payload = parseJsonish(event.payload)
  const transform = normalizeTransform(mapping?.transform)
  const ctx = { event, payload, mapping }
  const preferredConnectorId =
    typeof transform.connectorId === 'string'
      ? transform.connectorId
      : typeof transform.targetDataSourceId === 'string'
        ? transform.targetDataSourceId
        : null
  const body = 'body' in transform ? resolveTemplate(transform.body, ctx) : payload
  const transformedPath = transform.path !== undefined ? resolveTemplate(transform.path, ctx) : undefined
  const transformedMethod = transform.method !== undefined ? resolveTemplate(transform.method, ctx) : undefined
  return {
    preferredConnectorId,
    method: String(transformedMethod ?? mapping?.fineract_method ?? 'POST').toUpperCase(),
    path: String(transformedPath ?? mapping?.fineract_path ?? event.target_endpoint),
    query: stringRecord(transform.query, ctx),
    headers: stringRecord(transform.headers, ctx),
    body,
  }
}

function fineractUrl(source: DataSourceRow, path: string, query: Record<string, string>): URL {
  const cfg = source.config as Record<string, string>
  const baseUrl = cfg.baseUrl
  if (!baseUrl) throw errors.badRequest('missing_base_url', 'Fineract connector has no baseUrl')
  const apiBasePath = cfg.apiBasePath ?? '/fineract-provider/api/v1'
  const cleanBasePath = `/${apiBasePath}`.replace(/\/+/g, '/').replace(/\/$/, '')
  const cleanPath = `/${path}`.replace(/\/+/g, '/')
  const url = new URL(`${cleanBasePath}${cleanPath}`, baseUrl)
  for (const [key, value] of Object.entries(query)) url.searchParams.append(key, value)
  return url
}

async function callFineract(workspaceId: string, source: DataSourceRow, req: Omit<DeliveryRequest, 'connectorId'>): Promise<void> {
  const cfg = source.config as Record<string, string>
  const secrets = await loadSourceSecrets(source.id)
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Fineract-Platform-TenantId': cfg.tenantId || 'default',
    ...req.headers,
  }
  const authMode = cfg.authMode || 'basic'
  if (authMode === 'basic' && secrets.username && secrets.password) {
    headers.Authorization = `Basic ${Buffer.from(`${secrets.username}:${secrets.password}`).toString('base64')}`
  } else if ((authMode === 'bearer' || authMode === 'oauth2') && secrets.accessToken) {
    headers.Authorization = `Bearer ${secrets.accessToken}`
  }

  const res = await guardedFetch(workspaceId, fineractUrl(source, req.path, req.query), {
    method: req.method,
    headers,
    body: req.method === 'GET' || req.method === 'HEAD' ? undefined : JSON.stringify(req.body ?? {}),
    timeoutMs: 30_000,
  })
  const text = await res.text()
  if (!res.ok) {
    throw new Error(`Fineract ${res.status} ${res.statusText}: ${text.slice(0, 1000)}`)
  }
}

async function claimQueuedEvents(
  install: AppInstallRow,
  dialect: 'postgresql' | 'mysql',
  batchSize: number,
): Promise<StreamEvent[]> {
  const events = await sqlRead<StreamEvent>(
    install,
    `SELECT * FROM ${q(install.schemaName, 'stream_events', dialect)}
      WHERE status = 'queued'
      ORDER BY received_at ASC
      LIMIT :limit`,
    { limit: batchSize },
    dialect,
  )
  const claimed: StreamEvent[] = []
  for (const event of events) {
    const affected = await sqlWrite(
      install,
      `UPDATE ${q(install.schemaName, 'stream_events', dialect)}
        SET status = 'delivering', error = null
        WHERE id = :id AND status = 'queued'`,
      { id: event.id },
      dialect,
    )
    if (affected > 0) claimed.push(event)
  }
  return claimed
}

async function loadMapping(
  install: AppInstallRow,
  dialect: 'postgresql' | 'mysql',
  eventType: string,
): Promise<ApiMapping | null> {
  const rows = await sqlRead<ApiMapping>(
    install,
    `SELECT * FROM ${q(install.schemaName, 'api_mappings', dialect)}
      WHERE event_type = :eventType AND enabled = :enabled
      LIMIT 1`,
    { eventType, enabled: true },
    dialect,
  )
  return rows[0] ?? null
}

async function settle(
  install: AppInstallRow,
  dialect: 'postgresql' | 'mysql',
  eventId: string,
  status: 'delivered' | 'failed',
  error: string | null,
): Promise<void> {
  if (status === 'delivered') {
    await sqlWrite(
      install,
      `UPDATE ${q(install.schemaName, 'stream_events', dialect)}
        SET status = 'delivered', delivered_at = :deliveredAt, error = null
        WHERE id = :id`,
      { id: eventId, deliveredAt: nowIso() },
      dialect,
    )
    return
  }
  await sqlWrite(
    install,
    `UPDATE ${q(install.schemaName, 'stream_events', dialect)}
      SET status = 'failed', error = :error
      WHERE id = :id`,
    { id: eventId, error: (error ?? 'delivery failed').slice(0, 4000) },
    dialect,
  )
}

export async function processFineractInstall(install: AppInstallRow, batchSize = DEFAULT_BATCH_SIZE): Promise<number> {
  const source = await loadSource(install.workspaceId, install.dataSourceId)
  const dialect = dialectForSourceType(source.type)
  const claimed = await claimQueuedEvents(install, dialect, Math.min(Math.max(1, batchSize), MAX_BATCH_SIZE))
  let delivered = 0

  for (const event of claimed) {
    try {
      const mapping = await loadMapping(install, dialect, event.event_type)
      const req = buildDelivery(event, mapping)
      const connector = await connectorFor(install.workspaceId, req.preferredConnectorId)
      await callFineract(install.workspaceId, connector, req)
      await settle(install, dialect, event.id, 'delivered', null)
      delivered += 1
      emitEvent({
        workspaceId: install.workspaceId,
        kind: 'fineract.stream.delivered',
        resourceType: 'app_install',
        resourceId: install.id,
        payload: { eventId: event.id, eventType: event.event_type, connectorId: connector.id },
      })
    } catch (err) {
      const message = (err as Error).message
      await settle(install, dialect, event.id, 'failed', message).catch(() => {})
      emitEvent({
        workspaceId: install.workspaceId,
        kind: 'fineract.stream.failed',
        resourceType: 'app_install',
        resourceId: install.id,
        payload: { eventId: event.id, eventType: event.event_type, error: message },
      })
      log.warn({ installId: install.id, eventId: event.id, err: message }, 'Fineract event delivery failed')
    }
  }

  return delivered
}

export async function runFineractStreamTick(installId?: string, batchSize = DEFAULT_BATCH_SIZE): Promise<{ installs: number; delivered: number }> {
  const conds = [eq(appInstalls.appId, APP_ID), eq(appInstalls.status, 'installed')]
  if (installId) conds.push(eq(appInstalls.id, installId))
  const installs = await db.select().from(appInstalls).where(and(...conds))
  let delivered = 0
  for (const install of installs) delivered += await processFineractInstall(install as AppInstallRow, batchSize)
  return { installs: installs.length, delivered }
}

export async function processFineractStreamJob(
  job: Pick<Job<QueuePayloads['fineract-streams']>, 'data'>,
): Promise<{ installs: number; delivered: number }> {
  return runFineractStreamTick(job.data.installId, job.data.batchSize)
}

export async function reconcileFineractSchedulers(): Promise<void> {
  await getQueue('fineract-streams').upsertJobScheduler(
    SCHEDULER_ID,
    { every: config.FINERACT_STREAM_INTERVAL_MS },
    {
      name: SCHEDULER_ID,
      data: { meta: { workspaceId: 'system', enqueuedAt: nowIso() } },
    },
  )
}
