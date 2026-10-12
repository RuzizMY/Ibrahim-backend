import { AppError, errors } from '../../lib/errors.js'
import { listEsIndices, type EsIndexInfo } from '../data-sources/introspection.js'
import { loadSource, loadSourceSecrets, type DataSourceRow } from '../data-sources/service.js'
import { SQL_CONSOLE_TYPES, SQL_SOURCE_TYPES } from '../data-sources/registry.js'
import type { Config, Secrets } from '../data-sources/drivers.js'
import {
  consoleEs,
  fieldsEs,
  healthEs,
  histogramEs,
  ilmPoliciesEs,
  indexActionEs,
  indexMetaEs,
  indexSettingsEs,
  searchEs,
  searchStatsEs,
  updateIndexSettingsEs,
  type ConsoleRequest,
  type EsHealth,
  type EsIlmPolicy,
  type EsIndexActionKind,
  type EsIndexActionRequest,
  type EsIndexMeta,
  type EsIndexSettingsUpdate,
  type EsIndexSettingsView,
  type EsSearchRequest,
  type EsSearchStats,
  type HistogramRequest,
} from './es.js'
import {
  dataStreamRetentionEs,
  updateDataStreamRetentionEs,
  type EsDataStreamRetention,
  type EsDataStreamRetentionResult,
} from './es-retention.js'
import { requestHttp, type HttpProxyRequest, type HttpProxyResponse } from './http.js'
import {
  aggregateMongo,
  findMongo,
  scanMongo,
  updateMongo,
  type MongoAggregateRequest,
  type MongoFindRequest,
  type MongoResult,
  type MongoScanRequest,
  type MongoUpdateRequest,
  type MongoUpdateResult,
} from './mongo.js'
import {
  dropSchemaDDL,
  executeSql,
  installDDL,
  listSchemaTables,
  materializeSql,
  mutateSql,
  runDDLStatements,
  schemaExists,
  streamSql,
  writeSql,
  type DdlResult,
  type MutateResult,
  type MutateStatement,
  type SqlExecuteRequest,
  type SqlMaterializeRequest,
  type SqlMaterializeResult,
  type SqlResult,
  type SqlStreamRequest,
  type SqlStreamResult,
  type WriteResult,
  type WriteStatement,
} from './sql.js'

/**
 * Internal query-proxy service (§6) — same code path as the HTTP routes, so
 * workflows (06), alerts (07), datasets (08), endpoints (11), state machines
 * (13) and the app installer (14) inherit row-level RBAC, pooling and the
 * SSRF guard for free. All calls are workspace-scoped (§22.9).
 */

interface LoadedSource {
  row: DataSourceRow
  source: { id: string; type: string; config: Config }
  secrets: Secrets
}

async function load(workspaceId: string, sourceId: string, types: string[]): Promise<LoadedSource> {
  const row = await loadSource(workspaceId, sourceId)
  if (!types.includes(row.type)) {
    throw errors.badRequest('wrong_source_type', `Endpoint requires a ${types.join(' or ')} source`)
  }
  const secrets = await loadSourceSecrets(sourceId)
  return { row, source: { id: row.id, type: row.type, config: row.config as Config }, secrets }
}

/** Driver/network failures → 502 so callers can tell "source down" from "bad request". */
function mapDriverError(err: unknown): never {
  if (err instanceof AppError) throw err
  const e = err as { code?: string | number; message?: string; name?: string }
  const netCodes = ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT', 'EHOSTUNREACH', 'EPIPE']
  const isNetwork =
    (typeof e.code === 'string' && netCodes.includes(e.code)) ||
    e.name === 'ConnectionError' ||
    e.name === 'TimeoutError' ||
    e.name === 'MongoNetworkError' ||
    e.name === 'MongoServerSelectionError' ||
    (err instanceof Error && e.message === 'fetch failed') ||
    (err instanceof AggregateError)
  if (isNetwork) {
    throw new AppError('connector_unreachable', e.message || 'Data source is unreachable', 502)
  }
  // driver rejected the query itself (syntax error, unknown table, FK violation, ES 4xx…)
  throw new AppError('query_failed', e.message || String(err), 400)
}

const run = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn()
  } catch (err) {
    mapDriverError(err)
  }
}

export const queryProxy = {
  es: {
    async search(workspaceId: string, sourceId: string, req: EsSearchRequest): Promise<unknown> {
      const { source, secrets } = await load(workspaceId, sourceId, ['elasticsearch'])
      return run(() => searchEs(source, secrets, req))
    },
    async console(workspaceId: string, sourceId: string, req: ConsoleRequest): Promise<{ status: number; body: unknown }> {
      const { source, secrets } = await load(workspaceId, sourceId, ['elasticsearch'])
      return run(() => consoleEs(source, secrets, req))
    },
    async health(workspaceId: string, sourceId: string): Promise<EsHealth> {
      const { source, secrets } = await load(workspaceId, sourceId, ['elasticsearch'])
      return run(() => healthEs(source, secrets))
    },
    async histogram(workspaceId: string, sourceId: string, req: HistogramRequest): Promise<Array<{ time: string; count: number }>> {
      const { source, secrets } = await load(workspaceId, sourceId, ['elasticsearch'])
      return run(() => histogramEs(source, secrets, req))
    },
    async indices(workspaceId: string, sourceId: string): Promise<EsIndexInfo[]> {
      const { source, secrets } = await load(workspaceId, sourceId, ['elasticsearch'])
      return run(() => listEsIndices(source, secrets))
    },
    async fields(workspaceId: string, sourceId: string, index: string): Promise<string[]> {
      const { source, secrets } = await load(workspaceId, sourceId, ['elasticsearch'])
      return run(() => fieldsEs(source, secrets, index))
    },
    async indexMeta(workspaceId: string, sourceId: string, index: string): Promise<EsIndexMeta> {
      const { source, secrets } = await load(workspaceId, sourceId, ['elasticsearch'])
      return run(() => indexMetaEs(source, secrets, index))
    },
    async searchStats(workspaceId: string, sourceId: string): Promise<EsSearchStats> {
      const { source, secrets } = await load(workspaceId, sourceId, ['elasticsearch'])
      return run(() => searchStatsEs(source, secrets))
    },
    async indexSettings(workspaceId: string, sourceId: string, index: string): Promise<EsIndexSettingsView[]> {
      const { source, secrets } = await load(workspaceId, sourceId, ['elasticsearch'])
      return run(() => indexSettingsEs(source, secrets, index))
    },
    async updateIndexSettings(
      workspaceId: string,
      sourceId: string,
      index: string,
      update: EsIndexSettingsUpdate,
    ): Promise<{ acknowledged: boolean; applied: Record<string, unknown> }> {
      const { source, secrets } = await load(workspaceId, sourceId, ['elasticsearch'])
      return run(() => updateIndexSettingsEs(source, secrets, index, update))
    },
    async ilmPolicies(workspaceId: string, sourceId: string): Promise<EsIlmPolicy[]> {
      const { source, secrets } = await load(workspaceId, sourceId, ['elasticsearch'])
      return run(() => ilmPoliciesEs(source, secrets))
    },
    async dataStreamRetention(workspaceId: string, sourceId: string, name: string): Promise<EsDataStreamRetention> {
      const { source, secrets } = await load(workspaceId, sourceId, ['elasticsearch'])
      return run(() => dataStreamRetentionEs(source, secrets, name))
    },
    async updateDataStreamRetention(
      workspaceId: string,
      sourceId: string,
      name: string,
      retention: string | null,
    ): Promise<EsDataStreamRetentionResult> {
      const { source, secrets } = await load(workspaceId, sourceId, ['elasticsearch'])
      return run(() => updateDataStreamRetentionEs(source, secrets, name, retention))
    },
    async indexAction(
      workspaceId: string,
      sourceId: string,
      req: EsIndexActionRequest,
    ): Promise<{ action: EsIndexActionKind; result: unknown }> {
      const { source, secrets } = await load(workspaceId, sourceId, ['elasticsearch'])
      return run(() => indexActionEs(source, secrets, req))
    },
  },
  sql: {
    async execute(workspaceId: string, sourceId: string, req: SqlExecuteRequest): Promise<SqlResult> {
      // the one SQL call the read-only engines answer; everything below compiles Postgres or MySQL
      const { source, secrets } = await load(workspaceId, sourceId, SQL_CONSOLE_TYPES)
      return run(() => executeSql(source, secrets, req))
    },
    async mutate(workspaceId: string, sourceId: string, statements: MutateStatement[]): Promise<MutateResult> {
      const { source, secrets } = await load(workspaceId, sourceId, SQL_SOURCE_TYPES)
      return run(() => mutateSql(source, secrets, statements))
    },
    /** Write-endpoint execution: ordered statements in one transaction (§15.2 write mode). */
    async write(workspaceId: string, sourceId: string, statements: WriteStatement[]): Promise<WriteResult> {
      const { source, secrets } = await load(workspaceId, sourceId, SQL_SOURCE_TYPES)
      return run(() => writeSql(source, secrets, statements))
    },
    /**
     * WORKFLOW_DAG W3 `sql_transform`: run a SELECT inside the source database
     * and keep the result there (`materialize`) or cursor it out in batches
     * (`stream`). The query itself is still read-only by construction — see
     * `prepareSelect` — and the write target is built from escaped identifiers.
     */
    async materialize(
      workspaceId: string,
      sourceId: string,
      req: SqlMaterializeRequest,
    ): Promise<SqlMaterializeResult> {
      const { source, secrets } = await load(workspaceId, sourceId, SQL_SOURCE_TYPES)
      return run(() => materializeSql(source, secrets, req))
    },
    async stream(
      workspaceId: string,
      sourceId: string,
      req: SqlStreamRequest,
      sink: (rows: Record<string, unknown>[]) => Promise<void>,
    ): Promise<SqlStreamResult> {
      const { source, secrets } = await load(workspaceId, sourceId, SQL_SOURCE_TYPES)
      return run(() => streamSql(source, secrets, req, sink))
    },
    /**
     * Privileged DDL path (§22.5) — ONLY the app installer (plan 14) calls this;
     * never exposed on /query/sql routes. Kept here so installs inherit the same
     * pooling, source loading and workspace scoping as every other proxy call.
     */
    installer: {
      async schemaExists(workspaceId: string, sourceId: string, schemaName: string): Promise<boolean> {
        const { source, secrets } = await load(workspaceId, sourceId, SQL_SOURCE_TYPES)
        return run(() => schemaExists(source, secrets, schemaName))
      },
      async install(workspaceId: string, sourceId: string, schemaName: string, statements: string[]): Promise<DdlResult> {
        const { source, secrets } = await load(workspaceId, sourceId, SQL_SOURCE_TYPES)
        return run(() => installDDL(source, secrets, schemaName, statements))
      },
      async runStatements(workspaceId: string, sourceId: string, statements: string[]): Promise<DdlResult> {
        const { source, secrets } = await load(workspaceId, sourceId, SQL_SOURCE_TYPES)
        return run(() => runDDLStatements(source, secrets, statements))
      },
      async dropSchema(workspaceId: string, sourceId: string, schemaName: string): Promise<DdlResult> {
        const { source, secrets } = await load(workspaceId, sourceId, SQL_SOURCE_TYPES)
        return run(() => dropSchemaDDL(source, secrets, schemaName))
      },
      async listTables(workspaceId: string, sourceId: string, schemaName: string): Promise<string[]> {
        const { source, secrets } = await load(workspaceId, sourceId, SQL_SOURCE_TYPES)
        return run(() => listSchemaTables(source, secrets, schemaName))
      },
    },
  },
  mongo: {
    async find(workspaceId: string, sourceId: string, req: MongoFindRequest): Promise<MongoResult> {
      const { source, secrets } = await load(workspaceId, sourceId, ['mongodb'])
      return run(() => findMongo(source, secrets, req))
    },
    async aggregate(workspaceId: string, sourceId: string, req: MongoAggregateRequest): Promise<MongoResult> {
      const { source, secrets } = await load(workspaceId, sourceId, ['mongodb'])
      return run(() => aggregateMongo(source, secrets, req))
    },
    /** server-side callers only — `maxRows` is the caller's ceiling, not a client field */
    async scan(workspaceId: string, sourceId: string, req: MongoScanRequest): Promise<MongoResult> {
      const { source, secrets } = await load(workspaceId, sourceId, ['mongodb'])
      return run(() => scanMongo(source, secrets, req))
    },
    async update(workspaceId: string, sourceId: string, req: MongoUpdateRequest): Promise<MongoUpdateResult> {
      const { source, secrets } = await load(workspaceId, sourceId, ['mongodb'])
      return run(() => updateMongo(source, secrets, req))
    },
  },
  http: {
    async request(workspaceId: string, sourceId: string, req: HttpProxyRequest): Promise<HttpProxyResponse> {
      const { source, secrets } = await load(workspaceId, sourceId, ['bearer'])
      return run(() => requestHttp(workspaceId, source, secrets, req))
    },
  },
}

export type QueryProxy = typeof queryProxy
