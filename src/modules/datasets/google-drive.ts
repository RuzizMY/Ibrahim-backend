import { config } from '../../config.js'
import { errors } from '../../lib/errors.js'
import { googleDriveToken, googleGet, googleGetBytes } from '../data-sources/google.js'
import { parseTabularFile, tabulate, tooLarge, type TabularData } from './files/index.js'
import type { DatasetSource } from './schemas.js'
import { formatFromFilename } from './uploads.js'

/**
 * Reading a dataset out of Google Drive.
 *
 * Two shapes live behind one source kind, because to the person picking a file
 * they are one thing — "that spreadsheet":
 *
 *  - a NATIVE Google Sheet has no bytes to download at all, and is read through
 *    the Sheets API, one tab at a time;
 *  - anything else (a CSV, an .xlsx, a Parquet export dropped in a folder) is
 *    downloaded and handed to the shipped file readers, so a Drive file and an
 *    uploaded one are parsed by exactly the same code.
 *
 * Exporting the Sheet to CSV would have collapsed the two, and is what we do
 * NOT do: Drive's export endpoint caps at 10MB and re-formats every cell on the
 * way out, so a large sheet would fail and a merely awkward one would arrive
 * with its numbers stringified by somebody's locale.
 */

const DRIVE_API = 'https://www.googleapis.com/drive/v3'
const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets'
const SHEET_MIME = 'application/vnd.google-apps.spreadsheet'
/** Shared drives are off by default in the API and on by default in reality. */
const SHARED_DRIVES = 'supportsAllDrives=true&includeItemsFromAllDrives=true'

/** The Drive id alphabet. The schema enforces it too; this is the reader refusing to trust that. */
const FILE_ID_RE = /^[A-Za-z0-9_-]{1,255}$/

function assertFileId(fileId: string): string {
  if (!FILE_ID_RE.test(fileId)) {
    throw errors.badRequest('invalid_file_id', `"${fileId}" is not a Google Drive file id`)
  }
  return fileId
}

export interface DriveFile {
  id: string
  name: string
  mimeType: string
  sizeBytes: number
  modifiedTime: string | null
  /** true = a native Google Sheet, read through the Sheets API rather than downloaded */
  isSheet: boolean
}

interface DriveFileResponse {
  id?: string
  name?: string
  mimeType?: string
  size?: string
  modifiedTime?: string
}

const toDriveFile = (raw: DriveFileResponse): DriveFile => ({
  id: raw.id ?? '',
  name: raw.name ?? 'untitled',
  mimeType: raw.mimeType ?? '',
  sizeBytes: Number(raw.size ?? 0),
  modifiedTime: raw.modifiedTime ?? null,
  isSheet: raw.mimeType === SHEET_MIME,
})

/** What the picker lists: only files a dataset could actually read. */
const READABLE_MIME_QUERY = [
  `mimeType='${SHEET_MIME}'`,
  "mimeType='text/csv'",
  "mimeType='text/tab-separated-values'",
  "mimeType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'",
  "mimeType='application/vnd.ms-excel'",
  "mimeType='application/octet-stream'",
  "mimeType='application/x-parquet'",
].join(' or ')

export async function listDriveFiles(
  workspaceId: string,
  connectorId: string,
  opts: { search?: string; folderId?: string; pageToken?: string; limit?: number } = {},
): Promise<{ items: DriveFile[]; nextPageToken: string | null }> {
  const token = await googleDriveToken(workspaceId, connectorId)
  // Every caller value is escaped into the q expression; Drive's own escape is
  // a backslash, and a quote left unescaped would let a search box write query
  // syntax rather than search for text.
  const clauses = ['trashed=false', `(${READABLE_MIME_QUERY})`]
  if (opts.search) clauses.push(`name contains '${escapeDriveLiteral(opts.search)}'`)
  if (opts.folderId) clauses.push(`'${escapeDriveLiteral(opts.folderId)}' in parents`)
  const params = new URLSearchParams({
    q: clauses.join(' and '),
    pageSize: String(Math.min(Math.max(opts.limit ?? 50, 1), 200)),
    fields: 'nextPageToken, files(id, name, mimeType, size, modifiedTime)',
    orderBy: 'modifiedTime desc',
  })
  if (opts.pageToken) params.set('pageToken', opts.pageToken)
  const res = await googleGet<{ files?: DriveFileResponse[]; nextPageToken?: string }>(
    `${DRIVE_API}/files?${params.toString()}&${SHARED_DRIVES}`,
    token,
    'this Drive',
  )
  return { items: (res.files ?? []).map(toDriveFile), nextPageToken: res.nextPageToken ?? null }
}

const escapeDriveLiteral = (value: string): string => value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")

export async function readDriveFileMeta(token: string, fileId: string): Promise<DriveFile> {
  const raw = await googleGet<DriveFileResponse>(
    `${DRIVE_API}/files/${assertFileId(fileId)}?fields=id,name,mimeType,size,modifiedTime&${SHARED_DRIVES}`,
    token,
    'that file',
  )
  return toDriveFile(raw)
}

/** The tabs of a Google Sheet, so the editor can offer them instead of asking for a name. */
export async function listSheetTabs(workspaceId: string, connectorId: string, fileId: string): Promise<string[]> {
  const token = await googleDriveToken(workspaceId, connectorId)
  return sheetTabs(token, fileId)
}

async function sheetTabs(token: string, fileId: string): Promise<string[]> {
  const res = await googleGet<{ sheets?: Array<{ properties?: { title?: string } }> }>(
    `${SHEETS_API}/${assertFileId(fileId)}?fields=sheets.properties.title`,
    token,
    'that spreadsheet',
  )
  return (res.sheets ?? []).map((s) => s.properties?.title ?? '').filter((t) => t !== '')
}

/**
 * Every row of a Drive-backed dataset, typed — the same contract
 * `loadFileRows` has for an upload, so everything downstream (the D0 planner,
 * the rows compiler, D5 policies, the parse cache) is unchanged.
 */
export async function loadDriveRows(workspaceId: string, source: DatasetSource): Promise<TabularData> {
  if (source.kind !== 'google_drive') throw errors.internal('loadDriveRows called with a non-Drive source')
  const token = await googleDriveToken(workspaceId, source.connectorId)
  const meta = await readDriveFileMeta(token, source.fileId)

  if (meta.isSheet) return readSheet(token, source.fileId, source.sheet, source.range)

  if (meta.mimeType.startsWith('application/vnd.google-apps.')) {
    // A Doc or a Slide deck is not a table, and pretending otherwise would give
    // somebody a dataset of one column of prose.
    throw errors.badRequest(
      'unsupported_file_type',
      `"${meta.name}" is a ${meta.mimeType.replace('application/vnd.google-apps.', 'Google ')} — a dataset reads a Sheet, or a CSV, Excel or Parquet file`,
    )
  }

  // Metadata already told us the size, so an oversized file costs nothing to
  // refuse — the object-storage reader's head-then-download, for free.
  if (meta.sizeBytes > config.DATASET_UPLOAD_MAX_BYTES) {
    throw errors.badRequest(
      'dataset_too_large',
      `"${meta.name}" is ${meta.sizeBytes} bytes; the ceiling for a file dataset is ${config.DATASET_UPLOAD_MAX_BYTES}`,
    )
  }

  const format = source.format ?? formatFromFilename(meta.name)
  const body = await googleGetBytes(
    `${DRIVE_API}/files/${assertFileId(source.fileId)}?alt=media&${SHARED_DRIVES}`,
    token,
    `"${meta.name}"`,
  )
  return parseTabularFile(body, {
    format,
    ...(source.sheet ? { sheet: source.sheet } : {}),
    ...(source.delimiter ? { delimiter: source.delimiter } : {}),
  })
}

/**
 * One tab of a Google Sheet as a table.
 *
 * `UNFORMATTED_VALUE` is deliberate: it hands back the underlying number rather
 * than the string a currency or percent format would have rendered, so a column
 * of money types as a metric instead of as text. Dates are the exception and
 * come back formatted, because their underlying value is a serial number and a
 * chart of 45000.0 is not a chart of a date.
 */
async function readSheet(token: string, fileId: string, sheet?: string, range?: string): Promise<TabularData> {
  const tabs = await sheetTabs(token, fileId)
  if (tabs.length === 0) throw errors.badRequest('empty_file', 'that spreadsheet has no tabs')
  const tab = sheet ?? tabs[0]!
  if (!tabs.includes(tab)) {
    throw errors.badRequest('unknown_sheet', `"${tab}" is not a tab of this spreadsheet — it has ${tabs.join(', ')}`)
  }
  // The A1 range is quoted the way Sheets quotes a tab name; a tab may contain
  // a quote, and doubling it is that syntax's own escape.
  const a1 = `'${tab.replace(/'/g, "''")}'${range ? `!${range}` : ''}`
  const params = new URLSearchParams({
    majorDimension: 'ROWS',
    valueRenderOption: 'UNFORMATTED_VALUE',
    dateTimeRenderOption: 'FORMATTED_STRING',
  })
  const res = await googleGet<{ values?: unknown[][] }>(
    `${SHEETS_API}/${assertFileId(fileId)}/values/${encodeURIComponent(a1)}?${params.toString()}`,
    token,
    'that spreadsheet',
  )
  const data = tabulateSheetValues(res.values ?? [], tab)
  return { ...data, sheets: tabs }
}

/**
 * The Sheets API's ragged `values` array as a table.
 *
 * Sheets trims trailing empty cells per row, so rows arrive at different
 * lengths and a row can be SHORTER than the header. Padding to the header's
 * width is what makes the last column exist for every row instead of only for
 * the rows that happened to fill it.
 */
export function tabulateSheetValues(values: unknown[][], tab = 'the sheet', maxRows?: number, maxColumns?: number): TabularData {
  const limit = maxRows ?? config.DATASET_FILE_MAX_ROWS
  const columns = maxColumns ?? config.DATASET_FILE_MAX_COLUMNS
  if (values.length === 0) throw errors.badRequest('empty_file', `"${tab}" has no rows`)
  if (values.length - 1 > limit) tooLarge(values.length - 1, limit)

  const width = values.reduce((max, row) => Math.max(max, row.length), 0)
  const header = [...values[0]!]
  while (header.length < width) header.push('')
  const body = values.slice(1).map((row) => {
    const padded = [...row]
    while (padded.length < width) padded.push(null)
    return padded
  })
  return tabulate(header, body, columns)
}
