import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  generateDockerfile,
  NATIVE_GUARD,
  repairNodeBaseImage,
  runnerImageFor,
} from '../src/modules/applications/templates.js'

// docs/NATIVE_RUNTIME_GUARDRAILS.md — the guard is a Dockerfile RUN line, so it
// is tested the way docker runs it: the same text handed to `sh -c`.

const checkLine = NATIVE_GUARD.split('\n').find((l) => l.startsWith('RUN node -e '))!
const command = checkLine.slice('RUN '.length)

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function app(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'native-guard-'))
  dirs.push(dir)
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), body)
  }
  return dir
}

const run = (cwd: string) => spawnSync('sh', ['-c', command], { cwd, encoding: 'utf8' })

const pkg = (deps: Record<string, string>, dev: Record<string, string> = {}) =>
  JSON.stringify({ name: 'app', dependencies: deps, devDependencies: dev })

const addon = (name: string, body: string) => ({
  [`node_modules/${name}/package.json`]: JSON.stringify({ name, main: 'index.js' }),
  [`node_modules/${name}/index.js`]: body,
})

const prismaClient = {
  'node_modules/@prisma/client/package.json': JSON.stringify({ name: '@prisma/client', main: 'default.js' }),
  'node_modules/@prisma/client/default.js': 'module.exports = {}',
  'node_modules/.prisma/client/package.json': JSON.stringify({ name: '.prisma/client', main: 'index.js' }),
}

describe('native runtime guard', () => {
  it('survives the three layers of quoting it is written inside', () => {
    const script = command.slice('node -e "'.length, -1)
    expect(script).not.toMatch(/["$`\\\n]/)
    expect(checkLine.split('\n')).toHaveLength(1)
  })

  it('passes an application with nothing native, and one with no package.json', () => {
    expect(run(app({})).status).toBe(0)
    expect(run(app({ 'package.json': pkg({ express: '4' }) })).status).toBe(0)
  })

  it('fails the build when a dependency cannot load, and says which and why', () => {
    const dir = app({
      'package.json': pkg({ bcrypt: '5' }),
      ...addon('bcrypt', "throw new Error('\\nwas compiled against a different Node.js version\\nmore')"),
    })
    const result = run(dir)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Package: bcrypt')
    expect(result.stderr).toContain('Problem: was compiled against a different Node.js version')
    expect(result.stderr).toContain('keep one Node version')
    expect(result.stderr).toContain('never receives traffic')
  })

  it('loads a healthy dependency without complaint', () => {
    const dir = app({ 'package.json': pkg({ sharp: '0.33' }), ...addon('sharp', 'module.exports = {}') })
    expect(run(dir).status).toBe(0)
  })

  it('leaves a devDependency and an uninstalled package alone', () => {
    const broken = addon('better-sqlite3', "throw new Error('nope')")
    expect(run(app({ 'package.json': pkg({}, { 'better-sqlite3': '9' }), ...broken })).status).toBe(0)
    expect(run(app({ 'package.json': pkg({ argon2: '0.40' }) })).status).toBe(0)
  })

  it('opens the Prisma engine itself, since require() proves nothing about it', () => {
    const dir = app({
      'package.json': pkg({ '@prisma/client': '6' }),
      ...prismaClient,
      'node_modules/.prisma/client/libquery_engine-debian-openssl-1.1.x.so.node': 'not a library',
    })
    const result = run(dir)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Package: @prisma/client')
    expect(result.stderr).toContain('libquery_engine-debian-openssl-1.1.x.so.node')
    expect(result.stderr).toContain('binaryTargets alone is not enough')
  })

  it('passes Prisma with no engine file (engine-less client) and with one engine that loads', () => {
    expect(run(app({ 'package.json': pkg({ '@prisma/client': '6' }), ...prismaClient })).status).toBe(0)

    // any real addon stands in for an engine built for this machine
    const real = execFileSync('sh', ['-c', "find node_modules -name '*.node' -type f | head -40"], {
      encoding: 'utf8',
    })
      .split('\n')
      .filter(Boolean)
      .find((file) => spawnSync(process.execPath, ['-e', `process.dlopen({exports:{}}, ${JSON.stringify(join(process.cwd(), file))})`]).status === 0)
    if (!real) return
    const dir = app({
      'package.json': pkg({ '@prisma/client': '6' }),
      ...prismaClient,
      // a client generated for two targets carries one that is meant not to load
      'node_modules/.prisma/client/libquery_engine-linux-musl.so.node': 'not a library',
    })
    copyFileSync(real, join(dir, 'node_modules/.prisma/client/libquery_engine-native.so.node'))
    expect(run(dir).status).toBe(0)
  })

  it('names a browser dependency without failing the build', () => {
    const result = run(app({ 'package.json': pkg({ 'puppeteer-core': '22' }) }))
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('puppeteer-core is a dependency')
  })
})

describe('generated Node Dockerfile', () => {
  it('carries the guard between the copy and the start command, and only for Node', () => {
    const lines = generateDockerfile('node', { port: 3000 }, '20').split('\n')
    expect(lines.indexOf('COPY . .')).toBeLessThan(lines.indexOf(checkLine))
    expect(lines.indexOf(checkLine)).toBeLessThan(lines.indexOf('EXPOSE 3000'))
    expect(generateDockerfile('node', {}, '20')).toContain('openssl ca-certificates')
    expect(generateDockerfile('python', {}, null)).not.toContain('native-runtime guard')
    expect(generateDockerfile('go', {}, null)).not.toContain('native-runtime guard')
  })

  it('upgrades a stored definition, whichever version of the guard it carries', () => {
    const wrap = (body: string) => `cat > Dockerfile <<'IBRAHIM_EOF'\n${body}\nIBRAHIM_EOF`
    const current = wrap(generateDockerfile('node', {}, '20'))
    const bare = wrap('FROM node:20-slim\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nCMD npm start')
    const legacy = wrap(
      'FROM node:20-slim\nWORKDIR /app\nCOPY . .\n' +
        'RUN if [ -d node_modules/@prisma/client ] || [ -d /app/node_modules/@prisma/client ]; then ' +
        'apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*; fi\n' +
        'EXPOSE 3000\nCMD npm start',
    )
    const older = wrap(
      'FROM node:20-slim\nWORKDIR /app\nCOPY . .\n# ibrahim native-runtime guard v0\nRUN true\nRUN true\nEXPOSE 3000\nCMD npm start',
    )
    expect(repairNodeBaseImage(bare)).toBe(current)
    expect(repairNodeBaseImage(legacy)).toBe(current)
    expect(repairNodeBaseImage(older)).toBe(current)
    expect(repairNodeBaseImage(current)).toBe(current)
  })

  it('builds on the Node major the image will run', () => {
    expect(runnerImageFor('node', '20')).toBe('node-20')
    expect(runnerImageFor('node', '24')).toBe('node:24-bookworm')
    expect(generateDockerfile('node', {}, '24').split('\n')[0]).toBe('FROM node:24-slim')
  })
})
