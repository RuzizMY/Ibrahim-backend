import { expect, test } from 'vitest'
import * as tar from 'tar-stream'
import { stripTarPrefix } from '../src/modules/pipelines/dockerhost.js'

test('hard link target loses the prefix, symlink target does not', async () => {
  const pack = tar.pack()
  pack.entry({ name: 'workspace/a/bin', type: 'file' }, 'x')
  pack.entry({ name: 'workspace/a/lib', type: 'link', linkname: 'workspace/a/bin' })
  pack.entry({ name: 'workspace/a/sym', type: 'symlink', linkname: '../workspace/x' })
  pack.finalize()
  const out = stripTarPrefix(pack as never)
  const seen: Record<string, string | null | undefined> = {}
  const ex = tar.extract()
  await new Promise<void>((res, rej) => {
    ex.on('entry', (h, s, n) => { seen[h.name] = h.linkname; s.resume(); s.on('end', n) })
    ex.on('finish', res); ex.on('error', rej); out.pipe(ex)
  })
  expect(seen['a/lib']).toBe('a/bin')
  expect(seen['a/sym']).toBe('../workspace/x')
  expect('a/bin' in seen).toBe(true)
})
