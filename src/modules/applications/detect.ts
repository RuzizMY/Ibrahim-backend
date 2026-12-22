import { ENV_EXAMPLE_FILES, readEnvExample, type EnvExample } from './env-example.js'
import type { GitProviderDriver } from '../pipelines/providers.js'
import {
  CORE_PROBE_FILES,
  DOCKERFILE_CANDIDATES,
  EXTRA_PROBE_FILES,
  JAVA_VERSION_FILES,
  LOCKFILES,
  MONOREPO_MARKERS,
  NODE_VERSION_FILES,
  REVIEW_THRESHOLD,
  STACK_RULES,
  manifestMatches,
  type StackRule,
} from './detect.rules.js'
import { NEXT_CONFIG_FILES, readsStandalone } from './nextjs.js'
import { JAVA_BUILD_TOOLS, javaFamilyOf, javaToolOf, type JavaBuildOption, type JavaBuildTool } from './java.js'
import {
  PYTHON_ENTRY_FILES,
  PYTHON_LOCK_FILES,
  PYTHON_VERSION_FILES,
  pythonEntry,
  pythonInstallCommand,
  pythonPackageManager,
  pythonVersionFrom,
} from './python.js'
import type { AppKind } from './schemas.js'

/**
 * PLAN_6 A1 — repo scan → recommended configuration (§8).
 *
 * Replaces `detectFramework()`'s single string. Reads files through the shipped
 * `GitProviderDriver` — no clone, no checkout, no build container: a detect is a
 * handful of contents API calls, so the wizard can run it while the user watches.
 *
 * Two rules govern the output, both from §8 call 7:
 *   1. A confidently wrong build command is worse than none — `confidence` is
 *      reported and `needsReview` flips the wizard from "prefilled" to "asking".
 *   2. What matched is reported as `evidence`, so a wrong guess is arguable
 *      instead of magic.
 */

export interface Detection {
  /** every matching rule id, best first — the primary is `stack[0]` */
  stack: string[]
  framework: string | null
  /** the framework as a reader knows it — the dependency that matched (`fastify`), else the rule's label */
  frameworkLabel: string | null
  language: string | null
  /** app kind we recommend the wizard preselect */
  kind: AppKind
  packageManager: string | null
  installCommand: string | null
  buildCommand: string | null
  startCommand: string | null
  testCommand: string | null
  /**
   * The package.json scripts the detected commands run, by name (`build`,
   * `start`, `serve`, `test`) — so a reader sees `npm run build` is `tsc -p .`
   */
  scripts: Record<string, string>
  port: number | null
  rootDir: string
  /** relative to the repository root */
  dockerfilePath: string | null
  /** what that Dockerfile builds and runs — shown instead of commands it makes unused */
  dockerfile: DockerfileFacts | null
  /**
   * The folder the image is built FROM, relative to the repository root ('' is
   * the whole checkout). Read off the Dockerfile itself — see `dockerContextFor`.
   */
  dockerContext: string
  nodeVersion: string | null
  /**
   * Next.js only: `next.config.*` sets `output: 'standalone'`, so the build
   * job assembles the standalone server and that is what runs (see nextjs.ts).
   */
  nextStandalone: boolean
  /** the JDK major the build declares (`17`, `21`), for a java stack */
  javaVersion: string | null
  /** the build tool the detected commands use, for a java stack */
  javaBuildTool: JavaBuildTool | null
  /** the same framework's commands per build tool, so a reader can switch — empty off java */
  javaBuildOptions: JavaBuildOption[]
  /** the interpreter the repository declares (`3.11`), for a python stack */
  pythonVersion: string | null
  /** a health endpoint the manifest proves the application serves, else null */
  healthPath: string | null
  /**
   * The variable names the repository's example file (`.env.example` …) lists,
   * read from the application's root directory. Names only — see env-example.ts.
   */
  envExample: EnvExample | null
  monorepo: boolean
  /** workspace globs as written in the repo — not expanded, see `monorepoNote` */
  monorepoPackages: string[]
  monorepoNote: string | null
  /**
   * Folders in this repository that look like something deployable — the
   * workspace globs expanded, or the top-level folders of a repo with no
   * workspace file at all (`backend/` beside `frontend/`). Only filled for a
   * detect at the repository root; empty where the provider cannot list.
   */
  packages: RepoPackage[]
  /**
   * Folders discovery looked inside where no rule matched. Listed so the reader
   * can still pick one — "nothing recognized" is not "nothing there".
   */
  otherFolders: string[]
  /** discovery stopped at its bound; there are folders it did not look inside */
  packagesTruncated: boolean
  /**
   * Set when `rootDir` is a package INSIDE a workspace: the lockfile and the
   * task runner live at the repository root, not beside the package.
   */
  workspace: { tool: WorkspaceTool | null; packageManager: string | null } | null
  confidence: number
  /** below the threshold the wizard must ask rather than prefill */
  needsReview: boolean
  /** files (and deps) that made this decision */
  evidence: string[]
  probedAt: string
}

export type WorkspaceTool = 'turbo' | 'nx' | 'lerna'

export interface RepoPackage {
  /** relative to the repository root — what `rootDir` should be set to */
  path: string
  /** package.json `name`, when there is one */
  name: string | null
  framework: string | null
  language: string | null
  kind: AppKind | null
  /** false for what reads as a shared library: nothing to start, no Dockerfile */
  deployable: boolean
}

type FileMap = Map<string, string | null>

const joinPath = (rootDir: string, file: string): string => {
  const root = rootDir.replace(/^\/+|\/+$/g, '')
  return root ? `${root}/${file}` : file
}

/** Bounded parallel fetch — a detect must not open 30 sockets at a provider. */
async function fetchAll(
  driver: GitProviderDriver,
  repo: string,
  ref: string,
  rootDir: string,
  files: readonly string[],
  into: FileMap,
  concurrency = 6,
): Promise<void> {
  const queue = files.filter((f) => !into.has(f))
  let cursor = 0
  const worker = async (): Promise<void> => {
    while (cursor < queue.length) {
      const file = queue[cursor++]!
      // a provider hiccup on one file must not fail the whole detect
      const text = await driver.fetchFile(repo, ref, joinPath(rootDir, file)).catch(() => null)
      into.set(file, text)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker))
}

const has = (files: FileMap, file: string): boolean => files.get(file) != null

interface PackageJson {
  name?: string
  scripts?: Record<string, string>
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  engines?: { node?: string }
  workspaces?: string[] | { packages?: string[] }
  packageManager?: string
}

function parsePackageJson(raw: string | null | undefined): PackageJson | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as PackageJson
  } catch {
    // an unparseable package.json still proves this is a node repo
    return {}
  }
}

function matchRule(rule: StackRule, files: FileMap, deps: Set<string>): string[] | null {
  const evidence: string[] = []
  if (rule.deps?.some((d) => deps.has(d))) {
    evidence.push(...rule.deps.filter((d) => deps.has(d)).map((d) => `dependency ${d}`))
  }
  if (rule.files?.some((f) => has(files, f))) {
    evidence.push(...rule.files.filter((f) => has(files, f)))
  }
  for (const manifest of manifestMatches(rule)) {
    const text = files.get(manifest.file)
    const hit = text ? manifest.needles.filter((n) => text.toLowerCase().includes(n.toLowerCase())) : []
    if (hit.length > 0) evidence.push(`${manifest.file} → ${hit.join(', ')}`)
  }
  return evidence.length > 0 ? evidence : null
}

/**
 * Which folder a Dockerfile in a subfolder expects to be built from.
 *
 * Both layouts are common and they are not interchangeable: `backend/Dockerfile`
 * saying `COPY requirements.txt .` builds from `backend/`, while
 * `apps/web/Dockerfile` saying `COPY apps/web ./apps/web` (or pruning a
 * workspace) builds from the repository root. The file says which — a COPY
 * source that names the folder's own path, or a workspace file that only exists
 * at the root, means the root.
 */
export function dockerContextFor(dockerfile: string, rootDir: string): string {
  if (!rootDir) return ''
  const top = rootDir.split('/')[0]!
  const sources = [...dockerfile.matchAll(/^\s*(?:COPY|ADD)\s+(?:--\S+\s+)*(.+)$/gim)]
    // a multi-stage `COPY --from=` reads another image, not the context
    .filter((m) => !/--from=/i.test(m[0]))
    .flatMap((m) => m[1]!.trim().replace(/^\[|\]$/g, '').split(/[\s,]+/).slice(0, -1))
    .map((src) => src.replace(/^["']|["']$/g, '').replace(/^\.\//, ''))
  const namesRoot = sources.some(
    (src) =>
      src === top ||
      src.startsWith(`${top}/`) ||
      /^(pnpm-workspace\.yaml|pnpm-lock\.yaml|turbo\.json|nx\.json|lerna\.json)$/.test(src),
  )
  return namesRoot || /\bturbo\s+prune\b/.test(dockerfile) ? '' : rootDir
}

export interface DockerfileFacts {
  /** the image the final stage starts FROM — what actually runs */
  baseImage: string | null
  /** ENTRYPOINT then CMD of the final stage, as one command line */
  start: string | null
  port: number | null
  stages: number
}

/** `["node", "dist/server.js"]` and `node dist/server.js` both read as `node dist/server.js`. */
function instructionCommand(arg: string): string {
  const trimmed = arg.trim()
  if (!trimmed.startsWith('[')) return trimmed
  try {
    const parts = JSON.parse(trimmed) as unknown
    return Array.isArray(parts) ? parts.map(String).join(' ') : trimmed
  } catch {
    return trimmed
  }
}

/**
 * What a committed Dockerfile says about the image, so the wizard can show it in
 * place of commands the build will never run. Only the final stage counts: a
 * multi-stage build's earlier FROMs and CMDs never reach the container.
 */
export function dockerfileFacts(dockerfile: string | null | undefined): DockerfileFacts | null {
  if (!dockerfile) return null
  const lines = dockerfile
    .replace(/\\\r?\n/g, ' ')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
  let stages = 0
  let baseImage: string | null = null
  let entrypoint: string | null = null
  let cmd: string | null = null
  for (const line of lines) {
    const m = /^(\w+)\s+(.*)$/.exec(line)
    if (!m) continue
    const op = m[1]!.toUpperCase()
    const arg = m[2]!
    if (op === 'FROM') {
      stages++
      baseImage = arg.replace(/^--\S+\s+/g, '').split(/\s+/)[0] ?? null
      entrypoint = null
      cmd = null
    } else if (op === 'ENTRYPOINT') entrypoint = instructionCommand(arg)
    else if (op === 'CMD') cmd = instructionCommand(arg)
  }
  const start = [entrypoint, cmd].filter(Boolean).join(' ') || null
  return { baseImage, start, port: exposedPort(dockerfile), stages }
}

/** `EXPOSE 8080` in a Dockerfile beats any framework default — the image says so. */
function exposedPort(dockerfile: string | null | undefined): number | null {
  if (!dockerfile) return null
  const match = /^\s*EXPOSE\s+(\d{2,5})/im.exec(dockerfile)
  const port = match ? Number(match[1]) : NaN
  return Number.isFinite(port) && port > 0 && port < 65536 ? port : null
}

/**
 * A port the start script pins — `next start -p 3004`, `--port=8080`, `PORT=5000 node …`.
 * A hard-coded flag beats `$PORT`, so the framework default would describe a
 * door the process never opens: the readiness probe then waits on it until the
 * rollout times out, with the app healthy the whole time.
 */
export function scriptPort(script: string | null | undefined): number | null {
  if (!script) return null
  const match =
    /(?:^|\s)(?:-p|--port)(?:\s+|=)(\d{2,5})(?=\s|$)/.exec(script) ?? /(?:^|\s)PORT=(\d{2,5})(?=\s|$)/.exec(script)
  const port = match ? Number(match[1]) : NaN
  return Number.isFinite(port) && port > 0 && port < 65536 ? port : null
}

/**
 * The JDK major a build declares, or null when it does not say.
 *
 * Every pattern demands a digit where the version goes, so a property reference
 * (`<maven.compiler.release>${java.version}</maven.compiler.release>`) reads as
 * "not here" and the next spelling is tried. `1.8` is the pre-9 way to write 8.
 */
const JAVA_VERSION_PATTERNS: RegExp[] = [
  // pom.xml — Spring Boot's property, then the compiler plugin's
  /<java\.version>\s*([\d.]+)\s*</,
  /<maven\.compiler\.release>\s*([\d.]+)\s*</,
  /<release>\s*([\d.]+)\s*</,
  /<maven\.compiler\.(?:target|source)>\s*([\d.]+)\s*</,
  // build.gradle(.kts) — a toolchain, then the older compatibility settings
  /JavaLanguageVersion\.of\(\s*["']?([\d.]+)/,
  /jvmToolchain\(\s*([\d.]+)/,
  /(?:source|target)Compatibility\s*=?\s*(?:JavaVersion\.VERSION_)?["']?([\d._]+)/,
]

/** `21`, `21.0.2`, `1.8`, `temurin-21.0.2` → the major, or null when there is none. */
function javaMajorOf(raw: string | null | undefined): string | null {
  const parts = /\d[\d.]*/.exec((raw ?? '').replace(/_/g, '.'))?.[0].split('.')
  if (!parts) return null
  const major = Number(parts[0] === '1' && parts[1] ? parts[1] : parts[0])
  return Number.isInteger(major) && major >= 8 && major < 100 ? String(major) : null
}

export function javaVersionFrom(manifests: (string | null | undefined)[]): string | null {
  for (const text of manifests) {
    if (!text) continue
    for (const pattern of JAVA_VERSION_PATTERNS) {
      const major = javaMajorOf(pattern.exec(text)?.[1])
      if (major) return major
    }
  }
  return null
}

function workspaceGlobs(pkg: PackageJson | null, pnpmWorkspace: string | null | undefined): string[] {
  const globs: string[] = []
  if (Array.isArray(pkg?.workspaces)) globs.push(...pkg.workspaces)
  else if (pkg?.workspaces?.packages) globs.push(...pkg.workspaces.packages)
  if (pnpmWorkspace) {
    // pnpm-workspace.yaml is a two-line file in practice; a full YAML parse is
    // more dependency than this needs
    for (const line of pnpmWorkspace.split('\n')) {
      const m = /^\s*-\s*['"]?([^'"\s#]+)['"]?/.exec(line)
      if (m?.[1]) globs.push(m[1])
    }
  }
  return [...new Set(globs)]
}

/**
 * How many folders one detect will look inside — a bound on provider calls. Past
 * it the answer says so (`packagesTruncated`) and the wizard offers the folder
 * browser, rather than reading as though the repository had nothing else.
 */
const MAX_PACKAGES = 60

/**
 * How far below a candidate folder discovery descends when the folder itself is
 * not an application: `services/` → `services/api`, `apps/` → `apps/web`. A
 * grouping folder is the common monorepo shape without a workspace file, and one
 * level is what it takes; deeper than two is a tree crawl through somebody
 * else's API, and the folder browser is there for it.
 */
const MAX_DESCENT = 1

/** Top-level folders that are never an application. */
const IGNORED_DIRS = new Set(['node_modules', 'docs', 'doc', 'dist', 'build', 'scripts', 'test', 'tests', 'vendor'])

/** Files whose CONTENT a rule reads; everything else only has to exist. */
const CONTENT_FILES = new Set([
  'package.json',
  ...STACK_RULES.flatMap((r) => manifestMatches(r).map((m) => m.file)),
])

/** npm's own grammar — a name outside it never reaches a generated shell command. */
const PACKAGE_NAME = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/

async function pool<T>(items: readonly T[], fn: (item: T) => Promise<void>, concurrency = 6): Promise<void> {
  let cursor = 0
  const worker = async (): Promise<void> => {
    while (cursor < items.length) await fn(items[cursor++]!)
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker))
}

/**
 * Workspace globs → real folders, or the top-level folders when there are none.
 *
 * Only the two shapes that occur in practice are expanded — a literal path and a
 * trailing wildcard (`apps/*`, `packages/**`). A wildcard in the middle is left
 * to the typed Root directory field rather than walked: that is a tree crawl
 * through somebody else's API.
 */
async function candidateDirs(
  driver: GitProviderDriver,
  repo: string,
  ref: string,
  globs: string[],
): Promise<string[]> {
  const listDirs = async (path: string): Promise<string[]> =>
    ((await driver.listDir!(repo, ref, path).catch(() => null)) ?? [])
      .filter((e) => e.type === 'dir' && !e.name.startsWith('.') && !IGNORED_DIRS.has(e.name))
      .map((e) => (path ? `${path}/${e.name}` : e.name))

  if (globs.length === 0) return listDirs('')

  const out: string[] = []
  for (const raw of globs) {
    if (raw.startsWith('!')) continue
    const glob = raw.replace(/^\.\//, '').replace(/\/+$/, '')
    const trailing = /^(.*?)\/?\*{1,2}$/.exec(glob)
    const parent = trailing ? trailing[1]! : glob
    if (parent.includes('*')) continue
    if (trailing) out.push(...(await listDirs(parent)))
    else if (parent) out.push(parent)
  }
  return [...new Set(out)]
}

export interface PackageDiscovery {
  packages: RepoPackage[]
  /** folders looked inside where nothing was recognized — still pickable */
  otherFolders: string[]
  /** the MAX_PACKAGES bound was reached: there are folders nobody looked at */
  truncated: boolean
}

async function discoverPackages(
  driver: GitProviderDriver,
  repo: string,
  ref: string,
  globs: string[],
): Promise<PackageDiscovery> {
  if (!driver.listDir) return { packages: [], otherFolders: [], truncated: false }
  const found: RepoPackage[] = []
  const other: string[] = []
  let truncated = false
  let inspected = 0

  const inspect = async (dir: string, depth: number, next: { dir: string; depth: number }[]): Promise<void> => {
    const entries = await driver.listDir!(repo, ref, dir).catch(() => null)
    if (!entries) return
    const files: FileMap = new Map()
    for (const e of entries) if (e.type === 'file') files.set(e.name, '')
    // presence is enough for most rules; only the manifests a rule reads are fetched
    for (const name of [...files.keys()].filter((f) => CONTENT_FILES.has(f))) {
      files.set(name, await driver.fetchFile(repo, ref, joinPath(dir, name)).catch(() => null))
    }
    const pkg = parsePackageJson(files.get('package.json'))
    const deps = new Set([...Object.keys(pkg?.dependencies ?? {}), ...Object.keys(pkg?.devDependencies ?? {})])
    const rule = STACK_RULES.filter((r) => matchRule(r, files, deps) !== null).sort((a, b) => b.weight - a.weight)[0]
    const dockerfile = DOCKERFILE_CANDIDATES.some((f) => !f.includes('/') && has(files, f))
    if (!rule && !dockerfile) {
      // not an application itself — a grouping folder (`services/`) holds them
      const children = entries
        .filter((e) => e.type === 'dir' && !e.name.startsWith('.') && !IGNORED_DIRS.has(e.name))
        .map((e) => `${dir}/${e.name}`)
      if (depth < MAX_DESCENT && children.length > 0) next.push(...children.map((d) => ({ dir: d, depth: depth + 1 })))
      else other.push(dir)
      return
    }
    found.push({
      path: dir,
      name: pkg?.name ?? null,
      framework: rule?.id ?? null,
      language: rule?.language ?? (dockerfile ? 'docker' : null),
      kind: rule?.kind ?? null,
      // a fallback match with nothing to start is a library other packages import
      deployable: dockerfile || (rule ? rule.weight > 20 || Boolean(pkg?.scripts?.start ?? pkg?.scripts?.serve) : false),
    })
  }

  // breadth-first, one level at a time, so the bound cuts the deepest folders first
  let level = (await candidateDirs(driver, repo, ref, globs)).map((dir) => ({ dir, depth: 0 }))
  while (level.length > 0) {
    const room = MAX_PACKAGES - inspected
    if (level.length > room) truncated = true
    const batch = level.slice(0, Math.max(0, room))
    inspected += batch.length
    const next: { dir: string; depth: number }[] = []
    await pool(batch, (item) => inspect(item.dir, item.depth, next))
    level = next
  }

  return {
    packages: found.sort((a, b) => Number(b.deployable) - Number(a.deployable) || a.path.localeCompare(b.path)),
    otherFolders: other.sort((a, b) => a.localeCompare(b)),
    truncated,
  }
}

/**
 * The sub-folders of one folder in a repository, for the wizard's folder browser
 * — the way to reach an application detection did not list (deeper than it
 * looks, past its bound, or in a folder whose files no rule recognizes).
 */
export async function listRepoFolders(
  driver: GitProviderDriver,
  repo: string,
  ref: string,
  path: string,
): Promise<{ supported: boolean; folders: string[] }> {
  if (!driver.listDir) return { supported: false, folders: [] }
  const dir = path.replace(/^\/+|\/+$/g, '')
  const entries = (await driver.listDir(repo, ref, dir)) ?? []
  return {
    supported: true,
    folders: entries
      .filter((e) => e.type === 'dir' && !e.name.startsWith('.') && e.name !== 'node_modules')
      .map((e) => (dir ? `${dir}/${e.name}` : e.name))
      .sort((a, b) => a.localeCompare(b)),
  }
}

/**
 * The build command for a package inside a workspace. `{pm} run build` in the
 * package folder builds that package alone, and fails on the first import of a
 * sibling nobody built — so the task runner (or pnpm's own graph) is asked to
 * build the package AND what it depends on.
 */
function workspaceBuildCommand(pm: string, tool: WorkspaceTool | null, name: string): string | null {
  if (tool === 'turbo') {
    const runner = pm === 'pnpm' ? 'pnpm -w exec turbo' : pm === 'bun' ? 'bunx turbo' : 'npx turbo'
    return `${runner} run build --filter=${name}`
  }
  if (pm === 'pnpm') return `pnpm --filter "${name}..." run build`
  return null
}

export interface DetectOptions {
  /** subdirectory to treat as the application root (monorepo package) */
  rootDir?: string
  /**
   * PLAN_11 R5 §9 — what the user said they are deploying. Breaks a TIE between
   * equally-weighted rules and is echoed back as the recommended kind; it never
   * outranks evidence, because a user calling their Next.js site an "API" has
   * not changed how it is built.
   */
  kind?: AppKind
}

/** A tie-break, not a thumb on the scale: rule weights are 10 apart or more. */
const KIND_TIEBREAK = 5

export async function detectRepo(
  driver: GitProviderDriver,
  repo: string,
  ref: string,
  opts: DetectOptions = {},
): Promise<Detection> {
  const rootDir = (opts.rootDir ?? '').replace(/^\/+|\/+$/g, '')
  const files: FileMap = new Map()

  await fetchAll(driver, repo, ref, rootDir, [...CORE_PROBE_FILES, ...LOCKFILES.map((l) => l.file)], files)

  const pkg = parsePackageJson(files.get('package.json'))
  const deps = new Set([...Object.keys(pkg?.dependencies ?? {}), ...Object.keys(pkg?.devDependencies ?? {})])

  let matches = STACK_RULES.map((rule) => ({ rule, evidence: matchRule(rule, files, deps) })).filter(
    (m): m is { rule: StackRule; evidence: string[] } => m.evidence !== null,
  )

  // only a fallback matched — spend a second round of calls on the config files
  // that distinguish frameworks whose deps we could not read
  const bestWeight = Math.max(0, ...matches.map((m) => m.rule.weight))
  if (bestWeight <= 20) {
    await fetchAll(driver, repo, ref, rootDir, EXTRA_PROBE_FILES, files)
    matches = STACK_RULES.map((rule) => ({ rule, evidence: matchRule(rule, files, deps) })).filter(
      (m): m is { rule: StackRule; evidence: string[] } => m.evidence !== null,
    )
  }

  const score = (rule: StackRule): number => rule.weight + (opts.kind && rule.kind === opts.kind ? KIND_TIEBREAK : 0)
  matches.sort((a, b) => score(b.rule) - score(a.rule))
  const primary = matches[0]

  // monorepo markers are checked whether or not a stack matched: the answer
  // "this repo holds many apps, pick one" outranks any single guess
  await fetchAll(driver, repo, ref, rootDir, [...MONOREPO_MARKERS, ...NODE_VERSION_FILES], files)
  const globs = workspaceGlobs(pkg, files.get('pnpm-workspace.yaml'))
  const monorepo =
    globs.length > 0 || MONOREPO_MARKERS.some((m) => has(files, m))

  // a package inside a workspace keeps neither a lockfile nor a turbo.json of
  // its own: both live at the repository root, so that is where they are read
  const rootFiles: FileMap = new Map()
  if (rootDir && primary?.rule.language === 'node') {
    await fetchAll(
      driver,
      repo,
      ref,
      '',
      ['package.json', ...MONOREPO_MARKERS, ...LOCKFILES.map((l) => l.file), ...NODE_VERSION_FILES],
      rootFiles,
    )
  }
  const rootPkg = parsePackageJson(rootFiles.get('package.json'))
  const inWorkspace =
    workspaceGlobs(rootPkg, rootFiles.get('pnpm-workspace.yaml')).length > 0 ||
    MONOREPO_MARKERS.some((m) => has(rootFiles, m))
  const workspaceTool: WorkspaceTool | null = !inWorkspace
    ? null
    : has(rootFiles, 'turbo.json')
      ? 'turbo'
      : has(rootFiles, 'nx.json')
        ? 'nx'
        : has(rootFiles, 'lerna.json')
          ? 'lerna'
          : null

  // A python repository names its installer with a lock or a manifest section,
  // pins its interpreter in one of four files, and keeps its application object
  // in a module only the source can name. One more round of calls, python only.
  const python = primary?.rule.language === 'python'
  if (python) {
    await fetchAll(driver, repo, ref, rootDir, [...PYTHON_LOCK_FILES, ...PYTHON_VERSION_FILES, ...PYTHON_ENTRY_FILES], files)
  }
  const pythonManager = python ? pythonPackageManager(files) : null
  const pythonStart = python ? pythonEntry(primary!.rule.id, files, primary!.rule.port ?? 8000) : null

  const packageManager =
    python
      ? pythonManager
      : primary?.rule.language === 'node'
        ? (LOCKFILES.find((l) => has(files, l.file))?.packageManager ??
          (inWorkspace ? LOCKFILES.find((l) => has(rootFiles, l.file))?.packageManager : undefined) ??
          pkg?.packageManager?.split('@')[0] ??
          (inWorkspace ? rootPkg?.packageManager?.split('@')[0] : undefined) ??
          'npm')
        : null

  // A Maven module is built from the reactor root, not from its own folder:
  // on its own it cannot see the siblings it depends on, which nothing has
  // installed. `-pl <module> -am` builds it and what it needs; `-f` reaches the
  // root pom from the module folder every generated command already `cd`s into.
  let reactor: { up: string; wrapper: boolean } | null = null
  if (rootDir && /^[\w./-]+$/.test(rootDir) && primary?.rule.buildCommand?.includes('{mvn}')) {
    await fetchAll(driver, repo, ref, '', ['pom.xml', 'mvnw'], rootFiles)
    const modules = [...(rootFiles.get('pom.xml') ?? '').matchAll(/<module>\s*([^<\s]+)\s*<\/module>/g)].map((m) =>
      m[1]!.replace(/^\.\//, '').replace(/\/+$/, ''),
    )
    // a nested aggregator lists the folder above; the module is still in the reactor
    if (modules.some((m) => rootDir === m || rootDir.startsWith(`${m}/`))) {
      reactor = { up: '../'.repeat(rootDir.split('/').length), wrapper: has(rootFiles, 'mvnw') }
    }
  }
  const maven = reactor
    ? `${reactor.wrapper ? `sh ${reactor.up}mvnw` : 'mvn'} -f ${reactor.up}pom.xml -pl ${rootDir} -am`
    : has(files, 'mvnw')
      ? 'sh ./mvnw'
      : 'mvn'

  // rootDir empty: say WHICH folders could be the application, instead of
  // leaving a glob for the reader to expand in their head
  const discovery: PackageDiscovery =
    !rootDir && (monorepo || !primary)
      ? await discoverPackages(driver, repo, ref, globs)
      : { packages: [], otherFolders: [], truncated: false }
  const packages = discovery.packages
  // a Dockerfile at the root is already an answer; folders beside it are not a question
  const manyApps = monorepo || (!DOCKERFILE_CANDIDATES.some((f) => has(files, f)) && packages.some((p) => p.deployable))

  // A committed wrapper pins the build tool's version, so it is what runs. It is
  // run through `sh` because a wrapper committed from Windows has no executable
  // bit, and "Permission denied" on line one is not a build failure worth having.
  const render = (cmd: string | null | undefined): string | null =>
    cmd == null
      ? null
      : cmd
          .replace('{pm}', packageManager ?? 'npm')
          .replace('{mvn}', maven)
          .replace('{gradle}', has(files, 'gradlew') ? 'sh ./gradlew' : 'gradle')

  const scripts = pkg?.scripts ?? {}
  // a node rule's generic "{pm} run build" is only right if that script exists
  // and a rule with no build step of its own (a plain node or express server)
  // still runs the one the repository declares: `tsc` there is what makes the
  // `dist/server.js` its start script needs
  const plainBuild =
    primary?.rule.language === 'node' && primary.rule.buildCommand?.includes('run build') && !scripts.build
      ? null
      : primary?.rule.language === 'node' && !primary.rule.buildCommand && scripts.build
        ? render('{pm} run build')
        : render(primary?.rule.buildCommand)
  const buildCommand =
    inWorkspace && plainBuild === `${packageManager} run build` && pkg?.name && PACKAGE_NAME.test(pkg.name)
      ? (workspaceBuildCommand(packageManager ?? 'npm', workspaceTool, pkg.name) ?? plainBuild)
      : plainBuild
  const startCommand =
    primary?.rule.language === 'node' && primary.rule.startCommand?.includes('run start') && !scripts.start
      ? scripts.serve
        ? render('{pm} run serve')
        : null
      : (pythonStart?.startCommand ?? render(primary?.rule.startCommand))
  const testCommand = scripts.test ? render('{pm} test') : render(primary?.rule.testCommand)

  // A committed lockfile is the dependency tree the repository was tested
  // with: install exactly that, and fail on a stale one instead of quietly
  // resolving something new (`lockfile_out_of_sync` explains the failure).
  // npm only beside its own lockfile — `npm ci` run in a workspace package
  // does not reliably find the root one; pnpm, yarn and bun do.
  const lockfile =
    LOCKFILES.find((l) => has(files, l.file)) ??
    (inWorkspace ? LOCKFILES.find((l) => l.packageManager !== 'npm' && has(rootFiles, l.file)) : undefined)
  const nodeInstall =
    lockfile && lockfile.packageManager === packageManager && primary?.rule.installCommand === '{pm} install'
      ? lockfile.frozenInstall
      : render(primary?.rule.installCommand)

  // `Dockerfile` came back with the core probe; the other spellings cost a round
  // of calls, so they are asked for only when it is absent
  if (!has(files, 'Dockerfile')) await fetchAll(driver, repo, ref, rootDir, DOCKERFILE_CANDIDATES, files)
  const dockerfileName = DOCKERFILE_CANDIDATES.find((f) => has(files, f)) ?? null
  const dockerfileText = dockerfileName ? files.get(dockerfileName)! : null
  const dockerfilePath = dockerfileName ? joinPath(rootDir, dockerfileName) : null
  const dockerContext = dockerfileText ? dockerContextFor(dockerfileText, rootDir) : ''
  const nodeVersion =
    (files.get('.nvmrc') ?? files.get('.node-version'))?.trim().replace(/^v/, '') ??
    pkg?.engines?.node ??
    (rootFiles.get('.nvmrc') ?? rootFiles.get('.node-version'))?.trim().replace(/^v/, '') ??
    rootPkg?.engines?.node ??
    null

  // the config is probed only when the stack was ambiguous; a `next`
  // dependency alone settles the stack and leaves it unread
  if (primary?.rule.id === 'nextjs') await fetchAll(driver, repo, ref, rootDir, NEXT_CONFIG_FILES, files)
  const standaloneConfig =
    primary?.rule.id === 'nextjs' ? (NEXT_CONFIG_FILES.find((f) => readsStandalone(files.get(f))) ?? null) : null
  const nextStandalone = standaloneConfig !== null

  let javaVersion: string | null = null
  if (primary?.rule.language === 'java') {
    // a module usually inherits its version from the parent pom
    javaVersion = javaVersionFrom([
      files.get('pom.xml'),
      files.get('build.gradle'),
      files.get('build.gradle.kts'),
      reactor ? rootFiles.get('pom.xml') : null,
    ])
    if (!javaVersion) {
      await fetchAll(driver, repo, ref, rootDir, JAVA_VERSION_FILES, files)
      // `.java-version` is the bare version; `.sdkmanrc` is `java=21.0.2-tem`
      javaVersion =
        javaMajorOf(files.get('.java-version')) ??
        javaMajorOf(/^\s*java\s*=\s*(\S+)/m.exec(files.get('.sdkmanrc') ?? '')?.[1])
    }
  }

  const pythonVersion = python ? pythonVersionFrom(files) : null

  // The detected framework, spelled for each build tool. A repository carrying
  // both manifests, or one we read wrong, is corrected by picking the other —
  // which is three commands changing together, not one field.
  const javaBuildOptions: JavaBuildOption[] =
    primary?.rule.language === 'java'
      ? JAVA_BUILD_TOOLS.flatMap((tool) => {
          const family = javaFamilyOf(primary.rule.id)
          const rule = STACK_RULES.find((r) => r.id === (family ? `${family}-${tool}` : tool))
          if (!rule) return []
          return [
            {
              tool,
              framework: rule.id,
              label: rule.label,
              buildCommand: render(rule.buildCommand),
              startCommand: render(rule.startCommand),
              testCommand: render(rule.testCommand),
              present: tool === 'maven' ? has(files, 'pom.xml') : has(files, 'build.gradle') || has(files, 'build.gradle.kts'),
            },
          ]
        })
      : []

  const health = primary?.rule.health
  const healthPath =
    health &&
    manifestMatches(primary!.rule).some((m) => health.needles.some((n) => (files.get(m.file) ?? '').includes(n)))
      ? health.path
      : null

  const evidence = [...(primary?.evidence ?? [])]
  if (reactor) evidence.push(`pom.xml (repository root) → module ${rootDir}`)
  if (pythonStart) evidence.push(pythonStart.evidence)
  if (python) evidence.push(...PYTHON_LOCK_FILES.filter((f) => has(files, f)))
  if (dockerfileName) evidence.push(dockerfileName)
  if (standaloneConfig) evidence.push(`${standaloneConfig} → output: 'standalone'`)
  // only when the detected start command RUNS that script — a rule that starts
  // the app some other way never reads the flag
  const pinnedPort =
    primary?.rule.language === 'node' && startCommand
      ? scriptPort(/\brun serve\b/.test(startCommand) ? scripts.serve : scripts.start)
      : null
  if (pinnedPort) evidence.push(`package.json → start script listens on ${pinnedPort}`)
  if (monorepo) evidence.push(...MONOREPO_MARKERS.filter((m) => has(files, m)))
  if (inWorkspace) {
    const lock = LOCKFILES.find((l) => has(rootFiles, l.file))
    evidence.push(
      ...[...MONOREPO_MARKERS.filter((m) => has(rootFiles, m)), ...(lock ? [lock.file] : [])].map(
        (f) => `${f} (repository root)`,
      ),
    )
  }

  // confidence: the rule's own score, then honest penalties
  let confidence = primary?.rule.confidence ?? 0
  if (!primary && dockerfilePath) confidence = 0.8 // a Dockerfile alone is a real answer
  // an unexpanded workspace list means we do not know WHICH app this is
  if (manyApps && !rootDir) confidence = Math.min(confidence, 0.45)

  const kind: AppKind = opts.kind ?? primary?.rule.kind ?? (dockerfilePath ? 'docker' : 'web')

  // a rule that stands for several frameworks (express, fastify, koa) names the
  // one this repository actually depends on
  // names the app expects, so the wizard can ask for them before the first deploy
  await fetchAll(driver, repo, ref, rootDir, ENV_EXAMPLE_FILES, files)
  const envExample = readEnvExample(files)
  if (envExample) evidence.push(envExample.file)

  const matchedDep = (primary?.rule.deps?.length ?? 0) > 1 ? primary!.rule.deps!.find((d) => deps.has(d)) : undefined
  const scriptsUsed = Object.fromEntries(
    (['build', 'start', 'serve', 'test'] as const).filter((s) => scripts[s]).map((s) => [s, scripts[s]!]),
  )

  return {
    stack: matches.map((m) => m.rule.id),
    framework: primary?.rule.id ?? null,
    frameworkLabel: matchedDep ?? primary?.rule.label ?? null,
    language: primary?.rule.language ?? (dockerfilePath ? 'docker' : null),
    kind,
    packageManager,
    installCommand: python ? pythonInstallCommand(pythonManager, files) : nodeInstall,
    buildCommand,
    startCommand,
    testCommand,
    scripts: primary?.rule.language === 'node' ? scriptsUsed : {},
    port: exposedPort(dockerfileText) ?? pinnedPort ?? primary?.rule.port ?? null,
    rootDir,
    dockerfilePath,
    dockerfile: dockerfileFacts(dockerfileText),
    dockerContext,
    nodeVersion,
    nextStandalone,
    javaVersion,
    javaBuildTool: primary?.rule.language === 'java' ? javaToolOf(primary.rule.id) : null,
    javaBuildOptions,
    pythonVersion,
    healthPath,
    envExample,
    monorepo: manyApps,
    monorepoPackages: globs,
    monorepoNote: manyApps
      ? packages.length > 0
        ? 'This repository holds several packages. Pick the folder you want to deploy.'
        : 'This repository holds several packages. Set the root directory to the one you want to deploy, then detect again.'
      : null,
    packages,
    otherFolders: discovery.otherFolders,
    packagesTruncated: discovery.truncated,
    workspace: inWorkspace ? { tool: workspaceTool, packageManager } : null,
    confidence: Number(confidence.toFixed(2)),
    needsReview: confidence < REVIEW_THRESHOLD,
    evidence: [...new Set(evidence)],
    probedAt: new Date().toISOString(),
  }
}
