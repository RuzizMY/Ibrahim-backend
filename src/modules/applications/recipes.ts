import { STANDALONE_ENTRY } from './nextjs.js'
import { isPythonStart, pythonVersionOf } from './python.js'
import type { AppConfig } from './schemas.js'

/**
 * PLAN_13 S0 — HOW an application runs, as opposed to WHERE.
 *
 * `deploy_targets` has always answered which machine. Nothing answered what runs
 * on it, so `deployConfigFor()` hard-coded `docker pull && docker run` for every
 * ssh and agent target — even though both drivers execute arbitrary shell and the
 * deploy runner already hands a script `$IBRAHIM_ARTIFACT_URL`. The capability to
 * deploy bare (pm2, systemd, a venv, a plain process) was shipped and unreachable
 * because no screen asked the question.
 *
 * This file is the question's answer set. It is not a driver, not a runner and not
 * a second deploy path: every recipe returns a STRING that the same `run-script` /
 * ssh exec already runs, and the only thing that changes downstream is which
 * `deployConfig` the provisioner writes and which tail the pipeline template emits.
 */

export const APP_RUNTIMES = ['container', 'script', 'static', 'managed'] as const
export type AppRuntime = (typeof APP_RUNTIMES)[number]

export const SCRIPT_RECIPES = ['pm2', 'systemd', 'plain', 'python_venv', 'java_jar', 'custom'] as const
export type ScriptRecipe = (typeof SCRIPT_RECIPES)[number]

/**
 * Which runtimes a target type can actually honour.
 *
 * Refused at WRITE time rather than at deploy time. PLAN_11 R3's `honored: false`
 * precedent does not apply here: an approximated traffic split is still a deploy,
 * whereas a "bare process on Kubernetes" is not an approximation of anything — the
 * driver speaks Deployments and would have nowhere to put a shell script.
 */
export const RUNTIMES_BY_TARGET: Record<string, readonly AppRuntime[]> = {
  kubernetes: ['container'],
  docker_swarm: ['container'],
  ssh: ['container', 'script', 'static'],
  agent: ['container', 'script', 'static'],
  vercel: ['managed', 'static'],
  railway: ['managed', 'container'],
}

export function runtimeSupportedBy(runtime: AppRuntime, targetType: string): boolean {
  return (RUNTIMES_BY_TARGET[targetType] ?? ['container']).includes(runtime)
}

export function defaultRuntimeFor(targetType: string): AppRuntime {
  return (RUNTIMES_BY_TARGET[targetType] ?? ['container'])[0]!
}

/** The runtime an app config declares, with the pre-PLAN_13 default. */
export function runtimeOf(cfg: unknown): AppRuntime {
  const value = (cfg as Record<string, unknown> | null)?.runtime
  return typeof value === 'string' && (APP_RUNTIMES as readonly string[]).includes(value)
    ? (value as AppRuntime)
    : 'container'
}

/**
 * The image a prebuilt application runs, or null when the application is built
 * here. Read through this everywhere so "is this app prebuilt" has one answer.
 */
export function prebuiltImageOf(cfg: unknown): string | null {
  const value = (cfg as Record<string, unknown> | null)?.image
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/** The tag a prebuilt application deploys when nobody names one. */
export function prebuiltTagOf(cfg: unknown): string {
  const value = (cfg as Record<string, unknown> | null)?.imageTag
  return typeof value === 'string' && value.trim() ? value.trim() : 'latest'
}

// ---- the scripts -------------------------------------------------------------------------

/**
 * `upload-artifact` streams `container.getArchive({ path })`, whose entries are
 * rooted at the basename of the path — so a release uploaded from `/workspace`
 * unpacks as `workspace/…` and every recipe strips one component.
 */
const FETCH_RELEASE = [
  'set -euo pipefail',
  'if [ -z "${IBRAHIM_ARTIFACT_URL:-}" ]; then',
  '  echo "no artifact was published by this build — a script runtime needs an upload-artifact step" >&2',
  '  exit 1',
  'fi',
  'release="$dir/releases/$IBRAHIM_VERSION"',
  'rm -rf "$release" && mkdir -p "$release"',
  'curl -fsSL "$IBRAHIM_ARTIFACT_URL" -o /tmp/ibrahim-release.tar',
  'tar -xf /tmp/ibrahim-release.tar -C "$release" --strip-components=1',
  'rm -f /tmp/ibrahim-release.tar',
].join('\n')

/**
 * The identity the deployed process must carry or its telemetry belongs to no
 * application and the app's own Logs and Metrics tabs stay empty while the data
 * sits unattributed in `/logs`. Exported by the driver, re-exported into whatever
 * supervises the process.
 */
const IDENTITY_KEYS = ['IBRAHIM_APP_ID', 'IBRAHIM_ENVIRONMENT', 'OTEL_SERVICE_NAME', 'OTEL_RESOURCE_ATTRIBUTES'] as const

export interface RecipeInput {
  slug: string
  cfg: AppConfig
  /** where releases are unpacked; one directory per app, one subdirectory per version */
  installDir?: string
  /**
   * The release is a Next standalone server (nextjs.ts → `nextStandaloneOf`):
   * it carries its own traced `node_modules`, so nothing is installed on the
   * host, and it starts through the entry point the build wrote.
   */
  nextStandalone?: boolean
}

const dirLine = (input: RecipeInput): string =>
  `dir=${shq(input.installDir ?? `/opt/ibrahim/${input.slug}`)}`

/** POSIX single-quote — the one quoting that is safe for every value we emit. */
const shq = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`

const startOf = (cfg: AppConfig): string => (cfg.startCommand ?? 'npm start').trim()

/** What a Node recipe starts, and what it installs first — a standalone release brings its own. */
const nodeStartOf = (input: RecipeInput): string => (input.nextStandalone ? `node ${STANDALONE_ENTRY}` : startOf(input.cfg))
const nodeInstallOf = (input: RecipeInput): string | null | undefined =>
  input.nextStandalone ? null : input.cfg.installCommand

/** `current` is the symlink a supervisor points at, so a rollback is a relink. */
const LINK_CURRENT = ['ln -sfn "$release" "$dir/current.new"', 'mv -Tf "$dir/current.new" "$dir/current"'].join('\n')

function pm2Script(input: RecipeInput): string {
  const { slug, cfg } = input
  return [
    dirLine(input),
    FETCH_RELEASE,
    LINK_CURRENT,
    'cd "$dir/current"',
    ...(nodeInstallOf(input) ? [`${nodeInstallOf(input)}`] : []),
    // startOrReload is the whole point: reload keeps the old workers serving
    // until the new ones are up, which is the closest a bare process gets to the
    // zero-downtime the container path gets from the orchestrator.
    `pm2 delete ${shq(slug)} >/dev/null 2>&1 || true`,
    // --update-env so the identity block the driver exported reaches the process
    // a standalone entry is a file pm2 runs with node itself
    `PORT="${cfg.port ?? 3000}" pm2 start ${shq(input.nextStandalone ? STANDALONE_ENTRY : startOf(cfg))} --name ${shq(slug)} --update-env`,
    'pm2 save',
  ].join('\n')
}

/** What a unit needs beyond the shared shape — only `java_jar` has anything to add. */
interface UnitExtras {
  preflight?: string[]
  start?: string
  /** what runs in the release before the unit starts; the config's install command unless said otherwise */
  install?: string | null
  port?: number
  environment?: string[]
}

function systemdScript(input: RecipeInput, overrides: UnitExtras = {}): string {
  const { slug, cfg } = input
  const extras: UnitExtras = { install: nodeInstallOf(input), ...overrides }
  const unit = `/etc/systemd/system/${slug}.service`
  const identity = IDENTITY_KEYS.map((k) => `Environment=${k}=\${${k}:-}`).join('\n')
  const port = cfg.port ?? extras.port ?? 3000
  return [
    dirLine(input),
    ...(extras.preflight ?? []),
    FETCH_RELEASE,
    LINK_CURRENT,
    ...(extras.install ? [`cd "$dir/current" && ${extras.install}`] : []),
    // written every deploy so a changed start command or port actually takes
    // effect; a unit edited by hand on the box is overwritten on purpose
    `sudo tee ${unit} >/dev/null <<UNIT`,
    `[Unit]`,
    `Description=${slug} (deployed by Ibrahim)`,
    `After=network.target`,
    ``,
    `[Service]`,
    `WorkingDirectory=$dir/current`,
    `ExecStart=/bin/sh -lc ${shq(extras.start ?? nodeStartOf(input))}`,
    `Restart=always`,
    `Environment=PORT=${port}`,
    ...(extras.environment ?? []).map((pair) => `Environment=${pair.replace('{port}', String(port))}`),
    identity,
    ``,
    `[Install]`,
    `WantedBy=multi-user.target`,
    `UNIT`,
    'sudo systemctl daemon-reload',
    `sudo systemctl enable --now ${shq(`${slug}.service`)}`,
    `sudo systemctl restart ${shq(`${slug}.service`)}`,
  ].join('\n')
}

/**
 * A jar under systemd. It is the systemd recipe with the three things a JVM
 * needs that a Node process does not:
 *
 *  - the port under the names the frameworks read. Neither Spring Boot nor
 *    Quarkus looks at `PORT`, so without these the process listens on its own
 *    default while the platform probes the configured one.
 *  - `exec`, so the unit's main process is the JVM and not the shell that
 *    started it — a stop is then a SIGTERM the application can shut down on.
 *  - a check that there is a `java` at all, before anything is unpacked: this
 *    runtime installs nothing on the host, and "java: not found" in a unit's
 *    journal is a worse place to learn that than the deploy log.
 */
function javaJarScript(input: RecipeInput): string {
  const start = (input.cfg.startCommand ?? '').trim() || 'java -jar target/*.jar'
  return systemdScript(input, {
    preflight: [
      'if ! command -v java >/dev/null 2>&1; then',
      '  echo "java is not installed on this host — install a JRE matching the version the build used" >&2',
      '  exit 1',
      'fi',
    ],
    start: /^java\s/.test(start) ? `exec ${start}` : start,
    port: 8080,
    environment: ['SERVER_PORT={port}', 'QUARKUS_HTTP_PORT={port}', 'QUARKUS_HTTP_HOST=0.0.0.0'],
  })
}

/**
 * The recipe a config means when it names none. pm2 is the default and stays
 * it; a start command that is plainly a JVM gets the recipe that sets a JVM up,
 * because pm2 on a Java host is a Node install nobody asked for. A Python one
 * gets the venv for a harder reason: the pm2 recipe installs with the host's own
 * pip, which a current Debian or Ubuntu refuses outright (PEP 668).
 */
export function recipeOf(cfg: AppConfig): ScriptRecipe {
  if (cfg.scriptRecipe) return cfg.scriptRecipe
  if (/^\s*java\s/.test(cfg.startCommand ?? '')) return 'java_jar'
  return isPythonStart(cfg.startCommand) ? 'python_venv' : 'pm2'
}

function plainScript(input: RecipeInput): string {
  const { cfg } = input
  return [
    dirLine(input),
    FETCH_RELEASE,
    LINK_CURRENT,
    'cd "$dir/current"',
    ...(nodeInstallOf(input) ? [`${nodeInstallOf(input)}`] : []),
    // stop the previous one before starting the next: two processes on one port
    // is a deploy that "succeeded" and serves the old code
    'if [ -f "$dir/app.pid" ]; then kill "$(cat "$dir/app.pid")" 2>/dev/null || true; sleep 2; fi',
    `PORT="${cfg.port ?? 3000}" setsid /bin/sh -lc ${shq(nodeStartOf(input))} >> "$dir/app.log" 2>&1 &`,
    'echo $! > "$dir/app.pid"',
  ].join('\n')
}

/**
 * A venv per application, rebuilt in place on every deploy.
 *
 *  - the interpreter is the version the application asked for when the host has
 *    it (`python3.11`), else the host's `python3` — said out loud, because a
 *    different minor is the first thing to rule out when an import fails.
 *  - the venv is activated INSIDE the command that starts the process. The
 *    start runs under a login shell, and `/etc/profile` on Debian resets `PATH`
 *    unconditionally: activated outside, `uvicorn` is simply not found.
 *  - a process this application ran under pm2 before is removed first. That is
 *    what the default recipe used to be for a Python start command, and two
 *    processes on one port is a deploy that "succeeded" and serves the old code.
 */
function pythonVenvScript(input: RecipeInput): string {
  const { cfg, slug } = input
  const dir = input.installDir ?? `/opt/ibrahim/${slug}`
  const wanted = pythonVersionOf(cfg.pythonVersion)
  const start = (cfg.startCommand ?? 'python main.py').trim()
  return [
    dirLine(input),
    wanted
      ? `py="$(command -v python${wanted} || command -v python3 || true)"`
      : 'py="$(command -v python3 || true)"',
    'if [ -z "$py" ]; then',
    '  echo "python3 is not installed on this host — install Python and its venv module (python3-venv)" >&2',
    '  exit 1',
    'fi',
    ...(wanted
      ? [`case "$py" in *python${wanted}) ;; *) echo "python${wanted} is not on this host — using $("$py" --version 2>&1)" >&2 ;; esac`]
      : []),
    FETCH_RELEASE,
    LINK_CURRENT,
    'cd "$dir/current"',
    '"$py" -m venv "$dir/venv"',
    '. "$dir/venv/bin/activate"',
    cfg.installCommand ?? 'if [ -f requirements.txt ]; then pip install -r requirements.txt; fi',
    `if command -v pm2 >/dev/null 2>&1; then pm2 delete ${shq(slug)} >/dev/null 2>&1 || true; fi`,
    'if [ -f "$dir/app.pid" ]; then kill "$(cat "$dir/app.pid")" 2>/dev/null || true; sleep 2; fi',
    `PORT="${cfg.port ?? 8000}" PYTHONUNBUFFERED=1 setsid /bin/sh -lc ${shq(`. ${shq(`${dir}/venv/bin/activate`)} && ${start}`)} >> "$dir/app.log" 2>&1 &`,
    'echo $! > "$dir/app.pid"',
  ].join('\n')
}

/**
 * `static` — the build's files, unpacked into a web root that a server already
 * installed on the box serves. We deliberately install no nginx: a target that is
 * "a machine with a web server on it" is the whole premise of this runtime, and a
 * platform that apt-gets one would be running the host rather than deploying to it.
 */
export function staticDeployScript(input: RecipeInput & { webRoot?: string }): string {
  const root = input.webRoot ?? `/var/www/${input.slug}`
  return [
    dirLine(input),
    FETCH_RELEASE,
    LINK_CURRENT,
    `sudo mkdir -p ${shq(root)}`,
    // rsync --delete so a file removed from the build stops being served; the
    // trailing slashes are load-bearing
    `sudo rsync -a --delete "$dir/current/" ${shq(`${root}/`)}`,
  ].join('\n')
}

/** The port each recipe starts the process on when the config names none. */
const RECIPE_DEFAULT_PORT: Record<Exclude<ScriptRecipe, 'custom'>, number> = {
  pm2: 3000,
  systemd: 3000,
  plain: 3000,
  python_venv: 8000,
  java_jar: 8080,
}

/**
 * docs/BARE_HOST.md W4 §3.1 — when a site on this host proxies to this app
 * (`spec.app`), point it at the port this release listens on, in whichever web
 * server's dialect the host runs. The agent wrote a placeholder include when the
 * site was created, so its presence is the test: a host with no such site — or no
 * agent, or no web server — skips this and the deploy is exactly what it was.
 * The helper tests the server's config before reloading and keeps the previous
 * port when refused, so a failure here fails the deploy loudly instead of
 * leaving the site pointing nowhere.
 */
export function upstreamTail(slug: string, port: number): string {
  const traefik = `/etc/traefik/dynamic/ibrahim-app-${slug}.yml`
  return [
    `if command -v ibrahim-agent >/dev/null 2>&1 && { [ -d ${shq(`/srv/ibrahim/apps/${slug}`)} ] || [ -e ${shq(traefik)} ]; }; then`,
    `  if [ "$(id -u)" -eq 0 ]; then ibrahim-agent upstream ${shq(slug)} ${port}; else sudo ibrahim-agent upstream ${shq(slug)} ${port}; fi`,
    'fi',
  ].join('\n')
}

export function scriptDeployScript(recipe: ScriptRecipe, input: RecipeInput): string {
  if (recipe === 'custom') return recipeBody(recipe, input)
  const port = input.cfg.port ?? RECIPE_DEFAULT_PORT[recipe]
  return `${recipeBody(recipe, input)}\n${upstreamTail(input.slug, port)}`
}

function recipeBody(recipe: ScriptRecipe, input: RecipeInput): string {
  switch (recipe) {
    case 'pm2':
      return pm2Script(input)
    case 'systemd':
      return systemdScript(input)
    case 'python_venv':
      return pythonVenvScript(input)
    case 'java_jar':
      return javaJarScript(input)
    case 'plain':
      return plainScript(input)
    case 'custom':
      // nothing is generated for `custom` — the operator's own script is the
      // answer, and inventing a starting point they did not ask for would be a
      // script they have to read before they can delete it
      return ''
  }
}

/** Human copy for the picker, so the UI never invents its own description. */
export const RUNTIME_COPY: Record<AppRuntime, { title: string; summary: string }> = {
  container: {
    title: 'Container',
    summary: 'We build a Docker image and run it. Works everywhere; nothing to install on the host.',
  },
  script: {
    title: 'Process on the host',
    summary: 'We build your code, ship the files, and a script starts it — pm2, systemd, or your own.',
  },
  static: {
    title: 'Static files',
    summary: 'We build to a folder and copy it into a web root the host already serves.',
  },
  managed: {
    title: 'Managed by the provider',
    summary: 'Vercel or Railway builds and runs it; we hand them the release.',
  },
}

export const RECIPE_COPY: Record<ScriptRecipe, { title: string; summary: string }> = {
  pm2: { title: 'pm2', summary: 'Reload under pm2, saved so it survives a reboot.' },
  systemd: { title: 'systemd', summary: 'Write a unit and restart it. Needs sudo.' },
  plain: { title: 'Plain process', summary: 'Kill the old pid, start the new one, log to a file.' },
  python_venv: { title: 'Python venv', summary: 'Create a venv on the host, install the dependencies into it, then run it. Needs Python installed.' },
  java_jar: { title: 'Java (jar)', summary: 'Run the jar under systemd on the host’s own JRE. Needs sudo and Java installed.' },
  custom: { title: 'Write it myself', summary: 'Your shell script, run on the host after each build.' },
}
