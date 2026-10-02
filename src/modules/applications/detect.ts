import type { GitProviderDriver } from '../pipelines/providers.js'
import {
  CORE_PROBE_FILES,
  DOCKERFILE_CANDIDATES,
  EXTRA_PROBE_FILES,
  LOCKFILES,
  MONOREPO_MARKERS,
  NODE_VERSION_FILES,
  REVIEW_THRESHOLD,
  STACK_RULES,
  type StackRule,
} from './detect.rules.js'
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
  language: string | null
  /** app kind we recommend the wizard preselect */
  kind: AppKind
  packageManager: string | null
  installCommand: string | null
  buildCommand: string | null
  startCommand: string | null
  testCommand: string | null
  port: number | null
  rootDir: string
  /** relative to the repository root */
  dockerfilePath: string | null
  /**
   * The folder the image is built FROM, relative to the repository root ('' is
   * the whole checkout). Read off the Dockerfile itself — see `dockerContextFor`.
   */
  dockerContext: string
  nodeVersion: string | null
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
  if (rule.manifestContains) {
    const text = files.get(rule.manifestContains.file);
    const hit = text
      ? rule.manifestContains.needles.filter((n) => text.toLowerCase().includes(n.toLowerCase()))
      : []
    if (hit.length > 0) evidence.push(`${rule.manifestContains.file} → ${hit.join(', ')}`)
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

/** How many folders one detect will look inside — a bound on provider calls. */
const MAX_PACKAGES = 30

/** Top-level folders that are never an application. */
const IGNORED_DIRS = new Set(['node_modules', 'docs', 'doc', 'dist', 'build', 'scripts', 'test', 'tests', 'vendor'])

/** Files whose CONTENT a rule reads; everything else only has to exist. */
const CONTENT_FILES = new Set([
  'package.json',
  ...STACK_RULES.flatMap((r) => (r.manifestContains ? [r.manifestContains.file] : [])),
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

async function discoverPackages(
  driver: GitProviderDriver,
  repo: string,
  ref: string,
  globs: string[],
): Promise<RepoPackage[]> {
  if (!driver.listDir) return []
  const dirs = (await candidateDirs(driver, repo, ref, globs)).slice(0, MAX_PACKAGES)
  const found: RepoPackage[] = []

  await pool(dirs, async (dir) => {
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
    if (!rule && !dockerfile) return
    found.push({
      path: dir,
      name: pkg?.name ?? null,
      framework: rule?.id ?? null,
      language: rule?.language ?? (dockerfile ? 'docker' : null),
      kind: rule?.kind ?? null,
      // a fallback match with nothing to start is a library other packages import
      deployable: dockerfile || (rule ? rule.weight > 20 || Boolean(pkg?.scripts?.start ?? pkg?.scripts?.serve) : false),
    })
  })

  return found.sort((a, b) => Number(b.deployable) - Number(a.deployable) || a.path.localeCompare(b.path))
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

  const packageManager =
    primary?.rule.language === 'node'
      ? (LOCKFILES.find((l) => has(files, l.file))?.packageManager ??
        (inWorkspace ? LOCKFILES.find((l) => has(rootFiles, l.file))?.packageManager : undefined) ??
        pkg?.packageManager?.split('@')[0] ??
        (inWorkspace ? rootPkg?.packageManager?.split('@')[0] : undefined) ??
        'npm')
      : null

  // rootDir empty: say WHICH folders could be the application, instead of
  // leaving a glob for the reader to expand in their head
  const packages = !rootDir && (monorepo || !primary) ? await discoverPackages(driver, repo, ref, globs) : []
  // a Dockerfile at the root is already an answer; folders beside it are not a question
  const manyApps = monorepo || (!DOCKERFILE_CANDIDATES.some((f) => has(files, f)) && packages.some((p) => p.deployable))

  const render = (cmd: string | null | undefined): string | null =>
    cmd == null ? null : cmd.replace('{pm}', packageManager ?? 'npm')

  const scripts = pkg?.scripts ?? {}
  // a node rule's generic "{pm} run build" is only right if that script exists
  const plainBuild =
    primary?.rule.language === 'node' && primary.rule.buildCommand?.includes('run build') && !scripts.build
      ? null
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
      : render(primary?.rule.startCommand)
  const testCommand = scripts.test ? render('{pm} test') : null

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

  const evidence = [...(primary?.evidence ?? [])]
  if (dockerfileName) evidence.push(dockerfileName)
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

  return {
    stack: matches.map((m) => m.rule.id),
    framework: primary?.rule.id ?? null,
    language: primary?.rule.language ?? (dockerfilePath ? 'docker' : null),
    kind,
    packageManager,
    installCommand: render(primary?.rule.installCommand),
    buildCommand,
    startCommand,
    testCommand,
    port: exposedPort(dockerfileText) ?? pinnedPort ?? primary?.rule.port ?? null,
    rootDir,
    dockerfilePath,
    dockerContext,
    nodeVersion,
    monorepo: manyApps,
    monorepoPackages: globs,
    monorepoNote: manyApps
      ? packages.length > 0
        ? 'This repository holds several packages. Pick the folder you want to deploy.'
        : 'This repository holds several packages. Set the root directory to the one you want to deploy, then detect again.'
      : null,
    packages,
    workspace: inWorkspace ? { tool: workspaceTool, packageManager } : null,
    confidence: Number(confidence.toFixed(2)),
    needsReview: confidence < REVIEW_THRESHOLD,
    evidence: [...new Set(evidence)],
    probedAt: new Date().toISOString(),
  }
}
