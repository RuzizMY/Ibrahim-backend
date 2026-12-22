import { describe, expect, it } from 'vitest'
import { config } from '../src/config.js'
import {
  asDataRef,
  encodeNdjson,
  envelope,
  inferSchema,
  isDataRefEnvelope,
  keyOf,
  parseNdjson,
  readDataset,
  s3Available,
  spillOutput,
  toCsv,
  uriFor,
  type DataRef,
} from '../src/modules/workflows/dataref.js'
import { runTransform } from '../src/modules/workflows/sandbox/index.js'

/**
 * WORKFLOW_DAG W3 — the DataRef seam: encoding, schema inference, uri handling,
 * the spill decision, and the sandbox data bridge.
 *
 * Everything here runs without Postgres. The oversize-spill case adapts to the
 * environment: with object storage configured it asserts the real round trip,
 * without it the loud-truncation fallback — both are behaviours we ship, and
 * neither should need a stack to be checked.
 */

const REF: DataRef = {
  uri: `s3://${config.S3_BUCKET}/workspaces/w/runs/r/t/part-0001.ndjson`,
  format: 'ndjson',
  rows: 3,
  bytes: 120,
}

describe('ndjson encoding', () => {
  it('round-trips rows, one object per line', () => {
    const rows = [{ a: 1 }, { a: 2, b: 'x' }]
    expect(encodeNdjson(rows)).toBe('{"a":1}\n{"a":2,"b":"x"}\n')
    expect(parseNdjson(encodeNdjson(rows))).toEqual(rows)
  })

  it('wraps a scalar row so every line is still an object', () => {
    expect(encodeNdjson([7, 'x'])).toBe('{"value":7}\n{"value":"x"}\n')
  })

  it('drops the partial trailing line a ranged read leaves behind', () => {
    expect(parseNdjson('{"a":1}\n{"a":2}\n{"a":')).toEqual([{ a: 1 }, { a: 2 }])
  })
})

describe('schema inference', () => {
  it('reports a concrete type over a column that is null in some rows', () => {
    expect(inferSchema([{ a: null }, { a: 'x' }])).toEqual([{ name: 'a', type: 'string' }])
  })

  it('separates integers from doubles and unions a mixed column', () => {
    expect(inferSchema([{ n: 1, m: 1.5 }, { n: 'two' }])).toEqual([
      { name: 'n', type: 'integer|string' },
      { name: 'm', type: 'double' },
    ])
  })

  it('names the synthetic column of a scalar dataset', () => {
    expect(inferSchema([1, 2])).toEqual([{ name: 'value', type: 'integer' }])
  })
})

describe('csv rendering', () => {
  it('quotes separators, quotes and newlines', () => {
    expect(toCsv([{ a: 'x,y', b: 'he said "hi"' }])).toBe('a,b\n"x,y","he said ""hi"""\n')
  })

  it('serializes a nested value rather than printing [object Object]', () => {
    expect(toCsv([{ a: { b: 1 } }])).toBe('a\n"{""b"":1}"\n')
  })
})

describe('DataRef identity', () => {
  it('recognises an envelope and a bare ref, and rejects anything else', () => {
    expect(isDataRefEnvelope(envelope(REF))).toBe(true)
    expect(asDataRef(envelope(REF))).toEqual(REF)
    expect(asDataRef(REF)).toEqual(REF)
    expect(asDataRef({ rows: [1, 2] })).toBeNull()
    expect(asDataRef(null)).toBeNull()
  })

  it('extracts the key of its own bucket and refuses a foreign one', () => {
    expect(keyOf(uriFor('workspaces/w/x.ndjson'))).toBe('workspaces/w/x.ndjson')
    expect(() => keyOf('s3://someone-elses-bucket/x.ndjson')).toThrow(/another bucket/)
    expect(() => keyOf('https://example.test/x.ndjson')).toThrow(/unsupported/)
  })
})

describe('spill decision', () => {
  const origin = { workspaceId: '11111111-1111-1111-1111-111111111111', taskId: 't' }

  it('keeps a small payload inline and untouched', async () => {
    const res = await spillOutput(origin, [{ a: 1 }])
    expect(res).toMatchObject({ spilled: false, ref: null, degraded: false })
    expect(res.value).toEqual([{ a: 1 }])
  })

  it('normalises null/undefined to a stored null', async () => {
    expect(await spillOutput(origin, undefined)).toMatchObject({ inline: null, ref: null, spilled: false })
  })

  it('passes an already-spilled output through instead of re-spilling it', async () => {
    const res = await spillOutput(origin, envelope(REF))
    expect(res.spilled).toBe(false)
    expect(res.ref).toEqual(REF)
  })

  it('spills an oversize payload — or degrades loudly when there is nowhere to spill it', async () => {
    const big = Array.from({ length: 20_000 }, (_, i) => ({ i, pad: 'x'.repeat(64) }))
    expect(JSON.stringify(big).length).toBeGreaterThan(config.WORKFLOW_MAX_OUTPUT_BYTES)
    const res = await spillOutput(origin, big)

    if (!s3Available()) {
      // W1 fallback: a truncation the run log shouts about, never a silent one
      expect(res.spilled).toBe(false)
      expect(res.degraded).toBe(true)
      expect(res.inline).toMatchObject({ __truncated: true })
      // downstream in the SAME run still sees the whole value — only the stored copy is cut
      expect(res.value).toBe(big)
      return
    }

    // storage configured: the payload leaves Postgres entirely and the value that
    // travels downstream becomes the ref — this is the phase's whole point
    expect(res.spilled).toBe(true)
    expect(res.degraded).toBe(false)
    expect(res.ref?.rows).toBe(big.length)
    expect(asDataRef(res.value)).toEqual(res.ref)
    expect(JSON.stringify(res.inline).length).toBeLessThan(config.WORKFLOW_MAX_OUTPUT_BYTES)

    // and it reads back: the 50 M-row promise is worthless if the bytes are write-only
    const page = await readDataset(res.ref!, { offset: 10, limit: 5 })
    expect(page.rows).toEqual(big.slice(10, 15))
  })
})

describe('sandbox data bridge', () => {
  /** A bridge with no storage behind it: the point is the isolate ↔ host wiring. */
  const stubBridge = () => {
    const written: unknown[] = []
    const rows = Array.from({ length: 25 }, (_, i) => ({ i }))
    return {
      written,
      handle: {
        async read(_ref: unknown, opts: { offset?: number; limit?: number }) {
          const offset = opts.offset ?? 0
          const limit = opts.limit ?? 10
          return { rows: rows.slice(offset, offset + limit), truncated: offset + limit < rows.length }
        },
        async write(chunk: unknown[]) {
          written.push(...chunk)
          return { rows: written.length }
        },
        wrote: () => written.length > 0,
      },
    }
  }

  it('node: data.read pages through a ref and data.write reaches the host', async () => {
    const bridge = stubBridge()
    const out = await runTransform(
      { language: 'nodejs', code: '', timeoutMs: 5000, memoryMb: 128 },
      {
        code: `
          const page = data.read({ uri: 's3://b/k', format: 'ndjson' }, { offset: 5, limit: 3 })
          let total = 0
          for (const chunk of data.chunks({ uri: 's3://b/k', format: 'ndjson' }, 10)) total += chunk.length
          data.write([{ out: 1 }, { out: 2 }])
          return { first: page.rows[0], truncated: page.truncated, total }
        `,
        rows: [],
        ctx: {},
        timeoutMs: 5000,
        memoryMb: 128,
        onLog: () => {},
        bridge: bridge.handle,
      },
    )
    expect(out).toEqual({ first: { i: 5 }, truncated: true, total: 25 })
    expect(bridge.written).toEqual([{ out: 1 }, { out: 2 }])
  })

  it('node: a task with no bridge cannot see one', async () => {
    const out = await runTransform(
      { language: 'nodejs', code: '', timeoutMs: 5000, memoryMb: 128 },
      { code: 'return typeof data', rows: [], ctx: {}, timeoutMs: 5000, memoryMb: 128, onLog: () => {} },
    )
    expect(out).toBe('undefined')
  })

  it('python: the RPC channel carries reads and writes without disturbing prints', async () => {
    const bridge = stubBridge()
    const logs: string[] = []
    const out = await runTransform(
      { language: 'python', code: '', timeoutMs: 10_000, memoryMb: 128 },
      {
        code: [
          'print("hello from the task")',
          'page = data.read({"uri": "s3://b/k", "format": "ndjson"}, 5, 3)',
          'data.write([{"out": 1}])',
          'return {"first": page["rows"][0], "count": len(page["rows"])}',
        ].join('\n'),
        rows: [],
        ctx: {},
        timeoutMs: 10_000,
        memoryMb: 128,
        onLog: (_stream, line) => logs.push(line),
        bridge: bridge.handle,
      },
    )
    expect(out).toEqual({ first: { i: 5 }, count: 3 })
    expect(bridge.written).toEqual([{ out: 1 }])
    expect(logs).toContain('hello from the task')
  })
})
