import multipart from '@fastify/multipart'
import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, desc, eq, lt, or } from 'drizzle-orm'
import { z } from 'zod'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { datasets, visualizations } from '../../db/schema/dashboards.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { DEFAULT_LIMIT, MAX_LIMIT, decodeCursor, toPage } from '../../lib/pagination.js'
import { loadSource } from '../data-sources/service.js'
import { parseTabularFile } from './files/index.js'
import { listDriveFiles, listSheetTabs } from './google-drive.js'
import { parseObjectUri } from './objects.js'
import {
  createDatasetSchema,
  patchDatasetSchema,
  previewBodySchema,
  runBodySchema,
  type DatasetSource,
} from './schemas.js'
import { clearFileCache } from './source.js'
import {
  PREVIEW_MAX_ROWS,
  TABULAR_SOURCE_TYPES,
  datasetSourceOf,
  loadDataset,
  runDataset,
  runDatasetSource,
  type DatasetRow,
} from './service.js'
import { formatFromFilename, loadUpload, storeUpload } from './uploads.js'

/** Datasets CRUD + run/preview (§10.2). Reads Viewer+, writes Editor+. */

const driveListQuerySchema = z.object({
  connectorId: z.string().uuid(),
  search: z.string().max(255).optional(),
  folderId: z.string().max(255).optional(),
  pageToken: z.string().max(4000).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
})

const driveSheetsQuerySchema = z.object({
  connectorId: z.string().uuid(),
  fileId: z.string().min(1).max(255),
})

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT),
  cursor: z.string().optional(),
})

const serializeDataset = (row: DatasetRow) => ({
  id: row.id,
  workspaceId: row.workspaceId,
  label: row.label,
  sourceId: row.sourceId,
  query: row.query,
  source: datasetSourceOf(row),
  fields: row.fields,
  cache: row.cache,
  refreshedAt: row.refreshedAt,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

/** Referential validation: the source must exist in the workspace and be a tabular kind. */
async function validateSourceRef(workspaceId: string, sourceId: string): Promise<void> {
  const source = await loadSource(workspaceId, sourceId)
  if (!TABULAR_SOURCE_TYPES.includes(source.type)) {
    throw errors.badRequest('wrong_source_type', `Datasets require a ${TABULAR_SOURCE_TYPES.join(' or ')} source`)
  }
}

/**
 * PLAN_12 D0.2 — the body's two ways of naming a source, resolved into one.
 * `{ source }` wins when both are present, because it is the shape that can
 * describe all three kinds; a body with only `sourceId` + `query` is the
 * pre-D0.2 client and means the connection it always meant.
 */
function bodySource(body: { sourceId?: string; query?: string; source?: DatasetSource }): DatasetSource | null {
  if (body.source) return body.source
  if (body.sourceId && (body.query ?? '').trim() !== '') {
    return { kind: 'connection', sourceId: body.sourceId, query: body.query! }
  }
  return null
}

/**
 * Referential validation per kind. A file must name an upload IN THIS
 * workspace — the ref is a row id, so without this check one workspace could
 * read another's file by guessing one. An object URI is parsed now rather than
 * at the first query, so a typo is a save-time error.
 */
async function validateSource(workspaceId: string, source: DatasetSource): Promise<void> {
  if (source.kind === 'connection') return validateSourceRef(workspaceId, source.sourceId)
  if (source.kind === 'file') {
    await loadUpload(workspaceId, source.uploadRef)
    return
  }
  if (source.kind === 'google_drive') {
    // Same reasoning as the upload ref: the connector is named by id, so
    // without a workspace-scoped load one workspace could read through
    // another's Google credential by guessing one.
    const connector = await loadSource(workspaceId, source.connectorId)
    if (connector.type !== 'google_drive') {
      throw errors.badRequest('wrong_source_type', `"${connector.name}" is a ${connector.type} connector, not Google Drive`)
    }
    return
  }
  parseObjectUri(source.uri, source.provider)
}

/**
 * What the row stores. `source_id` and `query` stay populated for a connection,
 * so every reader written before D0.2 — the data-source delete guard, the SQL
 * compiler's subquery — keeps working unchanged; a file dataset has no
 * connection, so they hold null and the human-readable name of the file.
 */
/**
 * A PATCH's new source, if it changed one. `{ source }` replaces it outright;
 * a lone `sourceId` or `query` is the pre-D0.2 client editing a connection and
 * is MERGED with what is stored, so "change the query" stays one field. The
 * same patch against a file dataset is refused rather than half-applied: on
 * those rows `query` is the file's name, not a statement, and writing one there
 * would produce a dataset that reads nothing.
 */
function patchedSource(
  body: { sourceId?: string; query?: string; source?: DatasetSource },
  existing: DatasetRow,
): DatasetSource | null {
  if (body.source) return body.source
  if (body.sourceId === undefined && body.query === undefined) return null
  const current = datasetSourceOf(existing)
  if (current.kind !== 'connection') {
    throw errors.badRequest(
      'wrong_source_kind',
      `this dataset reads a ${current.kind} source — change it by sending a whole { source } object`,
    )
  }
  return {
    kind: 'connection',
    sourceId: body.sourceId ?? current.sourceId,
    query: body.query ?? current.query,
  }
}

function sourceColumns(source: DatasetSource): { sourceId: string | null; query: string; source: DatasetSource } {
  if (source.kind === 'connection') return { sourceId: source.sourceId, query: source.query, source }
  return { sourceId: null, query: sourceLabel(source), source }
}

/** The human-readable name of a sourceless dataset — what `query` holds on those rows. */
function sourceLabel(source: DatasetSource): string {
  if (source.kind === 'file') return source.filename
  if (source.kind === 'google_drive') return source.fileName
  if (source.kind === 'object_storage') return source.uri
  return source.query
}

export async function datasetRoutes(app: FastifyInstance): Promise<void> {
  // Content-type parsers are plugin-scoped: multipart applies to /datasets/* only.
  await app.register(multipart, {
    limits: { fileSize: config.DATASET_UPLOAD_MAX_BYTES, files: 1, fields: 10 },
  })

  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:datasets')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:datasets')]

  const audit = (
    req: { workspaceId?: string | null; auth: { userId: string } | null; ip: string },
    action: string,
    id: string,
    metadata?: Record<string, unknown>,
  ) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action,
      resourceType: 'dataset',
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  app.get('/datasets', { preHandler: read }, async (req) => {
    const query = listQuerySchema.parse(req.query)
    const conds = [eq(datasets.workspaceId, req.workspaceId!)]
    if (query.cursor) {
      const c = decodeCursor(query.cursor)
      conds.push(or(lt(datasets.createdAt, c.createdAt), and(eq(datasets.createdAt, c.createdAt), lt(datasets.id, c.id)))!)
    }
    const rows = await db
      .select()
      .from(datasets)
      .where(and(...conds))
      .orderBy(desc(datasets.createdAt), desc(datasets.id))
      .limit(query.limit + 1)
    const page = toPage(rows, query.limit)
    return { items: page.items.map(serializeDataset), nextCursor: page.nextCursor }
  })

  app.post('/datasets', { preHandler: write }, async (req, reply) => {
    const body = createDatasetSchema.parse(req.body)
    const source = bodySource(body)!
    await validateSource(req.workspaceId!, source)
    const [row] = await db
      .insert(datasets)
      .values({
        label: body.label,
        fields: body.fields,
        cache: body.cache,
        ...sourceColumns(source),
        workspaceId: req.workspaceId!,
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('dataset insert failed')
    await audit(req, 'dataset.create', row.id, { label: row.label })
    return reply.status(201).send(serializeDataset(row))
  })

  // §10.2 builder live preview — no persistence, no cache, hard row cap
  app.post('/datasets/preview', { preHandler: read }, async (req) => {
    const body = previewBodySchema.parse(req.body)
    const source = bodySource(body)!
    await validateSource(req.workspaceId!, source)
    const result = await runDatasetSource(req.workspaceId!, source, body.variables, { maxRows: PREVIEW_MAX_ROWS })
    return { ...result, fromCache: false }
  })

  /**
   * PLAN_12 D0.2 — upload a file for a dataset to read.
   *
   * The file is PARSED before it is stored: a workbook we cannot read, or one
   * past the row ceiling, should fail at the upload the author is watching, not
   * at the first chart somebody builds on it three screens later. The parse
   * result comes back as fields + sample rows, so the editor learns the columns
   * without a second round trip — the same thing a connection preview does.
   *
   * The upload is not yet a dataset: nothing references it until a `POST
   * /datasets` names its `uploadRef`.
   */
  app.post('/datasets/uploads', { preHandler: write }, async (req, reply) => {
    if (!req.isMultipart()) throw errors.badRequest('invalid_body', 'Expected a multipart file upload')
    const file = await req.file()
    if (!file) throw errors.badRequest('missing_file', 'Multipart body has no file part')

    const format = formatFromFilename(file.filename)
    let body: Buffer
    try {
      body = await file.toBuffer()
    } catch {
      // @fastify/multipart throws once the part exceeds limits.fileSize
      throw errors.badRequest(
        'file_too_large',
        `Dataset files are capped at ${config.DATASET_UPLOAD_MAX_BYTES} bytes`,
      )
    }
    if (body.length === 0) throw errors.badRequest('empty_file', 'the uploaded file is empty')

    const parsed = await parseTabularFile(body, { format })
    const upload = await storeUpload({
      workspaceId: req.workspaceId!,
      userId: req.auth!.userId,
      filename: file.filename,
      body,
      format,
    })
    await audit(req, 'dataset.upload', upload.id, {
      filename: upload.filename,
      sizeBytes: upload.sizeBytes,
      format,
      rows: parsed.rows.length,
    })
    return reply.status(201).send({
      uploadRef: upload.id,
      filename: upload.filename,
      sizeBytes: upload.sizeBytes,
      format,
      fields: parsed.fields,
      rows: parsed.rows.slice(0, PREVIEW_MAX_ROWS),
      rowCount: parsed.rows.length,
      ...(parsed.sheets ? { sheets: parsed.sheets } : {}),
    })
  })

  /**
   * PLAN_12 D0.3 — the Google Drive file picker.
   *
   * A dataset stores a file ID, and nobody knows one; this is how the editor
   * turns "that sheet of last quarter's orders" into one. The listing is the
   * service account's own view of Drive — which is only what has been shared
   * with it — so there is nothing here to scope beyond the connector, and the
   * connector is loaded workspace-scoped before a token is minted.
   */
  app.get('/datasets/google-drive/files', { preHandler: read }, async (req) => {
    const query = driveListQuerySchema.parse(req.query)
    return listDriveFiles(req.workspaceId!, query.connectorId, {
      ...(query.search ? { search: query.search } : {}),
      ...(query.folderId ? { folderId: query.folderId } : {}),
      ...(query.pageToken ? { pageToken: query.pageToken } : {}),
      limit: query.limit,
    })
  })

  /** The tabs of one spreadsheet, so the editor offers them instead of asking for a name. */
  app.get('/datasets/google-drive/sheets', { preHandler: read }, async (req) => {
    const query = driveSheetsQuerySchema.parse(req.query)
    return { items: await listSheetTabs(req.workspaceId!, query.connectorId, query.fileId) }
  })

  app.get('/datasets/:id', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    return serializeDataset(await loadDataset(req.workspaceId!, id))
  })

  app.patch('/datasets/:id', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const body = patchDatasetSchema.parse(req.body)
    const existing = await loadDataset(req.workspaceId!, id)
    const source = patchedSource(body, existing)
    if (source) await validateSource(req.workspaceId!, source)
    if (Object.keys(body).length === 0) return serializeDataset(existing)
    const values = {
      ...(body.label !== undefined ? { label: body.label } : {}),
      ...(body.fields !== undefined ? { fields: body.fields } : {}),
      ...(body.cache !== undefined ? { cache: body.cache } : {}),
      ...(source ? sourceColumns(source) : {}),
    }
    // A file dataset's parsed rows are cached in front of storage; changing the
    // sheet or the delimiter changes what the file MEANS, so drop it rather
    // than serve the previous reading for another cache lifetime.
    if (source && source.kind !== 'connection') clearFileCache()
    const [row] = await db
      .update(datasets)
      .set(values)
      .where(and(eq(datasets.id, id), eq(datasets.workspaceId, req.workspaceId!)))
      .returning()
    await audit(req, 'dataset.update', id, { fields: Object.keys(values) })
    return serializeDataset(row ?? existing)
  })

  app.delete('/datasets/:id', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await loadDataset(req.workspaceId!, id)
    const dependents = await db
      .select({ id: visualizations.id, name: visualizations.name })
      .from(visualizations)
      .where(and(eq(visualizations.workspaceId, req.workspaceId!), eq(visualizations.datasetId, id)))
    if (dependents.length > 0) {
      throw errors.conflict('dataset_in_use', 'Dataset is referenced by visualizations', {
        dependents: dependents.map((d) => ({ type: 'visualization', id: d.id, name: d.name })),
      })
    }
    await db.delete(datasets).where(and(eq(datasets.id, id), eq(datasets.workspaceId, req.workspaceId!)))
    await audit(req, 'dataset.delete', id)
    return reply.status(204).send()
  })

  // §10.2: { variables? } → { fields, rows, elapsedMs, fromCache }
  app.post('/datasets/:id/run', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const body = runBodySchema.parse(req.body ?? {})
    const dataset = await loadDataset(req.workspaceId!, id)
    return runDataset(app.redis, req.workspaceId!, dataset, body.variables)
  })
}
