import { errors } from '../../../lib/errors.js'

/**
 * PLAN_12 D0.2 — RFC 4180 CSV, hand-written.
 *
 * Hand-written for the same reason `pipelines/junit.ts` is: a dataset file is
 * untrusted input, and the parsers on npm that handle every dialect also carry
 * every dialect's surprises. This one does quoted fields, escaped quotes,
 * embedded newlines, CRLF and a BOM, and nothing else — a file it cannot read
 * is a refusal the author can act on, not a silently mangled column.
 */

/** Delimiters worth guessing between when the author did not say. */
const CANDIDATES = [',', ';', '\t', '|']

/**
 * Guess from the first non-empty line, counting only characters OUTSIDE quotes
 * so a comma inside "Doe, John" never wins the vote.
 */
export function sniffDelimiter(text: string): string {
  const line = firstLine(text)
  let best = ','
  let bestCount = 0
  for (const candidate of CANDIDATES) {
    let count = 0
    let quoted = false
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]
      if (ch === '"') {
        if (quoted && line[i + 1] === '"') i += 1
        else quoted = !quoted
      } else if (!quoted && ch === candidate) count += 1
    }
    if (count > bestCount) {
      best = candidate
      bestCount = count
    }
  }
  return best
}

function firstLine(text: string): string {
  let quoted = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '"') {
      if (quoted && text[i + 1] === '"') i += 1
      else quoted = !quoted
    } else if (!quoted && (ch === '\n' || ch === '\r')) {
      return text.slice(0, i)
    }
  }
  return text
}

export interface CsvOptions {
  delimiter?: string
  /** hard stop, including the header row — the caller's row ceiling */
  maxRows?: number
}

/**
 * Rows of raw strings, header included. Typing happens one layer up, over the
 * whole column, because a single cell cannot tell a number from a zip code.
 */
export function parseCsv(input: string, opts: CsvOptions = {}): string[][] {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input
  const delimiter = opts.delimiter && opts.delimiter.length > 0 ? opts.delimiter[0]! : sniffDelimiter(text)
  if (delimiter === '"') {
    throw errors.badRequest('invalid_delimiter', 'a double quote cannot be the delimiter')
  }

  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  let dirty = false // this row has content, so a trailing empty field still counts

  const endField = () => {
    row.push(field)
    field = ''
    dirty = true
  }
  const endRow = () => {
    endField()
    rows.push(row)
    row = []
    dirty = false
  }

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i += 1
        } else quoted = false
      } else field += ch
      continue
    }
    if (ch === '"' && field === '') {
      quoted = true
      dirty = true
      continue
    }
    if (ch === delimiter) {
      endField()
      continue
    }
    if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1
      endRow()
      if (opts.maxRows !== undefined && rows.length > opts.maxRows) return rows
      continue
    }
    if (ch === '\n') {
      endRow()
      if (opts.maxRows !== undefined && rows.length > opts.maxRows) return rows
      continue
    }
    field += ch
    dirty = true
  }
  if (quoted) {
    throw errors.badRequest('invalid_csv', 'the file ends inside a quoted field — an unbalanced " somewhere above')
  }
  if (dirty || field !== '') endRow()

  return rows
}
