import { z } from 'zod'

// §10.1 Dataset shapes — jsonb columns validated here at the route layer.

export const datasetFieldSchema = z.object({
  key: z.string().min(1).max(255),
  label: z.string().min(1).max(255),
  kind: z.enum(['dimension', 'metric']),
})

export type DatasetField = z.infer<typeof datasetFieldSchema>

export const datasetCacheSchema = z.object({
  ttlSeconds: z.number().int().min(1).max(24 * 3600),
})

export type DatasetCache = z.infer<typeof datasetCacheSchema>

/**
 * PLAN_12 D0.2 — where a dataset's rows come from.
 *
 * `connection` is every dataset that shipped before this: a data source and a
 * query, executed by `query-proxy`. The others carry NO credential — a file
 * lives in the platform's own bucket, an object-storage URI is read with
 * credentials the OPERATOR configured, and a Google Drive file is read through
 * a connector whose service-account key is in the vault. That is why no kind
 * takes a secret here: there is nowhere for a caller-supplied credential to go,
 * which is what keeps one out of the browser.
 */
export const datasetFileFormatSchema = z.enum(['csv', 'excel', 'parquet'])
export type DatasetFileFormat = z.infer<typeof datasetFileFormatSchema>

export const datasetStorageProviderSchema = z.enum(['s3', 'r2', 'minio'])
export type DatasetStorageProvider = z.infer<typeof datasetStorageProviderSchema>

/** Options shared by the two file-shaped kinds. A delimiter is CSV-only; a sheet is Excel-only. */
const fileReadOptions = {
  format: datasetFileFormatSchema,
  sheet: z.string().min(1).max(255).optional(),
  delimiter: z.string().min(1).max(4).optional(),
}

export const datasetSourceSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('connection'),
    sourceId: z.string().uuid(),
    query: z.string().min(1).max(20_000),
  }),
  z.object({
    kind: z.literal('file'),
    /** a `dataset_uploads` row id, in this workspace */
    uploadRef: z.string().uuid(),
    filename: z.string().min(1).max(255),
    ...fileReadOptions,
  }),
  z.object({
    kind: z.literal('object_storage'),
    provider: datasetStorageProviderSchema,
    /** provider://bucket/key — the operator's configuration supplies the endpoint and the credential */
    uri: z.string().min(1).max(2000),
    ...fileReadOptions,
  }),
  /**
   * A file in somebody's Google Drive, read through a `google_drive` connector.
   *
   * It carries no credential for the same reason the two above do not: the
   * connector holds the service-account key, and the source names the connector
   * by id. `fileId` is constrained to Drive's own id alphabet, so a caller can
   * name a FILE and can never write a path, a query string or a host into the
   * URL the reader builds.
   *
   * `format` is optional here alone — a native Google Sheet has no file format
   * to declare, and for an uploaded file Drive already knows the type. Sending
   * one overrides that; omitting it lets the file say what it is.
   */
  z.object({
    kind: z.literal('google_drive'),
    /** a `data_sources` row of type `google_drive`, in this workspace */
    connectorId: z.string().uuid(),
    fileId: z.string().min(1).max(255).regex(/^[A-Za-z0-9_-]+$/, 'not a Google Drive file id'),
    fileName: z.string().min(1).max(255),
    mimeType: z.string().max(255).optional(),
    format: datasetFileFormatSchema.optional(),
    /** the tab of a Google Sheet; also the sheet of an .xlsx stored in Drive */
    sheet: z.string().min(1).max(255).optional(),
    /** A1 notation within the tab, for a sheet whose table does not start at A1 */
    range: z.string().min(1).max(64).regex(/^[A-Z]+\d*(:[A-Z]+\d*)?$/, 'expected A1 notation, for example B2:H').optional(),
    delimiter: z.string().min(1).max(4).optional(),
  }),
])

export type DatasetSource = z.infer<typeof datasetSourceSchema>

/**
 * `source` is the shape going forward; `sourceId` + `query` stay accepted so
 * every existing client keeps working, and are what a `connection` source is
 * stored as anyway. Exactly one of the two ways in must be present — a body
 * with neither describes no rows at all.
 */
const datasetBody = {
  label: z.string().min(1).max(255),
  sourceId: z.string().uuid().optional(),
  query: z.string().max(20_000).optional(),
  source: datasetSourceSchema.optional(),
  fields: z.array(datasetFieldSchema).max(500).default([]),
  cache: datasetCacheSchema.nullable().default(null),
}

export const createDatasetSchema = z
  .object(datasetBody)
  .refine((v) => v.source !== undefined || (v.sourceId !== undefined && (v.query ?? '').trim() !== ''), {
    message: 'a dataset needs a source: either { source } or a sourceId and a query',
    path: ['source'],
  })

export const patchDatasetSchema = z
  .object({ ...datasetBody, fields: z.array(datasetFieldSchema).max(500).optional(), cache: datasetCacheSchema.nullable().optional() })
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'empty patch' })

export const variableValueSchema = z.union([
  z.string().max(1000),
  z.number(),
  z.boolean(),
  z.array(z.union([z.string().max(1000), z.number()])).max(100),
])

export const variablesSchema = z
  .record(z.string().min(1).max(64), variableValueSchema)
  .refine((v) => Object.keys(v).length <= 32, { message: 'at most 32 variables' })

export const runBodySchema = z.object({
  variables: variablesSchema.default({}),
})

/**
 * Builder preview — an UNSAVED source. `{ source }` is the shape the editor
 * sends; `{ sourceId, query }` is the pre-D0.2 body, kept working.
 */
export const previewBodySchema = z
  .object({
    sourceId: z.string().uuid().optional(),
    query: z.string().max(20_000).optional(),
    source: datasetSourceSchema.optional(),
    variables: variablesSchema.default({}),
  })
  .refine((v) => v.source !== undefined || (v.sourceId !== undefined && (v.query ?? '').trim() !== ''), {
    message: 'preview needs either { source } or a sourceId and a query',
    path: ['source'],
  })

/** Time range applied to ES queries as a range filter (query-proxy shape). */
export const dataTimeRangeSchema = z.object({
  field: z.string().min(1).max(255),
  from: z.string().min(1).max(64).optional(),
  to: z.string().min(1).max(64).optional(),
})

export type DataTimeRange = z.infer<typeof dataTimeRangeSchema>
