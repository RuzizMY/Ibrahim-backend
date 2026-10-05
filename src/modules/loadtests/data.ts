import { config } from '../../config.js'
import { errors } from '../../lib/errors.js'
import { parseCsv } from '../datasets/files/csv.js'
import { parseTabularFile, toFieldKey } from '../datasets/files/index.js'
import { loadUpload, readUploadBytes } from '../datasets/uploads.js'
import type { TestData } from './schemas.js'

/**
 * K6_TESTING L1 — test data for a run.
 *
 * The file is the upload PLAN_12 D0.2 already stores (`dataset_uploads`), read
 * with the readers that module ships. Two things differ from how a dataset
 * reads it, both because these rows are INPUT to requests rather than numbers
 * to aggregate:
 *
 * - A CSV cell stays the text that was typed. The dataset reader types a column
 *   as a number when every value looks like one, which turns the PIN `0042`
 *   into `42` — correct for a chart, a wrong request for a login.
 * - The ceiling is its own (`LOADTEST_DATA_MAX_ROWS`), far below a dataset's:
 *   every row is copied into the load generator's memory.
 *
 * Past either ceiling the run is refused, never given the first N rows: a test
 * that silently reuses a tenth of its accounts measures something else.
 */

export interface TestRows {
  columns: string[]
  rows: Array<Record<string, string>>
}

const cell = (value: unknown): string => {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

/** Header + raw cells → rows keyed the way the upload preview named the columns. */
export function rowsFromCsv(text: string, maxRows: number): TestRows {
  const table = parseCsv(text, { maxRows: maxRows + 2 })
  if (table.length < 2) throw errors.badRequest('empty_file', 'The data file has a header and no rows')
  if (table.length - 1 > maxRows) {
    throw errors.badRequest('test_data_too_large', `The data file holds more than ${maxRows} rows, the limit for test data`)
  }
  const taken = new Set<string>()
  const columns = table[0]!.map((header, i) => toFieldKey(String(header ?? ''), i, taken))
  const rows = table
    .slice(1)
    // a trailing blank line is not a row of empty credentials
    .filter((cells) => cells.some((c) => c !== ''))
    .map((cells) => Object.fromEntries(columns.map((key, i) => [key, cells[i] ?? ''])))
  if (rows.length === 0) throw errors.badRequest('empty_file', 'The data file has a header and no rows')
  return { columns, rows }
}

export async function loadTestRows(workspaceId: string, data: NonNullable<TestData>): Promise<TestRows> {
  // workspace-scoped: a reference from another workspace is a 404, not a file
  const upload = await loadUpload(workspaceId, data.uploadRef)
  const bytes = await readUploadBytes(upload)
  const maxRows = config.LOADTEST_DATA_MAX_ROWS
  if (upload.format === 'csv') return rowsFromCsv(bytes.toString('utf8'), maxRows)

  let parsed
  try {
    parsed = await parseTabularFile(bytes, { format: upload.format, maxRows })
  } catch (e) {
    if ((e as { code?: string }).code === 'dataset_too_large') {
      throw errors.badRequest('test_data_too_large', `The data file holds more than ${maxRows} rows, the limit for test data`)
    }
    throw e
  }
  if (parsed.rows.length === 0) throw errors.badRequest('empty_file', 'The data file has no rows')
  const columns = parsed.fields.map((f) => f.key)
  return { columns, rows: parsed.rows.map((row) => Object.fromEntries(columns.map((key) => [key, cell(row[key])]))) }
}

/** The file the engine reads, refused past the byte ceiling. */
export function serializeRows(rows: TestRows['rows']): string {
  const text = JSON.stringify(rows)
  if (Buffer.byteLength(text) > config.LOADTEST_DATA_MAX_BYTES) {
    throw errors.badRequest(
      'test_data_too_large',
      `The data file is larger than ${Math.round(config.LOADTEST_DATA_MAX_BYTES / 1024 / 1024)} MB once read, the limit for test data`,
    )
  }
  return text
}
