import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { datasetUploads } from '../../db/schema/dashboards.js'
import { errors } from '../../lib/errors.js'
import { getObjectStream, putObject, sanitizeSegment } from '../../lib/storage.js'
import type { DatasetFileFormat } from './schemas.js'

/**
 * PLAN_12 D0.2 — uploaded dataset files.
 *
 * The RAW bytes are stored, not a parsed copy. The editor uploads the file
 * first and only afterwards says how to read it — which sheet, which delimiter
 * — so normalizing at upload time would bake in options the author had not
 * chosen yet, and changing the delimiter later would mean re-uploading.
 */

export type DatasetUploadRow = typeof datasetUploads.$inferSelect

const EXTENSION_FORMATS: Array<[RegExp, DatasetFileFormat]> = [
  [/\.csv$/i, 'csv'],
  [/\.tsv$/i, 'csv'],
  [/\.txt$/i, 'csv'],
  [/\.xlsx$/i, 'excel'],
  [/\.xlsm$/i, 'excel'],
  [/\.xls$/i, 'excel'],
  [/\.parquet$/i, 'parquet'],
  [/\.pq$/i, 'parquet'],
]

/** What the extension says. The dataset's own `source.format` overrides it. */
export function formatFromFilename(filename: string): DatasetFileFormat {
  for (const [pattern, format] of EXTENSION_FORMATS) if (pattern.test(filename)) return format
  throw errors.badRequest(
    'unsupported_file_type',
    `"${filename}" is not a CSV, Excel or Parquet file — those are the formats a dataset can read`,
  )
}

const objectKey = (workspaceId: string, uploadId: string, filename: string): string =>
  `dataset-uploads/${workspaceId}/${uploadId}/${sanitizeSegment(filename)}`

export async function storeUpload(args: {
  workspaceId: string
  userId: string
  filename: string
  body: Buffer
  format: DatasetFileFormat
}): Promise<DatasetUploadRow> {
  const [row] = await db
    .insert(datasetUploads)
    .values({
      workspaceId: args.workspaceId,
      filename: args.filename,
      format: args.format,
      sizeBytes: args.body.length,
      // The id is assigned by the insert, so the key is written on the way back.
      objectKey: '',
      createdBy: args.userId,
    })
    .returning()
  if (!row) throw errors.internal('dataset upload insert failed')

  const key = objectKey(args.workspaceId, row.id, args.filename)
  await putObject(key, args.body, 'application/octet-stream')
  const [updated] = await db
    .update(datasetUploads)
    .set({ objectKey: key })
    .where(eq(datasetUploads.id, row.id))
    .returning()
  return updated ?? { ...row, objectKey: key }
}

export async function loadUpload(workspaceId: string, uploadRef: string): Promise<DatasetUploadRow> {
  const [row] = await db
    .select()
    .from(datasetUploads)
    .where(and(eq(datasetUploads.id, uploadRef), eq(datasetUploads.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('upload', uploadRef)
  return row
}

export async function readUploadBytes(row: DatasetUploadRow): Promise<Buffer> {
  if (!row.objectKey) throw errors.internal(`upload ${row.id} has no stored object`)
  const stream = await getObjectStream(row.objectKey)
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks)
}
