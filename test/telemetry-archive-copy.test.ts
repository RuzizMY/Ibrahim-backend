import { describe, expect, it } from 'vitest'
import { copyLegacyArchives, parseLegacyRef, sameDoc, type ArchiveColumn, type ArchiveCopyDeps } from '../src/telemetry-store/archive-copy.js'
import { isLegacyRef, legacyCopyKey } from '../src/telemetry-store/run-archive.js'

/**
 * docs/CLICKHOUSE.md C8 — `telemetry:archive-runs-to-s3`. Postgres, ES and object storage are
 * fakes: what is under test is the walk, the read-back check, the conditional swap and the report.
 */

type Row = { id: string; ref: string | null }

function world(rows: Partial<Record<ArchiveColumn, Row[]>>, es: Record<string, Record<string, unknown>>) {
  const store = new Map<string, Record<string, unknown>>()
  const tables: Record<string, Row[]> = { 'workflow_runs.output_ref': [], 'pipeline_runs.log_ref': [], 'deployments.log_ref': [], ...rows }
  const puts: string[] = []
  const deps: ArchiveCopyDeps = {
    list: async (column, after, n) =>
      tables[column]!
        .filter((r) => r.ref && !r.ref.startsWith('s3:') && (!after || r.id > after))
        .sort((a, b) => a.id.localeCompare(b.id))
        .slice(0, n)
        .map((r) => ({ id: r.id, ref: r.ref! })),
    read: async (ref) => es[ref] ?? null,
    put: async (key, doc) => {
      puts.push(key)
      store.set(key, JSON.parse(JSON.stringify(doc)))
      return `s3:${key}`
    },
    readBack: async (p) => store.get(p.slice(3)) ?? null,
    swap: async (column, id, prev, next) => {
      const r = tables[column]!.find((x) => x.id === id)
      if (!r || r.ref !== prev) return false
      r.ref = next
      return true
    },
  }
  return { deps, tables, store, puts }
}

const doc = (ws: string, extra: Record<string, unknown> = {}) => ({ '@timestamp': '2026-10-01T10:00:00Z', workspaceId: ws, logs: [{ line: 'x' }], ...extra })

describe('pointers', () => {
  it('recognises only our own `<index>/<id>` pointers', () => {
    expect(parseLegacyRef('ibrahim-workflow-runs/AbC_-1')).toEqual({ index: 'ibrahim-workflow-runs', id: 'AbC_-1' })
    expect(parseLegacyRef('s3:run-archives/x')).toBeNull()
    expect(parseLegacyRef('other-index/1')).toBeNull()
    expect(parseLegacyRef('ibrahim-x/a/b')).toBeNull()
    expect(isLegacyRef('ibrahim-x/1')).toBe(true)
    expect(isLegacyRef('s3:run-archives/x')).toBe(false)
  })

  it('names the copy after the row, so a re-run writes the same key', () => {
    expect(legacyCopyKey('deployment', 'row-1', doc('ws1'))).toBe('run-archives/deployment/ws1/2026-10-01/legacy-row-1.json.gz')
    expect(legacyCopyKey('workflow', 'r', {})).toBe('run-archives/workflow/unknown/undated/legacy-r.json.gz')
  })

  it('compares documents regardless of key order', () => {
    expect(sameDoc({ a: 1, b: { c: [1, { d: 2, e: 3 }] } }, { b: { c: [1, { e: 3, d: 2 }] }, a: 1 })).toBe(true)
    expect(sameDoc({ a: [1, 2] }, { a: [2, 1] })).toBe(false)
  })
})

describe('copyLegacyArchives', () => {
  it('copies, reads back, repoints every legacy row across columns, and skips s3: and null', async () => {
    const w = world(
      {
        'workflow_runs.output_ref': [
          { id: 'a', ref: 'ibrahim-workflow-runs/1' },
          { id: 'b', ref: 's3:run-archives/workflow/ws1/2026-10-01/x.json.gz' },
          { id: 'c', ref: null },
        ],
        'deployments.log_ref': [{ id: 'd', ref: 'ibrahim-deployments/2' }],
      },
      { 'ibrahim-workflow-runs/1': doc('ws1'), 'ibrahim-deployments/2': doc('ws2') },
    )
    const r = await copyLegacyArchives(w.deps, { batch: 1 })
    expect(r).toMatchObject({ scanned: 2, copied: 2, missing: [], failed: [], raced: [], unrecognized: [], truncated: false })
    expect(w.tables['workflow_runs.output_ref']![0]!.ref).toBe('s3:run-archives/workflow/ws1/2026-10-01/legacy-a.json.gz')
    expect(w.tables['deployments.log_ref']![0]!.ref).toBe('s3:run-archives/deployment/ws2/2026-10-01/legacy-d.json.gz')
    // a second run finds nothing left
    expect(await copyLegacyArchives(w.deps)).toMatchObject({ scanned: 0, copied: 0 })
  })

  it('reports — never nulls — pointers ES no longer has, pointers it did not write, and copies that read back wrong', async () => {
    const w = world(
      {
        'pipeline_runs.log_ref': [
          { id: 'p1', ref: 'ibrahim-pipeline-runs/gone' },
          { id: 'p2', ref: 'something-else' },
          { id: 'p3', ref: 'ibrahim-pipeline-runs/ok' },
        ],
      },
      { 'ibrahim-pipeline-runs/ok': doc('ws1') },
    )
    w.deps.readBack = async () => ({ truncated: true })
    const r = await copyLegacyArchives(w.deps)
    expect(r.missing).toEqual([{ column: 'pipeline_runs.log_ref', id: 'p1', ref: 'ibrahim-pipeline-runs/gone' }])
    expect(r.unrecognized.map((i) => i.id)).toEqual(['p2'])
    expect(r.failed).toMatchObject([{ id: 'p3', error: expect.stringMatching(/differs/) }])
    expect(w.tables['pipeline_runs.log_ref']!.map((x) => x.ref)).toEqual(['ibrahim-pipeline-runs/gone', 'something-else', 'ibrahim-pipeline-runs/ok'])
  })

  it('leaves a row a runner re-archived meanwhile alone (raced), and an ES error is a failure, not a missing doc', async () => {
    const w = world({ 'deployments.log_ref': [{ id: 'd1', ref: 'ibrahim-deployments/1' }, { id: 'd2', ref: 'ibrahim-deployments/2' }] }, { 'ibrahim-deployments/1': doc('ws1') })
    const put = w.deps.put
    w.deps.put = async (k, d) => {
      w.tables['deployments.log_ref']![0]!.ref = 's3:run-archives/deployment/ws1/new.json.gz'
      return put(k, d)
    }
    w.deps.read = async (ref) => {
      if (ref.endsWith('/2')) throw new Error('es: 503 cluster blocked')
      return doc('ws1')
    }
    const r = await copyLegacyArchives(w.deps)
    expect(r.raced.map((i) => i.id)).toEqual(['d1'])
    expect(r.failed).toMatchObject([{ id: 'd2', error: 'es: 503 cluster blocked' }])
    expect(w.tables['deployments.log_ref']![0]!.ref).toBe('s3:run-archives/deployment/ws1/new.json.gz')
  })

  it('a dry run reads ES and writes nothing; --limit stops and says so', async () => {
    const rows = Array.from({ length: 5 }, (_, i) => ({ id: `r${i}`, ref: `ibrahim-workflow-runs/${i}` }))
    const es = Object.fromEntries(rows.map((r) => [r.ref, doc('ws1')]))
    const w = world({ 'workflow_runs.output_ref': rows }, es)
    expect(await copyLegacyArchives(w.deps, { dryRun: true })).toMatchObject({ dryRun: true, scanned: 5, copyable: 5, copied: 0 })
    expect(w.puts).toEqual([])
    const limited = await copyLegacyArchives(w.deps, { limit: 2, batch: 10 })
    expect(limited).toMatchObject({ scanned: 2, copied: 2, truncated: true })
    expect(await copyLegacyArchives(w.deps)).toMatchObject({ scanned: 3, copied: 3, truncated: false })
  })
})
