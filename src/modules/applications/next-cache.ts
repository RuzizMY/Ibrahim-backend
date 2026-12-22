import { config } from '../../config.js'
import type { PipelineDef } from '../pipelines/schemas.js'
import { DEP_CACHE_DIR, DEP_CACHE_SEED_DIR } from '../pipelines/dockerhost.js'
import { BUILD_STEP_NAME } from './templates.js'

/**
 * Keeps a Next.js app's `.next/cache` between builds — applied to the generated
 * "Build" step at BUILD time, never stored (the `slim-image.ts` reasoning).
 *
 * `next build` reuses what it finds in `.next/cache` (the webpack/Turbopack
 * build cache, optimized images, fetch cache) and starts cold without it. A job
 * container is thrown away after every build, so the folder is always empty.
 * The project's dependency-cache volume survives between builds, so the cache
 * lives there:
 *
 *   /ibrahim-cache/next/<app folder>/
 *     b-<branch>     a FILE naming the version that branch last built with
 *     v-<run id>/    one build's cache
 *
 * **Per branch, falling back to the default branch** (the Vercel model): a
 * feature branch starts from its own last build, else from the default
 * branch's, so one branch's work never churns another's cache.
 *
 * **Never shared while in use.** A build COPIES the version it starts from into
 * its own `v-<run id>` and links `.next/cache` to that copy (`next build` cleans
 * its dist folder EXCEPT `cache`, so the link survives the build). Two builds of
 * one project at once each write their own folder. Only a build that SUCCEEDED
 * publishes, by rewriting its branch's pointer file through a rename — atomic,
 * and a file, because renaming onto a directory moves INTO it rather than
 * replacing it. The last build to finish wins, which is the newest cache anyway.
 * A failed build's copy is deleted; one a killed container left behind is
 * swept once it is 6 hours old and no pointer names it, along with the pointers
 * of branches nobody has built for 14 days (never the default branch's).
 *
 * Inherits every rule of that volume (`dockerhost.ts` → `dependencyCache`):
 *  - one per PROJECT, never shared wider;
 *  - a pull-request build's `/ibrahim-cache` is the container's own, thrown
 *    away with it; it reads its starting version from the read-only seed mount
 *    (only the one version it needs, never every branch's), so code nobody
 *    reviewed never writes the cache a release build reads;
 *  - an image that runs as non-root has no `/ibrahim-cache`, and the step
 *    checks for a writable folder rather than assuming one.
 *
 * Detected in the shell (a `"next"` dependency in the app's package.json), so a
 * Build step that is not a Next.js app is left exactly as it was. The cache
 * never reaches an image: the generated `.dockerignore` excludes `.next/cache`
 * in every folder. It is capped, because the webpack cache only grows.
 */

export const NEXT_CACHE_MARK = '# IBRAHIM_NEXT_CACHE'
/** a version bigger than this is not reused — one cold build, then warm again */
export const NEXT_CACHE_MAX_MB = 2048

/** `cd <dir> && …` → `<dir>`; the generator's prefix, '' at the root */
function buildDir(run: string): string {
  return /^cd ([^\s;&|'"`$]+) && /.exec(run)?.[1]?.replace(/\/+$/, '') ?? ''
}

/**
 * A branch name as a file name — the same rule the shell applies to
 * `$IBRAHIM_BRANCH` (`tr -c 'A-Za-z0-9._-' '_' | cut -c1-80`), so the default
 * branch baked in here and the one read at run time name the same pointer.
 */
export function branchKey(branch: string): string {
  return branch.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80)
}

export interface NextCacheOptions {
  /** the branch a branch with no cache of its own starts from */
  defaultBranch?: string | null
  /** the project's cache volume, as the job sees it */
  root?: string
  /** a pull request's read-only copy of it */
  seed?: string
  /** a build without cache: start from nothing, still keep what this build makes */
  fresh?: boolean
}

/** The Build step's `run` with `.next/cache` kept per branch, or null when it already is. */
export function nextCacheRun(run: string, opts: NextCacheOptions = {}): string | null {
  if (run.includes(NEXT_CACHE_MARK)) return null
  const root = opts.root ?? DEP_CACHE_DIR
  const seed = opts.seed ?? DEP_CACHE_SEED_DIR
  const def = branchKey(opts.defaultBranch?.trim() || 'main') || 'main'
  const sub = buildDir(run)
  const dir = sub || '.'
  const key = sub ? sub.replace(/[^A-Za-z0-9._-]/g, '_') : '_root'
  const link = `${dir}/.next/cache`
  const lines = [
    NEXT_CACHE_MARK,
    `ibr_nc=''`,
    `if [ -d '${root}' ] && [ -w '${root}' ] && grep -q '"next"' '${dir}/package.json' 2>/dev/null; then`,
    `  ibr_nd='${root}/next/${key}'`,
    `  ibr_nb=$(printf '%s' "\${IBRAHIM_BRANCH:-}" | tr -c 'A-Za-z0-9._-' '_' | cut -c1-80)`,
    `  [ -n "$ibr_nb" ] || ibr_nb='${def}'`,
    `  ibr_nv="v-\${IBRAHIM_RUN_ID:-$$}"`,
    `  mkdir -p "$ibr_nd"`,
    // a branch nobody has built for 14 days lets go of its version; the default branch never does
    `  find "$ibr_nd" -maxdepth 1 -type f -name 'b-*' ! -name 'b-${def}' -mtime +14 -exec rm -f {} + 2>/dev/null`,
    // versions no pointer names, 6 hours old: a failed or killed build's leftovers, or a replaced one
    `  for ibr_v in "$ibr_nd"/v-*; do [ -d "$ibr_v" ] || continue; ibr_n=\${ibr_v##*/}; if ! cat "$ibr_nd"/b-* 2>/dev/null | grep -qx "$ibr_n" && [ -n "$(find "$ibr_v" -maxdepth 0 -mmin +360)" ]; then rm -rf "$ibr_v"; fi; done`,
    `  ibr_from=''`,
    ...(opts.fresh
      ? [`  echo "next build cache: not read — a build without cache; this build's cache replaces it"`]
      : [
          `  for ibr_c in "$ibr_nd b-$ibr_nb" "$ibr_nd b-${def}" "${seed}/next/${key} b-$ibr_nb" "${seed}/next/${key} b-${def}"; do`,
          `    ibr_cd=\${ibr_c% *}; ibr_cp=\${ibr_c##* }; ibr_cv=$(cat "$ibr_cd/$ibr_cp" 2>/dev/null)`,
          `    if [ -n "$ibr_cv" ] && [ -d "$ibr_cd/$ibr_cv" ]; then ibr_from="$ibr_cd/$ibr_cv"; ibr_fromb=\${ibr_cp#b-}; break; fi`,
          `  done`,
        ]),
    `  rm -rf "$ibr_nd/$ibr_nv"`,
    `  if [ -n "$ibr_from" ] && [ "$(du -sm "$ibr_from" 2>/dev/null | cut -f1)" -gt ${NEXT_CACHE_MAX_MB} ]; then echo "next build cache: the last one is over ${NEXT_CACHE_MAX_MB} MB, starting it again"; ibr_from=''; fi`,
    `  if [ -n "$ibr_from" ] && cp -a "$ibr_from" "$ibr_nd/$ibr_nv" 2>/dev/null; then`,
    `    if [ "$ibr_fromb" = "$ibr_nb" ]; then echo "next build cache: reusing this branch's last .next/cache"; else echo "next build cache: no cache for this branch yet — starting from ${def}'s"; fi`,
    `  else rm -rf "$ibr_nd/$ibr_nv"; mkdir -p "$ibr_nd/$ibr_nv"; ${opts.fresh ? ':' : 'echo "next build cache: empty — this build fills it for the next one"'}; fi`,
    `  if mkdir -p '${dir}/.next' && rm -rf '${link}' && ln -s "$ibr_nd/$ibr_nv" '${link}'; then ibr_nc="$ibr_nd/$ibr_nv"; else rm -rf "$ibr_nd/$ibr_nv"; echo "next build cache: skipped — could not link .next/cache"; fi`,
    `fi`,
    // the build itself, unchanged, in a subshell so its \`cd\` and \`exit\` stay its own
    `if (`,
    run,
    `); then ibr_status=0; else ibr_status=$?; fi`,
    `if [ -n "$ibr_nc" ]; then`,
    `  rm -f '${link}'`,
    `  if [ "$ibr_status" -eq 0 ] && printf '%s\\n' "$ibr_nv" > "$ibr_nd/.p-$ibr_nv" && mv -f "$ibr_nd/.p-$ibr_nv" "$ibr_nd/b-$ibr_nb"; then echo "next build cache: kept for the next build of $ibr_nb"; else rm -rf "$ibr_nc" "$ibr_nd/.p-$ibr_nv"; fi`,
    `fi`,
    `exit "$ibr_status"`,
  ]
  return lines.join('\n')
}

/** Every unplaced job's generated Build step, given the `.next/cache` prelude. */
export function keepNextBuildCache(def: PipelineDef, opts: { defaultBranch?: string | null; fresh?: boolean } = {}): PipelineDef {
  if (!config.PIPELINE_NEXT_BUILD_CACHE || !config.PIPELINE_DEP_CACHE) return def
  let changed = false
  const jobs = def.jobs.map((job) => {
    // a placed job's approval is pinned to a hash of exactly what it runs, and
    // it has no dependency cache to point into
    if (job.placement) return job
    const steps = job.steps.map((step) => {
      if (step.name !== BUILD_STEP_NAME || typeof step.run !== 'string') return step
      const run = nextCacheRun(step.run, { defaultBranch: opts.defaultBranch, fresh: opts.fresh })
      if (run === null) return step
      changed = true
      return { ...step, run }
    })
    return { ...job, steps }
  })
  return changed ? { ...def, jobs } : def
}
