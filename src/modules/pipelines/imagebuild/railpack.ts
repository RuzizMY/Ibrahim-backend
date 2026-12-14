import type { Readable } from 'node:stream'
import * as tarStream from 'tar-stream'
import { config } from '../../../config.js'
import { docker, ensureImage, readFileFromContainer } from '../dockerhost.js'
import type { BuildContextSource } from './context.js'
import type { ImageBuildIO, ImageBuildRequest } from './types.js'

/**
 * docs/BUILDKIT.md B6 — build an image from a repository with no Dockerfile,
 * through Railpack. Two steps, both from ONE pinned image
 * (PIPELINE_RAILPACK_FRONTEND), so the plan is always read by the frontend
 * version that wrote it:
 *
 *   1. `railpack prepare` reads the build context (the same filtered context
 *      every driver sends) in a helper container and writes
 *      `railpack-plan.json` — what to install, which commands to run, the
 *      start command. It runs nothing from the repository; it reads files and
 *      resolves tool versions, which is why it needs the network.
 *   2. BuildKit builds that plan with Railpack as a gateway frontend
 *      (`--frontend gateway.v0 --opt source=<image>`), through the same helper,
 *      pool, archive and push as a Dockerfile build.
 *
 * Between the two the plan is rewritten here: every cache mount is renamed to
 * `<projectId>-<name>` (§6 rule 1 — Railpack names them `npm-install`, `apt`,
 * … and two projects on one buildkitd would share them), and a pull request
 * gets no cache mounts at all, for the reason B2 gives none. Railpack's own
 * `cache-key` option does not reach the frontend through `buildctl --opt`
 * (checked against v0.46.1: the mount ids stayed unprefixed), so the rewrite
 * is the only reliable namespace.
 */

export interface RailpackSpec {
  /** overrides the build command Railpack detects */
  buildCmd: string | null
  /** overrides the start command Railpack detects */
  startCmd: string | null
  /** the Railpack config file, relative to the context (default railpack.json) */
  configFile: string | null
}

export const PLAN_FILE = 'railpack-plan.json'
const ROOT = '/ibrahim'
const MAX_CMD = 2_000
/** a relative path inside the context — no `..`, no leading slash, nothing a flag parser could take */
const CONFIG_FILE = /^(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9_.][A-Za-z0-9_./-]{0,199}$/

export type ParsedRailpack = { ok: true; railpack: RailpackSpec | null } | { ok: false; error: string }

function command(raw: unknown, what: string): string | null | { error: string } {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'string') return { error: `docker-build \`railpack.${what}\`: expected a command` }
  const cmd = raw.trim()
  if (!cmd) return null
  if (cmd.length > MAX_CMD) return { error: `docker-build \`railpack.${what}\`: at most ${MAX_CMD} characters` }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000]/.test(cmd)) return { error: `docker-build \`railpack.${what}\`: contains a NUL byte` }
  return cmd
}

/**
 * `with.railpack` — `true`, or `{ buildCmd, startCmd, configFile }`. Absent or
 * `false` is a Dockerfile build, exactly as before. Pure.
 */
export function parseRailpack(w: Record<string, unknown>): ParsedRailpack {
  const raw = w.railpack
  if (raw === undefined || raw === null || raw === false) return { ok: true, railpack: null }
  if (raw === true) return { ok: true, railpack: { buildCmd: null, startCmd: null, configFile: null } }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'docker-build `railpack`: expected true or { buildCmd, startCmd, configFile }' }
  }
  const o = raw as Record<string, unknown>
  const buildCmd = command(o.buildCmd ?? o.build, 'buildCmd')
  if (buildCmd && typeof buildCmd === 'object') return { ok: false, error: buildCmd.error }
  const startCmd = command(o.startCmd ?? o.start, 'startCmd')
  if (startCmd && typeof startCmd === 'object') return { ok: false, error: startCmd.error }
  let configFile: string | null = null
  if (o.configFile !== undefined && o.configFile !== null) {
    configFile = typeof o.configFile === 'string' ? o.configFile.trim().replace(/^\.\//, '') : ''
    if (!CONFIG_FILE.test(configFile)) {
      return { ok: false, error: 'docker-build `railpack.configFile`: a path inside the build context, like railpack.json' }
    }
  }
  return { ok: true, railpack: { buildCmd, startCmd, configFile } }
}

/**
 * `railpack prepare` arguments. Every value is one argv element — never parsed
 * by a shell. Secrets go in by NAME only: prepare writes the names into the
 * plan (each step that runs a command may read them as environment variables)
 * and the values reach BuildKit as `--secret` files at build time. Pure.
 */
export function prepareArgs(spec: RailpackSpec, secretNames: string[]): string[] {
  const args = [
    'prepare',
    `${ROOT}/ctx`,
    '--plan-out',
    `${ROOT}/out/${PLAN_FILE}`,
    '--info-out',
    `${ROOT}/out/railpack-info.json`,
    '--hide-pretty-plan',
    // an image that starts nothing would deploy and then crash-loop
    '--error-missing-start',
  ]
  if (spec.buildCmd) args.push('--build-cmd', spec.buildCmd)
  if (spec.startCmd) args.push('--start-cmd', spec.startCmd)
  if (spec.configFile) args.push('--config-file', spec.configFile)
  // a placeholder, never the value: prepare only records that the name exists
  for (const name of secretNames) args.push('--env', `${name}=ibrahim-build-secret`)
  return args
}

/**
 * Give every cache mount in a plan a project's own name, or remove them all
 * (`scope` null — a pull request). Returns the plan text and the ids it uses.
 * Pure; throws on a plan that is not JSON.
 */
export function scopePlanCaches(planText: string, scope: string | null): { plan: string; ids: string[] } {
  const plan = JSON.parse(planText) as Record<string, unknown>
  const caches = plan.caches && typeof plan.caches === 'object' && !Array.isArray(plan.caches) ? (plan.caches as Record<string, unknown>) : {}
  const rename = (name: string) => `${scope}-${name}`
  if (scope) {
    plan.caches = Object.fromEntries(Object.entries(caches).map(([name, def]) => [rename(name), def]))
  } else {
    delete plan.caches
  }
  // steps (and the deploy section) list the caches they mount by name
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    if (!node || typeof node !== 'object') return
    const o = node as Record<string, unknown>
    for (const [key, value] of Object.entries(o)) {
      if (key === 'caches' && Array.isArray(value)) {
        if (scope) o[key] = value.map((v) => (typeof v === 'string' ? rename(v) : v))
        else delete o[key]
      } else walk(value)
    }
  }
  walk(plan.steps)
  walk(plan.deploy)
  return { plan: JSON.stringify(plan), ids: scope ? Object.keys(caches).map(rename) : [] }
}

interface RailpackInfo {
  success?: boolean
  detectedProviders?: string[]
  resolvedPackages?: Record<string, { name?: string; resolvedVersion?: string }>
  logs?: { Level?: string; Msg?: string }[]
}

/** the info file, as log lines a reader can act on */
export function describeInfo(info: RailpackInfo): string[] {
  const lines: string[] = []
  const providers = info.detectedProviders ?? []
  const packages = Object.values(info.resolvedPackages ?? {})
    .filter((p) => p.name && p.resolvedVersion)
    .map((p) => `${p.name} ${p.resolvedVersion}`)
  lines.push(
    `railpack: ${providers.length > 0 ? `detected ${providers.join(', ')}` : 'detected no stack'}${packages.length > 0 ? ` — ${packages.join(', ')}` : ''}`,
  )
  for (const log of info.logs ?? []) {
    if (!log.Msg) continue
    const level = (log.Level ?? '').toLowerCase()
    if (level === 'warn' || level === 'error' || level === 'suggestion') lines.push(`railpack ${level}: ${log.Msg.slice(0, 500)}`)
  }
  return lines
}

export type PreparedPlan = { ok: true; plan: string; cacheIds: string[] } | { ok: false }

/**
 * Run `railpack prepare` over the build context and return the plan, scoped.
 * A failed prepare (no stack detected, no start command) fails the build with
 * Railpack's own words — never a fall back to a Dockerfile it did not ask for.
 */
export async function prepareRailpackPlan(
  req: ImageBuildRequest,
  io: ImageBuildIO,
  context: BuildContextSource,
  spec: RailpackSpec,
): Promise<PreparedPlan> {
  await ensureImage(config.PIPELINE_RAILPACK_FRONTEND)
  const helper = await docker().createContainer({
    Image: config.PIPELINE_RAILPACK_FRONTEND,
    Entrypoint: ['/railpack'],
    Cmd: prepareArgs(spec, req.secrets.map((s) => s.id)),
    // nothing of the pipeline's environment: prepare reads files and resolves versions
    Env: [],
    WorkingDir: ROOT,
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
    HostConfig: { AutoRemove: false },
    Labels: { ...io.labels, 'ibrahim.role': 'railpack-prepare' },
  })
  try {
    await helper.putArchive(folders(), { path: '/' })
    const { stream, source } = await context.open()
    source.on('error', (err) => stream.destroy(err))
    await helper.putArchive(stream, { path: `${ROOT}/ctx` })

    const attached = (await helper.attach({ stream: true, stdout: true, stderr: true })) as unknown as Readable
    const output: Buffer[] = []
    let outputBytes = 0
    const done = new Promise<void>((resolve) => {
      helper.modem.demuxStream(
        attached,
        { write: (c: Buffer) => collect(c) } as unknown as NodeJS.WritableStream,
        { write: (c: Buffer) => collect(c) } as unknown as NodeJS.WritableStream,
      )
      attached.on('end', resolve)
      attached.on('close', resolve)
      attached.on('error', () => resolve())
    })
    function collect(c: Buffer) {
      if (outputBytes > 64 * 1024) return
      outputBytes += c.length
      output.push(c)
    }
    await helper.start()
    io.log('system', 'railpack: reading the repository to plan the build')
    const timer = setTimeout(() => void helper.kill().catch(() => {}), config.PIPELINE_RAILPACK_PREPARE_TIMEOUT_MS)
    let status: number
    try {
      ;({ StatusCode: status } = (await helper.wait()) as { StatusCode: number })
      await Promise.race([done, new Promise((r) => setTimeout(r, 1_000))])
    } finally {
      clearTimeout(timer)
    }
    // eslint-disable-next-line no-control-regex
    const text = Buffer.concat(output).toString('utf8').replace(/\u001b\[[0-9;]*m/g, '')

    const infoText = await readFileFromContainer(helper, `${ROOT}/out/railpack-info.json`, 1024 * 1024)
    if (infoText) {
      try {
        for (const line of describeInfo(JSON.parse(infoText) as RailpackInfo)) io.log('system', line)
      } catch {
        /* the info file is a courtesy; the plan decides */
      }
    }
    const planText = status === 0 ? await readFileFromContainer(helper, `${ROOT}/out/${PLAN_FILE}`, 4 * 1024 * 1024) : null
    if (status !== 0 || !planText) {
      for (const line of text.split('\n').filter((l) => l.trim()).slice(-20)) io.log('stderr', line.slice(0, 2000))
      io.log(
        'stderr',
        status === 137
          ? `docker build stopped — railpack prepare ran past ${Math.round(config.PIPELINE_RAILPACK_PREPARE_TIMEOUT_MS / 1000)}s`
          : 'docker build stopped — Railpack could not plan this repository (see above). Add a start command with `railpack.startCmd`, a railpack.json, or a Dockerfile.',
      )
      return { ok: false }
    }
    let scoped: { plan: string; ids: string[] }
    try {
      scoped = scopePlanCaches(planText, req.cacheScope)
    } catch (err) {
      io.log('stderr', `docker build stopped — railpack wrote a plan that is not JSON (${(err as Error).message})`)
      return { ok: false }
    }
    io.log(
      'system',
      req.cacheScope
        ? `railpack: ${scoped.ids.length} cache mount${scoped.ids.length === 1 ? '' : 's'}, ids ${req.cacheScope}-*`
        : 'railpack: no cache mounts (pull request)',
    )
    return { ok: true, plan: scoped.plan, cacheIds: scoped.ids }
  } finally {
    await helper.remove({ force: true }).catch(() => {})
  }
}

function folders(): Readable {
  const pack = tarStream.pack()
  pack.entry({ name: 'ibrahim/', type: 'directory', mode: 0o755 })
  pack.entry({ name: 'ibrahim/ctx/', type: 'directory', mode: 0o755 })
  pack.entry({ name: 'ibrahim/out/', type: 'directory', mode: 0o777 })
  pack.finalize()
  return pack
}
