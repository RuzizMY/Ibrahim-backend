import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  FINERACT_INSTALL_DIR,
  fineractInstallScript,
  fineractManualBundle,
  fineractStackFiles,
  fineractStackOptionsSchema,
} from '../src/modules/apps/fineract-deploy.js'

/**
 * Pure tests for the Fineract server generator — no DB/Redis. The install
 * script is executed for real against a stub `docker` so the heredocs, the
 * password-preserving re-run and the result marker are exercised, not eyeballed.
 */

const opts = fineractStackOptionsSchema.parse({})
const tmp = mkdtempSync(join(tmpdir(), 'fineract-deploy-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

function runScript(script: string, dir: string) {
  const bin = join(tmp, 'bin')
  if (!existsSync(bin)) {
    execFileSync('mkdir', ['-p', bin])
    // stub docker: `docker compose version` succeeds, everything else is recorded
    writeFileSync(join(bin, 'docker'), `#!/bin/sh\necho "docker $*" >> "${tmp}/docker.calls"\nexit 0\n`)
    chmodSync(join(bin, 'docker'), 0o755)
  }
  return spawnSync('bash', ['-s'], {
    input: script.replaceAll(FINERACT_INSTALL_DIR, dir),
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    encoding: 'utf8',
  })
}

describe('fineract stack generator', () => {
  it('defaults to MariaDB on port 8080 with plain HTTP', () => {
    expect(opts).toEqual({ dbEngine: 'mariadb', port: 8080, imageTag: 'latest', timezone: 'UTC' })
    const compose = fineractStackFiles(opts, 'pw').find((f) => f.path === 'docker-compose.yml')!.content
    expect(compose).toContain('image: mariadb:11.4')
    expect(compose).toContain('org.mariadb.jdbc.Driver')
    expect(compose).toContain('FINERACT_SERVER_SSL_ENABLED: "false"')
    expect(compose).toContain('"${FINERACT_PORT}:8080"')
    // the DB is internal to the compose network — never published
    expect(compose).not.toMatch(/3306:3306/)
  })

  it('switches driver and image for PostgreSQL', () => {
    const pg = fineractStackOptionsSchema.parse({ dbEngine: 'postgresql' })
    const compose = fineractStackFiles(pg, 'pw').find((f) => f.path === 'docker-compose.yml')!.content
    expect(compose).toContain('image: postgres:16')
    expect(compose).toContain('jdbc:postgresql://db:5432/fineract_tenants')
  })

  it('keeps the DB password out of the compose file', () => {
    const files = fineractStackFiles(opts, 'sekret-pw')
    expect(files.find((f) => f.path === 'docker-compose.yml')!.content).not.toContain('sekret-pw')
    const env = files.find((f) => f.path === '.env')!
    expect(env.content).toContain('DB_PASSWORD=sekret-pw')
    expect(env.mode).toBe('600')
  })

  it('rejects option values that could break out of the script', () => {
    expect(() => fineractStackOptionsSchema.parse({ imageTag: 'x; rm -rf /' })).toThrow()
    expect(() => fineractStackOptionsSchema.parse({ timezone: "UTC'$(id)" })).toThrow()
    expect(() => fineractStackOptionsSchema.parse({ port: 80 })).toThrow()
  })

  it('manual bundle carries the same files plus run commands', () => {
    const bundle = fineractManualBundle(opts)
    expect(bundle.files.map((f) => f.path)).toEqual(['docker-compose.yml', 'init/01-databases.sql', '.env'])
    expect(bundle.commands).toContain('docker compose up -d')
    expect(bundle.apiBasePath).toBe('/fineract-provider/api/v1')
  })
})

describe('fineract install script', () => {
  const dir = join(tmp, 'fineract')

  it('writes the stack, locks down .env, starts compose detached and prints the marker', () => {
    const res = runScript(fineractInstallScript(opts, 'first-pw'), dir)
    expect(res.status, res.stderr).toBe(0)
    expect(res.stdout).toMatch(/^IBRAHIM_FINERACT_RESULT \{"dir":".*","port":8080,"ips":".*"\}$/m)
    expect(readFileSync(join(dir, 'docker-compose.yml'), 'utf8')).toContain('apache/fineract:${FINERACT_TAG}')
    expect(readFileSync(join(dir, 'init/01-databases.sql'), 'utf8')).toContain('fineract_default')
    expect(readFileSync(join(dir, '.env'), 'utf8')).toContain('DB_PASSWORD=first-pw')
    expect(statSync(join(dir, '.env')).mode & 0o777).toBe(0o600)
  })

  it('keeps the existing DB password on re-run but applies the new tag/port', () => {
    const next = fineractStackOptionsSchema.parse({ imageTag: '1.10.1', port: 9090 })
    const res = runScript(fineractInstallScript(next, 'second-pw'), dir)
    expect(res.status, res.stderr).toBe(0)
    const env = readFileSync(join(dir, '.env'), 'utf8')
    expect(env).toContain('DB_PASSWORD=first-pw')
    expect(env).not.toContain('second-pw')
    expect(env).toContain('FINERACT_TAG=1.10.1')
    expect(env).toContain('FINERACT_PORT=9090')
  })

  it('fails fast when docker is missing', () => {
    const res = spawnSync('/bin/bash', ['-s'], {
      input: fineractInstallScript(opts, 'pw').replaceAll(FINERACT_INSTALL_DIR, join(tmp, 'nodocker')),
      env: { ...process.env, PATH: '/nonexistent' },
      encoding: 'utf8',
    })
    expect(res.status).toBe(20)
    expect(res.stderr).toContain('docker is not installed')
  })
})
