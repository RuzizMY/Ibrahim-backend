import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { config } from '../src/config.js'
import { closeDb } from '../src/db/index.js'
import { __resetInstallCache } from '../src/modules/infra/install-routes.js'
import { closeQueues } from '../src/queue/index.js'

/**
 * The one-line agent installer (`GET /api/v1/agent/install.sh` and friends), served from
 * `AGENT_DIST_DIR`. The version is far ahead of anything a dev bucket could hold, so the
 * local dist wins even where object storage is configured.
 *
 * The last case runs the REAL `agent-go/install/install.sh` against the listening plane
 * with `--download-only`, which is the whole download → sha256 → install path minus the
 * root-only service registration.
 */

const exec = promisify(execFile)
const VERSION = '99.0.0-test'
const SCRIPT_SRC = path.resolve(__dirname, '../../agent-go/install/install.sh')
const platformOs = process.platform === 'darwin' ? 'darwin' : 'linux'
const platformArch = process.arch === 'arm64' ? 'arm64' : 'amd64'

let app: FastifyInstance
let dir: string
let fakeBinary: Buffer
let prevDir: string

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'agent-dist-'))
  await writeFile(path.join(dir, 'VERSION'), `${VERSION}\n`)
  // a "binary" the installer can execute: `ibrahim-agent version` must succeed
  fakeBinary = Buffer.from(`#!/bin/sh\necho ${VERSION}\n`)
  for (const os of ['linux', 'darwin'])
    for (const arch of ['amd64', 'arm64']) await writeFile(path.join(dir, `ibrahim-agent-${os}-${arch}`), fakeBinary)
  await writeFile(path.join(dir, 'ibrahim-agent-windows-amd64.exe'), Buffer.from('MZ-not-really'))
  await copyFile(SCRIPT_SRC, path.join(dir, 'install.sh'))
  await writeFile(path.join(dir, 'install.ps1'), '# ps1\n')
  prevDir = config.AGENT_DIST_DIR
  ;(config as { AGENT_DIST_DIR: string }).AGENT_DIST_DIR = dir
  __resetInstallCache()
  app = await buildApp()
  await app.listen({ port: 0, host: '127.0.0.1' })
})

afterAll(async () => {
  ;(config as { AGENT_DIST_DIR: string }).AGENT_DIST_DIR = prevDir
  await app?.close()
  await closeQueues().catch(() => {})
  await closeDb().catch(() => {})
  await rm(dir, { recursive: true, force: true })
})

describe('agent installer routes', () => {
  it('serves install.sh without a session', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/agent/install.sh' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toContain('text/x-shellscript')
    expect(res.body).toBe(await readFile(SCRIPT_SRC, 'utf8'))
  })

  it('serves install.ps1', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/agent/install.ps1' })
    expect(res.statusCode).toBe(200)
    expect(res.body).toBe('# ps1\n')
  })

  it('answers /agent/latest as one jq-free line', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/agent/latest?os=linux&arch=arm64' })
    expect(res.statusCode).toBe(200)
    const sha = createHash('sha256').update(fakeBinary).digest('hex')
    expect(res.body).toBe(`${VERSION} ${sha} ${fakeBinary.length}\n`)
  })

  it('refuses an unknown platform and a missing version as text, never JSON a shell would run', async () => {
    const bad = await app.inject({ method: 'GET', url: '/api/v1/agent/latest?os=plan9&arch=amd64' })
    expect(bad.statusCode).toBe(400)
    expect(bad.headers['content-type']).toContain('text/plain')
    const missing = await app.inject({ method: 'GET', url: '/api/v1/agent/latest?os=windows&arch=arm64' })
    expect(missing.statusCode).toBe(404)
    expect(missing.headers['content-type']).toContain('text/plain')
    const wrongVersion = await app.inject({ method: 'GET', url: '/api/v1/agent/latest?os=linux&arch=amd64&version=1.0.0' })
    expect(wrongVersion.statusCode).toBe(404)
  })

  it('streams the binary with its version and checksum', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/agent/download/linux/amd64' })
    expect(res.statusCode).toBe(200)
    expect(res.rawPayload.equals(fakeBinary)).toBe(true)
    expect(res.headers['x-ibrahim-agent-version']).toBe(VERSION)
    expect(res.headers['x-ibrahim-agent-sha256']).toBe(createHash('sha256').update(fakeBinary).digest('hex'))
  })

  it('reports what it can install', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/agent/installer-status' })
    expect(res.statusCode).toBe(200)
    const body = res.json() as { builds: { os: string; arch: string; version: string | null }[]; installers: string[] }
    expect(body.installers).toEqual(['install.sh', 'install.ps1'])
    expect(body.builds.find((b) => b.os === 'linux' && b.arch === 'amd64')?.version).toBe(VERSION)
    expect(body.builds.find((b) => b.os === 'windows' && b.arch === 'arm64')?.version).toBeNull()
  })

  it('install.sh downloads, verifies and installs the binary end to end', async () => {
    const addr = app.server.address() as { port: number }
    const url = `http://127.0.0.1:${addr.port}/api/v1`
    const binDir = path.join(dir, 'bin')
    const { stdout } = await exec('sh', [SCRIPT_SRC, '--url', url, '--download-only', '--bin-dir', binDir])
    expect(stdout).toContain(`installed ${binDir}/ibrahim-agent (${VERSION}, sha256 verified)`)
    expect((await readFile(path.join(binDir, 'ibrahim-agent'))).equals(fakeBinary)).toBe(true)
    expect(platformOs).toMatch(/linux|darwin/)
    expect(platformArch).toMatch(/amd64|arm64/)
  })

  it('install.sh refuses a binary whose checksum does not match /agent/latest', async () => {
    // a stand-in plane that serves one sha and different bytes
    const server = createServer((req, res) => {
      if (req.url?.startsWith('/api/v1/agent/latest')) return res.end(`${VERSION} ${'0'.repeat(64)} 10\n`)
      if (req.url?.startsWith('/api/v1/agent/download/')) return res.end(fakeBinary)
      res.statusCode = 404
      res.end()
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const { port } = server.address() as { port: number }
    const binDir = path.join(dir, 'bin-tampered')
    try {
      const err = await exec('sh', [SCRIPT_SRC, '--url', `http://127.0.0.1:${port}/api/v1`, '--download-only', '--bin-dir', binDir]).catch(
        (e: { code: number; stderr: string }) => e,
      )
      expect((err as { code: number }).code).not.toBe(0)
      expect((err as { stderr: string }).stderr).toContain('checksum mismatch')
      await expect(stat(path.join(binDir, 'ibrahim-agent'))).rejects.toThrow()
    } finally {
      server.close()
    }
  })
})
