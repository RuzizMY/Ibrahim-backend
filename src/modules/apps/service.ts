import { and, eq, inArray } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { appInstalls } from '../../db/schema/apps.js'
import { errors } from '../../lib/errors.js'
import { getQueue } from '../../queue/index.js'
import { registerDependentCheck } from '../data-sources/dependents.js'
import { SQL_SOURCE_TYPES, sqlDialectOf } from '../data-sources/registry.js'
import type { TableDef } from './catalog.js'
import type { Dialect } from './schemas.js'

export type AppInstallRow = typeof appInstalls.$inferSelect

/** SQL source type → DDL dialect (only postgresql|mysql can host an app). */
export function dialectForSourceType(type: string): Dialect {
  const dialect = sqlDialectOf(type)
  if (dialect) return dialect
  throw errors.badRequest('wrong_source_type', `Apps install only into ${SQL_SOURCE_TYPES.join(', ')} sources`)
}

export async function loadInstall(workspaceId: string, id: string): Promise<AppInstallRow> {
  const [row] = await db
    .select()
    .from(appInstalls)
    .where(and(eq(appInstalls.id, id), eq(appInstalls.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('app install', id)
  return row
}

/** An active (installing|installed) install already occupying this source+schema blocks a new one. */
export async function findConflictingInstall(
  workspaceId: string,
  dataSourceId: string,
  schemaName: string,
): Promise<AppInstallRow | null> {
  const [row] = await db
    .select()
    .from(appInstalls)
    .where(
      and(
        eq(appInstalls.workspaceId, workspaceId),
        eq(appInstalls.dataSourceId, dataSourceId),
        eq(appInstalls.schemaName, schemaName),
        inArray(appInstalls.status, ['installing', 'installed']),
      ),
    )
    .limit(1)
  return row ?? null
}

/** Insert an `installing` row and enqueue the installer job (§18). */
export async function createInstall(input: {
  workspaceId: string
  appId: string
  appVersion: number
  dataSourceId: string
  schemaName: string
  catalog: TableDef[]
  createdBy: string
}): Promise<AppInstallRow> {
  const [row] = await db
    .insert(appInstalls)
    .values({
      workspaceId: input.workspaceId,
      appId: input.appId,
      appVersion: input.appVersion,
      dataSourceId: input.dataSourceId,
      schemaName: input.schemaName,
      catalog: input.catalog,
      status: 'installing',
      createdBy: input.createdBy,
    })
    .returning()
  if (!row) throw errors.internal('app install insert failed')
  const job = await getQueue('app-installs').add('install', {
    meta: { workspaceId: input.workspaceId, enqueuedAt: new Date().toISOString() },
    installId: row.id,
  })
  return { ...row, jobId: job.id } as AppInstallRow & { jobId?: string }
}

// §5.2 DELETE guard: a data source can't be deleted while an app is installed on it.
registerDependentCheck(async (workspaceId, sourceId) => {
  const rows = await db
    .select({ id: appInstalls.id, appId: appInstalls.appId, schemaName: appInstalls.schemaName })
    .from(appInstalls)
    .where(
      and(
        eq(appInstalls.workspaceId, workspaceId),
        eq(appInstalls.dataSourceId, sourceId),
        inArray(appInstalls.status, ['installing', 'installed']),
      ),
    )
  return rows.map((r) => ({ type: 'app_install', id: r.id, name: `${r.appId} (${r.schemaName})` }))
})
