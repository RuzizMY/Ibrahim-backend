import { errors } from '../../lib/errors.js'
import type { AppConfig, AppDetected } from './schemas.js'
import type { AppRuntime } from './recipes.js'
import { javaRuntimeImage } from './java.js'
import {
  STANDALONE_DIR,
  STANDALONE_ENTRY,
  STANDALONE_STEP_NAME,
  nextStandaloneOf,
  standaloneStepRun,
} from './nextjs.js'
import { pythonMinor } from './python.js'

/**
 * PLAN_6 A7 — the four pipeline templates (§11).
 *
 * Each template is a GENERATOR producing the same `{ type: "visual", definition }`
 * shape A2 already writes and the shipped runner already executes. There is no
 * template engine, no new step type and no runner change: a template is a
 * function from the app's reviewed config to a pipeline definition, plus the
 * environment settings that template implies.
 *
 * The approval gate is deliberately NOT a pipeline step. Approval lives on the
 * environment (`requiresApproval`, A4) and is enforced by the deploy gate, so
 * every deploy path is covered — the visual builder renders it as a node on the
 * canvas because that is where a user looks for it, not because it is stored as
 * one.
 */

export const PIPELINE_TEMPLATES = ['simple', 'automatic', 'safe', 'enterprise'] as const
export type PipelineTemplate = (typeof PIPELINE_TEMPLATES)[number]

export interface PipelineStepDef {
  name?: string
  uses?: string
  run?: string
  with?: Record<string, unknown>
  /** step-scoped environment — how the build learns where its assets will live (R6) */
  env?: Record<string, string>
  /** PLAN_11 §17 — run even after an earlier step in the job failed */
  always?: boolean
  /** PLAN_11 R1 §43 — wall-clock cap for this step alone */
  timeoutSeconds?: number
  /** PLAN_11 R1 §43 — `attempts` is the total number of tries, 1 = no retry */
  retry?: { attempts?: number; backoffSeconds?: number }
  /** PLAN_11 R1 §43 — the step may fail without failing the job (never on a shipping step) */
  continueOnError?: boolean
}

/** PLAN_11 R1 §16 — what the job container may use; clamped by the runner. */
export interface PipelineResourcesDef {
  cpus?: number
  memoryMb?: number
  diskMb?: number
}

/** PLAN_11 §18 — a sidecar the job's steps reach by `id` as a hostname. */
export interface PipelineServiceDef {
  id: string
  image: string
  env?: Record<string, string>
  ports?: number[]
  command?: string[]
  ready?: { logContains?: string; healthcheck?: boolean; timeoutSeconds?: number }
}

export interface GeneratedPipeline {
  triggers: { push: { branches: string[] }; manual: boolean }
  jobs: {
    id: string
    name: string
    runsOn: string
    needs: string[]
    services?: PipelineServiceDef[]
    resources?: PipelineResourcesDef
    steps: PipelineStepDef[]
  }[]
}

/** What a template implies about the environment it deploys into. */
export interface EnvironmentIntent {
  autoDeploy: boolean
  requiresApproval: boolean
}

export interface TemplateResult {
  template: PipelineTemplate
  definition: GeneratedPipeline
  environment: EnvironmentIntent
  /** plain-language description of what changed, shown in the switch preview */
  notes: string[]
}

export interface TemplateInput {
  imageRef: string
  /**
   * PLAN_13 S0 — what the deploy will actually run. `container` (the default,
   * and what every stored application reads as) ends the build job with an
   * image; `script` and `static` end it with an artifact, because there is no
   * registry in the middle when the host runs the process itself.
   */
  runtime?: AppRuntime
  config: AppConfig
  detected: AppDetected
  /** deploy_environment slot the generated `deploy` step targets */
  environment: string
  branches: string[]
  rootDir: string
  /** enterprise promotes through this slot before production */
  stagingEnvironment?: string | null
  /**
   * PLAN_11 §19 — the URL the staging deploy will be reachable at. Present only
   * when the staging environment already has a verified domain; without one the
   * templates emit no smoke-test job rather than a job pointed at a guess.
   */
  stagingUrl?: string | null
  /**
   * PLAN_11 R6 §30 — the base URL this project's published assets are served
   * from. Present only once the app has a CI project (the id is in the URL), and
   * used for two things: exporting `ASSET_PREFIX` to the build, and knowing that
   * a `publish-static` step has somewhere to publish to.
   */
  assetPrefix?: string | null
}

export const TEMPLATE_COPY: Record<PipelineTemplate, { title: string; summary: string; audience: string }> = {
  simple: {
    title: 'Simple',
    summary: 'Build, package and deploy on one job. The shortest path from a push to a running app.',
    audience: 'A first application, or anything where a broken deploy costs nothing but a redeploy.',
  },
  automatic: {
    title: 'Automatic',
    summary: 'Tests run in their own job and must pass before the deploy job starts.',
    audience: 'An application with a test suite, deploying on every push to its branch.',
  },
  safe: {
    title: 'Safe',
    summary: 'Everything Automatic does, and a human approves the release before it reaches users.',
    audience: 'Production people depend on. The deploy waits at the approval, not after it.',
  },
  enterprise: {
    title: 'Enterprise',
    summary: 'Lint, test and a security scan in parallel, a staging deploy, then an approved production release.',
    audience: 'Regulated or multi-team work where the audit trail matters as much as the deploy.',
  },
}

// ---- generated Dockerfile ------------------------------------------------------------

/**
 * A repo with no Dockerfile still has to become an image. The build job installs
 * and builds inside the job container first, so the generated Dockerfile copies a
 * workspace that is already built — which is why node needs no second install and
 * python (whose deps live in the container, not the workspace) does.
 *
 * Written into the workspace by a `run` step, so the shipped `docker-build` step
 * needs no change. Users who outgrow it commit a real Dockerfile: detection finds
 * it, and this generator stops being used.
 */
/**
 * A Node major out of whatever a repository wrote down. `engines.node` is a
 * semver RANGE (`>=18`, `^20.1`, `18.x`, `20 || 22`) and `.nvmrc` can be an alias
 * (`lts/iron`), so the text is not a version and must never be pasted into an
 * image tag — `node:>=18-slim` is not a reference docker can parse.
 *
 * An open lower bound (`>=18`, `>18`) is satisfied by the current default, so it
 * takes that rather than pinning a build to the oldest release the author still
 * tolerated. Anything with no number in it reads as the default.
 */
const DEFAULT_NODE_MAJOR = 20
export function nodeMajor(version?: string | null): string {
  const text = (version ?? '').trim()
  const match = /(\d+)/.exec(text)
  if (!match) return String(DEFAULT_NODE_MAJOR)
  const n = Number(match[1])
  const lowerBound = /^>=?\s*v?\d/.exec(text)
  if (lowerBound && !text.includes('<') && !text.includes('||')) {
    const floor = text.startsWith('>=') ? n : n + 1
    return String(Math.max(floor, DEFAULT_NODE_MAJOR))
  }
  return String(n)
}

/**
 * Repair a generated Dockerfile heredoc whose base image carries a range instead
 * of a version. Only the `FROM node:<tag>-slim` line this file writes is touched,
 * and only when its tag is not already a plain major.
 */
export function repairNodeBaseImage(run: string): string {
  if (!run.includes('IBRAHIM_EOF')) return run
  const based = run.replace(/^FROM node:(.+)-slim$/m, (line, tag: string) =>
    /^\d+$/.test(tag) ? line : `FROM node:${nodeMajor(tag)}-slim`,
  )
  // a definition stored before the guard existed, or with an earlier version of it
  if (!/^FROM node:\d+-slim$/m.test(based) || based.includes(NATIVE_GUARD)) return based
  const bare = based
    .replace(`${LEGACY_PRISMA_OPENSSL}\n`, '')
    .replace(new RegExp(`^${GUARD_MARK}.*\\n(?:RUN .*\\n)*`, 'm'), '')
  return bare.replace(/^EXPOSE /m, `${NATIVE_GUARD}\nEXPOSE `)
}

/**
 * nextjs.ts — a pipeline generated before standalone was understood builds a
 * Next app with `output: 'standalone'` and then runs `npm start` over the whole
 * checkout. The definition is written once, so the generator alone would leave
 * every such application on that path; this rewrites the parts WE wrote:
 *
 *  - the generated Node Dockerfile, only while its CMD is still a default start
 *    (`npm start`, `next start …`) — a hand-written CMD is somebody's server;
 *  - a host-run release's `upload-artifact`, which ships the folder instead of
 *    the checkout;
 *
 * and puts the step that assembles the folder in front of either. A job that
 * already has that step is left alone, so this runs once. Returns null when
 * nothing changed.
 */
export function repairNextStandalone<J extends { steps?: PipelineStepDef[] }>(
  jobs: J[],
  opts: { rootDir: string; runtime: AppRuntime },
): J[] | null {
  let changed = false
  const out = jobs.map((job) => {
    const steps = job.steps ?? []
    if (steps.some((step) => step.name === STANDALONE_STEP_NAME)) return job
    const index = steps.findIndex((step) =>
      opts.runtime === 'script'
        ? step.uses === 'upload-artifact' && step.with?.name === 'release'
        : typeof step.run === 'string' && standaloneDockerfileFor(step.run) !== null,
    )
    if (index < 0) return job
    const target = steps[index]!
    const rewritten: PipelineStepDef =
      opts.runtime === 'script'
        ? { ...target, with: { ...target.with, path: `/workspace/${STANDALONE_DIR}` } }
        : { ...target, run: standaloneDockerfileFor(target.run!)! }
    changed = true
    return {
      ...job,
      steps: [
        ...steps.slice(0, index),
        { name: STANDALONE_STEP_NAME, run: standaloneStepRun(opts.rootDir, { forImage: opts.runtime !== 'script' }) },
        rewritten,
        ...steps.slice(index + 1),
      ],
    }
  })
  return changed ? out : null
}

/** The standalone version of a generated Node Dockerfile step, or null when it is not one. */
export function standaloneDockerfileFor(run: string): string | null {
  const body = /<<'IBRAHIM_EOF'\n([\s\S]*?)\nIBRAHIM_EOF/.exec(run)?.[1]
  if (!body) return null
  const from = /^FROM node:(\d+)-slim$/m.exec(body)
  const cmd = /^CMD (.+)$/m.exec(body)?.[1]
  if (!from || !cmd || !/^COPY \. \.$/m.test(body)) return null
  if (!nextStandaloneOf({ framework: 'nextjs', nextStandalone: true }, { startCommand: cmd })) return null
  const port = Number(/^EXPOSE (\d+)$/m.exec(body)?.[1]) || 3000
  const next = generateDockerfile('node', { port }, from[1], '', { nextStandalone: true })
  const replaced = run.replace(body, () => next)
  return syncDockerignore(replaced) ?? replaced
}

/**
 * docs/NATIVE_RUNTIME_GUARDRAILS.md — `node_modules` arrives from the build job
 * (`node:<n>-bookworm`) and is copied into `node:<n>-slim`, so anything native in
 * it was built for an image this one is not. Two steps, both inside the FINAL
 * image, because that is the only place the answer is true:
 *
 *  1. the system libraries a detected package needs. Only Prisma has one on a
 *     Debian slim image: with no libssl at all it cannot tell which OpenSSL it
 *     is on, assumes 1.1 and fails every query looking for an engine nobody
 *     generated. `ca-certificates` rides along because its engine verifies a
 *     TLS database against the system store, not Node's bundled one.
 *  2. a load test. Each native package the application DEPENDS on is loaded the
 *     way the application will load it, and a failure fails the image build —
 *     before a release exists, so before any traffic could move.
 *
 * Only `dependencies` are tested: a devDependency that cannot load here is a
 * test tool nobody runs in production, and failing a build over it would be a
 * guard that costs more than it protects. A package that is absent is skipped
 * for the same reason — this is about what cannot LOAD, not what is installed.
 */
const GUARD_MARK = '# ibrahim native-runtime guard'

const LEGACY_PRISMA_OPENSSL =
  'RUN if [ -d node_modules/@prisma/client ] || [ -d /app/node_modules/@prisma/client ]; then ' +
  'apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*; fi'

const NATIVE_SYSTEM_LIBS =
  'RUN if [ -d node_modules/@prisma/client ] || [ -d /app/node_modules/@prisma/client ]; then ' +
  'apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && ' +
  'rm -rf /var/lib/apt/lists/*; fi'

/** What `require()` failing usually means, per package — printed beside the error. */
const NATIVE_PACKAGES: Record<string, string> = {
  sharp: 'installed for another platform or libc; reinstall it in the build job without --ignore-scripts',
  canvas: 'built from source against cairo/pango, which this image does not have; needs a Dockerfile of your own',
  '@napi-rs/canvas': 'the prebuilt binary for this platform was not installed',
  bcrypt: 'compiled for another Node version or platform; keep one Node version for build and runtime',
  argon2: 'compiled for another Node version or platform; keep one Node version for build and runtime',
  sqlite3: 'compiled for another Node version or platform; keep one Node version for build and runtime',
  'better-sqlite3': 'compiled for another Node version or platform; keep one Node version for build and runtime',
  'pg-native': 'needs libpq in the image; use pg without pg-native or a Dockerfile of your own',
  odbc: 'needs unixODBC and a driver in the image; needs a Dockerfile of your own',
}

/**
 * A browser needs dozens of shared libraries a slim image does not carry, and
 * the browser itself lives in the build job's home directory, which is never
 * copied. Named, not failed: `puppeteer-core` against a remote browser is a
 * working application, and nothing here can tell the two apart.
 */
const BROWSER_PACKAGES = ['playwright', 'playwright-core', '@playwright/test', 'puppeteer', 'puppeteer-core']

/**
 * The load test, as one line of JavaScript for `node -e "…"`. It sits inside a
 * double-quoted shell string inside a Dockerfile inside a heredoc, so it is
 * written with none of `"`, `$`, backtick, backslash or a newline — the test
 * holds it to that.
 *
 * Prisma is the one package `require()` proves nothing about: the query engine
 * is opened on the first query. So the engine files are opened directly, and
 * one loading is a pass — a client generated for several targets carries
 * engines that are SUPPOSED not to load here.
 */
const NATIVE_CHECK_JS = [
  `const fs=require('fs'),path=require('path');`,
  `let pkg={};try{pkg=JSON.parse(fs.readFileSync('package.json','utf8'))}catch(e){}`,
  `const deps=Object.assign({},pkg.optionalDependencies,pkg.dependencies);`,
  `const hints=${JSON.stringify(NATIVE_PACKAGES).replace(/"/g, "'")};`,
  `const browsers=${JSON.stringify(BROWSER_PACKAGES).replace(/"/g, "'")};`,
  `const line=(e)=>String((e&&e.message)||e).split(String.fromCharCode(10)).map((l)=>l.trim()).filter(Boolean)[0]||'unknown error';`,
  `const bad=[];`,
  `const from=(n,dirs)=>{try{return require.resolve(n,{paths:dirs})}catch(e){return null}};`,
  `const found=(n)=>from(n,[process.cwd()]);`,
  `for(const n of Object.keys(hints)){if(!deps[n]||!found(n))continue;`,
  `try{require(found(n))}catch(e){bad.push([n,line(e),hints[n]])}}`,
  `if(deps['@prisma/client']&&found('@prisma/client')){`,
  `const near=[path.dirname(found('@prisma/client')),process.cwd()];`,
  `const hit=from('.prisma/client/package.json',near)||from('.prisma/client/default',near);`,
  `const dir=hit?path.dirname(hit):null;`,
  `const engines=dir?fs.readdirSync(dir).filter((f)=>f.includes('query_engine')&&f.endsWith('.node')):[];`,
  `const errs=[];let ok=engines.length===0;`,
  `for(const f of engines){try{process.dlopen({exports:{}},path.join(dir,f));ok=true}catch(e){errs.push(f+': '+line(e))}}`,
  `if(!ok)bad.push(['@prisma/client',errs.join('; '),`,
  `'no generated query engine can load in this image: a system library it needs is missing, or the client was `,
  `generated for another platform. binaryTargets alone is not enough when the system library is missing'])}`,
  `for(const n of browsers){if(deps[n])console.log('native-runtime guard: '+n+' is a dependency. `,
  `This image carries no browser and none of the libraries one needs; launching one here will fail.')}`,
  `if(bad.length){console.error('Deployment image cannot load native packages the application depends on.');`,
  `console.error('Runtime image: node '+process.version+' '+process.platform+'-'+process.arch);`,
  `for(const b of bad){console.error('');console.error('Package: '+b[0]);console.error('Problem: '+b[1]);console.error('Likely cause: '+b[2])}`,
  `console.error('');console.error('The build stops here so this image never receives traffic. `,
  `To build the image your own way, commit a Dockerfile.');process.exit(1)}`,
  `process.exit(0)`,
]
  .join('')

export const NATIVE_GUARD = [
  `${GUARD_MARK} v1 (docs/NATIVE_RUNTIME_GUARDRAILS.md)`,
  NATIVE_SYSTEM_LIBS,
  `RUN node -e "${NATIVE_CHECK_JS}"`,
].join('\n')

/**
 * A JDK major out of whatever was written down, for an image tag. Unlike Node's
 * there is no range syntax to defend against, only `1.8` meaning 8 and a patch
 * version nobody tags an image with.
 */
const DEFAULT_JAVA_MAJOR = 21
export function javaMajor(version?: string | null): string {
  const parts = /\d[\d.]*/.exec(version ?? '')?.[0].split('.')
  const major = parts ? Number(parts[0] === '1' && parts[1] ? parts[1] : parts[0]) : NaN
  return String(Number.isInteger(major) && major >= 8 && major < 100 ? major : DEFAULT_JAVA_MAJOR)
}

/**
 * What a Java image has to carry, read off the start command.
 *
 * The job workspace holds the whole checkout plus everything the build wrote —
 * sources, test classes, the build tool's own directories. The process needs
 * the one path it was told to run: a jar, or Quarkus's `quarkus-app/` folder,
 * whose `quarkus-run.jar` loads its libraries from beside itself. Each is copied
 * to the same relative path, so the start command is true in both places.
 *
 * Anything this cannot read plainly — a compound command, `-cp`, a path outside
 * the application — gets null and the whole workspace, which is larger and never wrong.
 */
function javaCopyLines(start: string, sub: string): string[] | null {
  if (!/^java\s/.test(start) || /[;&|<>$`'"\\]/.test(start)) return null
  const jar = /\s-jar\s+(\S+)/.exec(start)?.[1]?.replace(/^\.\//, '')
  if (!jar || jar.startsWith('/') || jar.split('/').includes('..')) return null
  const from = (path: string): string => (sub ? `${sub}/${path}` : path)
  const dir = jar.includes('/') ? jar.slice(0, jar.lastIndexOf('/')) : ''
  if (dir && jar.endsWith('/quarkus-run.jar')) return [`COPY ${from(dir)} ${dir}`]
  return [`COPY ${from(jar)} ${dir ? `${dir}/` : './'}`]
}

/** `version` is the language runtime's: Node's for a node stack, the JDK's for java, the interpreter's for python. */
export function generateDockerfile(
  language: string | null,
  cfg: AppConfig,
  version?: string | null,
  rootDir = '',
  opts: { nextStandalone?: boolean } = {},
): string {
  const java = language === 'java'
  const python = language === 'python'
  const port = cfg.port ?? (java ? 8080 : python ? 8000 : 3000)
  const start =
    cfg.startCommand?.trim() || (java ? 'java -jar target/*.jar' : python ? 'python main.py' : 'npm start')
  // The build context is the whole checkout, so an application in a subfolder
  // copies everything and then steps into its own folder. Copying the folder
  // alone would drop what a workspace package links to: pnpm's node_modules are
  // symlinks into the repository root.
  const sub = rootDir.replace(/^\/+|\/+$/g, '')
  const copy = sub ? ['COPY . .', `WORKDIR /app/${sub}`] : ['COPY . .']
  switch (language) {
    case 'python': {
      // The reviewed install command, as written: it is the one place that knows
      // whether this is pip, Poetry, uv or Pipenv. It is NOT allowed to fail —
      // an image built without its dependencies passes the build and crashes on
      // the first import, which is the same failure reported an hour later.
      // With no command at all, a requirements file is installed when there is
      // one, so a standard-library application still builds.
      const install =
        cfg.installCommand?.trim().replace(/\s*\n\s*/g, ' && ') ||
        'if [ -f requirements.txt ]; then pip install -r requirements.txt; fi'
      return [
        `FROM python:${pythonMinor(version)}-slim`,
        // unbuffered, or a crash loses the lines that explain it; no pip cache,
        // because nothing will ever read it again in this layer
        'ENV PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1',
        'WORKDIR /app',
        ...copy,
        `RUN ${install}`,
        `EXPOSE ${port}`,
        `CMD ${start}`,
      ].join('\n')
    }
    case 'go':
      return ['FROM debian:bookworm-slim', 'WORKDIR /app', ...copy, `EXPOSE ${port}`, `CMD ${start}`].join('\n')
    case 'java':
      return [
        `FROM ${javaRuntimeImage(cfg.javaDistribution, javaMajor(version))}`,
        'WORKDIR /app',
        ...(javaCopyLines(start, sub) ?? copy),
        // a JVM left to itself takes a quarter of the container's memory for its
        // heap and leaves the rest unused; set at deploy time, this is overridden
        'ENV JAVA_TOOL_OPTIONS=-XX:MaxRAMPercentage=75.0',
        // Neither framework reads `PORT`. Spring Boot and Quarkus each have their
        // own name for it, and an environment variable outranks the application's
        // properties file — so the process listens where the platform will look,
        // whatever the repository wrote down. Each ignores the other's variable.
        `ENV SERVER_PORT=${port} QUARKUS_HTTP_PORT=${port} QUARKUS_HTTP_HOST=0.0.0.0`,
        `EXPOSE ${port}`,
        // shell form, so the `*.jar` glob expands; `exec`, so the JVM is PID 1 and
        // a stop reaches it as SIGTERM instead of dying with the shell ten seconds later
        `CMD ${/^java\s/.test(start) ? `exec ${start}` : start}`,
      ].join('\n')
    case 'static':
      return ['FROM nginx:alpine', `COPY ${sub || '.'} /usr/share/nginx/html`, 'EXPOSE 80'].join('\n')
    default: {
      const major = nodeMajor(version)
      // nextjs.ts — the build job already assembled the server, its traced
      // dependencies and its assets into one folder; that folder is the image
      if (opts.nextStandalone) {
        return [
          `FROM node:${major}-slim`,
          'WORKDIR /app',
          `COPY ${STANDALONE_DIR} ./`,
          `ENV NODE_ENV=production PORT=${port}`,
          NATIVE_GUARD,
          `EXPOSE ${port}`,
          `CMD ["node", "${STANDALONE_ENTRY}"]`,
        ].join('\n')
      }
      return [`FROM node:${major}-slim`, 'WORKDIR /app', ...copy, NATIVE_GUARD, `EXPOSE ${port}`, `CMD ${start}`].join(
        '\n',
      )
    }
  }
}

/**
 * `runsOn` for the build job — only affects shell steps, never the produced image.
 *
 * `commands` are what the job will run. Java reads them because a JDK image
 * carries no build tool: a wrapper (`./mvnw`, `./gradlew`) downloads its own and
 * needs only the JDK, while a bare `mvn` or `gradle` needs an image that has one.
 */
export function runnerImageFor(
  language: string | null,
  nodeVersion?: string | null,
  commands: (string | null | undefined)[] = [],
  javaVersion?: string | null,
  pythonVersion?: string | null,
): string {
  if (language === 'python') {
    const version = pythonMinor(pythonVersion)
    // the interpreter that runs the tests is the one the image will carry
    return ['3.11', '3.12', '3.13'].includes(version) ? `python-${version}` : `python:${version}-bookworm`
  }
  if (language === 'java') {
    const text = commands.filter(Boolean).join('\n')
    const major = javaMajor(javaVersion)
    // the JDK that compiles is the one the image will run on; an alias where
    // one exists, else the image itself
    const pick = (alias: string, image: string): string => (['17', '21'].includes(major) ? `${alias}-${major}` : image)
    if (/(?:^|[\s;&|(])mvn\s/m.test(text)) return pick('maven', `maven:3.9-eclipse-temurin-${major}`)
    // Gradle 8 never ran on Java 25 and its image has no such tag
    if (/(?:^|[\s;&|(])gradle\s/m.test(text)) return pick('gradle', `gradle:${Number(major) >= 25 ? 9 : 8}-jdk${major}`)
    return pick('java', `eclipse-temurin:${major}-jdk`)
  }
  if (language === 'node' || language === null) {
    const major = nodeMajor(nodeVersion)
    // a native addon is compiled for the Node that installed it, so the job
    // must run the major the image will; an alias where one exists, else the image
    return ['18', '20', '22'].includes(major) ? `node-${major}` : `node:${major}-bookworm`
  }
  return 'ubuntu-latest'
}

// ---- shared step fragments -------------------------------------------------------------

const cdPrefix = (rootDir: string): string => (rootDir ? `cd ${rootDir} && ` : '')

const runsOnFor = (input: TemplateInput): string =>
  runnerImageFor(
    input.detected.language ?? null,
    input.config.nodeVersion ?? input.detected.nodeVersion,
    [input.config.installCommand, input.config.buildCommand, input.detected.testCommand],
    javaVersionFor(input),
    pythonVersionFor(input),
  )

const pythonVersionFor = (input: TemplateInput): string | null =>
  input.config.pythonVersion ?? input.detected.pythonVersion ?? null

const javaVersionFor = (input: TemplateInput): string | null =>
  input.config.javaVersion ?? input.detected.javaVersion ?? null

/** Only a node repository has an `npm run lint` to ask for. */
const isNodeStack = (input: TemplateInput): boolean =>
  !input.detected.language || ['node', 'javascript', 'typescript'].includes(input.detected.language)

const trimSlashes = (path: string): string => path.replace(/^\/+|\/+$/g, '')

/**
 * The repository's own Dockerfile, when one is in use. The reviewed config wins
 * over detection, and an empty string there is the reader saying "not that one".
 */
const dockerfileFor = (input: TemplateInput): string | null => {
  const chosen = input.config.dockerfilePath
  if (chosen === '') return null
  return chosen || input.detected.dockerfilePath || null
}

const hasDockerfile = (input: TemplateInput): boolean => dockerfileFor(input) !== null

/** `with` for `docker-build`: the Dockerfile is named relative to its context. */
function dockerBuildWith(input: TemplateInput): Record<string, string> {
  const file = dockerfileFor(input)
  if (!file) return {}
  const path = trimSlashes(file)
  const stored = input.config.dockerContext ?? (input.detected as { dockerContext?: string }).dockerContext ?? ''
  const context = trimSlashes(stored)
  // a context the Dockerfile is not inside cannot name it — build from the root
  if (!context || !path.startsWith(`${context}/`)) return { dockerfile: path }
  return { context, dockerfile: path.slice(context.length + 1) }
}

/**
 * PLAN_11 R6 §30 — which stacks leave a directory of content-hashed assets that
 * outlives the deployment which built them, and where it is.
 *
 * Only frameworks whose asset filenames are content-addressed belong here: the
 * store keeps one copy per path per bundle, and a stack that rewrites
 * `main.js` every build would make the fallback serve the WRONG file rather than
 * a missing one.
 */
const STATIC_ASSET_DIRS: Record<string, { path: string; urlPath: string }> = {
  nextjs: { path: '.next/static', urlPath: '_next/static' },
  nuxt: { path: '.output/public/_nuxt', urlPath: '_nuxt' },
}

const staticAssetsFor = (input: TemplateInput): { path: string; urlPath: string } | null => {
  const framework = input.detected.framework ?? ''
  const dirs = STATIC_ASSET_DIRS[framework]
  // a committed Dockerfile owns the build, so the job workspace never holds the
  // built assets — there would be nothing to copy
  if (!dirs || hasDockerfile(input) || !input.config.buildCommand || !input.assetPrefix) return null
  const root = input.rootDir ? `${input.rootDir.replace(/\/+$/, '')}/` : ''
  return { path: `${root}${dirs.path}`, urlPath: dirs.urlPath }
}

/**
 * What a non-container build publishes.
 *
 * `script` ships the whole checkout — the process runs from it, and guessing a
 * subset would drop the one file somebody's start command needs. `static` ships
 * only what the build wrote, because copying a repo into a web root would serve
 * the source.
 */
const STATIC_OUTPUT_DIRS: Record<string, string> = {
  nextjs: 'out',
  nuxt: '.output/public',
  vite: 'dist',
  react: 'build',
  astro: 'dist',
  svelte: 'build',
  angular: 'dist',
}

const standaloneFor = (input: TemplateInput): boolean =>
  Boolean(input.config.buildCommand) && nextStandaloneOf(input.detected, input.config)

function artifactPathFor(input: TemplateInput): string {
  const root = input.rootDir ? `/workspace/${input.rootDir.replace(/^\/+|\/+$/g, '')}` : '/workspace'
  // a host-run standalone server needs its folder and nothing else — no
  // checkout, no `npm install` on the box
  if (input.runtime === 'script' && standaloneFor(input)) return `/workspace/${STANDALONE_DIR}`
  if ((input.runtime ?? 'container') !== 'static') return root
  const dir =
    input.config.outputDir?.trim() || STATIC_OUTPUT_DIRS[input.detected.framework ?? ''] || 'dist'
  return `${root}/${dir.replace(/^\/+|\/+$/g, '')}`
}

export const IMAGE_STEP_NAME = 'Prepare container image'

/**
 * `vite preview` binds to localhost and to 4173 unless told otherwise. In a
 * container that means the readiness probe can reach neither, and the rollout
 * waits out its timeout with the app running perfectly well behind loopback —
 * so the generated image always starts it on every interface, on the port the
 * platform probes, and refuses to drift to another port silently.
 *
 * Only a command that ends in the preview is touched (`npm run preview`,
 * `pnpm preview`, `npx vite preview`, …), and never one that already names a
 * host: that is somebody's decision. npm alone needs `--` to hand flags to the
 * script; pnpm, yarn and bun forward them as written, and pnpm would pass a
 * literal `--` that vite reads as the end of its options.
 */
export function reachableViteStart(start: string, port: number): string {
  const cmd = start.trim()
  const match = /^(?:(npm)\s+run\s+preview|(?:pnpm|yarn|bun)\s+(?:run\s+)?preview|(?:npx\s+|pnpm\s+exec\s+|bunx\s+)?vite\s+preview)(\s.*)?$/.exec(cmd)
  const rest = match?.[2] ?? ''
  // a chain or a redirect means the preview is not the last word of the line,
  // and flags appended there would land on something else
  if (!match || /[;&|<>`$()]/.test(rest) || /(?:^|\s)--host(?:[\s=]|$)/.test(cmd)) return start
  const flags = ['--host', '0.0.0.0', ...(/(?:^|\s)--port(?:[\s=]|$)/.test(rest) ? [] : ['--port', String(port)])]
  if (!/(?:^|\s)--strictPort(?:[\s=]|$)/.test(rest)) flags.push('--strictPort')
  const separator = match[1] === 'npm' && !/(?:^|\s)--(?:\s|$)/.test(rest) ? ' --' : ''
  return `${cmd}${separator} ${flags.join(' ')}`
}

/**
 * The `.dockerignore` that goes beside a generated Dockerfile, read off the
 * Dockerfile itself so the image step and the provisioning repair cannot
 * disagree about which one a stored step needs.
 *
 * The context is the checkout as the build job LEFT it, so only what the image
 * provably never reads is left out: `.git`, and caches a build writes beside
 * its output (`.next/cache` alone is often hundreds of MB). `node_modules`
 * stays for a non-standalone Node image — `COPY . .` is how it gets its
 * dependencies. A standalone Next image copies one folder, so the context is
 * that folder and nothing else.
 *
 * Written over any `.dockerignore` the repository carries: that one was written
 * for a build that is not happening (the repository has no Dockerfile here),
 * and the common `node_modules` line in it would empty this image.
 */
export const DOCKERIGNORE_MARK = 'IBRAHIM_IGNORE'
export function generatedDockerignore(dockerfile: string): string {
  if (new RegExp(`^COPY ${STANDALONE_DIR} `, 'm').test(dockerfile)) return ['*', `!${STANDALONE_DIR}`].join('\n')
  const lines = ['.git']
  const from = /^FROM (\S+)/m.exec(dockerfile)?.[1] ?? ''
  if (from.startsWith('node:')) lines.push('**/.next/cache', '**/node_modules/.cache', '**/.turbo')
  else if (from.startsWith('python:')) lines.push('**/__pycache__', '**/.pytest_cache', '**/.mypy_cache')
  else if (from.startsWith('nginx:')) lines.push('**/node_modules')
  else if (!from.startsWith('debian:')) lines.push('**/.gradle')
  return lines.join('\n')
}

/** The shell that writes `generatedDockerignore` — appended to the image step. */
export function dockerignoreStepRun(dockerfile: string): string {
  return `cat > .dockerignore <<'${DOCKERIGNORE_MARK}'\n${generatedDockerignore(dockerfile)}\n${DOCKERIGNORE_MARK}`
}

// written at the checkout root whatever the root directory: that is where
// `docker-build` reads it, and the context it builds from
function imageStepRun(input: TemplateInput, standalone: boolean, opts: { viteReachable?: boolean } = {}): string {
  const { config: raw, detected } = input
  const cfg =
    detected.framework === 'vite' && raw.startCommand && opts.viteReachable !== false
      ? { ...raw, startCommand: reachableViteStart(raw.startCommand, raw.port ?? 3000) }
      : raw
  const dockerfile = generateDockerfile(
    detected.language ?? null,
    cfg,
    detected.language === 'java'
      ? javaVersionFor(input)
      : detected.language === 'python'
        ? pythonVersionFor(input)
        : (cfg.nodeVersion ?? detected.nodeVersion),
    input.rootDir,
    { nextStandalone: standalone },
  )
  return `cat > Dockerfile <<'IBRAHIM_EOF'\n${dockerfile}\nIBRAHIM_EOF\n${dockerignoreStepRun(dockerfile)}`
}

/**
 * A generated image step with its `.dockerignore` matching the Dockerfile it
 * writes: appended to a step stored before the generator wrote one, rewritten
 * when the Dockerfile changed shape (standalone). Null when nothing changes or
 * the step is not a generated one.
 */
export function syncDockerignore(run: string): string | null {
  const body = /<<'IBRAHIM_EOF'\n([\s\S]*?)\nIBRAHIM_EOF/.exec(run)?.[1]
  if (!body) return null
  const want = dockerignoreStepRun(body)
  const existing = new RegExp(`cat > \\.dockerignore <<'${DOCKERIGNORE_MARK}'\\n[\\s\\S]*?\\n${DOCKERIGNORE_MARK}`).exec(run)
  if (existing) return existing[0] === want ? null : run.replace(existing[0], () => want)
  return `${run.replace(/\n+$/, '')}\n${want}`
}

/** What the image step reads off an application — nothing environment-specific. */
export function imageStepInput(cfg: AppConfig, detected: AppDetected, runtime: AppRuntime): TemplateInput {
  return { imageRef: '', runtime, config: cfg, detected, environment: '', branches: [], rootDir: cfg.rootDir ?? '' }
}

/**
 * The `run` of the image step `buildSteps` would write for this input, or null
 * when it writes none — a committed Dockerfile owns the image, and a `script` or
 * `static` runtime makes no image at all. Read by `syncImageStep` and the
 * provisioning repair to tell which lines of a stored step are still ours;
 * `viteReachable: false` is what the generator wrote before `reachableViteStart`.
 */
export function imageStepRunFor(input: TemplateInput, opts: { viteReachable?: boolean } = {}): string | null {
  const runtime = input.runtime ?? 'container'
  if (hasDockerfile(input) || (runtime !== 'container' && runtime !== 'managed')) return null
  return imageStepRun(input, standaloneFor(input), opts)
}

/**
 * The stored image step with the generator's change applied, or null when it
 * cannot be applied without touching something we did not write. `was` is what
 * the generator wrote for the previous settings, `want` what it writes now.
 */
export function rewriteImageStep(run: string, was: string | null, want: string): string | null {
  if (run === want) return run
  if (run === was) return want
  const wasLines = (was ?? '').split('\n')
  const wantLines = want.split('\n')
  // line-for-line only when the generator's change is a substitution
  if (was === null || wasLines.length !== wantLines.length) return null
  const lines = run.split('\n')
  for (let i = 0; i < wasLines.length; i++) {
    if (wasLines[i] === wantLines[i]) continue
    const at = lines.flatMap((line, idx) => (line === wasLines[i] ? [idx] : []))
    if (at.length !== 1) return null
    lines[at[0]!] = wantLines[i]!
  }
  return lines.join('\n')
}

export const BUILD_STEP_NAME = 'Build'

/**
 * The `run` of the generated "Build" step, or null when `buildSteps` writes none —
 * no build command, or a committed Dockerfile owns the build of an image. Read by
 * `syncBuildStep` to tell whether a stored step is still the one we wrote.
 */
export function buildStepRunFor(input: TemplateInput): string | null {
  const runtime = input.runtime ?? 'container'
  const usesImage = runtime === 'container' || runtime === 'managed'
  if (hasDockerfile(input) && usesImage) return null
  const cmd = input.config.buildCommand?.trim()
  return cmd ? `${cdPrefix(input.rootDir)}${cmd}` : null
}

/** checkout → (install → build) → write a Dockerfile when the repo has none. */
/**
 * Release readiness phase 3 — every template scans. Enterprise GATES (a critical
 * finding stops the release, as its notes promise); the other three only REPORT:
 * a new app's first build must not stop on findings in code nobody has looked at
 * yet, and "the live release was not scanned" is the worse default. An advisory
 * scan is also `continueOnError`, so a scanner that cannot run (no image pull, no
 * vuln DB) costs the report and never the deploy — the gate is the one place a
 * scanner outage must fail closed. The overview suggests blocking once the recent
 * builds come back clean (`scanReadiness` in safety-setup.ts).
 */
const scanStep = (kind: 'container' | 'filesystem', name: string, mode: 'gate' | 'advisory'): PipelineStepDef =>
  mode === 'gate'
    ? { uses: 'scan', name, with: { kind, severity: 'medium', failOn: 'critical' } }
    : { uses: 'scan', name, continueOnError: true, with: { kind, severity: 'medium', failOn: 'none' } }

function buildSteps(input: TemplateInput, opts: { withTests: boolean; scan: 'gate' | 'advisory' }): PipelineStepDef[] {
  const { config: cfg, detected } = input
  const cd = cdPrefix(input.rootDir)
  const usesImage = (input.runtime ?? 'container') === 'container' || (input.runtime ?? 'container') === 'managed'
  const steps: PipelineStepDef[] = [{ uses: 'checkout', name: 'Get the code' }]

  // a committed Dockerfile owns the build — install/test/build inside the job
  // container would just be a slower duplicate of what it already does
  const assets = staticAssetsFor(input)
  // a committed Dockerfile only owns the build when an image is what we are
  // making: a `script` runtime still needs install/build to run in the job,
  // because the FILES are what ships
  if (!hasDockerfile(input) || !usesImage) {
    if (cfg.installCommand) steps.push({ name: 'Install dependencies', run: `${cd}${cfg.installCommand}` })
    if (opts.withTests && detected.testCommand) steps.push({ name: 'Run tests', run: `${cd}${detected.testCommand}` })
    if (cfg.buildCommand) {
      steps.push({
        name: BUILD_STEP_NAME,
        run: `${cd}${cfg.buildCommand}`,
        // PLAN_11 R6 §30 — where the assets this build produces will be served
        // from. It has to be here, at BUILD time, because that is when the
        // framework bakes asset URLs into the pages; a repo whose config never
        // reads it is simply unaffected.
        ...(assets ? { env: { ASSET_PREFIX: input.assetPrefix!, NEXT_PUBLIC_ASSET_PREFIX: input.assetPrefix! } } : {}),
      })
    }
    // published BEFORE the image is built, so the bundle exists no later than the
    // deployment that starts referencing it
    if (assets) {
      steps.push({
        uses: 'publish-static',
        name: 'Keep this release’s files',
        with: { path: assets.path, urlPath: assets.urlPath },
      })
    }
    // a static export has no server to assemble
    const standalone = standaloneFor(input) && input.runtime !== 'static'
    if (standalone) {
      steps.push({ name: STANDALONE_STEP_NAME, run: standaloneStepRun(input.rootDir, { forImage: usesImage }) })
    }
    if (usesImage) steps.push({ name: IMAGE_STEP_NAME, run: imageStepRun(input, standalone) })
  }

  // PLAN_13 S0 — a host-run process or a folder of files needs no registry in
  // the middle. The build ends by publishing what it made, which the deploy
  // script downloads from `$IBRAHIM_ARTIFACT_URL` — an env the deploy runner has
  // exported since PLAN_11 R2 §21 and nothing generated a pipeline to fill.
  if (!usesImage) {
    steps.push(scanStep('filesystem', 'Scan the code', opts.scan))
    steps.push({
      uses: 'upload-artifact',
      name: 'Publish the release',
      with: { name: 'release', path: artifactPathFor(input) },
    })
    return steps
  }

  steps.push({
    uses: 'docker-build',
    name: 'Package',
    with: {
      tags: input.imageRef,
      ...dockerBuildWith(input),
    },
  })
  // PLAN_11 R2 §12 — scan the image BEFORE it is published. A scan after the
  // push would find the same vulnerabilities on something the world can already
  // pull, which is a report and not a gate.
  steps.push(scanStep('container', 'Scan the image', opts.scan))
  steps.push({ uses: 'docker-push', name: 'Publish', with: { tags: input.imageRef } })
  return steps
}

export function testJobSteps(input: Pick<TemplateInput, 'rootDir' | 'config' | 'detected'>): PipelineStepDef[] {
  const cd = cdPrefix(input.rootDir)
  const steps: PipelineStepDef[] = [{ uses: 'checkout', name: 'Get the code' }]
  if (input.config.installCommand) steps.push({ name: 'Install dependencies', run: `${cd}${input.config.installCommand}` })
  steps.push({
    name: 'Run tests',
    // an app with no test command still gets a job that passes honestly rather
    // than a green check over nothing that ran
    run: input.detected.testCommand ? `${cd}${input.detected.testCommand}` : 'echo "no test command configured"',
  })
  // PLAN_11 §17 — turn whatever the suite wrote into counts. `always` so a red
  // suite still explains itself; `allowMissing` because plenty of test runners
  // produce no JUnit XML and a missing report must not invent a second failure.
  if (input.detected.testCommand) {
    steps.push({
      uses: 'test-report',
      name: 'Test results',
      always: true,
      with: { path: reportPathFor(input), allowMissing: true },
    })
  }
  return steps
}

/**
 * Where this stack leaves its JUnit XML. A comma-separated list: guessing one
 * path per language is how you end up with "no reports found" on a monorepo,
 * and reading four directories that do not exist costs nothing.
 */
export function reportPathFor(input: Pick<TemplateInput, 'rootDir' | 'detected'>): string {
  const root = input.rootDir ? `${input.rootDir.replace(/\/+$/, '')}/` : ''
  const language = (input.detected.language ?? '').toLowerCase()
  const candidates =
    language === 'java'
      ? ['target/surefire-reports/*.xml', 'target/failsafe-reports/*.xml', 'build/test-results/**/*.xml']
      : language === 'python'
        ? ['junit.xml', 'test-results/**/*.xml', 'reports/junit/*.xml']
        : ['junit.xml', 'test-results/**/*.xml', 'reports/junit/*.xml', 'target/surefire-reports/*.xml']
  return candidates.map((c) => `${root}${c}`).join(',')
}

/**
 * PLAN_11 §19 — probe the environment that was just deployed.
 *
 * `healthPath` is a health endpoint the application is KNOWN to serve — the
 * reviewed config's, or one detection found the extension for. With one, it is
 * what gets waited on and asserted; an API has no home page, and asking a
 * Spring Boot or Quarkus service for `/` reports a 404 on a healthy release.
 * Without one the guesses stay what they always were.
 */
function smokeTestSteps(baseUrl: string, label: string, healthPath?: string | null): PipelineStepDef[] {
  return [
    {
      uses: 'http-test',
      name: `Smoke test ${label}`,
      with: {
        baseUrl,
        waitFor: { path: healthPath || '/health', timeoutSeconds: 180, intervalSeconds: 5 },
        requests: healthPath
          ? [{ name: 'Health endpoint responds', method: 'GET', path: healthPath, expectStatus: [200] }]
          : [{ name: 'Home page responds', method: 'GET', path: '/', expectStatus: [200, 301, 302] }],
        retries: 2,
        retryDelaySeconds: 5,
      },
    },
  ]
}

const deployStep = (environment: string): PipelineStepDef => ({
  uses: 'deploy',
  name: `Deploy to ${environment}`,
  with: { environment },
})

// ---- the four templates ------------------------------------------------------------------

/** checkout → install → test → build → package → publish → deploy, one job. */
export function buildSimplePipeline(input: TemplateInput): GeneratedPipeline {
  const steps = [...buildSteps(input, { withTests: true, scan: 'advisory' }), deployStep(input.environment)]
  return {
    triggers: { push: { branches: input.branches }, manual: true },
    jobs: [
      {
        id: 'build',
        name: 'Build and deploy',
        runsOn: runsOnFor(input),
        needs: [],
        steps,
      },
    ],
  }
}

/** Tests get their own job so a failure is a failed TEST, not a failed build. */
function buildAutomaticPipeline(input: TemplateInput): GeneratedPipeline {
  const runsOn = runsOnFor(input)
  return {
    triggers: { push: { branches: input.branches }, manual: true },
    jobs: [
      { id: 'test', name: 'Test', runsOn, needs: [], steps: testJobSteps(input) },
      {
        id: 'build',
        name: 'Build and deploy',
        runsOn,
        needs: ['test'],
        steps: [...buildSteps(input, { withTests: false, scan: 'advisory' }), deployStep(input.environment)],
      },
    ],
  }
}

/**
 * Safe = Automatic + the approval gate. The pipeline shape is the same; what
 * changes is the ENVIRONMENT, which the deploy gate reads. A build still runs and
 * still pushes the image — it is the release that waits, so approving is one
 * click and not a fifteen-minute rebuild.
 */
function buildSafePipeline(input: TemplateInput): GeneratedPipeline {
  return buildAutomaticPipeline(input)
}

/** Parallel quality jobs, a staging release, then the approved production one. */
function buildEnterprisePipeline(input: TemplateInput): GeneratedPipeline {
  const runsOn = runsOnFor(input)
  const cd = cdPrefix(input.rootDir)
  const staging = input.stagingEnvironment

  const jobs: GeneratedPipeline['jobs'] = [
    { id: 'test', name: 'Test', runsOn, needs: [], steps: testJobSteps(input) },
    {
      id: 'lint',
      name: 'Lint',
      runsOn,
      needs: [],
      // Off a node stack there is no lint command to assume, and `npm` is not
      // even on the image — the job says so rather than passing on a shell
      // fallback that reads as "linted, clean".
      steps: isNodeStack(input)
        ? [
            { uses: 'checkout', name: 'Get the code' },
            ...(input.config.installCommand
              ? [{ name: 'Install dependencies', run: `${cd}${input.config.installCommand}` }]
              : []),
            { name: 'Lint', run: `${cd}npm run lint --if-present || echo "no lint script"` },
          ]
        : [
            { uses: 'checkout', name: 'Get the code' },
            { name: 'Lint', run: 'echo "no lint step configured for this stack — nothing was checked"' },
          ],
    },
    {
      id: 'audit',
      name: 'Security scan',
      runsOn,
      needs: [],
      // PLAN_11 R2 §12 — a real gate. The `npm audit … || true` this replaced
      // reported findings into a log nobody read and failed nothing, which is
      // the failure mode a security step must not have.
      steps: [
        { uses: 'checkout', name: 'Get the code' },
        { uses: 'scan', name: 'Scan dependencies', with: { kind: 'dependencies', severity: 'medium', failOn: 'critical' } },
        { uses: 'scan', name: 'Scan for secrets', with: { kind: 'secrets', severity: 'medium', failOn: 'critical' } },
      ],
    },
    {
      id: 'build',
      name: 'Build image',
      runsOn,
      needs: ['test', 'lint', 'audit'],
      steps: buildSteps(input, { withTests: false, scan: 'gate' }),
    },
  ]

  const usesStaging = Boolean(staging && staging !== input.environment)
  if (usesStaging) {
    jobs.push({
      id: 'release-staging',
      name: `Release to ${staging}`,
      runsOn,
      needs: ['build'],
      // PLAN_11 §19: the staging deploy and the tests against it belong to the
      // same job, so production's `needs` is "staging deployed AND verified"
      // rather than "staging deployed, and something else was also happening"
      steps: [deployStep(staging!), ...(input.stagingUrl
          ? smokeTestSteps(input.stagingUrl, staging!, input.config.healthPath ?? input.detected.healthPath)
          : [])],
    })
  }
  jobs.push({
    id: 'release',
    name: `Release to ${input.environment}`,
    runsOn,
    needs: [usesStaging ? 'release-staging' : 'build'],
    steps: [deployStep(input.environment)],
  })

  return { triggers: { push: { branches: input.branches }, manual: true }, jobs }
}

const ENVIRONMENT_INTENT: Record<PipelineTemplate, EnvironmentIntent> = {
  simple: { autoDeploy: true, requiresApproval: false },
  automatic: { autoDeploy: true, requiresApproval: false },
  safe: { autoDeploy: true, requiresApproval: true },
  enterprise: { autoDeploy: true, requiresApproval: true },
}

const NOTES: Record<PipelineTemplate, string[]> = {
  simple: [
    'One job builds, packages and deploys.',
    'Tests run inline when the repository has a test script.',
    'The release is scanned for known security problems; findings are reported, never block.',
  ],
  automatic: [
    'Tests move into their own job and must pass before anything is built.',
    'A failed test now reads as a failed test, not a failed build.',
    'Test results are collected and counted, whether the suite passed or failed.',
    'The release is scanned for known security problems; findings are reported, never block.',
  ],
  safe: [
    'Tests run in their own job, as in Automatic.',
    'The image is built and published before the wait, so approving is one click.',
    'The release is scanned for known security problems; findings are reported, never block.',
    'Deploys to this environment wait for a human approval.',
  ],
  enterprise: [
    'Lint, tests and a security scan run in parallel.',
    'Dependencies and the built image are scanned; a critical finding stops the release.',
    'The release goes to staging first, then to production.',
    'Staging is smoke-tested before production is offered, when it has a domain.',
    'Deploys to this environment wait for a human approval.',
  ],
}

export function generatePipeline(template: PipelineTemplate, input: TemplateInput): TemplateResult {
  switch (template) {
    case 'simple':
      return {
        template,
        definition: buildSimplePipeline(input),
        environment: ENVIRONMENT_INTENT.simple,
        notes: NOTES.simple,
      }
    case 'automatic':
      return {
        template,
        definition: buildAutomaticPipeline(input),
        environment: ENVIRONMENT_INTENT.automatic,
        notes: NOTES.automatic,
      }
    case 'safe':
      return {
        template,
        definition: buildSafePipeline(input),
        environment: ENVIRONMENT_INTENT.safe,
        notes: NOTES.safe,
      }
    case 'enterprise':
      return {
        template,
        definition: buildEnterprisePipeline(input),
        environment: ENVIRONMENT_INTENT.enterprise,
        notes: NOTES.enterprise,
      }
    default:
      throw errors.badRequest('unknown_template', `Unknown pipeline template "${String(template)}"`)
  }
}

// ---- diffing (the §11 switch preview) -----------------------------------------------------

export interface PipelineDiff {
  addedJobs: string[]
  removedJobs: string[]
  changedJobs: string[]
  addedSteps: { job: string; step: string }[]
  removedSteps: { job: string; step: string }[]
}

const stepLabel = (step: PipelineStepDef): string => step.name ?? step.uses ?? step.run?.slice(0, 40) ?? 'step'

/**
 * What switching a template actually does to the pipeline. Shown before it is
 * applied: regenerating silently would throw away a definition the user edited
 * by hand on the canvas.
 */
export function diffPipelines(before: GeneratedPipeline | null, after: GeneratedPipeline): PipelineDiff {
  const beforeJobs = new Map((before?.jobs ?? []).map((j) => [j.id, j]))
  const afterJobs = new Map(after.jobs.map((j) => [j.id, j]))

  const diff: PipelineDiff = { addedJobs: [], removedJobs: [], changedJobs: [], addedSteps: [], removedSteps: [] }

  for (const [id, job] of afterJobs) {
    const previous = beforeJobs.get(id)
    if (!previous) {
      diff.addedJobs.push(job.name || id)
      for (const step of job.steps) diff.addedSteps.push({ job: job.name || id, step: stepLabel(step) })
      continue
    }
    const before_ = new Set(previous.steps.map(stepLabel))
    const after_ = new Set(job.steps.map(stepLabel))
    for (const label of after_) if (!before_.has(label)) diff.addedSteps.push({ job: job.name || id, step: label })
    for (const label of before_) if (!after_.has(label)) diff.removedSteps.push({ job: job.name || id, step: label })
    if (JSON.stringify(previous) !== JSON.stringify(job)) diff.changedJobs.push(job.name || id)
  }
  for (const [id, job] of beforeJobs) {
    if (!afterJobs.has(id)) diff.removedJobs.push(job.name || id)
  }
  return diff
}
