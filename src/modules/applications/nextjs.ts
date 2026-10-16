import type { AppConfig, AppDetected } from './schemas.js'

/**
 * Next.js `output: 'standalone'`.
 *
 * `next build` then writes `.next/standalone/` — a `server.js` plus only the
 * `node_modules` files the server actually imports — and a deployment needs
 * nothing else. Run with `next start` instead, the build is ignored: Next warns
 * that the two do not go together, and the image carries the whole dependency
 * tree the trace was there to drop.
 *
 * Three things the standalone folder does not do by itself, and so this file
 * does on its behalf:
 *
 *  - `.next/static` and `public/` are NOT copied into it. Next leaves that to a
 *    CDN or the operator, and a server without them answers every asset with 404.
 *  - `server.js` binds to `$HOSTNAME`. Docker sets that to the container id, so
 *    the server listens on the container's own address and a probe of the pod IP
 *    from the platform meets a refused connection. The entry point we write sets
 *    it to `0.0.0.0` before the server reads it.
 *  - in a monorepo the server is not at the folder's top: Next mirrors the path
 *    from the tracing root (`.next/standalone/apps/web/server.js`). The entry
 *    point names the one the build actually wrote, so nothing downstream needs
 *    to know the layout.
 *
 * Everything is gathered into ONE folder at the checkout root, so the generated
 * Dockerfile copies one path and a host-run release ships one path, whatever the
 * root directory.
 */

/** The folder the build job assembles, at the checkout root. */
export const STANDALONE_DIR = 'ibrahim-standalone'
/** The entry point written into it: sets the bind address, then loads Next's `server.js`. */
export const STANDALONE_ENTRY = 'ibrahim-server.js'
/** The name of the build step; also how a stored pipeline is recognised as already having it. */
export const STANDALONE_STEP_NAME = 'Prepare standalone server'

export const NEXT_CONFIG_FILES = ['next.config.js', 'next.config.mjs', 'next.config.ts', 'next.config.cjs'] as const

/**
 * Whether a `next.config.*` sets `output: 'standalone'`. Comments are removed
 * first, because a commented-out line is the most common way the setting is
 * switched off. A value computed at build time (`output: process.env.X`) is not
 * read as standalone: the build job may not have the variable, and the step
 * that follows would fail looking for a folder the build never wrote.
 */
export function readsStandalone(configText: string | null | undefined): boolean {
  if (!configText) return false
  const code = configText.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
  return /\boutput\s*:\s*(['"`])standalone\1/.test(code)
}

/**
 * A start command that means "run Next's own server": what detection proposes,
 * or the same written by hand (`next start -p 3003`). Anything else — a custom
 * `node server.js` — is the operator's server and is left alone, standalone or not.
 */
const NEXT_DEFAULT_START = /^(?:(?:npm|pnpm|yarn|bun)(?:\s+run)?\s+start|(?:npx\s+|pnpm\s+exec\s+)?next\s+start)(?:\s|$)/

/** The one answer to "does this application run as a Next standalone server". */
export function nextStandaloneOf(
  detected: Pick<AppDetected, 'framework'> & { nextStandalone?: unknown } | null | undefined,
  cfg: Pick<AppConfig, 'startCommand'>,
): boolean {
  if (detected?.framework !== 'nextjs' || detected.nextStandalone !== true) return false
  const start = cfg.startCommand?.trim()
  return !start || NEXT_DEFAULT_START.test(start)
}

/** POSIX single-quote. */
const shq = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`

/**
 * The build-job step that assembles {@link STANDALONE_DIR}. Runs after the
 * build, from the checkout root.
 *
 * `forImage` also re-includes the folder in a `.dockerignore` the repository may
 * have: one written for a Next app usually excludes `.next` and often
 * `**\/node_modules`, which would strip the traced dependencies out of the build
 * context. The edit is to the job's own copy of the checkout and is never
 * committed anywhere.
 */
export function standaloneStepRun(rootDir: string, opts: { forImage: boolean }): string {
  const sub = rootDir.replace(/^\/+|\/+$/g, '')
  const root = sub ? `${sub}/` : ''
  return [
    'set -e',
    `src=${shq(`${root}.next/standalone`)}`,
    // the shallowest server.js outside node_modules — in a monorepo Next mirrors
    // the workspace path, so it is not at the top
    `srv=$(find "$src" -name server.js -not -path '*/node_modules/*' 2>/dev/null | awk -F/ '{ print NF, $0 }' | sort -n | head -n 1 | cut -d' ' -f2-)`,
    'if [ -z "$srv" ]; then',
    `  echo "next.config sets output: 'standalone', but the build wrote no server.js under $src" >&2`,
    '  exit 1',
    'fi',
    `rm -rf ${STANDALONE_DIR} && cp -a "$src" ${STANDALONE_DIR}`,
    'rel=${srv#"$src"/}',
    `app=${STANDALONE_DIR}/$(dirname "$rel")`,
    // not part of the standalone output by design — without them every asset 404s
    `mkdir -p "$app/.next" && cp -a ${shq(`${root}.next/static`)} "$app/.next/static"`,
    `if [ -d ${shq(`${root}public`)} ]; then cp -a ${shq(`${root}public`)} "$app/public"; fi`,
    `printf '%s\\n' "process.env.HOSTNAME = '0.0.0.0'" "require('./$rel')" > ${STANDALONE_DIR}/${STANDALONE_ENTRY}`,
    ...(forImageLines(opts.forImage)),
    `echo "standalone server: $rel"`,
  ].join('\n')
}

const forImageLines = (forImage: boolean): string[] =>
  forImage
    ? [`if [ -f .dockerignore ]; then printf '\\n!%s\\n!%s/**\\n' ${STANDALONE_DIR} ${STANDALONE_DIR} >> .dockerignore; fi`]
    : []
