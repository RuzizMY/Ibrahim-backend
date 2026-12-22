import { deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { parseCsv, sniffDelimiter } from '../src/modules/datasets/files/csv.js'
import { parseTabularFile, toFieldKey } from '../src/modules/datasets/files/index.js'
import { parseXlsx } from '../src/modules/datasets/files/xlsx.js'
import { parseObjectUri } from '../src/modules/datasets/objects.js'
import { createDatasetSchema, previewBodySchema } from '../src/modules/datasets/schemas.js'
import { datasetSourceOf, type DatasetRow } from '../src/modules/datasets/service.js'

/**
 * PLAN_12 D0.2 — datasets that are a FILE rather than a connection.
 *
 * Everything here is pure: files are built in memory, so the whole path is
 * exercised without S3, a database or a server. Executing a plan over the rows
 * a file yields moved to `analytics-duck.test.ts` with FEDERATED_QUERY Tier B —
 * the broker now answers what the in-process executor refused.
 */

// ── CSV ─────────────────────────────────────────────────────────────────────

describe('CSV', () => {
  it('reads quoted fields, escaped quotes, embedded newlines and CRLF', () => {
    const rows = parseCsv('a,b\r\n"Doe, John","say ""hi"""\r\n"two\nlines",2\r\n')
    expect(rows).toEqual([
      ['a', 'b'],
      ['Doe, John', 'say "hi"'],
      ['two\nlines', '2'],
    ])
  })

  it('strips a BOM so the first column is not named "﻿id"', () => {
    expect(parseCsv('﻿id,name\n1,a')[0]).toEqual(['id', 'name'])
  })

  it('counts delimiters outside quotes only when guessing', () => {
    expect(sniffDelimiter('"Doe, John";"Smith, Ann";3')).toBe(';')
    expect(sniffDelimiter('a\tb\tc')).toBe('\t')
  })

  it('refuses a file that ends inside a quoted field', () => {
    expect(() => parseCsv('a,b\n"unbalanced,2\n')).toThrow(/ends inside a quoted field/)
  })

  it('keeps a trailing empty field rather than dropping the column', () => {
    expect(parseCsv('a,b,c\n1,,')).toEqual([
      ['a', 'b', 'c'],
      ['1', '', ''],
    ])
  })
})

// ── typing and field keys ───────────────────────────────────────────────────

describe('field keys and column typing', () => {
  it('makes a header addressable without losing what it said', async () => {
    const csv = 'Order Date,Total (USD),2024\n2024-01-02,10.5,x\n2024-02-03,4,y\n'
    const data = await parseTabularFile(Buffer.from(csv), { format: 'csv' })
    expect(data.fields.map((f) => [f.key, f.label, f.kind])).toEqual([
      ['Order_Date', 'Order Date', 'dimension'],
      ['Total_USD', 'Total (USD)', 'metric'],
      ['column_3_2024', '2024', 'dimension'],
    ])
    expect(data.rows[0]).toEqual({ Order_Date: '2024-01-02', Total_USD: 10.5, column_3_2024: 'x' })
  })

  it('types a column, never a cell — one non-numeric value makes the column text', async () => {
    const data = await parseTabularFile(Buffer.from('zip,n\n01234,1\nN/A,2\n'), { format: 'csv' })
    expect(data.fields.map((f) => f.kind)).toEqual(['dimension', 'metric'])
    expect(data.rows.map((r) => r.zip)).toEqual(['01234', 'N/A'])
  })

  it('reads a blank cell as null rather than as an empty string', async () => {
    const data = await parseTabularFile(Buffer.from('a,b\n1,\n2,x\n'), { format: 'csv' })
    expect(data.rows[0]!.b).toBeNull()
  })

  it('never issues the same key twice', () => {
    const taken = new Set<string>()
    expect([toFieldKey('Total', 0, taken), toFieldKey('Total!', 1, taken), toFieldKey('', 2, taken)]).toEqual([
      'Total',
      'Total_2',
      'column_3',
    ])
  })

  it('refuses a file past the row ceiling instead of charting a prefix of it', async () => {
    const csv = ['n', ...Array.from({ length: 20 }, (_, i) => String(i))].join('\n')
    await expect(parseTabularFile(Buffer.from(csv), { format: 'csv', maxRows: 5 })).rejects.toMatchObject({
      code: 'dataset_too_large',
    })
  })
})

// ── XLSX ────────────────────────────────────────────────────────────────────

/** A ZIP writer just large enough to build the workbooks these tests read. */
function zip(entries: Array<{ name: string; body: string }>): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const raw = Buffer.from(entry.body, 'utf8')
    const deflated = deflateRawSync(raw)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8) // deflate
    local.writeUInt32LE(crc32(raw), 14)
    local.writeUInt32LE(deflated.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(name.length, 26)
    locals.push(local, name, deflated)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(8, 10)
    central.writeUInt32LE(crc32(raw), 16)
    central.writeUInt32LE(deflated.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    offset += 30 + name.length + deflated.length
  }

  const centralBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralBuf, eocd])
}

const workbook = (): Buffer =>
  zip([
    {
      name: 'xl/workbook.xml',
      body: '<workbook><sheets><sheet name="Sales" sheetId="1" r:id="rId1"/><sheet name="Notes" sheetId="2" r:id="rId2"/></sheets></workbook>',
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      body:
        '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/>' +
        '<Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>',
    },
    { name: 'xl/sharedStrings.xml', body: '<sst><si><t>month</t></si><si><t>amount</t></si><si><t>Jan &amp; Feb</t></si></sst>' },
    {
      name: 'xl/styles.xml',
      body: '<styleSheet><numFmts><numFmt numFmtId="200" formatCode="yyyy\\-mm\\-dd"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="200"/></cellXfs></styleSheet>',
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      body:
        '<worksheet><sheetData>' +
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="inlineStr"><is><t>when</t></is></c></row>' +
        '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>10.5</v></c><c r="C2" s="1"><v>45292</v></c></row>' +
        '<row r="3"><c r="A3" t="str"><v>Mar</v></c><c r="C3" s="1"><v>45323</v></c></row>' +
        '</sheetData></worksheet>',
    },
    { name: 'xl/worksheets/sheet2.xml', body: '<worksheet><sheetData><row r="1"><c r="A1" t="str"><v>note</v></c></row></sheetData></worksheet>' },
  ])

describe('XLSX', () => {
  it('resolves shared strings, inline strings and entities', () => {
    const sheet = parseXlsx(workbook(), { maxColumns: 100, maxEntryBytes: 1_000_000 })
    expect(sheet.sheet).toBe('Sales')
    expect(sheet.sheetNames).toEqual(['Sales', 'Notes'])
    expect(sheet.rows[0]).toEqual(['month', 'amount', 'when'])
    expect(sheet.rows[1]![0]).toBe('Jan & Feb')
  })

  it('reads a serial number as a date only when the cell style says so', () => {
    const sheet = parseXlsx(workbook(), { maxColumns: 100, maxEntryBytes: 1_000_000 })
    expect(sheet.rows[1]![1]).toBe(10.5) // no date style — stays a number
    expect((sheet.rows[1]![2] as Date).toISOString()).toBe('2024-01-01T00:00:00.000Z')
  })

  it('keeps a gap where a row skipped a cell, so columns stay lined up', async () => {
    const data = await parseTabularFile(workbook(), { format: 'excel' })
    expect(data.rows[1]).toEqual({ month: 'Mar', amount: null, when: '2024-02-01T00:00:00.000Z' })
    expect(data.sheets).toEqual(['Sales', 'Notes'])
  })

  it('selects a named sheet, and says what exists when the name is wrong', () => {
    expect(parseXlsx(workbook(), { sheet: 'Notes', maxColumns: 10, maxEntryBytes: 1_000_000 }).rows[0]).toEqual(['note'])
    expect(() => parseXlsx(workbook(), { sheet: 'Nope', maxColumns: 10, maxEntryBytes: 1_000_000 })).toThrow(
      /no sheet named "Nope"/,
    )
  })

  it('refuses a pre-2007 .xls rather than half-reading it', () => {
    const ole = Buffer.alloc(16)
    ole.writeUInt32BE(0xd0cf11e0, 0)
    expect(() => parseXlsx(ole, { maxColumns: 10, maxEntryBytes: 1000 })).toThrow(/pre-2007/)
  })

  it('refuses something that is not a ZIP at all', () => {
    expect(() => parseXlsx(Buffer.from('hello there'), { maxColumns: 10, maxEntryBytes: 1000 })).toThrow(/not a ZIP/)
  })
})

// ── object URIs ─────────────────────────────────────────────────────────────

describe('object-storage URIs', () => {
  it('accepts provider://bucket/key', () => {
    expect(parseObjectUri('s3://analytics/exports/orders.parquet', 's3')).toEqual({
      bucket: 'analytics',
      key: 'exports/orders.parquet',
    })
    expect(parseObjectUri('reports/2024/q1.csv', 'minio')).toEqual({ bucket: 'reports', key: '2024/q1.csv' })
  })

  it('refuses an https URL — the endpoint is server configuration, not caller input', () => {
    expect(() => parseObjectUri('https://evil.example/bucket/key', 's3')).toThrow(/endpoint is server configuration/)
  })

  it('refuses a scheme that contradicts the provider, and a traversing key', () => {
    expect(() => parseObjectUri('gs://bucket/key', 's3')).toThrow(/does not match the provider/)
    expect(() => parseObjectUri('s3://bucket/../../etc/passwd', 's3')).toThrow(/may not contain/)
  })
})

// ── the source object ───────────────────────────────────────────────────────

describe('dataset source', () => {
  const row = (over: Partial<DatasetRow>): DatasetRow => ({ sourceId: null, query: '', source: null, ...over } as DatasetRow)

  it('reads a pre-D0.2 row as the connection it always was', () => {
    expect(datasetSourceOf(row({ sourceId: 'src-1', query: 'SELECT 1' }))).toEqual({
      kind: 'connection',
      sourceId: 'src-1',
      query: 'SELECT 1',
    })
  })

  it('accepts a body with a source and one with the legacy pair, and refuses neither', () => {
    expect(createDatasetSchema.safeParse({ label: 'a', sourceId: crypto.randomUUID(), query: 'SELECT 1' }).success).toBe(true)
    expect(
      createDatasetSchema.safeParse({
        label: 'a',
        source: { kind: 'file', uploadRef: crypto.randomUUID(), filename: 'x.csv', format: 'csv' },
      }).success,
    ).toBe(true)
    expect(createDatasetSchema.safeParse({ label: 'a' }).success).toBe(false)
    expect(previewBodySchema.safeParse({ variables: {} }).success).toBe(false)
  })
})
