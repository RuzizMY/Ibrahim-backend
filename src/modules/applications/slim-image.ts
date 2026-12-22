import { config } from '../../config.js'
import type { PipelineDef } from '../pipelines/schemas.js'
import { STANDALONE_DIR, standaloneStepRun } from './nextjs.js'
import { BUILD_STEP_NAME, IMAGE_STEP_NAME, standaloneDockerfileFor, syncDockerignore } from './templates.js'

/**
 * Smaller images for the Node Dockerfile the platform generates — applied to the
 * image step at BUILD time, never stored.
 *
 * A generated Node image is `COPY . .` of the build job's checkout: whatever the
 * job left there is what the image carries. For an application in a subfolder of
 * a large repository that is every other application, plus every dev dependency
 * the build needed and the server never loads. One measured case: 1.09 GB of
 * context, ~6 of an 8-minute build spent sending, copying and exporting it.
 *
 * Two edits, both made in the job container right before `docker-build`, both
 * logged, both skipped — with the reason printed — whenever they cannot be shown
 * to be safe:
 *
 *  1. **Only the app's folder.** When the app lives in a subfolder and the
 *     repository is not a workspace monorepo (no `workspaces`, no
 *     `pnpm-workspace.yaml`, no `node_modules` at the root that the app could
 *     resolve from), the generated `.dockerignore` sends that folder alone. The
 *     Dockerfile already `WORKDIR`s into it, so every path stays the same. A
 *     workspace keeps the whole checkout: its links point into the root.
 *  2. **No dev dependencies.** `npm prune --omit=dev` (pnpm: `pnpm prune --prod`)
 *     after the build. Skipped for yarn and bun (their prune needs the network),
 *     and whenever the server might still need a dev dependency: the start
 *     script runs a dev dependency's binary (`vite preview`, `prisma migrate`),
 *     or `next.config.*` names one (`@next/bundle-analyzer`, or TypeScript for a
 *     `next.config.ts`).
 *
 * Why at build time and not in the stored step: a stored step is only repaired
 * when somebody presses Deploy, and an app that ships on every push never does.
 * Resolving it per build reaches every application on its next build, keeps the
 * stored pipeline (and its YAML) exactly as the user last saw it, and lets
 * `PIPELINE_SLIM_IMAGES` turn it off without a migration. Only a step that is
 * still the generator's (its Dockerfile inside the `IBRAHIM_EOF` heredoc) is
 * touched — a committed Dockerfile owns its image — and a job placed on the
 * workspace's own host is left alone, because its approval is pinned to a hash
 * of exactly what it runs.
 *
 * **Try standalone** (`config.tryStandalone`, per app, set by a person): a
 * Next.js app whose next.config does not say `output: 'standalone'` is built as
 * one anyway — `NEXT_PRIVATE_STANDALONE=1` on the Build step makes standalone
 * Next's DEFAULT, so an `output` the config does set still wins — and the image
 * step packages `.next/standalone` with the same step and Dockerfile an app that
 * sets it in its config gets. The variable is Next's own and undocumented, so a
 * build that wrote no standalone server falls back to the usual image in the
 * same step: a Next.js that stops honouring it costs size, never a deploy.
 */

export const SLIM_MARK = 'IBRAHIM_SLIM'

/** the generated Dockerfile inside an image step, or null when the step is not ours */
function generatedDockerfile(run: string): string | null {
  return /<<'IBRAHIM_EOF'\n([\s\S]*?)\nIBRAHIM_EOF/.exec(run)?.[1] ?? null
}

/** `COPY . .` then `WORKDIR /app/<sub>` — the app's folder, or '' at the root */
export function appSubfolder(dockerfile: string): string {
  const m = /^COPY \. \.\nWORKDIR \/app\/(\S+)$/m.exec(dockerfile)
  return m?.[1]?.replace(/\/+$/, '') ?? ''
}

/** Whether this Dockerfile is a generated Node image that copies the whole checkout. */
export function slimmable(dockerfile: string): boolean {
  if (!/^FROM node:/m.test(dockerfile)) return false
  // standalone already copies one folder, and nothing else is in its context
  if (new RegExp(`^COPY ${STANDALONE_DIR} `, 'm').test(dockerfile)) return false
  return /^COPY \. \.$/m.test(dockerfile)
}

/** The start command the image runs (`CMD …`), as the decision script reads it. */
function startOf(dockerfile: string): string {
  return /^CMD (.+)$/m.exec(dockerfile)?.[1]?.trim() ?? ''
}

/**
 * The program the step runs. Plain Node with no dependency: the build job is a
 * Node image (this only runs for a Node Dockerfile), and `node -` reads it from
 * the heredoc, so nothing is quoted through a shell.
 */
export function slimScript(sub: string, start: string): string {
  const input = JSON.stringify({ sub, start })
  return `const fs = require('fs'), path = require('path'), cp = require('child_process')
const { sub, start } = ${input}
const log = (s) => console.log('slim image: ' + s)
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return null } }
const exists = (p) => fs.existsSync(p)

// ---- 1. send only the app's folder
if (sub) {
  const root = readJson('package.json')
  const why =
    exists('pnpm-workspace.yaml') ? 'the repository is a pnpm workspace'
    : root && root.workspaces ? 'the repository root declares workspaces'
    : exists('lerna.json') || exists('nx.json') || exists('rush.json') ? 'the repository is a monorepo'
    : exists('node_modules') ? 'the repository root has node_modules the app may load'
    : !exists(sub) ? 'the folder ' + sub + ' is not in the checkout'
    : null
  if (why) log('sending the whole repository — ' + why)
  else {
    const rules = exists('.dockerignore') ? fs.readFileSync('.dockerignore', 'utf8') : ''
    fs.writeFileSync('.dockerignore', '*\\n!' + sub + '\\n' + rules)
    log('sending only ' + sub + '/ — nothing else in the repository is part of the image')
  }
}

// ---- 2. drop dev dependencies
;(() => {
  const dir = sub || '.'
  const pkg = readJson(path.join(dir, 'package.json'))
  if (!pkg) return log('kept dev dependencies — no package.json in ' + dir)
  const dev = pkg.devDependencies || {}
  if (Object.keys(dev).length === 0) return
  const pm =
    exists(path.join(dir, 'package-lock.json')) || exists(path.join(dir, 'npm-shrinkwrap.json')) ? 'npm'
    : exists(path.join(dir, 'pnpm-lock.yaml')) ? 'pnpm'
    : exists(path.join(dir, 'yarn.lock')) ? 'yarn'
    : exists(path.join(dir, 'bun.lockb')) || exists(path.join(dir, 'bun.lock')) ? 'bun'
    : 'npm'
  if (pm === 'yarn' || pm === 'bun') return log('kept dev dependencies — ' + pm + ' cannot prune without the network')
  if (!exists(path.join(dir, 'node_modules'))) return log('kept dev dependencies — nothing installed in ' + dir)

  // the start command, with a package-manager script expanded one level
  const scripts = pkg.scripts || {}
  const named = /^(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?(\\S+)/.exec(start)
  const line = named && scripts[named[1]] ? scripts[named[1]] : start
  const bins = new Set()
  for (const part of line.split(/&&|\\|\\||;|\\|/)) {
    const words = part.trim().split(/\\s+/).filter((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w))
    let w = words[0]
    if (w === 'npx' || w === 'exec' || (w === 'pnpm' && words[1] === 'exec')) w = words[w === 'pnpm' ? 2 : 1]
    if (w) bins.add(w)
  }
  const ownerOf = (bin) => {
    try {
      const real = fs.realpathSync(path.join(dir, 'node_modules', '.bin', bin)).split(path.sep).join('/')
      const after = real.slice(real.lastIndexOf('node_modules/') + 'node_modules/'.length)
      const m = new RegExp('^((?:@[^/]+/)?[^/]+)/').exec(after)
      return m ? m[1] : null
    } catch { return null }
  }
  for (const bin of bins) {
    const owner = ownerOf(bin)
    if (owner && dev[owner] && !(pkg.dependencies || {})[owner]) {
      return log('kept dev dependencies — the start command runs ' + bin + ' from ' + owner + ', a dev dependency')
    }
  }
  for (const f of ['next.config.js', 'next.config.mjs', 'next.config.cjs', 'next.config.ts', 'next.config.mts']) {
    const file = path.join(dir, f)
    if (!exists(file)) continue
    if (/\\.m?ts$/.test(f) && dev.typescript) return log('kept dev dependencies — ' + f + ' needs typescript to load')
    const text = fs.readFileSync(file, 'utf8')
    const used = Object.keys(dev).find((d) => text.includes("'" + d) || text.includes('"' + d) || text.includes('\`' + d))
    if (used) return log('kept dev dependencies — ' + f + ' loads ' + used + ', a dev dependency')
  }
  const cmd = pm === 'pnpm' ? 'pnpm prune --prod' : 'npm prune --omit=dev --no-audit --no-fund'
  log('removing dev dependencies (' + cmd + ')')
  try { cp.execSync(cmd, { cwd: dir, stdio: 'inherit' }) }
  catch (e) { log('kept dev dependencies — ' + cmd + ' failed; the image is built as before') }
})()
`
}

/** The shell appended to a generated image step. */
export function slimStepRun(dockerfile: string): string {
  const program = slimScript(appSubfolder(dockerfile), startOf(dockerfile))
  return [
    `if command -v node >/dev/null 2>&1; then`,
    `node - <<'${SLIM_MARK}' || echo "slim image: skipped — the check itself failed"`,
    program.replace(/\n+$/, ''),
    SLIM_MARK,
    `else echo "slim image: skipped — node is not in the build image"; fi`,
  ].join('\n')
}

/**
 * A generated image step made slim, or null when the step is not one this
 * applies to. Brings its `.dockerignore` up to date first (what provisioning
 * would have written on the next Deploy), then appends the slim block once.
 */
export function slimImageRun(run: string): string | null {
  const dockerfile = generatedDockerfile(run)
  if (!dockerfile || !slimmable(dockerfile)) return null
  if (run.includes(`<<'${SLIM_MARK}'`)) return null
  const withIgnore = syncDockerignore(run) ?? run
  return `${withIgnore.replace(/\n+$/, '')}\n${slimStepRun(dockerfile)}`
}

/** the variable that makes standalone Next's default output */
export const STANDALONE_ENV = 'NEXT_PRIVATE_STANDALONE'

/**
 * The image step for a standalone trial: package `.next/standalone` when the
 * build wrote a server, the usual (slim) image when it did not. Null when this
 * step cannot be tried — not a generated Next image, or a start command that is
 * not Next's own server (a custom `node server.js` would be bypassed).
 */
export function standaloneTrialRun(run: string): string | null {
  const dockerfile = generatedDockerfile(run)
  if (!dockerfile || !slimmable(dockerfile)) return null
  const standaloneImage = standaloneDockerfileFor(run)
  if (!standaloneImage) return null
  const sub = appSubfolder(dockerfile)
  const src = `${sub ? `${sub}/` : ''}.next/standalone`
  const usual = config.PIPELINE_SLIM_IMAGES ? (slimImageRun(run) ?? run) : run
  return [
    `if [ -n "$(find '${src}' -name server.js -not -path '*/node_modules/*' 2>/dev/null | head -n 1)" ] && (`,
    standaloneStepRun(sub, { forImage: true }),
    ');',
    'then',
    `echo "standalone: packaging the standalone Next.js server (Try standalone is on for this app)"`,
    standaloneImage.replace(/\n+$/, ''),
    'else',
    `echo "standalone: the build wrote no standalone server — packaging the usual image (turn Try standalone off in the app's settings to stop trying)"`,
    `rm -rf ${STANDALONE_DIR}`,
    usual.replace(/\n+$/, ''),
    'fi',
  ].join('\n')
}

export interface SlimOptions {
  /** the application's `config.tryStandalone` */
  tryStandalone?: boolean
}

/** Every generated image step in the definition made slim — the runner's view only. */
export function slimGeneratedImages(def: PipelineDef, opts: SlimOptions = {}): PipelineDef {
  if (!config.PIPELINE_SLIM_IMAGES && !opts.tryStandalone) return def
  let changed = false
  const jobs = def.jobs.map((job) => {
    // a placed job's approval is pinned to a hash of exactly what it runs
    if (job.placement) return job
    const image = job.steps.find((s) => s.name === IMAGE_STEP_NAME && typeof s.run === 'string')
    const trial =
      opts.tryStandalone && image && job.steps.some((s) => s.name === BUILD_STEP_NAME) ? standaloneTrialRun(image.run!) : null
    const steps = job.steps.map((step) => {
      if (trial && step.name === BUILD_STEP_NAME) {
        changed = true
        return { ...step, env: { ...step.env, [STANDALONE_ENV]: '1' } }
      }
      if (step !== image) return step
      const run = trial ?? (config.PIPELINE_SLIM_IMAGES ? slimImageRun(step.run!) : null)
      if (run === null) return step
      changed = true
      return { ...step, run }
    })
    return { ...job, steps }
  })
  return changed ? { ...def, jobs } : def
}
