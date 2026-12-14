import { describe, expect, test } from 'vitest'
import * as tar from 'tar-stream'
import { stripTarPrefix } from '../src/modules/pipelines/dockerhost.js'
import { contextFilter, isIgnored, parseDockerignore } from '../src/modules/pipelines/dockerignore.js'
import {
  DOCKERIGNORE_MARK,
  generateDockerfile,
  generatedDockerignore,
  imageStepRunFor,
  imageStepInput,
  syncDockerignore,
} from '../src/modules/applications/templates.js'

const ignored = (text: string, path: string) => isIgnored(parseDockerignore(text), path)

describe('.dockerignore matching (moby patternmatcher semantics)', () => {
  test('a directory pattern takes everything under it', () => {
    expect(ignored('node_modules', 'node_modules')).toBe(true)
    expect(ignored('node_modules', 'node_modules/next/dist/server.js')).toBe(true)
    expect(ignored('node_modules', 'app/node_modules/x')).toBe(false)
  })

  test('* and ? stay inside one segment, ** crosses them', () => {
    expect(ignored('*.log', 'npm.log')).toBe(true)
    expect(ignored('*.log', 'logs/npm.log')).toBe(false)
    expect(ignored('**/*.log', 'logs/deep/npm.log')).toBe(true)
    expect(ignored('**/*.log', 'npm.log')).toBe(true)
    expect(ignored('a?c', 'abc')).toBe(true)
    expect(ignored('a?c', 'a/c')).toBe(false)
    expect(ignored('**/.next/cache', 'web/.next/cache/webpack/x.pack')).toBe(true)
    expect(ignored('**/.next/cache', '.next/cache/x')).toBe(true)
    expect(ignored('**/.next/cache', '.next/server/page.js')).toBe(false)
  })

  test('paths are cleaned, comments and blanks skipped', () => {
    expect(ignored('# .git\n\n  /./.git/  ', '.git/HEAD')).toBe(true)
    expect(ignored('# .git', '.git/HEAD')).toBe(false)
  })

  test('! re-includes and the last match wins', () => {
    const text = '*\n!dist\ndist/*.map'
    expect(ignored(text, 'src/index.ts')).toBe(true)
    expect(ignored(text, 'dist/main.js')).toBe(false)
    expect(ignored(text, 'dist/main.js.map')).toBe(true)
  })

  test('character classes', () => {
    expect(ignored('[ab].txt', 'a.txt')).toBe(true)
    expect(ignored('[!ab].txt', 'a.txt')).toBe(false)
    expect(ignored('[!ab].txt', 'c.txt')).toBe(true)
  })

  test('the Dockerfile and .dockerignore are always sent', () => {
    const keep = contextFilter('*', 'docker/Dockerfile.prod')!
    expect(keep('docker/Dockerfile.prod')).toBe(true)
    expect(keep('.dockerignore')).toBe(true)
    expect(keep('src/a.ts')).toBe(false)
  })

  test('no file or no rules means no filter', () => {
    expect(contextFilter(null, 'Dockerfile')).toBeNull()
    expect(contextFilter('# only a comment\n', 'Dockerfile')).toBeNull()
  })
})

async function names(source: NodeJS.ReadableStream): Promise<Record<string, string | null | undefined>> {
  const seen: Record<string, string | null | undefined> = {}
  const ex = tar.extract()
  await new Promise<void>((res, rej) => {
    ex.on('entry', (h, s, n) => {
      seen[h.name] = h.linkname
      s.resume()
      s.on('end', n)
    })
    ex.on('finish', res)
    ex.on('error', rej)
    source.pipe(ex)
  })
  return seen
}

test('the context stream leaves ignored entries out and counts them', async () => {
  const pack = tar.pack()
  pack.entry({ name: 'workspace/Dockerfile', type: 'file' }, 'FROM x')
  pack.entry({ name: 'workspace/.git/HEAD', type: 'file' }, 'ref: main')
  pack.entry({ name: 'workspace/.next/cache/big.pack', type: 'file' }, 'x'.repeat(1000))
  pack.entry({ name: 'workspace/.next/server/page.js', type: 'file' }, 'ok')
  pack.entry({ name: 'workspace/cached/bin', type: 'file' }, 'b')
  // a hard link to an ignored file has nothing to point at
  pack.entry({ name: 'workspace/kept/bin', type: 'link', linkname: 'workspace/cached/bin' })
  pack.finalize()
  let skipped = 0
  let bytes = 0
  const broken: string[] = []
  const out = stripTarPrefix(pack as never, {
    keep: contextFilter('.git\n**/.next/cache\ncached', 'Dockerfile')!,
    onSkip: (_p, size) => {
      skipped++
      bytes += size
    },
    onBrokenLink: (p) => broken.push(p),
  })
  const seen = await names(out)
  expect(Object.keys(seen).sort()).toEqual(['.next/server/page.js', 'Dockerfile'])
  expect(skipped).toBe(3)
  expect(bytes).toBe(9 + 1000 + 1)
  expect(broken).toEqual(['kept/bin'])
})

describe('generated .dockerignore', () => {
  test('a Node image keeps node_modules and drops build caches', () => {
    const text = generatedDockerignore(generateDockerfile('node', {}, '20'))
    expect(text.split('\n')).toEqual(['.git', '**/.next/cache', '**/node_modules/.cache', '**/.turbo'])
    expect(ignored(text, 'node_modules/next/package.json')).toBe(false)
  })

  test('a standalone Next image sends only the standalone folder', () => {
    const text = generatedDockerignore(generateDockerfile('node', {}, '20', '', { nextStandalone: true }))
    expect(ignored(text, 'ibrahim-standalone/server.js')).toBe(false)
    expect(ignored(text, 'node_modules/next/package.json')).toBe(true)
    expect(ignored(text, '.next/static/x.js')).toBe(true)
  })

  test('python, go, java and static images', () => {
    expect(generatedDockerignore(generateDockerfile('python', {}, '3.12'))).toContain('**/__pycache__')
    expect(generatedDockerignore(generateDockerfile('go', {}))).toBe('.git')
    expect(generatedDockerignore(generateDockerfile('java', {}, '21'))).toBe('.git\n**/.gradle')
    expect(generatedDockerignore(generateDockerfile('static', {}))).toBe('.git\n**/node_modules')
  })

  test('the image step writes it after the Dockerfile', () => {
    const run = imageStepRunFor(imageStepInput({}, { language: 'node' } as never, 'container'))!
    expect(run).toMatch(new RegExp(`IBRAHIM_EOF\\ncat > \\.dockerignore <<'${DOCKERIGNORE_MARK}'\\n\\.git\\n`))
    expect(syncDockerignore(run)).toBeNull()
  })

  test('a stored step gets one appended, and a reshaped Dockerfile gets it rewritten', () => {
    const old = `cat > Dockerfile <<'IBRAHIM_EOF'\n${generateDockerfile('node', {}, '20')}\nIBRAHIM_EOF`
    const synced = syncDockerignore(old)!
    expect(synced.startsWith(old)).toBe(true)
    expect(synced).toContain('**/.next/cache')
    expect(syncDockerignore(synced)).toBeNull()

    const standalone = synced.replace(
      generateDockerfile('node', {}, '20'),
      generateDockerfile('node', {}, '20', '', { nextStandalone: true }),
    )
    const rewritten = syncDockerignore(standalone)!
    expect(rewritten).toContain('!ibrahim-standalone')
    expect(rewritten).not.toContain('**/.next/cache')
    expect(rewritten.match(/cat > \.dockerignore/g)).toHaveLength(1)
  })

  test('a step that is not generated is left alone', () => {
    expect(syncDockerignore('docker build .')).toBeNull()
  })
})
