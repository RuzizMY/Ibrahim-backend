import { config } from '../../../config.js'
import { errors } from '../../../lib/errors.js'
import { FIELD_KEY_RE } from '../../analytics/schemas.js'
import type { DatasetField } from '../schemas.js'
import { parseCsv } from './csv.js'
import { parseParquet } from './parquet.js'
import { parseXlsx } from './xlsx.js'

/**
 * PLAN_12 D0.2 — one tabular shape out of a file, whatever the file was.
 *
 * The three readers below it disagree about almost everything; what they all
 * owe this layer is a header and rows. Typing happens HERE and per column, not
 * per cell, because a single cell cannot tell a number from a zip code — a
 * column is only numeric when every value in it is.
 */

export type DatasetFileFormat = 'csv' | 'excel' | 'parquet'

export interface ParseOptions {
  format: DatasetFileFormat
  sheet?: string
  delimiter?: string
  /** row ceiling; a file past it is refused, never truncated */
  maxRows?: number
  maxColumns?: number
}

export interface TabularData {
  fields: DatasetField[]
  rows: Array<Record<string, unknown>>
  /** sheet names, when the file had more than one to choose from */
  sheets?: string[]
}

/**
 * A header cell becomes a field key, and a key is addressed by the semantic
 * layer, filters and calculated expressions — so it must satisfy the same
 * `FIELD_KEY_RE` a curated field does. The original text survives as the label,
 * which is what a reader actually sees.
 */
export function toFieldKey(header: string, index: number, taken: Set<string>): string {
  let key = header.trim().replace(/[^a-zA-Z0-9_.]/g, '_').replace(/_{2,}/g, '_').replace(/^[._]+|[._]+$/g, '')
  if (key === '' || !/^[a-zA-Z_]/.test(key)) key = `column_${index + 1}${key === '' ? '' : `_${key}`}`
  key = key.slice(0, 128)
  if (!FIELD_KEY_RE.test(key)) key = `column_${index + 1}`
  let unique = key
  let n = 2
  while (taken.has(unique)) {
    unique = `${key.slice(0, 120)}_${n}`
    n += 1
  }
  taken.add(unique)
  return unique
}

const NUMERIC_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/
const BOOLEAN_VALUES = new Set(['true', 'false'])

type ColumnType = 'number' | 'boolean' | 'text'

/** What the whole column is. Blank cells vote for nothing — they are nulls, not text. */
function columnType(values: unknown[]): ColumnType {
  let seen = 0
  let numeric = 0
  let boolean = 0
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue
    seen += 1
    if (typeof value === 'number') {
      numeric += 1
      continue
    }
    if (typeof value === 'boolean') {
      boolean += 1
      continue
    }
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (NUMERIC_RE.test(trimmed)) numeric += 1
      else if (BOOLEAN_VALUES.has(trimmed.toLowerCase())) boolean += 1
    }
  }
  if (seen === 0) return 'text'
  if (numeric === seen) return 'number'
  if (boolean === seen) return 'boolean'
  return 'text'
}

function coerce(value: unknown, type: ColumnType): unknown {
  if (value === null || value === undefined || value === '') return null
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'bigint') return Number(value)
  if (type === 'number') {
    if (typeof value === 'number') return value
    const num = Number(String(value).trim())
    return Number.isFinite(num) ? num : null
  }
  if (type === 'boolean') {
    if (typeof value === 'boolean') return value
    return String(value).trim().toLowerCase() === 'true'
  }
  if (typeof value === 'object') return value
  return typeof value === 'string' ? value : String(value)
}

/**
 * Header + body of raw cells → typed rows and the fields describing them.
 * Exported because a Google Sheet arrives as exactly this — a header row and
 * body rows — with no file to parse first, and typing it a second way would be
 * a second set of answers to "is this column a number".
 */
export function tabulate(header: unknown[], body: Array<Array<unknown>>, maxColumns: number): TabularData {
  if (header.length > maxColumns) {
    throw errors.badRequest('too_many_columns', `the file has ${header.length} columns, past the ${maxColumns} ceiling`)
  }
  const taken = new Set<string>()
  const keys = header.map((cell, index) => toFieldKey(cell === null || cell === undefined ? '' : String(cell), index, taken))
  const labels = header.map((cell, index) => {
    const text = cell === null || cell === undefined ? '' : String(cell).trim()
    return text === '' ? keys[index]! : text
  })
  const types = keys.map((_, index) => columnType(body.map((row) => row[index])))

  const rows = body.map((row) => {
    const out: Record<string, unknown> = {}
    keys.forEach((key, index) => {
      out[key] = coerce(row[index], types[index]!)
    })
    return out
  })

  return {
    fields: keys.map((key, index) => ({
      key,
      label: labels[index]!,
      kind: types[index] === 'number' ? ('metric' as const) : ('dimension' as const),
    })),
    rows,
  }
}

export const tooLarge = (rowCount: number, maxRows: number): never => {
  throw errors.badRequest(
    'dataset_too_large',
    `this file holds more than ${maxRows} rows; a file dataset is read into memory to be aggregated, so past that ` +
      'ceiling it must be loaded into a database and the dataset pointed at a query instead.',
    { maxRows, rowCount },
  )
}

export async function parseTabularFile(buf: Buffer, opts: ParseOptions): Promise<TabularData> {
  const maxRows = opts.maxRows ?? config.DATASET_FILE_MAX_ROWS
  const maxColumns = opts.maxColumns ?? config.DATASET_FILE_MAX_COLUMNS

  if (opts.format === 'csv') {
    // maxRows + 1 for the header, and one more so passing the ceiling is
    // detectable rather than indistinguishable from landing exactly on it.
    const rows = parseCsv(buf.toString('utf8'), { delimiter: opts.delimiter, maxRows: maxRows + 2 })
    if (rows.length === 0) throw errors.badRequest('empty_file', 'the file has no rows')
    if (rows.length - 1 > maxRows) tooLarge(rows.length - 1, maxRows)
    return tabulate(rows[0]!, rows.slice(1), maxColumns)
  }

  if (opts.format === 'excel') {
    const sheet = parseXlsx(buf, {
      sheet: opts.sheet,
      maxRows: maxRows + 2,
      maxColumns,
      maxEntryBytes: config.DATASET_UPLOAD_MAX_BYTES,
    })
    if (sheet.rows.length === 0) throw errors.badRequest('empty_file', `sheet "${sheet.sheet}" has no rows`)
    if (sheet.rows.length - 1 > maxRows) tooLarge(sheet.rows.length - 1, maxRows)
    const width = sheet.rows.reduce((max, row) => Math.max(max, row.length), 0)
    const header = sheet.rows[0]!
    while (header.length < width) header.push(null)
    const data = tabulate(header, sheet.rows.slice(1), maxColumns)
    return { ...data, sheets: sheet.sheetNames }
  }

  const table = await parseParquet(buf, { maxRows, maxColumns })
  // Parquet already names and types its columns; keys still go through the same
  // sanitizer, because a Parquet column name may be anything at all.
  const taken = new Set<string>()
  const keys = table.columns.map((name, index) => toFieldKey(name, index, taken))
  const types = table.columns.map((name, index) =>
    columnType(table.rows.slice(0, 1000).map((row) => row[name])),
  )
  const rows = table.rows.map((row) => {
    const out: Record<string, unknown> = {}
    table.columns.forEach((name, index) => {
      out[keys[index]!] = coerce(row[name], types[index]!)
    })
    return out
  })
  return {
    fields: keys.map((key, index) => ({
      key,
      label: table.columns[index]!,
      kind: types[index] === 'number' ? ('metric' as const) : ('dimension' as const),
    })),
    rows,
  }
}
