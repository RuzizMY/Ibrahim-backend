import { inflateRawSync } from 'node:zlib'
import { errors } from '../../../lib/errors.js'

/**
 * PLAN_12 D0.2 — the ten percent of ZIP an .xlsx needs.
 *
 * An .xlsx is a ZIP of XML parts. Reading one needs the central directory and
 * two compression methods (stored and deflate); it does not need encryption,
 * spanning, or ZIP64 archives, all of which are refused by name rather than
 * mis-read. The entry list comes from the central directory, never from
 * scanning for local headers, so a crafted stray signature in the file body
 * cannot introduce an entry.
 */

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50

export interface ZipEntry {
  name: string
  offset: number
  method: number
  compressedSize: number
  uncompressedSize: number
  flags: number
}

/** Bound on one inflated part — a zip bomb must not become our heap. */
export interface ZipLimits {
  maxEntryBytes: number
}

function findEocd(buf: Buffer): number {
  // The comment field is up to 64 KiB, so the record starts within the last 64 KiB + 22.
  const start = Math.max(0, buf.length - (0xffff + 22))
  for (let i = buf.length - 22; i >= start; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIGNATURE) return i
  }
  throw errors.badRequest('invalid_xlsx', 'not a ZIP archive — an .xlsx file is a ZIP of XML parts')
}

export function readZipEntries(buf: Buffer): Map<string, ZipEntry> {
  const eocd = findEocd(buf)
  const count = buf.readUInt16LE(eocd + 10)
  let offset = buf.readUInt32LE(eocd + 16)
  if (offset === 0xffffffff || count === 0xffff) {
    throw errors.badRequest('invalid_xlsx', 'ZIP64 archives are not supported — re-save the workbook')
  }

  const entries = new Map<string, ZipEntry>()
  for (let i = 0; i < count; i += 1) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== CENTRAL_SIGNATURE) {
      throw errors.badRequest('invalid_xlsx', 'the ZIP central directory is truncated or corrupt')
    }
    const flags = buf.readUInt16LE(offset + 8)
    const method = buf.readUInt16LE(offset + 10)
    const compressedSize = buf.readUInt32LE(offset + 20)
    const uncompressedSize = buf.readUInt32LE(offset + 24)
    const nameLength = buf.readUInt16LE(offset + 28)
    const extraLength = buf.readUInt16LE(offset + 30)
    const commentLength = buf.readUInt16LE(offset + 32)
    const localOffset = buf.readUInt32LE(offset + 42)
    const name = buf.toString('utf8', offset + 46, offset + 46 + nameLength)
    entries.set(name, { name, offset: localOffset, method, compressedSize, uncompressedSize, flags })
    offset += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

export function readZipEntry(buf: Buffer, entry: ZipEntry, limits: ZipLimits): Buffer {
  if ((entry.flags & 0x1) !== 0) {
    throw errors.badRequest('encrypted_xlsx', 'the workbook is password protected — remove the password and re-upload')
  }
  if (entry.uncompressedSize > limits.maxEntryBytes) {
    throw errors.badRequest(
      'file_too_large',
      `"${entry.name}" expands to ${entry.uncompressedSize} bytes, past the ${limits.maxEntryBytes}-byte ceiling`,
    )
  }
  if (entry.offset + 30 > buf.length || buf.readUInt32LE(entry.offset) !== LOCAL_SIGNATURE) {
    throw errors.badRequest('invalid_xlsx', `"${entry.name}" does not start with a local file header`)
  }
  const nameLength = buf.readUInt16LE(entry.offset + 26)
  const extraLength = buf.readUInt16LE(entry.offset + 28)
  const start = entry.offset + 30 + nameLength + extraLength
  const end = start + entry.compressedSize
  if (end > buf.length) throw errors.badRequest('invalid_xlsx', `"${entry.name}" is truncated`)
  const body = buf.subarray(start, end)

  if (entry.method === 0) return Buffer.from(body)
  if (entry.method !== 8) {
    throw errors.badRequest('invalid_xlsx', `"${entry.name}" uses compression method ${entry.method}, which is not supported`)
  }
  try {
    return inflateRawSync(body, { maxOutputLength: limits.maxEntryBytes })
  } catch {
    throw errors.badRequest('invalid_xlsx', `"${entry.name}" could not be decompressed`)
  }
}
