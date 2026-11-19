import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import { config } from '../../config.js'
import { AppError } from '../../lib/errors.js'
import { getObjectStream, s3Configured } from '../../lib/storage.js'
import {
  INSTALLER_FILES,
  RELEASE_ARCH,
  RELEASE_OS,
  artifactFor,
  compareVersions,
  listAgentReleases,
  loadInstaller,
  releaseKey,
  type InstallerFile,
  type ReleaseArtifact,
} from './releases.js'

/**
 * The one-line agent installer:
 *
 *   curl -fsSL <plane>/api/v1/agent/install.sh | sudo sh -s -- --url <plane>/api/v1 --join-token …
 *   & ([scriptblock]::Create((irm <plane>/api/v1/agent/install.ps1))) -Url <plane>/api/v1 -JoinToken …
 *
 * Every route here is PUBLIC — a host that has not enrolled has no credential to present,
 * and that is the whole point. What makes that safe is what they serve: the binaries and
 * scripts are the same bytes for every workspace, nothing here reads or writes a row, and
 * the join token (the only secret in the journey) is never sent to these routes — it goes
 * from the copied command straight to `ibrahim-agent install` → `/infra/agent/register`.
 *
 * Source of truth, in order:
 *   1. the newest release in object storage whose manifest verifies against this plane's
 *      release key (`npm run agent:release`) — scripts additionally need their own signed
 *      index (`releases.ts` → `loadInstaller`)
 *   2. `AGENT_DIST_DIR` — a local `agent-go/dist`, for a plane without object storage
 *
 * The binary is STREAMED through the plane rather than redirected to a presigned URL: the
 * bucket is often an internal MinIO the host cannot reach, while the plane by definition is
 * reachable from any host that is about to enroll with it.
 */

const LATEST_CACHE_MS = 60_000
const ARTIFACT_NAME = (os: string, arch: string) => `ibrahim-agent-${os}-${arch}${os === 'windows' ? '.exe' : ''}`

interface Resolved {
  version: string
  artifact: ReleaseArtifact
  source: 's3' | 'dir'
}

const platformQuery = z.object({
  os: z.enum(RELEASE_OS),
  arch: z.enum(RELEASE_ARCH),
  version: z
    .string()
    .regex(/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/)
    .optional(),
})

// ---- object storage ------------------------------------------------------------------------

let s3Cache: { at: number; releases: Awaited<ReturnType<typeof listAgentReleases>> } | null = null

async function verifiedReleases() {
  if (!s3Configured()) return []
  if (s3Cache && Date.now() - s3Cache.at < LATEST_CACHE_MS) return s3Cache.releases
  // newest first; unverified ones are listed by the helper but never installed
  const releases = (await listAgentReleases(20).catch(() => [])).filter((r) => r.verified)
  s3Cache = { at: Date.now(), releases }
  return releases
}

// ---- local dist dir ------------------------------------------------------------------------

const dirHashes = new Map<string, { mtimeMs: number; size: number; sha256: string }>()

async function fromDir(os: string, arch: string, version?: string): Promise<Resolved | null> {
  if (!config.AGENT_DIST_DIR) return null
  const dir = path.resolve(config.AGENT_DIST_DIR)
  const dirVersion = (await readFile(path.join(dir, 'VERSION'), 'utf8').catch(() => '')).trim()
  if (!dirVersion || (version && version !== dirVersion)) return null
  const file = ARTIFACT_NAME(os, arch)
  const full = path.join(dir, file)
  const st = await stat(full).catch(() => null)
  if (!st?.isFile()) return null
  let cached = dirHashes.get(full)
  if (!cached || cached.mtimeMs !== st.mtimeMs || cached.size !== st.size) {
    const sha256 = createHash('sha256').update(await readFile(full)).digest('hex')
    cached = { mtimeMs: st.mtimeMs, size: st.size, sha256 }
    dirHashes.set(full, cached)
  }
  return {
    version: dirVersion,
    source: 'dir',
    artifact: { os: os as ReleaseArtifact['os'], arch: arch as ReleaseArtifact['arch'], file, sha256: cached.sha256, size: st.size },
  }
}

// ---- resolution ----------------------------------------------------------------------------

async function resolve(os: string, arch: string, version?: string): Promise<Resolved> {
  for (const r of await verifiedReleases()) {
    if (version && r.version !== version) continue
    const artifact = artifactFor({ version: r.version, createdAt: r.createdAt ?? '', artifacts: r.artifacts }, os, arch)
    if (artifact) return { version: r.version, artifact, source: 's3' }
    if (version) break
  }
  const local = await fromDir(os, arch, version)
  if (local) return local
  throw new AppError(
    'agent_release_unavailable',
    version
      ? `No ibrahim-agent ${version} build for ${os}/${arch} on this plane`
      : `No ibrahim-agent build for ${os}/${arch} on this plane — publish one with \`npm run agent:release -- ../agent-go/dist\` or set AGENT_DIST_DIR`,
    404,
  )
}

async function resolveInstaller(file: InstallerFile): Promise<Buffer> {
  for (const r of await verifiedReleases()) {
    const bytes = await loadInstaller(r.version, file).catch(() => null)
    if (bytes) return bytes
  }
  if (config.AGENT_DIST_DIR) {
    const local = await readFile(path.join(path.resolve(config.AGENT_DIST_DIR), file)).catch(() => null)
    if (local) return local
  }
  throw new AppError(
    'agent_installer_unavailable',
    `No ${file} on this plane — publish a release with \`npm run agent:release -- ../agent-go/dist\` (or \`--installers-only\` for an existing one)`,
    404,
  )
}

/** newest of the two sources wins when both exist — a dev dist ahead of S3 is the point of it */
async function resolveNewest(os: string, arch: string, version?: string): Promise<Resolved> {
  if (version) return resolve(os, arch, version)
  const [s3, local] = await Promise.all([resolve(os, arch).catch(() => null), fromDir(os, arch)])
  if (s3 && local) return compareVersions(local.version, s3.version) > 0 ? local : s3
  const pick = s3 ?? local
  if (pick) return pick
  return resolve(os, arch) // throws the explanatory 404
}

// ---- routes --------------------------------------------------------------------------------

/** A script error must still be a script: `curl -f` fails, and `sh` would run a JSON body. */
function textError(reply: FastifyReply, err: unknown) {
  const status = err instanceof AppError ? err.statusCode : 500
  const message = err instanceof AppError ? err.message : 'agent installer unavailable'
  return reply.status(status).type('text/plain; charset=utf-8').send(`${message}\n`)
}

export async function agentInstallRoutes(app: FastifyInstance): Promise<void> {
  const limited = { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }

  for (const file of INSTALLER_FILES) {
    app.get(`/agent/${file}`, limited, async (_req, reply) => {
      try {
        const bytes = await resolveInstaller(file)
        return reply
          .header('cache-control', 'no-cache')
          .type(file.endsWith('.sh') ? 'text/x-shellscript; charset=utf-8' : 'text/plain; charset=utf-8')
          .send(bytes)
      } catch (err) {
        return textError(reply, err)
      }
    })
  }

  // "<version> <sha256> <size>" — one line so install.sh needs no jq
  app.get('/agent/latest', limited, async (req, reply) => {
    const parsed = platformQuery.safeParse(req.query)
    if (!parsed.success) {
      return reply.status(400).type('text/plain').send(`os must be one of ${RELEASE_OS.join('|')} and arch one of ${RELEASE_ARCH.join('|')}\n`)
    }
    try {
      const r = await resolveNewest(parsed.data.os, parsed.data.arch, parsed.data.version)
      return reply.header('cache-control', 'no-cache').type('text/plain').send(`${r.version} ${r.artifact.sha256} ${r.artifact.size}\n`)
    } catch (err) {
      return textError(reply, err)
    }
  })

  // the binary itself; the installer checks it against /agent/latest's sha256
  app.get('/agent/download/:os/:arch', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    const parsed = platformQuery.safeParse({ ...(req.params as object), ...(req.query as object) })
    if (!parsed.success) return reply.status(400).type('text/plain').send('unknown os/arch\n')
    try {
      const r = await resolveNewest(parsed.data.os, parsed.data.arch, parsed.data.version)
      const body =
        r.source === 's3'
          ? await getObjectStream(releaseKey(r.version, r.artifact.file))
          : createReadStream(path.join(path.resolve(config.AGENT_DIST_DIR), r.artifact.file))
      return reply
        .header('content-length', String(r.artifact.size))
        .header('content-disposition', `attachment; filename="${r.artifact.file}"`)
        .header('x-ibrahim-agent-version', r.version)
        .header('x-ibrahim-agent-sha256', r.artifact.sha256)
        .header('cache-control', 'public, max-age=300')
        .type('application/octet-stream')
        .send(body)
    } catch (err) {
      return textError(reply, err)
    }
  })

  // what the Add data wizard shows above the command; a plane with nothing to install says so
  app.get('/agent/installer-status', limited, async () => {
    const out: { os: string; arch: string; version: string | null }[] = []
    for (const os of RELEASE_OS)
      for (const arch of RELEASE_ARCH) {
        const r = await resolveNewest(os, arch).catch(() => null)
        out.push({ os, arch, version: r?.version ?? null })
      }
    const scripts = await Promise.all(INSTALLER_FILES.map((f) => resolveInstaller(f).then(() => f).catch(() => null)))
    return { builds: out, installers: scripts.filter((f): f is InstallerFile => f !== null) }
  })
}

/** test seam */
export const __resetInstallCache = (): void => {
  s3Cache = null
  dirHashes.clear()
}
