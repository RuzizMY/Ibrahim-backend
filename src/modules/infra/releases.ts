import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign as edSign, verify as edVerify } from 'node:crypto'
import { readFile, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { config } from '../../config.js'
import { AppError, errors } from '../../lib/errors.js'
import { getObjectBuffer, listPrefixes, objectExists, putObject, s3Configured, signedGetUrl } from '../../lib/storage.js'
import { vault } from '../../lib/vault.js'
import { canonicalJson } from './protocol.js'

/**
 * DATADOG_IMPLT_2 O5 — agent release artifacts.
 *
 * Layout in object storage:
 *
 *   agent-releases/<version>/ibrahim-agent-<os>-<arch>[.exe]
 *   agent-releases/<version>/manifest.json   { version, createdAt, artifacts: [{ os, arch, file, sha256, size }] }
 *   agent-releases/<version>/manifest.sig    ed25519:<base64url> over canonicalJson(manifest)
 *
 * The manifest is signed by a DEPLOYMENT-wide release key, not by a workspace's command
 * key. Command keys are per workspace (PLAN_2 §2.2) while a release is one set of bytes
 * every workspace installs, so no workspace key can vouch for it — and keeping the two
 * apart is the point: the envelope signature says "this workspace asked for an upgrade",
 * the manifest signature says "this binary is a release". A leaked command key alone
 * cannot name an arbitrary binary, and a replaced object in storage fails the manifest.
 *
 * Releases are immutable: publishing a version that already exists is refused.
 */

export const RELEASE_PREFIX = 'agent-releases/'
export const RELEASE_OS = ['linux', 'darwin', 'windows'] as const
export const RELEASE_ARCH = ['amd64', 'arm64'] as const
export type ReleaseOs = (typeof RELEASE_OS)[number]
export type ReleaseArch = (typeof RELEASE_ARCH)[number]

const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/
const ARTIFACT_RE = /^ibrahim-agent-(linux|darwin|windows)-(amd64|arm64)(\.exe)?$/
/** a manifest is a few hundred bytes; anything past this is not one */
const MANIFEST_MAX_BYTES = 64 * 1024

export const releaseArtifactSchema = z
  .object({
    os: z.enum(RELEASE_OS),
    arch: z.enum(RELEASE_ARCH),
    file: z.string().regex(ARTIFACT_RE),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    size: z.number().int().min(1).max(512 * 1024 * 1024),
  })
  .strict()
export type ReleaseArtifact = z.infer<typeof releaseArtifactSchema>

export const releaseManifestSchema = z
  .object({
    version: z.string().regex(VERSION_RE),
    createdAt: z.string().max(40),
    artifacts: z.array(releaseArtifactSchema).min(1).max(20),
  })
  .strict()
export type ReleaseManifest = z.infer<typeof releaseManifestSchema>

export const releaseKey = (version: string, file: string): string => `${RELEASE_PREFIX}${version}/${file}`

// ---- versions -------------------------------------------------------------------------------

/** `2.5.0-go` → [2, 5, 0]. Null for anything that does not start with three numbers. */
export function parseVersion(v: string | null | undefined): [number, number, number] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v ?? '')
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

/** Numeric major.minor.patch order; an unparseable version sorts below every real one. */
export function compareVersions(a: string | null | undefined, b: string | null | undefined): number {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  if (!pa || !pb) return pa ? 1 : pb ? -1 : 0
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i]! - pb[i]!
  return 0
}

export const versionAtLeast = (v: string | null | undefined, min: string): boolean =>
  parseVersion(v) !== null && compareVersions(v, min) >= 0

// ---- release signing key ----------------------------------------------------------------------

/** The vault row key for the deployment-wide keypair, under the nil owner. */
const NIL_ID = '00000000-0000-0000-0000-000000000000'
const RELEASE_SIGNING_KEY = 'agent_release_signing_keypair'

interface SigningKeys {
  privateKey: string
  publicKey: string
}

let cachedPublicKey: { pem: string; at: number } | null = null

/**
 * Lazily created like the workspace command keys, with the same re-read after the upsert so
 * two processes creating it at once still agree on one pair.
 */
async function releaseSigningKeys(): Promise<SigningKeys> {
  const existing = await vault.get('platform', NIL_ID, RELEASE_SIGNING_KEY)
  if (existing) return JSON.parse(existing) as SigningKeys
  const pair = generateKeyPairSync('ed25519')
  const keys: SigningKeys = {
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  }
  await vault.put(NIL_ID, 'platform', NIL_ID, RELEASE_SIGNING_KEY, JSON.stringify(keys))
  const settled = await vault.get('platform', NIL_ID, RELEASE_SIGNING_KEY)
  return settled ? (JSON.parse(settled) as SigningKeys) : keys
}

/** Served to agents beside the command key; cached briefly because every upgrade asks for it. */
export async function releasePublicKey(): Promise<string> {
  if (cachedPublicKey && Date.now() - cachedPublicKey.at < 60_000) return cachedPublicKey.pem
  const pem = (await releaseSigningKeys()).publicKey
  cachedPublicKey = { pem, at: Date.now() }
  return pem
}

/** Sign with this plane's release key — the publish script's path, and the test suite's. */
export async function signReleaseManifest(manifest: ReleaseManifest): Promise<string> {
  return signManifest(manifest, (await releaseSigningKeys()).privateKey)
}

export function signManifest(manifest: ReleaseManifest, privateKeyPem: string): string {
  const sig = edSign(null, Buffer.from(canonicalJson(manifest), 'utf8'), createPrivateKey(privateKeyPem))
  return `ed25519:${sig.toString('base64url')}`
}

export function verifyManifest(manifest: ReleaseManifest, signature: string, publicKeyPem: string): boolean {
  if (!signature.startsWith('ed25519:')) return false
  try {
    return edVerify(
      null,
      Buffer.from(canonicalJson(manifest), 'utf8'),
      createPublicKey(publicKeyPem),
      Buffer.from(signature.slice('ed25519:'.length), 'base64url'),
    )
  } catch {
    return false
  }
}

// ---- reading releases ---------------------------------------------------------------------------

export interface AgentReleaseListing {
  version: string
  createdAt: string | null
  artifacts: ReleaseArtifact[]
  /** false = do not offer it: unsigned, tampered, or unreadable. `problem` says which. */
  verified: boolean
  problem: string | null
}

interface LoadedRelease {
  manifest: ReleaseManifest
  signature: string
}

async function readRelease(version: string): Promise<LoadedRelease> {
  const rawManifest = await getObjectBuffer(releaseKey(version, 'manifest.json'), MANIFEST_MAX_BYTES)
  if (!rawManifest) throw errors.notFound('agent release', version)
  const rawSig = await getObjectBuffer(releaseKey(version, 'manifest.sig'), 1024)
  if (!rawSig) throw new AppError('release_unsigned', `agent release ${version} has no manifest.sig`, 409)
  let parsed: unknown
  try {
    parsed = JSON.parse(rawManifest.toString('utf8'))
  } catch {
    throw new AppError('release_manifest_invalid', `agent release ${version} manifest is not JSON`, 409)
  }
  const result = releaseManifestSchema.safeParse(parsed)
  if (!result.success) {
    throw new AppError('release_manifest_invalid', `agent release ${version} manifest: ${result.error.issues[0]?.message}`, 409)
  }
  // the directory name is what an admin picked; the manifest is what was signed — they must agree
  if (result.data.version !== version) {
    throw new AppError('release_manifest_invalid', `manifest names ${result.data.version}, stored under ${version}`, 409)
  }
  return { manifest: result.data, signature: rawSig.toString('utf8').trim() }
}

/**
 * A release that is present but cannot be verified is still LISTED, with the reason — an
 * operator who published one and cannot see it would otherwise have nothing to go on.
 */
export async function listAgentReleases(limit = 50): Promise<AgentReleaseListing[]> {
  if (!s3Configured()) return []
  let prefixes: string[]
  try {
    prefixes = await listPrefixes(RELEASE_PREFIX)
  } catch (err) {
    const name = (err as { name?: string }).name
    if (name === 'NoSuchBucket') return []
    throw err
  }
  const versions = prefixes
    .map((p) => p.slice(RELEASE_PREFIX.length).replace(/\/$/, ''))
    .filter((v) => VERSION_RE.test(v))
    .sort((a, b) => compareVersions(b, a) || b.localeCompare(a))
    .slice(0, limit)
  const pub = await releasePublicKey()
  return Promise.all(
    versions.map(async (version): Promise<AgentReleaseListing> => {
      try {
        const { manifest, signature } = await readRelease(version)
        const verified = verifyManifest(manifest, signature, pub)
        return {
          version,
          createdAt: manifest.createdAt,
          artifacts: manifest.artifacts,
          verified,
          problem: verified ? null : 'manifest signature does not verify against this plane’s release key',
        }
      } catch (err) {
        return { version, createdAt: null, artifacts: [], verified: false, problem: (err as Error).message }
      }
    }),
  )
}

/** A release fit to roll out: present, well-formed and signed by this plane. Throws otherwise. */
export async function loadVerifiedRelease(version: string): Promise<LoadedRelease> {
  if (!s3Configured()) throw new AppError('s3_not_configured', 'Agent releases live in object storage, which is not configured', 503)
  const release = await readRelease(version)
  if (!verifyManifest(release.manifest, release.signature, await releasePublicKey())) {
    throw new AppError('release_unverified', `agent release ${version} is not signed by this plane’s release key`, 409)
  }
  return release
}

export const artifactFor = (manifest: ReleaseManifest, os: string, arch: string): ReleaseArtifact | null =>
  manifest.artifacts.find((a) => a.os === os && a.arch === arch) ?? null

/**
 * Params for one node's `agent-upgrade`. The manifest travels as the exact string that was
 * signed, so the agent verifies bytes rather than re-serializing JSON it did not write.
 */
export async function upgradeParams(
  release: LoadedRelease,
  os: string,
  arch: string,
  timeoutSeconds: number,
): Promise<Record<string, unknown>> {
  const artifact = artifactFor(release.manifest, os, arch)
  if (!artifact) throw new AppError('release_missing_target', `release ${release.manifest.version} has no ${os}/${arch} binary`, 409)
  return {
    version: release.manifest.version,
    os: artifact.os,
    arch: artifact.arch,
    url: await signedGetUrl(releaseKey(release.manifest.version, artifact.file), {
      expiresIn: config.AGENT_RELEASE_URL_TTL_SECONDS,
      contentType: 'application/octet-stream',
    }),
    sha256: artifact.sha256,
    size: artifact.size,
    manifest: canonicalJson(release.manifest),
    manifestSignature: release.signature,
    timeoutSeconds,
  }
}

// ---- one-line installers --------------------------------------------------------------------------

/**
 * `install.sh` / `install.ps1` from `agent-go/install/`, published beside a release's
 * binaries. They are NOT in the manifest — agents already in the field verify that exact
 * shape and a new key would break them — so they carry their own signed index, written by
 * the same release key: `installers.json` + `installers.sig`. A script whose bytes do not
 * match the signed index is never served, so a replaced object in storage cannot turn
 * `curl | sh` into somebody else's program.
 */
export const INSTALLER_FILES = ['install.sh', 'install.ps1'] as const
export type InstallerFile = (typeof INSTALLER_FILES)[number]

const installerIndexSchema = z
  .object({
    version: z.string().regex(VERSION_RE),
    files: z.array(z.object({ file: z.enum(INSTALLER_FILES), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).max(4),
  })
  .strict()
type InstallerIndex = z.infer<typeof installerIndexSchema>

const signDoc = (doc: unknown, privateKeyPem: string): string =>
  `ed25519:${edSign(null, Buffer.from(canonicalJson(doc), 'utf8'), createPrivateKey(privateKeyPem)).toString('base64url')}`

function verifyDoc(doc: unknown, signature: string, publicKeyPem: string): boolean {
  if (!signature.startsWith('ed25519:')) return false
  try {
    return edVerify(null, Buffer.from(canonicalJson(doc), 'utf8'), createPublicKey(publicKeyPem), Buffer.from(signature.slice(8), 'base64url'))
  } catch {
    return false
  }
}

/**
 * Upload the installer scripts in `distDir` into release `version`. Separate from
 * `publishAgentRelease` so a release published before installers existed can gain them
 * (`npm run agent:release -- <dist> --installers-only`) — binaries stay immutable, the
 * scripts are replaced together with their signed index.
 */
export async function publishAgentInstallers(distDir: string, version: string): Promise<InstallerIndex | null> {
  const files: InstallerIndex['files'] = []
  for (const file of INSTALLER_FILES) {
    const bytes = await readFile(path.join(distDir, file)).catch(() => null)
    if (!bytes) continue
    await putObject(releaseKey(version, file), bytes, file.endsWith('.sh') ? 'text/x-shellscript' : 'text/plain')
    files.push({ file, sha256: sha256Of(bytes) })
  }
  if (files.length === 0) return null
  const index = installerIndexSchema.parse({ version, files })
  const sig = signDoc(index, (await releaseSigningKeys()).privateKey)
  await putObject(releaseKey(version, 'installers.sig'), Buffer.from(`${sig}\n`), 'text/plain')
  await putObject(releaseKey(version, 'installers.json'), Buffer.from(`${JSON.stringify(index, null, 2)}\n`), 'application/json')
  return index
}

/** The verified script bytes of release `version`, or null when it has none (or they do not verify). */
export async function loadInstaller(version: string, file: InstallerFile): Promise<Buffer | null> {
  const rawIndex = await getObjectBuffer(releaseKey(version, 'installers.json'), MANIFEST_MAX_BYTES)
  const rawSig = await getObjectBuffer(releaseKey(version, 'installers.sig'), 1024)
  if (!rawIndex || !rawSig) return null
  let index: InstallerIndex
  try {
    index = installerIndexSchema.parse(JSON.parse(rawIndex.toString('utf8')))
  } catch {
    return null
  }
  if (index.version !== version || !verifyDoc(index, rawSig.toString('utf8').trim(), await releasePublicKey())) return null
  const entry = index.files.find((f) => f.file === file)
  if (!entry) return null
  const bytes = await getObjectBuffer(releaseKey(version, file), 1024 * 1024)
  return bytes && sha256Of(bytes) === entry.sha256 ? bytes : null
}

// ---- publishing ---------------------------------------------------------------------------------

const sha256Of = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex')

export interface PublishResult {
  version: string
  manifest: ReleaseManifest
  signature: string
  installers: InstallerIndex | null
}

/**
 * Upload `agent-go/build.sh` output as a release. Run by an operator with the plane's own
 * environment (`npm run agent:release -- <dist dir>`), because signing needs the vault — the
 * build machine never holds the release key.
 */
export async function publishAgentRelease(distDir: string, opts: { version?: string } = {}): Promise<PublishResult> {
  const version = (opts.version ?? (await readFile(path.join(distDir, 'VERSION'), 'utf8'))).trim()
  if (!VERSION_RE.test(version)) throw new Error(`"${version}" is not a release version (expected e.g. 2.5.0-go)`)
  if (await objectExists(releaseKey(version, 'manifest.json'))) {
    throw new Error(`agent release ${version} already exists — releases are immutable, bump the version`)
  }

  const files = (await readdir(distDir)).filter((f) => ARTIFACT_RE.test(f)).sort()
  if (files.length === 0) throw new Error(`no ibrahim-agent-<os>-<arch> binaries in ${distDir}`)

  const artifacts: ReleaseArtifact[] = []
  for (const file of files) {
    const full = path.join(distDir, file)
    if (!(await stat(full)).isFile()) continue
    const bytes = await readFile(full)
    const [, os, arch] = ARTIFACT_RE.exec(file)!
    // binaries go up before the manifest: a manifest naming an object that is not there yet
    // would be a release whose first stage fails on download
    await putObject(releaseKey(version, file), bytes, 'application/octet-stream')
    artifacts.push({ os: os as ReleaseOs, arch: arch as ReleaseArch, file, sha256: sha256Of(bytes), size: bytes.length })
  }

  const manifest = releaseManifestSchema.parse({ version, createdAt: new Date().toISOString(), artifacts })
  const signature = await signReleaseManifest(manifest)
  await putObject(releaseKey(version, 'manifest.sig'), Buffer.from(`${signature}\n`), 'text/plain')
  await putObject(releaseKey(version, 'manifest.json'), Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`), 'application/json')
  const installers = await publishAgentInstallers(distDir, version)
  return { version, manifest, signature, installers }
}
