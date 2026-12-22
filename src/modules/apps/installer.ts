import { eq } from 'drizzle-orm'
import type { Job } from 'bullmq'
import { pino } from 'pino'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { appInstalls } from '../../db/schema/apps.js'
import { emitEvent } from '../../events/index.js'
import type { QueuePayloads } from '../../queue/types.js'
import { loadSource } from '../data-sources/service.js'
import { queryProxy } from '../query-proxy/service.js'
import { getApp, type TableDef } from './catalog.js'
import { generateDDL } from './ddl.js'
import { seedInstallCollection, seedInstallEndpoints } from './endpoints.js'
import { dialectForSourceType, type AppInstallRow } from './service.js'

const log = pino({ name: 'app-installer', level: config.LOG_LEVEL })

const nowIso = (): string => new Date().toISOString()

/**
 * App installer job (§18, plan 14 task 2): create schema → run DDL in FK order →
 * verify (introspect vs catalog) → status installed. On failure → status failed
 * + error; pg leaves no partial schema (transactional DDL), mysql best-effort
 * drops the created database. Per-job isolation: never throws.
 */
export async function processAppInstall(job: Pick<Job<QueuePayloads['app-installs']>, 'data'>): Promise<void> {
  const { installId } = job.data
  try {
    await runInstall(installId)
  } catch (err) {
    log.error({ err: (err as Error).message, installId }, 'app install escaped')
    await db
      .update(appInstalls)
      .set({ status: 'failed', error: (err as Error).message })
      .where(eq(appInstalls.id, installId))
      .catch(() => {})
  }
}

async function runInstall(installId: string): Promise<void> {
  const [install] = await db.select().from(appInstalls).where(eq(appInstalls.id, installId)).limit(1)
  if (!install || install.status !== 'installing') return // gone or already claimed

  const fail = async (message: string): Promise<void> => {
    await db.update(appInstalls).set({ status: 'failed', error: message }).where(eq(appInstalls.id, install.id))
    emitInstallEvent(install, 'app.install.failed', { error: message })
    log.warn({ installId: install.id, appId: install.appId }, `app install failed: ${message}`)
  }

  let dialect: 'postgresql' | 'mysql'
  try {
    const source = await loadSource(install.workspaceId, install.dataSourceId)
    dialect = dialectForSourceType(source.type)
  } catch (err) {
    return fail((err as Error).message)
  }

  const tables = install.catalog as TableDef[]
  let statements: string[]
  try {
    statements = generateDDL(tables, dialect, install.schemaName).statements
  } catch (err) {
    return fail((err as Error).message)
  }

  try {
    await queryProxy.sql.installer.install(install.workspaceId, install.dataSourceId, install.schemaName, statements)
  } catch (err) {
    return fail(`DDL execution failed: ${(err as Error).message}`)
  }

  // verify: every catalog table must now exist in the schema (§18 "verify")
  try {
    const present = new Set(await queryProxy.sql.installer.listTables(install.workspaceId, install.dataSourceId, install.schemaName))
    const missing = tables.map((t) => t.name).filter((name) => !present.has(name))
    if (missing.length > 0) return fail(`verification failed: missing tables ${missing.join(', ')}`)
  } catch (err) {
    return fail(`verification failed: ${(err as Error).message}`)
  }

  // seed the app's API (§18): CRUD + business-logic endpoints over the new schema
  let endpointCount = 0
  const appDef = getApp(install.appId)
  if (appDef) {
    const seedInput = {
      workspaceId: install.workspaceId,
      appInstallId: install.id,
      dataSourceId: install.dataSourceId,
      schemaName: install.schemaName,
      dialect,
      createdBy: install.createdBy,
    }
    try {
      endpointCount = await seedInstallEndpoints(appDef, seedInput)
      // mirror the seeded API as an editable/testable API Builder collection
      await seedInstallCollection(appDef, seedInput)
    } catch (err) {
      return fail(`endpoint seeding failed: ${(err as Error).message}`)
    }
  }

  await db
    .update(appInstalls)
    .set({ status: 'installed', installedAt: nowIso(), error: null })
    .where(eq(appInstalls.id, install.id))
  emitInstallEvent(install, 'app.install.completed', { tables: tables.length, endpoints: endpointCount })
  log.info(
    { installId: install.id, appId: install.appId, schema: install.schemaName, endpoints: endpointCount },
    'app installed',
  )
}

function emitInstallEvent(install: AppInstallRow, kind: string, payload: Record<string, unknown>): void {
  emitEvent({
    workspaceId: install.workspaceId,
    kind,
    resourceType: 'app_install',
    resourceId: install.id,
    payload: {
      appId: install.appId,
      appVersion: install.appVersion,
      dataSourceId: install.dataSourceId,
      schemaName: install.schemaName,
      ...payload,
    },
  })
}
