import type { Readable } from 'node:stream'
import { describe, expect, test } from 'vitest'
import * as tar from 'tar-stream'
import { buildContextSource, describeContextStats } from '../src/modules/pipelines/imagebuild/context.js'

/** a job container whose filesystem is a map of absolute path → file content */
function fakeContainer(files: Record<string, string>) {
  const calls: string[] = []
  return {
    calls,
    container: {
      async getArchive({ path }: { path: string }) {
        calls.push(path)
        const pack = tar.pack()
        const base = path.split('/').pop()!
        const matching = Object.entries(files).filter(([p]) => p === path || p.startsWith(`${path}/`))
        if (matching.length === 0) throw new Error('no such file')
        for (const [p, body] of matching) pack.entry({ name: base + p.slice(path.length), type: 'file' }, body)
        pack.finalize()
        return pack
      },
    } as never,
  }
}

function names(source: Readable): Promise<string[]> {
  const ex = tar.extract()
  const seen: string[] = []
  return new Promise((res, rej) => {
    ex.on('entry', (h, s, next) => {
      seen.push(h.name)
      s.resume()
      s.on('end', next)
    })
    ex.on('finish', () => res(seen.sort()))
    ex.on('error', rej)
    source.pipe(ex)
  })
}

describe('build context (docs/BUILDKIT.md — shared by every driver)', () => {
  test('applies the context folder .dockerignore and counts what it left out', async () => {
    const { container } = fakeContainer({
      '/workspace/web/Dockerfile': 'FROM x',
      '/workspace/web/.dockerignore': '.git\n',
      '/workspace/web/.git/HEAD': 'ref',
      '/workspace/web/app.js': 'ok',
    })
    const src = await buildContextSource(container, ['web'], 'Dockerfile')
    const { stream, stats } = await src.open()
    expect(await names(stream)).toEqual(['.dockerignore', 'Dockerfile', 'app.js'])
    expect(stats).toMatchObject({ filtered: true, skippedEntries: 1, skippedBytes: 3 })
    expect(describeContextStats(stats)).toEqual(['.dockerignore left out 1 entry (0.0 MB)'])
  })

  test('no .dockerignore sends everything and says nothing about filtering', async () => {
    const { container } = fakeContainer({ '/workspace/Dockerfile': 'FROM x', '/workspace/.git/HEAD': 'ref' })
    const src = await buildContextSource(container, [], 'Dockerfile')
    const { stream, stats } = await src.open()
    expect(await names(stream)).toEqual(['.git/HEAD', 'Dockerfile'])
    expect(describeContextStats(stats)).toEqual([])
  })

  test('open() is re-entrant: each attempt reads a fresh stream', async () => {
    const { container, calls } = fakeContainer({ '/workspace/Dockerfile': 'FROM x' })
    const src = await buildContextSource(container, [], 'Dockerfile')
    expect(await names((await src.open()).stream)).toEqual(['Dockerfile'])
    expect(await names((await src.open()).stream)).toEqual(['Dockerfile'])
    expect(calls.filter((c) => c === '/workspace')).toHaveLength(2)
  })
})

