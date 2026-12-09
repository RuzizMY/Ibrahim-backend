import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import * as tarStream from 'tar-stream'
import { config } from '../../config.js'
import { vault } from '../../lib/vault.js'
import { docker, ensureImage } from './dockerhost.js'

/**
 * PLAN_11 R2 §42 — optional cosign signing of the image a build pushed.
 *
 * The key is workspace-scoped and lives in the vault beside the managed
 * registry credential, NOT in the project's pipeline secrets: pipeline secrets
 * are injected as environment into every job container, and a signing key that
 * every build script can read is not a signing key.
 *
 * Signing is therefore done in its own container, which is handed the key and
 * the registry credential and nothing else. It is skipped — quietly, with a log
 * line — when no key is stored: a workspace that has not opted in must not have
 * its builds start failing.
 */

export const COSIGN_KEY = 'cosign_private_key'
export const COSIGN_PASSWORD = 'cosign_password'
/** not a secret — kept beside the key so people can verify what this workspace signs */
export const COSIGN_PUBLIC_KEY = 'cosign_public_key'

export interface ReleaseSignature {
  tool: 'cosign'
  /** where the key came from — the vault owner, never the key itself */
  keyRef: 'workspace'
  /** the content address that was signed; a tag is not an identity */
  digest: string
  imageRef: string
  /** whether the signature went to a public transparency log */
  tlogUploaded: boolean
  signedAt: string
}

export async function signingConfigured(workspaceId: string): Promise<boolean> {
  const key = await vault.get('workspace', workspaceId, COSIGN_KEY).catch(() => null)
  return Boolean(key)
}

export async function storeSigningKey(workspaceId: string, privateKey: string, password: string | null): Promise<void> {
  // a new private key makes any stored public half wrong; generateSigningKey writes its own after this
  await vault.remove('workspace', workspaceId, COSIGN_PUBLIC_KEY).catch(() => {})
  await vault.put(workspaceId, 'workspace', workspaceId, COSIGN_KEY, privateKey)
  if (password === null) await vault.remove('workspace', workspaceId, COSIGN_PASSWORD).catch(() => {})
  else await vault.put(workspaceId, 'workspace', workspaceId, COSIGN_PASSWORD, password)
}

export async function removeSigningKey(workspaceId: string): Promise<void> {
  await vault.remove('workspace', workspaceId, COSIGN_KEY).catch(() => {})
  await vault.remove('workspace', workspaceId, COSIGN_PASSWORD).catch(() => {})
  await vault.remove('workspace', workspaceId, COSIGN_PUBLIC_KEY).catch(() => {})
}

/** The public half, when the key was generated here (an uploaded key brings none). */
export async function signingPublicKey(workspaceId: string): Promise<string | null> {
  return vault.get('workspace', workspaceId, COSIGN_PUBLIC_KEY).catch(() => null)
}

/**
 * "Create a signing key" — one press instead of installing cosign locally.
 *
 * The pair is made by `cosign generate-key-pair` in the SAME pinned image that signs,
 * so the private key is in exactly the encrypted format the signer reads (cosign does
 * not accept a plain PEM). It runs as the container's own command — no shell, no exec —
 * and the two files are read back out of the stopped container. The password is random,
 * goes to the vault with the key, and is never shown: nobody needs to type it, because
 * only the signer ever opens the key.
 */
export async function generateSigningKey(workspaceId: string): Promise<{ publicKey: string }> {
  const image = config.PIPELINE_COSIGN_IMAGE
  await ensureImage(image)
  const password = randomBytes(32).toString('base64url')
  const container = await docker().createContainer({
    Image: image,
    // the image's own entrypoint IS cosign; only the subcommand is ours
    Cmd: ['generate-key-pair'],
    WorkingDir: '/work',
    Env: [`COSIGN_PASSWORD=${password}`, 'HOME=/work'],
    NetworkDisabled: true,
    HostConfig: { AutoRemove: false, NetworkMode: 'none' },
    Labels: { 'ibrahim.io/purpose': 'cosign-keygen', 'ibrahim.io/workspace': workspaceId },
  })
  try {
    await container.start()
    const { StatusCode } = (await container.wait()) as { StatusCode: number }
    if (StatusCode !== 0) throw new Error(`cosign generate-key-pair exited ${StatusCode}`)
    const files = await readFiles(await container.getArchive({ path: '/work' }), ['cosign.key', 'cosign.pub'])
    const privateKey = files['cosign.key']
    const publicKey = files['cosign.pub']
    if (!privateKey?.includes('PRIVATE KEY') || !publicKey?.includes('PUBLIC KEY')) {
      throw new Error('cosign did not write a key pair')
    }
    await storeSigningKey(workspaceId, privateKey, password)
    await vault.put(workspaceId, 'workspace', workspaceId, COSIGN_PUBLIC_KEY, publicKey)
    return { publicKey }
  } finally {
    await container.remove({ force: true }).catch(() => {})
  }
}

/** Named files out of a `getArchive` tar (paths arrive as `work/cosign.key`). */
async function readFiles(archive: NodeJS.ReadableStream, names: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const extract = tarStream.extract()
  await new Promise<void>((resolve, reject) => {
    extract.on('entry', (header, stream, next) => {
      const base = header.name.split('/').pop() ?? ''
      if (!names.includes(base) || header.size == null || header.size > 64 * 1024) {
        stream.on('end', next)
        stream.resume()
        return
      }
      const chunks: Buffer[] = []
      stream.on('data', (c: Buffer) => chunks.push(c))
      stream.on('end', () => {
        out[base] = Buffer.concat(chunks).toString('utf8')
        next()
      })
    })
    extract.on('finish', resolve)
    extract.on('error', reject)
    archive.pipe(extract)
  })
  return out
}

export interface SignImageInput {
  workspaceId: string
  /** the pushed reference, e.g. registry.example.com/app:abc123 */
  imageRef: string
  /** sha256:… reported by the push — what actually gets signed */
  digest: string | null
  registry: { server: string; username: string; password: string } | null
  labels: Record<string, string>
  onLog: (stream: 'stdout' | 'stderr' | 'system', line: string) => void
}

/**
 * Sign one image. Returns null when signing is not configured; throws only when
 * a configured signing attempt failed, which is a real build failure — a
 * workspace that asked for signed artifacts should not silently ship unsigned
 * ones.
 */
export async function signImage(input: SignImageInput): Promise<ReleaseSignature | null> {
  const privateKey = await vault.get('workspace', input.workspaceId, COSIGN_KEY).catch(() => null)
  if (!privateKey) return null
  if (!input.digest) {
    throw new Error('signing: the registry reported no digest, and a tag is not something worth signing')
  }
  const password = (await vault.get('workspace', input.workspaceId, COSIGN_PASSWORD).catch(() => null)) ?? ''

  const image = config.PIPELINE_COSIGN_IMAGE
  await ensureImage(image)

  // `repo@sha256:…` — the content address, so what is signed is what was pushed
  const repo = input.imageRef.split('@')[0]!.replace(/:[^/:]+$/, '')
  const subject = `${repo}@${input.digest}`

  const container = await docker().createContainer({
    Image: image,
    Entrypoint: [''],
    Cmd: ['tail', '-f', '/dev/null'],
    WorkingDir: '/work',
    Env: [`COSIGN_PASSWORD=${password}`, 'HOME=/work'],
    HostConfig: { AutoRemove: false },
    Labels: input.labels,
  })

  try {
    await container.start()
    await container.putArchive(filesTar({ 'cosign.key': privateKey }), { path: '/work' })
    if (input.registry) {
      // a docker config is how cosign authenticates; it never sees the pipeline env
      const auth = Buffer.from(`${input.registry.username}:${input.registry.password}`).toString('base64')
      const dockerConfig = JSON.stringify({ auths: { [input.registry.server || 'https://index.docker.io/v1/']: { auth } } })
      await container.exec({ Cmd: ['mkdir', '-p', '/work/.docker'] }).then((e) => e.start({}))
      await container.putArchive(filesTar({ 'config.json': dockerConfig }), { path: '/work/.docker' })
    }

    const argv = ['cosign', 'sign', '--key', '/work/cosign.key', '--yes']
    // the public transparency log is off by default: a private image's digest
    // and repository name are not something to publish on a build's behalf
    if (!config.PIPELINE_COSIGN_TLOG_UPLOAD) argv.push('--tlog-upload=false')
    argv.push(subject)

    const exec = await container.exec({ Cmd: argv, AttachStdout: true, AttachStderr: true })
    const stream = await exec.start({})
    const chunks: Buffer[] = []
    stream.on('data', (chunk: Buffer) => {
      if (chunks.length < 200) chunks.push(chunk)
    })
    await new Promise<void>((resolve) => {
      stream.on('end', resolve)
      stream.on('close', resolve)
      stream.on('error', resolve)
    })
    const output = Buffer.concat(chunks).toString('utf8').replace(/[^\x20-\x7e\n]/g, '')
    for (const line of output.split('\n')) {
      if (line.trim()) input.onLog('system', line.trim().slice(0, 500))
    }

    const { ExitCode } = await exec.inspect()
    if (ExitCode !== 0) throw new Error(`signing: cosign exited ${ExitCode ?? -1}`)

    return {
      tool: 'cosign',
      keyRef: 'workspace',
      digest: input.digest,
      imageRef: input.imageRef,
      tlogUploaded: config.PIPELINE_COSIGN_TLOG_UPLOAD,
      signedAt: new Date().toISOString(),
    }
  } finally {
    await container.remove({ force: true }).catch(() => {})
  }
}

/** A tar of small text files, for putting a key or a config into a container. */
function filesTar(files: Record<string, string>): Readable {
  const pack = tarStream.pack()
  for (const [name, content] of Object.entries(files)) {
    pack.entry({ name, mode: 0o600 }, content)
  }
  pack.finalize()
  return pack as unknown as Readable
}
