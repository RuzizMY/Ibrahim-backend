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
  await vault.put(workspaceId, 'workspace', workspaceId, COSIGN_KEY, privateKey)
  if (password === null) await vault.remove('workspace', workspaceId, COSIGN_PASSWORD).catch(() => {})
  else await vault.put(workspaceId, 'workspace', workspaceId, COSIGN_PASSWORD, password)
}

export async function removeSigningKey(workspaceId: string): Promise<void> {
  await vault.remove('workspace', workspaceId, COSIGN_KEY).catch(() => {})
  await vault.remove('workspace', workspaceId, COSIGN_PASSWORD).catch(() => {})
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
