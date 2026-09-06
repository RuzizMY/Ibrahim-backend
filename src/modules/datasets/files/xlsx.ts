import { errors } from '../../../lib/errors.js'
import { readZipEntries, readZipEntry, type ZipEntry } from './zip.js'

/**
 * PLAN_12 D0.2 — .xlsx reader.
 *
 * Hand-written on top of `zip.ts` and a tag scanner, the `pipelines/junit.ts`
 * precedent: no DOCTYPE is ever processed and no entity is ever resolved, so a
 * hostile workbook cannot XXE or billion-laughs the API. Only the parts a
 * table needs are read — workbook, rels, shared strings, number formats and one
 * sheet — and anything else in the archive is ignored.
 *
 * .xls (the pre-2007 binary format) is a different format entirely and is
 * refused by name rather than half-read.
 */

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

/** Only the five predefined entities and numeric references. A custom entity is left as written. */
function decodeXml(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : match
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : match
    }
    return XML_ENTITIES[body] ?? match
  })
}

const attr = (tag: string, name: string): string | undefined => {
  const match = new RegExp(`\\s${name}\\s*=\\s*"([^"]*)"`).exec(tag)
  return match ? decodeXml(match[1]!) : undefined
}

/** Text of every <t> inside a fragment, concatenated — a rich-text cell is many runs. */
function sharedStringText(fragment: string): string {
  let out = ''
  const re = /<t\b[^>]*?(\/>|>([\s\S]*?)<\/t>)/g
  let match: RegExpExecArray | null
  while ((match = re.exec(fragment))) out += match[2] === undefined ? '' : decodeXml(match[2])
  return out
}

function parseSharedStrings(xml: string): string[] {
  const out: string[] = []
  const re = /<si\b[^>]*?(\/>|>([\s\S]*?)<\/si>)/g
  let match: RegExpExecArray | null
  while ((match = re.exec(xml))) out.push(match[2] === undefined ? '' : sharedStringText(match[2]))
  return out
}

// Number formats Excel treats as dates. A cell's value is always a serial
// number; only its format says whether the author meant a date, so this is the
// one place the distinction can be made at all.
const BUILTIN_DATE_FORMATS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 30, 36, 45, 46, 47, 50, 57])

const isDateFormatCode = (code: string): boolean => {
  const stripped = code.replace(/\[[^\]]*\]/g, '').replace(/"[^"]*"/g, '')
  return /[ymdhs]/i.test(stripped) && /[ymd]|h{1,2}:|:mm|:ss/i.test(stripped)
}

/** cellXf index → whether that style is a date format. */
function parseDateStyles(xml: string | null): boolean[] {
  if (!xml) return []
  const custom = new Map<number, string>()
  const fmtRe = /<numFmt\b[^>]*\/?>/g
  let match: RegExpExecArray | null
  while ((match = fmtRe.exec(xml))) {
    const id = Number(attr(match[0], 'numFmtId'))
    const code = attr(match[0], 'formatCode')
    if (Number.isFinite(id) && code !== undefined) custom.set(id, code)
  }
  const cellXfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(xml)
  if (!cellXfs) return []
  const out: boolean[] = []
  const xfRe = /<xf\b[^>]*?(?:\/>|>[\s\S]*?<\/xf>)/g
  while ((match = xfRe.exec(cellXfs[1]!))) {
    const id = Number(attr(match[0], 'numFmtId') ?? '0')
    const code = custom.get(id)
    out.push(code === undefined ? BUILTIN_DATE_FORMATS.has(id) : isDateFormatCode(code))
  }
  return out
}

/** Excel's serial day count. Epoch 1899-12-30 absorbs the fictional 1900 leap day. */
const EXCEL_EPOCH_MS = Date.UTC(1899, 11, 30)

export const excelSerialToDate = (serial: number): Date => new Date(EXCEL_EPOCH_MS + Math.round(serial * 86_400_000))

/** "BC7" → 54. Column letters, so a sheet with gaps still lines its cells up. */
function columnIndex(ref: string): number {
  let out = 0
  for (const ch of ref) {
    const code = ch.charCodeAt(0)
    if (code < 65 || code > 90) break
    out = out * 26 + (code - 64)
  }
  return out - 1
}

export interface XlsxOptions {
  /** sheet name; absent ⇒ the first sheet in the workbook's own order */
  sheet?: string
  maxRows?: number
  maxColumns: number
  maxEntryBytes: number
}

export interface XlsxSheet {
  sheet: string
  sheetNames: string[]
  /** raw cell values — strings, numbers, booleans, Dates or null */
  rows: Array<Array<unknown>>
}

function resolveSheetPath(entries: Map<string, ZipEntry>, buf: Buffer, opts: XlsxOptions): { path: string; sheet: string; names: string[] } {
  const workbookEntry = entries.get('xl/workbook.xml')
  if (!workbookEntry) throw errors.badRequest('invalid_xlsx', 'the archive has no xl/workbook.xml — is this really a .xlsx file?')
  const workbook = readZipEntry(buf, workbookEntry, { maxEntryBytes: opts.maxEntryBytes }).toString('utf8')

  const sheets: Array<{ name: string; rid?: string }> = []
  const re = /<sheet\b[^>]*\/?>/g
  let match: RegExpExecArray | null
  while ((match = re.exec(workbook))) {
    const name = attr(match[0], 'name')
    if (name !== undefined) sheets.push({ name, rid: attr(match[0], 'r:id') ?? attr(match[0], 'id') })
  }
  if (sheets.length === 0) throw errors.badRequest('invalid_xlsx', 'the workbook declares no sheets')

  const names = sheets.map((s) => s.name)
  const picked = opts.sheet ? sheets.find((s) => s.name === opts.sheet) : sheets[0]
  if (!picked) {
    throw errors.badRequest('unknown_sheet', `the workbook has no sheet named "${opts.sheet}"`, { sheets: names })
  }

  const relsEntry = entries.get('xl/_rels/workbook.xml.rels')
  if (relsEntry && picked.rid) {
    const rels = readZipEntry(buf, relsEntry, { maxEntryBytes: opts.maxEntryBytes }).toString('utf8')
    const relRe = /<Relationship\b[^>]*\/?>/g
    while ((match = relRe.exec(rels))) {
      if (attr(match[0], 'Id') !== picked.rid) continue
      const target = attr(match[0], 'Target') ?? ''
      const path = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`
      if (entries.has(path)) return { path, sheet: picked.name, names }
    }
  }
  // No usable relationship: fall back to the conventional layout, in workbook order.
  const index = sheets.indexOf(picked) + 1
  const fallback = `xl/worksheets/sheet${index}.xml`
  if (!entries.has(fallback)) throw errors.badRequest('invalid_xlsx', `the archive has no part for sheet "${picked.name}"`)
  return { path: fallback, sheet: picked.name, names }
}

export function parseXlsx(buf: Buffer, opts: XlsxOptions): XlsxSheet {
  if (buf.length >= 8 && buf.readUInt32BE(0) === 0xd0cf11e0) {
    throw errors.badRequest(
      'legacy_xls',
      'this is a pre-2007 .xls workbook — save it as .xlsx (or export CSV) and upload that',
    )
  }
  const entries = readZipEntries(buf)
  const limits = { maxEntryBytes: opts.maxEntryBytes }
  const { path, sheet, names } = resolveSheetPath(entries, buf, opts)

  const sharedEntry = entries.get('xl/sharedStrings.xml')
  const shared = sharedEntry ? parseSharedStrings(readZipEntry(buf, sharedEntry, limits).toString('utf8')) : []
  const styleEntry = entries.get('xl/styles.xml')
  const dateStyles = parseDateStyles(styleEntry ? readZipEntry(buf, styleEntry, limits).toString('utf8') : null)

  const xml = readZipEntry(buf, entries.get(path)!, limits).toString('utf8')
  const rows: Array<Array<unknown>> = []

  const rowRe = /<row\b[^>]*?(\/>|>([\s\S]*?)<\/row>)/g
  let rowMatch: RegExpExecArray | null
  while ((rowMatch = rowRe.exec(xml))) {
    if (opts.maxRows !== undefined && rows.length > opts.maxRows) break
    const body = rowMatch[2]
    const cells: unknown[] = []
    if (body) {
      const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g
      let cellMatch: RegExpExecArray | null
      while ((cellMatch = cellRe.exec(body))) {
        const head = cellMatch[1] ?? ''
        const inner = cellMatch[2] ?? ''
        const ref = attr(`<c${head}>`, 'r')
        const index = ref ? columnIndex(ref) : cells.length
        if (index < 0 || index >= opts.maxColumns) continue
        while (cells.length < index) cells.push(null)

        const type = attr(`<c${head}>`, 't') ?? 'n'
        const styleAttr = attr(`<c${head}>`, 's')
        const raw = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)?.[1]
        let value: unknown = null

        if (type === 'inlineStr') value = sharedStringText(inner)
        else if (type === 'e') value = null
        else if (raw === undefined) value = null
        else if (type === 's') value = shared[Number(decodeXml(raw))] ?? null
        else if (type === 'str') value = decodeXml(raw)
        else if (type === 'b') value = decodeXml(raw) === '1'
        else if (type === 'd') value = decodeXml(raw)
        else {
          const num = Number(decodeXml(raw))
          if (!Number.isFinite(num)) value = decodeXml(raw)
          else if (styleAttr !== undefined && dateStyles[Number(styleAttr)]) value = excelSerialToDate(num)
          else value = num
        }
        cells[index] = value
      }
    }
    rows.push(cells)
  }

  return { sheet, sheetNames: names, rows }
}
