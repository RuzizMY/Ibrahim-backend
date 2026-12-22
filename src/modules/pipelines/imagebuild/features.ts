/**
 * docs/BUILDKIT.md B4 — what a `docker-build` step may ask of BuildKit beyond
 * building a Dockerfile: build secrets, ssh keys for private dependencies, and
 * more than one platform. Parsed from the step's free-form `with`:
 *
 *   with:
 *     secrets: [NPM_TOKEN, { id: npmrc, from: NPMRC_FILE }]
 *     ssh: GIT_SSH_KEY            # or { id: github, from: GIT_SSH_KEY } · true = GIT_SSH_KEY
 *     platforms: [linux/amd64, linux/arm64]
 *
 * `from` always names a PIPELINE SECRET — a value never appears in the
 * definition. A secret reaches the build as a file BuildKit mounts for one
 * `RUN` (`--mount=type=secret,id=…`); it is never a build argument, an
 * environment variable or a layer.
 *
 * None of the three can be approximated by the classic builder, so a step
 * asking for any of them is refused, by name, wherever it would otherwise fall
 * back to classic (§6 rule 4 is about speed; this is about what gets built).
 */

export interface SecretSpec {
  /** the id the Dockerfile mounts */
  id: string
  /** the pipeline secret holding the value */
  from: string
}

export interface BuildFeatures {
  secrets: SecretSpec[]
  ssh: SecretSpec | null
  platforms: string[]
}

export const NO_FEATURES: BuildFeatures = { secrets: [], ssh: null, platforms: [] }

/** ids and secret names: BuildKit keys a mount by the id, and both sit inside a `--secret`/`--ssh` flag */
const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
/** os/arch[/variant] — what BuildKit accepts, and nothing that could be a second flag */
const PLATFORM = /^[a-z0-9]+\/[a-z0-9_]+(?:\/[a-z0-9]+)?$/

export const DEFAULT_SSH_SECRET = 'GIT_SSH_KEY'
const MAX_SECRETS = 20
const MAX_PLATFORMS = 6

export type ParsedFeatures = { ok: true; features: BuildFeatures } | { ok: false; error: string }

function secretSpec(raw: unknown, what: string): SecretSpec | string {
  if (typeof raw === 'string') {
    const name = raw.trim()
    if (!SECRET_NAME.test(name)) return `${what}: "${raw}" is not a pipeline secret name`
    return { id: name, from: name }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const o = raw as Record<string, unknown>
    const from = typeof o.from === 'string' ? o.from.trim() : typeof o.secret === 'string' ? o.secret.trim() : ''
    const id = typeof o.id === 'string' ? o.id.trim() : from
    if (!SECRET_NAME.test(from)) return `${what}: \`from\` must name a pipeline secret`
    if (!ID.test(id)) return `${what}: id "${id}" may use letters, digits, '.', '_' and '-' only`
    return { id, from }
  }
  return `${what}: expected a secret name or { id, from }`
}

/** The B4 features a `docker-build` step asks for, or the reason they cannot be read. Pure. */
export function parseBuildFeatures(w: Record<string, unknown>): ParsedFeatures {
  const secrets: SecretSpec[] = []
  if (w.secrets !== undefined && w.secrets !== null) {
    const list = Array.isArray(w.secrets) ? w.secrets : [w.secrets]
    if (list.length > MAX_SECRETS) return { ok: false, error: `docker-build: at most ${MAX_SECRETS} build secrets` }
    for (const item of list) {
      const spec = secretSpec(item, 'docker-build `secrets`')
      if (typeof spec === 'string') return { ok: false, error: spec }
      if (secrets.some((s) => s.id === spec.id)) return { ok: false, error: `docker-build \`secrets\`: id "${spec.id}" is listed twice` }
      secrets.push(spec)
    }
  }

  let ssh: SecretSpec | null = null
  if (w.ssh !== undefined && w.ssh !== null && w.ssh !== false) {
    if (w.ssh === true) ssh = { id: 'default', from: DEFAULT_SSH_SECRET }
    else {
      const spec = secretSpec(w.ssh, 'docker-build `ssh`')
      if (typeof spec === 'string') return { ok: false, error: spec }
      // a bare name is the KEY's secret; the Dockerfile's `--mount=type=ssh` uses `default`
      ssh = typeof w.ssh === 'string' ? { id: 'default', from: spec.from } : spec
    }
  }

  const platforms: string[] = []
  if (w.platforms !== undefined && w.platforms !== null) {
    const list = Array.isArray(w.platforms)
      ? w.platforms
      : typeof w.platforms === 'string'
        ? w.platforms.split(',')
        : null
    if (!list) return { ok: false, error: 'docker-build `platforms`: expected a list like [linux/amd64, linux/arm64]' }
    for (const item of list) {
      const p = typeof item === 'string' ? item.trim().toLowerCase() : ''
      if (!PLATFORM.test(p)) return { ok: false, error: `docker-build \`platforms\`: "${String(item)}" is not os/arch (e.g. linux/arm64)` }
      if (!platforms.includes(p)) platforms.push(p)
    }
    if (platforms.length > MAX_PLATFORMS) return { ok: false, error: `docker-build: at most ${MAX_PLATFORMS} platforms` }
  }

  return { ok: true, features: { secrets, ssh, platforms } }
}

/** what in a request only BuildKit can do, for the refusal message; empty when nothing */
export function buildKitOnly(f: { secrets: unknown[]; ssh: unknown; platforms: string[]; railpack?: unknown }): string[] {
  const out: string[] = []
  if (f.railpack) out.push('Railpack (no Dockerfile)')
  if (f.secrets.length > 0) out.push('build secrets')
  if (f.ssh) out.push('ssh')
  if (f.platforms.length > 0) out.push(`platforms (${f.platforms.join(', ')})`)
  return out
}

/** more than one platform: the output is an image index, which only an OCI archive can carry */
export const isMultiPlatform = (platforms: string[]): boolean => platforms.length > 1

/**
 * BuildKit reads an ssh key file as given; a key pasted into a secret box
 * often loses its final newline, and OpenSSH then refuses it as invalid.
 */
export function normalizeSshKey(value: string): string {
  const text = value.replace(/\r\n/g, '\n').trim()
  return `${text}\n`
}

export type ResolvedFeatures =
  | { ok: true; secrets: { id: string; value: string }[]; ssh: { id: string; key: string } | null; platforms: string[] }
  | { ok: false; error: string }

/**
 * Values for the secrets and the ssh key, read from the run's pipeline
 * secrets. A missing one is a refusal naming it — never an empty file, which
 * would fail somewhere inside the Dockerfile with nothing pointing back here.
 * A pull request that may come from a fork gets neither: its Dockerfile is the
 * fork author's, and `--mount=type=secret` hands the value to whatever it runs.
 */
export function resolveBuildFeatures(
  f: BuildFeatures,
  values: Record<string, string>,
  opts: { mayBeFork: boolean },
): ResolvedFeatures {
  if (opts.mayBeFork && (f.secrets.length > 0 || f.ssh)) {
    return { ok: false, error: 'docker-build: build secrets and ssh keys are never given to a pull request that may come from a fork' }
  }
  const secrets: { id: string; value: string }[] = []
  for (const s of f.secrets) {
    const value = values[s.from]
    if (!value) return { ok: false, error: `docker-build: build secret "${s.id}" reads pipeline secret ${s.from}, which is not set` }
    secrets.push({ id: s.id, value })
  }
  let ssh: { id: string; key: string } | null = null
  if (f.ssh) {
    const key = values[f.ssh.from]
    if (!key) return { ok: false, error: `docker-build: ssh reads its key from pipeline secret ${f.ssh.from}, which is not set` }
    if (!/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(key)) {
      return { ok: false, error: `docker-build: pipeline secret ${f.ssh.from} does not hold a private key (expected -----BEGIN … PRIVATE KEY-----)` }
    }
    ssh = { id: f.ssh.id, key }
  }
  return { ok: true, secrets, ssh, platforms: f.platforms }
}

/**
 * B6 — what a Railpack build may combine with. Railpack reads secrets as
 * environment variables by NAME, so a secret's id must be a variable name; its
 * plan has no ssh mount and its multi-platform output is not checked here, so
 * both are refused rather than silently dropped. null when the combination is fine.
 */
export function railpackConflict(f: BuildFeatures): string | null {
  if (f.ssh) return 'docker-build: `ssh` is not available with `railpack` — use a Dockerfile, or a token in `secrets`'
  if (f.platforms.length > 0) return 'docker-build: `platforms` is not available with `railpack` yet — use a Dockerfile for a multi-platform image'
  const bad = f.secrets.find((s) => !SECRET_NAME.test(s.id))
  if (bad) return `docker-build: with \`railpack\`, a secret reaches the build as an environment variable, so its id "${bad.id}" must be a variable name`
  return null
}
