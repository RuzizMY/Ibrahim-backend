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

  it('gives a Java build an image that has what its commands call', () => {
    // a wrapper brings its own build tool and needs only the JDK
    expect(runnerImageFor('java', null, ['sh ./mvnw -B package -DskipTests'])).toBe('java-21')
    expect(runnerImageFor('java', null, ['cd api && ./gradlew bootJar'])).toBe('java-21')
    expect(runnerImageFor('java', null, [null, 'mvn -B package'])).toBe('maven-21')
    expect(runnerImageFor('java', null, ['cd api && gradle --no-daemon build'])).toBe('gradle-21')
    expect(runnerImageFor('java')).toBe('java-21')
  })

  it('compiles and runs on the JDK the build declares', () => {
    expect(runnerImageFor('java', null, ['sh ./mvnw -B package'], '17')).toBe('java-17')
    expect(runnerImageFor('java', null, ['mvn -B package'], '17')).toBe('maven-17')
    // no alias for it, so the image itself — `1.8` is how 8 was written
    expect(runnerImageFor('java', null, ['mvn -B package'], '1.8')).toBe('maven:3.9-eclipse-temurin-8')
    expect(runnerImageFor('java', null, ['gradle build'], '11')).toBe('gradle:8-jdk11')
    expect(runnerImageFor('java', null, ['sh ./gradlew build'], '25')).toBe('eclipse-temurin:25-jdk')
    expect(generateDockerfile('java', {}, '17').split('\n')[0]).toBe('FROM eclipse-temurin:17-jre')
    expect(generateDockerfile('java', {}, '21.0.2').split('\n')[0]).toBe('FROM eclipse-temurin:21-jre')
    expect(generateDockerfile('java', {}, 'nonsense').split('\n')[0]).toBe('FROM eclipse-temurin:21-jre')
  })

  it('ships a Java image the jar and not the checkout', () => {
    const lines = (start: string, root = '') => generateDockerfile('java', { startCommand: start }, null, root).split('\n')
    // Spring Boot: the one jar, at the path the start command names
    expect(lines('java -jar target/*.jar')).toContain('COPY target/*.jar target/')
    expect(lines('java -jar target/*.jar')).not.toContain('COPY . .')
    // Quarkus: the folder, because quarkus-run.jar loads its libraries from beside it
    expect(lines('java -jar target/quarkus-app/quarkus-run.jar')).toContain('COPY target/quarkus-app target/quarkus-app')
    expect(lines('java -Xmx512m -jar build/libs/*.jar')).toContain('COPY build/libs/*.jar build/libs/')
    expect(lines('java -jar app.jar')).toContain('COPY app.jar ./')
    // an application in a subfolder: read from there, laid out the same
    const sub = lines('java -jar target/*.jar', 'services/orders')
    expect(sub).toContain('COPY services/orders/target/*.jar target/')
    expect(sub).not.toContain('WORKDIR /app/services/orders')
    // anything it cannot read plainly keeps the whole workspace
    for (const start of ['cd app && java -jar x.jar', 'java -cp "lib/*" com.acme.Main', 'java -jar ../x.jar', 'java -jar /opt/x.jar']) {
      expect(lines(start)).toContain('COPY . .')
    }
  })

  it('makes a Java image listen on the configured port under either framework', () => {
    const file = generateDockerfile('java', { startCommand: 'java -jar target/*.jar', port: 9090 }, null)
    expect(file).toContain('FROM eclipse-temurin:21-jre')
    expect(file).toContain('ENV SERVER_PORT=9090 QUARKUS_HTTP_PORT=9090 QUARKUS_HTTP_HOST=0.0.0.0')
    expect(file).toContain('EXPOSE 9090')
    // the JVM is PID 1, so a stop reaches it
    expect(file.split('\n').at(-1)).toBe('CMD exec java -jar target/*.jar')
    // 3000 is a Node default, not a Java one
    expect(generateDockerfile('java', {}, null)).toContain('EXPOSE 8080')
    // a compound command is left alone: `exec cd …` is not a thing
    expect(generateDockerfile('java', { startCommand: 'cd app && java -jar x.jar' }, null).split('\n').at(-1)).toBe(
      'CMD cd app && java -jar x.jar',
    )
  })
})
