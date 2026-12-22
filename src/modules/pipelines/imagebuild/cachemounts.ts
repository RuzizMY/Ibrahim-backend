/**
 * docs/BUILDKIT.md B2 — package-manager cache mounts for generated Dockerfiles.
 *
 * A generated Dockerfile is written by the image step before `docker-build`
 * runs, and the driver is only chosen at `docker-build` — with a fallback to
 * the classic builder, which rejects `RUN --mount`. So the stored Dockerfile
 * stays plain, and the BuildKit driver rewrites its own copy here, at build
 * time. Classic never sees a mount.
 *
 * Only the Python generator installs anything INSIDE the image: Node, Go and
 * Java install and build in the job container (cached there by the job-level
 * dependency cache, docs/CI_GAPS.md G1) and the Dockerfile copies the result.
 * So the one line worth a mount is the Python install, and a Dockerfile is
 * recognised as ours by the `ENV` line the Python generator writes
 * (applications/templates.ts → generateDockerfile; the test pins the two
 * together, since pipelines never imports applications). A repository's own
 * Dockerfile is never rewritten.
 *
 * Each mount is narrow on purpose. `/root/.cache` as a whole would also catch
 * Poetry's default virtualenv folder (`~/.cache/pypoetry/virtualenvs`), and a
 * virtualenv inside a cache mount is not in the image — the build would pass
 * and the application would crash on its first import. These are download and
 * wheel caches only, so losing one costs a slower build, never a wrong image.
 *
 * Every mount id starts with the project's scope (docs/BUILDKIT.md §6 rule 1):
 * a mount's default id is its target path, which on a shared buildkitd would be
 * one directory for every workspace that builds there.
 */

/** the `ENV` line the Python Dockerfile generator writes — the fingerprint of one of ours */
export const GENERATED_PYTHON_ENV = 'ENV PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1'

/** tool → the cache folder it reads and writes; download/wheel caches only, never a virtualenv */
const PYTHON_CACHES: ReadonlyArray<readonly [tool: string, target: string]> = [
  ['pip', '/root/.cache/pip'],
  ['uv', '/root/.cache/uv'],
  ['poetry-cache', '/root/.cache/pypoetry/cache'],
  ['poetry-artifacts', '/root/.cache/pypoetry/artifacts'],
  ['pipenv', '/root/.cache/pipenv'],
]

/** what an id may carry: buildkitd keys a cache by it, and it sits unquoted inside a `--mount` flag */
const SCOPE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/

export interface CacheMountRewrite {
  dockerfile: string
  /** the mount ids added, for the build log */
  ids: string[]
}

/**
 * The Dockerfile with cache mounts on its install line, or null when it is not
 * a generated Python Dockerfile (or the scope is unusable, or there is nothing
 * to rewrite). Pure.
 */
export function withCacheMounts(dockerfile: string, scope: string): CacheMountRewrite | null {
  if (!SCOPE.test(scope)) return null
  const lines = dockerfile.split('\n')
  const marker = lines.findIndex((line) => line.trimEnd() === GENERATED_PYTHON_ENV)
  if (marker < 0 || !lines.some((line) => /^FROM python:\S+$/.test(line.trimEnd()))) return null

  const ids = PYTHON_CACHES.map(([tool]) => `${scope}-${tool}`)
  const flags = PYTHON_CACHES.map(([, target], i) => `--mount=type=cache,id=${ids[i]},target=${target}`).join(' ')
  let changed = false
  const out = lines.map((line, i) => {
    // shell form only: exec form (`RUN [...]`) has no shell to `unset` in, and a
    // line that already mounts something was not written by the generator
    if (i < marker || !/^RUN \S/.test(line) || /^RUN \[/.test(line) || line.includes('--mount=')) return line
    changed = true
    // PIP_NO_CACHE_DIR turns pip's cache off whatever its value (pip treats
    // "0" and "false" as set), so it has to be unset for the install to use
    // the mount. Only for this command: the image's ENV is unchanged.
    // UV_LINK_MODE=copy: a cache mount is another filesystem, where uv's
    // default hard links fail and it warns before copying anyway.
    return `RUN ${flags} unset PIP_NO_CACHE_DIR && export UV_LINK_MODE=copy && ${line.slice(4)}`
  })
  return changed ? { dockerfile: out.join('\n'), ids } : null
}
