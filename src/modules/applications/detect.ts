import type { GitProviderDriver } from '../pipelines/providers.js'
import {
  CORE_PROBE_FILES,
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
  dockerfilePath: string | null
  nodeVersion: string | null
  monorepo: boolean
  /** workspace globs as written in the repo — not expanded, see `monorepoNote` */
  monorepoPackages: string[]
  monorepoNote: string | null
  confidence: number
  /** below the threshold the wizard must ask rather than prefill */
  needsReview: boolean
  /** files (and deps) that made this decision */
  evidence: string[]
  probedAt: string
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

  const packageManager =
    primary?.rule.language === 'node'
      ? (LOCKFILES.find((l) => has(files, l.file))?.packageManager ??
        pkg?.packageManager?.split('@')[0] ??
        'npm')
      : null

  const render = (cmd: string | null | undefined): string | null =>
    cmd == null ? null : cmd.replace('{pm}', packageManager ?? 'npm')

  const scripts = pkg?.scripts ?? {}
  // a node rule's generic "{pm} run build" is only right if that script exists
  const buildCommand =
    primary?.rule.language === 'node' && primary.rule.buildCommand?.includes('run build') && !scripts.build
      ? null
      : render(primary?.rule.buildCommand)
  const startCommand =
    primary?.rule.language === 'node' && primary.rule.startCommand?.includes('run start') && !scripts.start
      ? scripts.serve
        ? render('{pm} run serve')
        : null
      : render(primary?.rule.startCommand)
  const testCommand = scripts.test ? render('{pm} test') : null

  const dockerfilePath = has(files, 'Dockerfile') ? joinPath(rootDir, 'Dockerfile') : null
  const nodeVersion =
    (files.get('.nvmrc') ?? files.get('.node-version'))?.trim().replace(/^v/, '') ??
    pkg?.engines?.node ??
    null

  const evidence = [...(primary?.evidence ?? [])]
  if (dockerfilePath) evidence.push('Dockerfile')
  // only when the detected start command RUNS that script — a rule that starts
  // the app some other way never reads the flag
  const pinnedPort =
    primary?.rule.language === 'node' && startCommand
      ? scriptPort(/\brun serve\b/.test(startCommand) ? scripts.serve : scripts.start)
      : null
  if (pinnedPort) evidence.push(`package.json → start script listens on ${pinnedPort}`)
  if (monorepo) evidence.push(...MONOREPO_MARKERS.filter((m) => has(files, m)))

  // confidence: the rule's own score, then honest penalties
  let confidence = primary?.rule.confidence ?? 0
  if (!primary && dockerfilePath) confidence = 0.8 // a Dockerfile alone is a real answer
  // an unexpanded workspace list means we do not know WHICH app this is
  if (monorepo && !rootDir) confidence = Math.min(confidence, 0.45)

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
    port: exposedPort(files.get('Dockerfile')) ?? pinnedPort ?? primary?.rule.port ?? null,
    rootDir,
    dockerfilePath,
    nodeVersion,
    monorepo,
    monorepoPackages: globs,
    monorepoNote: monorepo
      ? 'This repository holds several packages. Set the root directory to the one you want to deploy, then detect again.'
      : null,
    confidence: Number(confidence.toFixed(2)),
    needsReview: confidence < REVIEW_THRESHOLD,
    evidence: [...new Set(evidence)],
    probedAt: new Date().toISOString(),
  }
}
