import { parquetMetadata, parquetReadObjects } from 'hyparquet'
import { compressors } from 'hyparquet-compressors'
import { errors } from '../../../lib/errors.js'

/**
 * PLAN_12 D0.2 — Parquet.
 *
 * `hyparquet` is a dependency rather than another hand-written parser: Parquet
 * is a columnar format with a Thrift footer, dictionary and RLE encodings and
 * four compression codecs, and a partial implementation of it would read some
 * files WRONG rather than failing to read them — which is the failure mode this
 * codebase refuses everywhere else.
 *
 * The row count is checked against the ceiling from the FOOTER, before any
 * column is decoded, so an oversized file costs a metadata read and not a heap.
 */

export interface ParquetOptions {
  maxRows: number
  maxColumns: number
}

export interface ParquetTable {
  columns: string[]
  rows: Array<Record<string, unknown>>
}

export async function parseParquet(buf: Buffer, opts: ParquetOptions): Promise<ParquetTable> {
  const file = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer

  let metadata: ReturnType<typeof parquetMetadata>
  try {
    metadata = parquetMetadata(file)
  } catch {
    throw errors.badRequest('invalid_parquet', 'the file is not a readable Parquet file')
  }

  const rowCount = Number(metadata.num_rows)
  if (rowCount > opts.maxRows) {
    throw errors.badRequest(
      'dataset_too_large',
      `this Parquet file holds ${rowCount} rows; the ceiling for a file dataset is ${opts.maxRows}. ` +
        'Load it into a database and point the dataset at a query instead.',
    )
  }
  // The root schema element is the message itself; its children are the columns.
  const columns = metadata.schema.slice(1).map((element) => element.name)
  if (columns.length > opts.maxColumns) {
    throw errors.badRequest('too_many_columns', `the file has ${columns.length} columns, past the ${opts.maxColumns} ceiling`)
  }

  let rows: Array<Record<string, unknown>>
  try {
    rows = (await parquetReadObjects({ file, compressors })) as Array<Record<string, unknown>>
  } catch (err) {
    throw errors.badRequest('invalid_parquet', `the Parquet file could not be read: ${(err as Error).message}`)
  }
  return { columns, rows }
}
