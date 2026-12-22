import { execFile } from 'node:child_process'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { config } from '../src/config.js'
import {
  BUILDKIT_UNREACHABLE,
  buildctlArgs,
  buildkitBuilder,
  buildkitCacheRef,
  buildsToArchive,
  demuxFrames,
  helperScript,
  registryConfigJson,
} from '../src/modules/pipelines/imagebuild/buildkit.js'
import { existsSync } from 'node:fs'
import { RunImageArchives, newArchivePath } from '../src/modules/pipelines/imagebuild/archive.js'
import { digestFromRefs, PUSH_SCRIPT, pushArgs, registryHost } from '../src/modules/pipelines/imagebuild/push.js'
import { buildKitOnly, parseBuildFeatures, resolveBuildFeatures } from '../src/modules/pipelines/imagebuild/features.js'
import { mergeScanSummaries } from '../src/modules/pipelines/scan.js'
import { GENERATED_PYTHON_ENV, withCacheMounts } from '../src/modules/pipelines/imagebuild/cachemounts.js'
import { classicBuilder } from '../src/modules/pipelines/imagebuild/classic.js'
import { generateDockerfile } from '../src/modules/applications/templates.js'
import { selectImageBuilder } from '../src/modules/pipelines/imagebuild/index.js'

const run = promisify(execFile)

afterEach(() => {
  vi.restoreAllMocks()
})

describe('choosing a builder (docs/BUILDKIT.md B1)', () => {
  test('follows PIPELINE_IMAGE_BUILDER by default', () => {
    expect(selectImageBuilder({})).toMatchObject({ source: 'PIPELINE_IMAGE_BUILDER' })
    expect(selectImageBuilder({}).builder.name).toBe(config.PIPELINE_IMAGE_BUILDER)
  })
  test('with.builder overrides it for one pipeline', () => {
    expect(selectImageBuilder({ builder: 'buildkit' }).builder.name).toBe('buildkit')
    expect(selectImageBuilder({ builder: ' Classic ' }).builder.name).toBe('classic')
    expect(selectImageBuilder({ builder: 'buildkit' }).source).toBe('with.builder')
  })
  test('an unknown value is ignored, never a failed build', () => {
    expect(selectImageBuilder({ builder: 'kaniko' }).source).toBe('PIPELINE_IMAGE_BUILDER')
  })
})

describe('buildctl arguments', () => {
  test('a release build reads and writes its own BuildKit cache tag', () => {
    const args = buildctlArgs({
      dockerfile: 'Dockerfile',
      tag: 'reg.example.com/acme/web:abc123',
      cacheRef: 'reg.example.com/acme/web:buildcache',
      writesCache: true,
    })
    expect(args).toContain('--import-cache')
    expect(args).toContain('type=registry,ref=reg.example.com/acme/web:buildcache-buildkit')
    expect(args).toContain('type=registry,ref=reg.example.com/acme/web:buildcache-buildkit,mode=max,image-manifest=true,oci-mediatypes=true,ignore-error=true')
    expect(args.slice(-2)).toEqual(['--output', 'type=docker,name=reg.example.com/acme/web:abc123'])
    expect(args).toContain('filename=Dockerfile')
  })
  test('a pull request reads the cache and never writes it', () => {
    const args = buildctlArgs({ dockerfile: 'Dockerfile', tag: 'r.io/a/b:1', cacheRef: 'r.io/a/b:buildcache', writesCache: false })
    expect(args).toContain('--import-cache')
    expect(args).not.toContain('--export-cache')
  })
  test('a build without cache reads nothing and still refreshes the registry cache', () => {
    const args = buildctlArgs({ dockerfile: 'Dockerfile', tag: 'r.io/a/b:1', cacheRef: 'r.io/a/b:buildcache', writesCache: true, noCache: true })
    expect(args).not.toContain('--import-cache')
    expect(args).toContain('--no-cache')
    expect(args).toContain('--export-cache')
  })
  test('no registry: no cache flags at all', () => {
    const args = buildctlArgs({ dockerfile: 'docker/Dockerfile.prod', tag: 'web:abc', cacheRef: null, writesCache: false })
    expect(args.join(' ')).not.toMatch(/cache/)
    expect(args).toContain('filename=docker/Dockerfile.prod')
  })
  test('the BuildKit cache never shares the classic tag', () => {
    expect(buildkitCacheRef('localhost:5000/web:buildcache')).toBe('localhost:5000/web:buildcache-buildkit')
  })
})

describe('registry login for the helper', () => {
  test('written for the registry the tag names when the secret gives no server', () => {
    const json = registryConfigJson({ username: 'u', password: 'p', serveraddress: '' }, 'ghcr.io/acme/web:1')
    expect(JSON.parse(json!)).toEqual({ auths: { 'ghcr.io': { auth: Buffer.from('u:p').toString('base64') } } })
  })
  test('the configured server wins, scheme and trailing slash dropped', () => {
    const json = registryConfigJson({ username: 'u', password: 'p', serveraddress: 'https://reg.example.com/' }, 'web:1')
    expect(Object.keys(JSON.parse(json!).auths)).toEqual(['reg.example.com'])
  })
  test('no password, or nowhere to log in: no login', () => {
    expect(registryConfigJson(undefined, 'ghcr.io/a/b:1')).toBeNull()
    expect(registryConfigJson({ username: 'u', password: 'p', serveraddress: '' }, 'web:1')).toBeNull()
  })
})

describe('attach stream demux', () => {
  const frame = (kind: number, body: string) => {
    const payload = Buffer.from(body)
    const header = Buffer.alloc(8)
    header[0] = kind
    header.writeUInt32BE(payload.length, 4)
    return Buffer.concat([header, payload])
  }
  test('splits stdout from stderr across arbitrary chunk boundaries', async () => {
    const all = Buffer.concat([frame(2, '#1 load\n'), frame(1, 'TAR1'), frame(2, '#2 done\n'), frame(1, 'TAR2')])
    // deliver one byte at a time — the worst case for a frame parser
    async function* bytes() {
      for (const b of all) yield Buffer.from([b])
    }
    let out = ''
    let err = ''
    await demuxFrames(
      bytes(),
      async (c) => {
        out += c.toString()
      },
      (c) => {
        err += c.toString()
      },
    )
    expect(out).toBe('TAR1TAR2')
    expect(err).toBe('#1 load\n#2 done\n')
  })
})

describe('helper script', () => {
  async function fakeBuildctl(script: string) {
    const dir = await mkdtemp(join(tmpdir(), 'ibrahim-buildctl-'))
    await writeFile(join(dir, 'buildctl'), `#!/bin/sh\n${script}\n`)
    await chmod(join(dir, 'buildctl'), 0o755)
    return dir
  }
  async function runHelper(dir: string, args: string[]) {
    try {
      const { stdout, stderr } = await run('/bin/sh', ['-c', helperScript(false), 'ibrahim-buildctl', ...args], {
        env: { PATH: `${dir}:/usr/bin:/bin` },
      })
      return { code: 0, stdout, stderr }
    } catch (err) {
      const e = err as { code: number; stdout: string; stderr: string }
      return { code: e.code, stdout: e.stdout, stderr: e.stderr }
    }
  }

  test(`exits ${BUILDKIT_UNREACHABLE} with the reason when buildkitd does not answer`, async () => {
    const dir = await fakeBuildctl('[ "$1" = debug ] && { echo "connection refused" >&2; exit 1; }; exit 0')
    try {
      const r = await runHelper(dir, ['--output', 'type=docker,name=x'])
      expect(r.code).toBe(BUILDKIT_UNREACHABLE)
      expect(r.stderr).toContain('connection refused')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('passes the build arguments through untouched, spaces and quotes included', async () => {
    const dir = await fakeBuildctl('[ "$1" = debug ] && exit 0; shift; for a in "$@"; do printf "<%s>" "$a"; done')
    try {
      const r = await runHelper(dir, ['--opt', 'filename=my file;$(id)', '--output', 'type=docker,name=x'])
      expect(r.code).toBe(0)
      expect(r.stdout).toBe('<--opt><filename=my file;$(id)><--output><type=docker,name=x>')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('TLS flags are fixed paths, never pipeline input', () => {
    expect(helperScript(true)).toContain('--tlscacert /ibrahim/certs/ca.pem')
    expect(helperScript(false)).not.toContain('--tls')
  })
})

test('BuildKit with no address falls back to the classic builder', async () => {
  const classic = vi.spyOn(classicBuilder, 'build').mockResolvedValue({ ok: true, imageRef: 'web:1', cacheToPublish: null, archive: null })
  const prev = config.PIPELINE_BUILDKIT_ADDR
  ;(config as { PIPELINE_BUILDKIT_ADDR: string }).PIPELINE_BUILDKIT_ADDR = ''
  const lines: string[] = []
  try {
    const res = await buildkitBuilder.build(
      { container: {} as never, contextSegments: [], dockerfile: 'Dockerfile', tag: 'web:1', cacheRef: null, writesCache: false, cacheScope: null, registryAuth: undefined, secrets: [], ssh: null, platforms: [], railpack: null },
      { log: (_s, l) => lines.push(l), isCanceled: async () => false, jobClock: undefined, redis: {} as never, labels: {} },
    )
    expect(res.ok).toBe(true)
    expect(classic).toHaveBeenCalledOnce()
    expect(lines.join('\n')).toContain('PIPELINE_BUILDKIT_ADDR is not set')
  } finally {
    ;(config as { PIPELINE_BUILDKIT_ADDR: string }).PIPELINE_BUILDKIT_ADDR = prev
  }
})

describe('cache mounts on a generated Dockerfile (docs/BUILDKIT.md B2)', () => {
  const PROJECT = '7f3c2a10-1b2c-4d5e-8f90-123456789abc'
  const python = generateDockerfile('python', { port: 8000, installCommand: 'pip install -r requirements.txt' }, '3.12')

  test('the fingerprint is the line the Python generator really writes', () => {
    expect(python.split('\n')).toContain(GENERATED_PYTHON_ENV)
  })

  test('the install line gains per-project mounts; every other line is untouched', () => {
    const out = withCacheMounts(python, PROJECT)!
    expect(out).not.toBeNull()
    const before = python.split('\n')
    const after = out.dockerfile.split('\n')
    expect(after).toHaveLength(before.length)
    const changed = after.filter((line, i) => line !== before[i])
    expect(changed).toHaveLength(1)
    const run = changed[0]!
    expect(run).toMatch(/^RUN --mount=type=cache,/)
    expect(run).toContain(`id=${PROJECT}-pip,target=/root/.cache/pip`)
    expect(run).toContain(`id=${PROJECT}-uv,target=/root/.cache/uv`)
    expect(run.endsWith('&& pip install -r requirements.txt')).toBe(true)
    // the ENV keeps PIP_NO_CACHE_DIR for the running image
    expect(after).toContain(GENERATED_PYTHON_ENV)
    for (const id of out.ids) expect(id.startsWith(`${PROJECT}-`)).toBe(true)
  })

  test('no mount covers a folder a virtualenv lives in', () => {
    const run = withCacheMounts(python, PROJECT)!.dockerfile
    const targets = [...run.matchAll(/target=(\S+?)(?=[ ,]|$)/g)].map((m) => m[1])
    expect(targets).not.toContain('/root/.cache')
    expect(targets).not.toContain('/root/.cache/pypoetry')
    expect(targets.some((t) => t!.includes('virtualenvs'))).toBe(false)
  })

  test('the default install (no command) is rewritten too', () => {
    const plain = generateDockerfile('python', { port: 8000 }, '3.12')
    expect(withCacheMounts(plain, PROJECT)?.dockerfile).toMatch(/&& if \[ -f requirements\.txt \]; then pip install/)
  })

  test('a Dockerfile that is not a generated Python one is left alone', () => {
    expect(withCacheMounts(generateDockerfile('node', { port: 3000 }, '20'), PROJECT)).toBeNull()
    expect(withCacheMounts(generateDockerfile('java', { port: 8080 }, '21'), PROJECT)).toBeNull()
    expect(withCacheMounts('FROM python:3.12\nRUN pip install -r requirements.txt', PROJECT)).toBeNull()
    // the ENV line alone, under somebody else's base image
    expect(withCacheMounts(`FROM ubuntu\n${GENERATED_PYTHON_ENV}\nRUN pip install x`, PROJECT)).toBeNull()
  })

  test('an exec-form RUN and a line that already mounts are not touched', () => {
    const text = ['FROM python:3.12-slim', GENERATED_PYTHON_ENV, 'RUN ["pip", "install", "x"]', 'RUN --mount=type=secret,id=t pip install y'].join('\n')
    expect(withCacheMounts(text, PROJECT)).toBeNull()
  })

  test('a scope that could break out of the flag gives no mounts', () => {
    expect(withCacheMounts(python, 'a,target=/etc')).toBeNull()
    expect(withCacheMounts(python, 'a b')).toBeNull()
    expect(withCacheMounts(python, '')).toBeNull()
  })

  test('the rewritten command unsets PIP_NO_CACHE_DIR and still runs the install as written', async () => {
    const text = ['FROM python:3.12-slim', GENERATED_PYTHON_ENV, 'WORKDIR /app', 'RUN echo "nc=${PIP_NO_CACHE_DIR-unset} uv=$UV_LINK_MODE" || exit 9'].join('\n')
    const run = withCacheMounts(text, PROJECT)!.dockerfile.split('\n')[3]!
    // what the Dockerfile shell form hands to /bin/sh -c: everything after the flags
    const command = run.replace(/^RUN (--mount=\S+ )+/, '')
    const { stdout } = await promisify(execFile)('/bin/sh', ['-c', command], { env: { ...process.env, PIP_NO_CACHE_DIR: '1' } })
    expect(stdout.trim()).toBe('nc=unset uv=copy')
  })

  test('buildctl reads a rewritten Dockerfile from its own folder', () => {
    const args = buildctlArgs({ dockerfile: 'Dockerfile', tag: 'web:1', cacheRef: null, writesCache: false, rewrittenDockerfile: true })
    expect(args).toContain('dockerfile=/ibrahim/df')
    expect(args).toContain('context=/ibrahim/ctx')
    expect(args).toContain('filename=Dockerfile')
  })
})

describe('push straight from the build archive (docs/BUILDKIT.md B3)', () => {
  test('only a tag that names a registry is kept as an archive', () => {
    expect(buildsToArchive('reg.example.com/acme/web:1')).toBe(true)
    expect(buildsToArchive('localhost:5000/web:1')).toBe(true)
    expect(buildsToArchive('web:abc')).toBe(false)
    expect(buildsToArchive('acme/web:1')).toBe(false)
    const prev = config.PIPELINE_BUILDKIT_PUSH_DIRECT
    ;(config as { PIPELINE_BUILDKIT_PUSH_DIRECT: boolean }).PIPELINE_BUILDKIT_PUSH_DIRECT = false
    try {
      expect(buildsToArchive('reg.example.com/acme/web:1')).toBe(false)
    } finally {
      ;(config as { PIPELINE_BUILDKIT_PUSH_DIRECT: boolean }).PIPELINE_BUILDKIT_PUSH_DIRECT = prev
    }
  })

  test('crane arguments: refs file, the layout, the reference last; --insecure only when asked', () => {
    expect(pushArgs('reg.io/a/web:1', false)).toEqual(['--image-refs', '/ibrahim/refs', '/ibrahim/layout', 'reg.io/a/web:1'])
    expect(pushArgs('10.0.0.5:5000/a/web:1', true)).toContain('--insecure')
    // the reference is an argument, never shell text
    expect(PUSH_SCRIPT).toContain('exec crane push "$@"')
    expect(PUSH_SCRIPT).not.toMatch(/\$\{?1/)
  })

  test('the digest comes out of crane\'s refs file, and nothing else counts as one', () => {
    const d = 'sha256:' + 'a'.repeat(64)
    expect(digestFromRefs(`reg.io/a/web@${d}\n`)).toBe(d)
    expect(digestFromRefs('reg.io/a/web:1\n')).toBeNull()
    expect(digestFromRefs(`reg.io/a/web@sha256:${'z'.repeat(64)}`)).toBeNull()
    expect(digestFromRefs(null)).toBeNull()
  })

  test('registry host of a reference', () => {
    expect(registryHost('localhost:5055/b3/web:1')).toBe('localhost:5055')
    expect(registryHost('web:1')).toBeNull()
  })

  test('a rebuilt tag replaces its archive and deletes the old file; the run removes the rest', async () => {
    const archives = new RunImageArchives()
    const first = await newArchivePath()
    await writeFile(first.path, 'one')
    await archives.set({ tag: 'r.io/a/web:1', ...first, bytes: 3 })
    const second = await newArchivePath()
    await writeFile(second.path, 'two')
    await archives.set({ tag: 'r.io/a/web:1', ...second, bytes: 3 })
    expect(existsSync(first.path)).toBe(false)
    expect(archives.get('r.io/a/web:1')?.path).toBe(second.path)
    // a classic rebuild of the tag went into the daemon — the archive is stale
    await archives.drop('r.io/a/web:1')
    expect(archives.get('r.io/a/web:1')).toBeNull()
    expect(existsSync(second.path)).toBe(false)
    const third = await newArchivePath()
    await writeFile(third.path, 'three')
    await archives.set({ tag: 'r.io/a/api:1', ...third, bytes: 5 })
    await archives.removeAll()
    expect(existsSync(third.path)).toBe(false)
  })
})

describe('secrets, ssh and platforms (docs/BUILDKIT.md B4)', () => {
  const KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----'
  const req = { container: {} as never, contextSegments: [], dockerfile: 'Dockerfile', cacheRef: null, writesCache: false, cacheScope: null, registryAuth: undefined, railpack: null }

  test('the step\'s `with` reads into ids and pipeline secret names, never values', () => {
    const parsed = parseBuildFeatures({
      secrets: ['NPM_TOKEN', { id: 'npmrc', from: 'NPMRC_FILE' }],
      ssh: 'DEPLOY_KEY',
      platforms: 'linux/amd64, linux/arm64,linux/amd64',
    })
    expect(parsed).toEqual({
      ok: true,
      features: {
        secrets: [
          { id: 'NPM_TOKEN', from: 'NPM_TOKEN' },
          { id: 'npmrc', from: 'NPMRC_FILE' },
        ],
        ssh: { id: 'default', from: 'DEPLOY_KEY' },
        platforms: ['linux/amd64', 'linux/arm64'],
      },
    })
    expect(parseBuildFeatures({ ssh: true })).toMatchObject({ ok: true, features: { ssh: { id: 'default', from: 'GIT_SSH_KEY' } } })
    expect(parseBuildFeatures({})).toEqual({ ok: true, features: { secrets: [], ssh: null, platforms: [] } })
  })

  test('anything that could become a second flag is refused', () => {
    expect(parseBuildFeatures({ secrets: ['A,src=/etc/shadow'] }).ok).toBe(false)
    expect(parseBuildFeatures({ secrets: [{ id: 'x,src=/etc', from: 'A' }] }).ok).toBe(false)
    expect(parseBuildFeatures({ secrets: ['A', { id: 'A', from: 'B' }] }).ok).toBe(false)
    expect(parseBuildFeatures({ platforms: ['linux/amd64 --output=x'] }).ok).toBe(false)
    expect(parseBuildFeatures({ platforms: [42] }).ok).toBe(false)
  })

  test('values come from the run\'s secrets; a missing one is named', () => {
    const parsed = parseBuildFeatures({ secrets: ['NPM_TOKEN'], ssh: 'K' })
    if (!parsed.ok) throw new Error(parsed.error)
    expect(resolveBuildFeatures(parsed.features, { NPM_TOKEN: 't', K: KEY }, { mayBeFork: false })).toEqual({
      ok: true,
      secrets: [{ id: 'NPM_TOKEN', value: 't' }],
      ssh: { id: 'default', key: KEY },
      platforms: [],
    })
    const missing = resolveBuildFeatures(parsed.features, { K: KEY }, { mayBeFork: false })
    expect(missing).toMatchObject({ ok: false })
    expect(!missing.ok && missing.error).toContain('NPM_TOKEN')
    expect(resolveBuildFeatures(parsed.features, { NPM_TOKEN: 't', K: 'not a key' }, { mayBeFork: false }).ok).toBe(false)
  })

  test('a pull request that may come from a fork gets no secret and no key; platforms alone are fine', () => {
    const withSecret = parseBuildFeatures({ secrets: ['NPM_TOKEN'] })
    const platformsOnly = parseBuildFeatures({ platforms: ['linux/arm64'] })
    if (!withSecret.ok || !platformsOnly.ok) throw new Error('parse')
    expect(resolveBuildFeatures(withSecret.features, { NPM_TOKEN: 't' }, { mayBeFork: true }).ok).toBe(false)
    expect(resolveBuildFeatures(platformsOnly.features, {}, { mayBeFork: true }).ok).toBe(true)
  })

  test('buildctl gets files and a platform list, never a value; several platforms export OCI', () => {
    const args = buildctlArgs({ dockerfile: 'Dockerfile', tag: 'r.io/a/web:1', cacheRef: null, writesCache: false, secretIds: ['npm'], sshId: 'default', platforms: ['linux/amd64', 'linux/arm64'] })
    expect(args).toContain('id=npm,src=/ibrahim/secrets/npm')
    expect(args).toContain('default=/ibrahim/ssh/default')
    expect(args).toContain('platform=linux/amd64,linux/arm64')
    expect(args.slice(-2)).toEqual(['--output', 'type=oci,name=r.io/a/web:1'])
    const one = buildctlArgs({ dockerfile: 'Dockerfile', tag: 'web:1', cacheRef: null, writesCache: false, platforms: ['linux/arm64'] })
    expect(one.slice(-2)).toEqual(['--output', 'type=docker,name=web:1'])
  })

  test('the classic builder refuses what only BuildKit can do', async () => {
    const lines: string[] = []
    const res = await classicBuilder.build(
      { ...req, tag: 'web:1', secrets: [{ id: 'a', value: 'v' }], ssh: null, platforms: [] },
      { log: (_s, l) => lines.push(l), isCanceled: async () => false, jobClock: undefined, redis: {} as never, labels: {} },
    )
    expect(res.ok).toBe(false)
    expect(lines.join('\n')).toContain('build secrets need the BuildKit builder')
    expect(buildKitOnly({ secrets: [], ssh: null, platforms: [] })).toEqual([])
  })

  test('BuildKit unavailable: a build with secrets fails by name instead of falling back', async () => {
    const classic = vi.spyOn(classicBuilder, 'build')
    const prev = config.PIPELINE_BUILDKIT_ADDR
    ;(config as { PIPELINE_BUILDKIT_ADDR: string }).PIPELINE_BUILDKIT_ADDR = ''
    const lines: string[] = []
    try {
      const res = await buildkitBuilder.build(
        { ...req, tag: 'web:1', secrets: [{ id: 'a', value: 'v' }], ssh: null, platforms: [] },
        { log: (_s, l) => lines.push(l), isCanceled: async () => false, jobClock: undefined, redis: {} as never, labels: {} },
      )
      expect(res.ok).toBe(false)
      expect(classic).not.toHaveBeenCalled()
      expect(lines.join('\n')).toMatch(/needs BuildKit for build secrets, and PIPELINE_BUILDKIT_ADDR is not set/)
    } finally {
      ;(config as { PIPELINE_BUILDKIT_ADDR: string }).PIPELINE_BUILDKIT_ADDR = prev
    }
  })

  test('a multi-platform scan gates on the worst platform and lists each finding once', () => {
    const f = (id: string, severity: 'high' | 'critical') => ({ id, severity, package: 'openssl', version: '3.0', fixedVersion: null, title: id, target: 't', url: null })
    const merged = mergeScanSummaries([
      { critical: 0, high: 2, medium: 1, low: 0, unknown: 0, findings: [f('CVE-1', 'high'), f('CVE-2', 'high')] },
      { critical: 1, high: 1, medium: 0, low: 0, unknown: 0, findings: [f('CVE-1', 'high'), f('CVE-3', 'critical')] },
    ])
    expect([merged.critical, merged.high, merged.medium]).toEqual([1, 2, 1])
    expect(merged.findings.map((x) => x.id)).toEqual(['CVE-3', 'CVE-1', 'CVE-2'])
  })
})
