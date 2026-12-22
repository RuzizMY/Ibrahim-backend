import { Readable, Writable } from 'node:stream'
import { AuthorizationV1Api, Exec, type V1Job, type V1Status } from '@kubernetes/client-node'
import type Docker from 'dockerode'
import * as tarStream from 'tar-stream'
import { apisFor, kubeConfigFor, type ClusterRow } from '../k8s/client.js'
import { readFileFromContainer } from '../pipelines/dockerhost.js'
import type { HostPin } from './netguard.js'
import type { RunLimits } from './schemas.js'

/**
 * K6_TESTING L4 — the place a load generator runs, behind one shape.
 *
 * The worker needs four things of a host: start an idle, confined container
 * holding the test's files; run a command in it and hear its output line by
 * line; read a file back out; and remove it NOW. A Docker daemon and a
 * Kubernetes cluster both do all four, so the worker is written once against
 * this and never learns which it is talking to.
 *
 * "Remove it now" is the one that decides what can be a host at all. Cancel is
 * a hard stop and the kill switch must work, so anything that can only be asked
 * politely to finish is not a load generator (K6_TESTING §6.4 — why a Fleet
 * Agent is not one yet).
 */

export interface HostSpec {
  runId: string
  workspaceId: string
  /** position among the run's generators — keeps names apart when two share a cluster */
  index: number
  image: string
  /** variables, secrets and whatever the engine reads its options from */
  env: Record<string, string>
  /** absolute directory the files are written to; under /tmp */
  dir: string
  files: Array<{ name: string; content: string }>
  limits: RunLimits
  /** names pinned to the addresses that were checked */
  pins: HostPin[]
  /**
   * L5: shared memory for a browser, in MB. A browser keeps its page buffers
   * there and the container default (64 MB) crashes tabs; 0 leaves the default.
   */
  shmMb: number
  /** after this long the host reaps the generator itself, whatever became of the worker */
  deadlineSeconds: number
}

export interface ExecResult {
  exitCode: number
  stdout: string
  timedOut: boolean
}

export interface ExecOptions {
  timeoutMs: number
  onLine?: (stream: 'stdout' | 'stderr', line: string) => void
  keepStdout?: boolean
}

export interface GeneratorHost {
  readonly label: string
  /** platform · tcp · ssh · k8s */
  readonly kind: string
  readonly runnerId: string | null
  /**
   * The exec carries its command in a URL, so a long address list goes in the
   * environment instead of on the command line.
   */
  readonly addressGuardInEnv: boolean
  start(spec: HostSpec): Promise<void>
  exec(cmd: string[], opts: ExecOptions): Promise<ExecResult>
  /** null when the file is not there */
  readFile(path: string, maxBytes: number): Promise<string | null>
  /** hard stop: the generator and everything it was sending ends here. Never throws. */
  remove(): Promise<void>
}

export function lineSink(onLine: (line: string) => void): Writable {
  let buf = ''
  return new Writable({
    write(chunk: Buffer, _enc, cb) {
      buf += chunk.toString('utf8')
      let nl: number
      while ((nl = buf.indexOf('\n')) !== -1) {
        onLine(buf.slice(0, nl).replace(/\r$/, ''))
        buf = buf.slice(nl + 1)
      }
      cb()
    },
    final(cb) {
      if (buf.length > 0) onLine(buf)
      cb()
    },
  })
}

// ---- docker -------------------------------------------------------------------------

async function ensureImageOn(client: Docker, image: string): Promise<void> {
  try {
    await client.getImage(image).inspect()
    return
  } catch {
    // not present on this host — pull it
  }
  const stream = await client.pull(image)
  await new Promise<void>((resolve, reject) => {
    let failure: string | null = null
    client.modem.followProgress(
      stream,
      (err: Error | null) => (err ? reject(err) : failure ? reject(new Error(failure)) : resolve()),
      (event: { error?: string }) => {
        if (event.error && !failure) failure = event.error
      },
    )
  })
}

function filesTar(dir: string, files: Array<{ name: string; content: string }>): Readable {
  const pack = tarStream.pack()
  pack.entry({ name: dir, type: 'directory', mode: 0o755 })
  for (const file of files) pack.entry({ name: `${dir}/${file.name}`, mode: 0o644 }, file.content)
  pack.finalize()
  return pack as unknown as Readable
}

export class DockerHost implements GeneratorHost {
  readonly addressGuardInEnv = false
  private container: Docker.Container | null = null

  constructor(
    private readonly client: Docker,
    readonly label: string,
    readonly kind: string,
    readonly runnerId: string | null,
  ) {}

  async start(spec: HostSpec): Promise<void> {
    await ensureImageOn(this.client, spec.image)
    this.container = await this.client.createContainer({
      Image: spec.image,
      Entrypoint: [''],
      Cmd: ['tail', '-f', '/dev/null'],
      Env: Object.entries(spec.env).map(([key, value]) => `${key}=${value}`),
      Labels: { 'ibrahim.loadtest.run': spec.runId, 'ibrahim.workspace': spec.workspaceId },
      HostConfig: {
        AutoRemove: false,
        NanoCpus: Math.round(spec.limits.cpus * 1e9),
        Memory: spec.limits.memoryMb * 1024 * 1024,
        PidsLimit: 4096,
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges'],
        ...(spec.shmMb > 0 ? { ShmSize: spec.shmMb * 1024 * 1024 } : {}),
        ...(spec.pins.length > 0 ? { ExtraHosts: spec.pins.flatMap((pin) => pin.ips.map((ip) => `${pin.host}:${ip}`)) } : {}),
      },
    })
    await this.container.putArchive(filesTar(spec.dir.replace(/^\/tmp\//, ''), spec.files), { path: '/tmp' })
    await this.container.start()
  }

  async exec(cmd: string[], opts: ExecOptions): Promise<ExecResult> {
    if (!this.container) throw new Error('the load generator was not started')
    const exec = await this.container.exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true })
    const stream = await exec.start({})
    let stdout = ''
    const out = lineSink((line) => {
      if (opts.keepStdout !== false && stdout.length < 2_000_000) stdout += `${line}\n`
      opts.onLine?.('stdout', line)
    })
    const err = lineSink((line) => opts.onLine?.('stderr', line))
    this.client.modem.demuxStream(stream, out, err)
    let timedOut = false
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        timedOut = true
        resolve()
      }, opts.timeoutMs)
      const done = (): void => {
        clearTimeout(timer)
        resolve()
      }
      stream.on('end', done)
      stream.on('close', done)
      stream.on('error', done)
    })
    out.end()
    err.end()
    if (timedOut) return { exitCode: -1, stdout, timedOut }
    const { ExitCode } = await exec.inspect().catch(() => ({ ExitCode: -1 }))
    return { exitCode: ExitCode ?? -1, stdout, timedOut }
  }

  async readFile(path: string, maxBytes: number): Promise<string | null> {
    if (!this.container) return null
    return readFileFromContainer(this.container, path, maxBytes)
  }

  async remove(): Promise<void> {
    await this.container?.remove({ force: true }).catch(() => {})
  }
}

// ---- kubernetes ---------------------------------------------------------------------

const CONTAINER = 'generator'
const POD_READY_SECONDS = 180
/** how long a pod may sit in a state that usually clears by itself before it is called a failure */
const PATIENCE_SECONDS = 30
const STDIN_CHUNK = 64 * 1024

const WAITING_FATAL = ['ErrImagePull', 'ImagePullBackOff', 'InvalidImageName', 'CreateContainerConfigError', 'CreateContainerError']

/** An exec's closing status → the process's exit code. */
export function exitCodeOf(status: V1Status): number {
  if (status.status === 'Success') return 0
  const cause = status.details?.causes?.find((c) => c.reason === 'ExitCode')
  const code = Number(cause?.message)
  return Number.isInteger(code) ? code : -1
}

/**
 * The generator as a Job with one idle pod — the same shape as the Docker
 * container, so the worker drives both the same way.
 *
 * A Job rather than a bare pod for what happens when the worker dies mid-run:
 * `activeDeadlineSeconds` ends the load and `ttlSecondsAfterFinished` removes
 * what is left, with nobody asking. The pod gets no service-account token and
 * no service links: a load generator has no business holding a credential to
 * the cluster it runs in, or a map of what else runs there.
 */
export function generatorJob(name: string, namespace: string, spec: HostSpec): V1Job {
  const labels = {
    'app.kubernetes.io/managed-by': 'ibrahim',
    'ibrahim.io/loadtest-run': spec.runId,
  }
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: { name, namespace, labels },
    spec: {
      backoffLimit: 0,
      ttlSecondsAfterFinished: 300,
      activeDeadlineSeconds: spec.deadlineSeconds,
      template: {
        metadata: { labels },
        spec: {
          restartPolicy: 'Never',
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          // the idle process ignores SIGTERM; without this a cancelled run keeps sending for 30s
          terminationGracePeriodSeconds: 0,
          ...(spec.pins.length > 0
            ? { hostAliases: spec.pins.flatMap((pin) => pin.ips.map((ip) => ({ ip, hostnames: [pin.host] }))) }
            : {}),
          containers: [
            {
              name: CONTAINER,
              image: spec.image,
              command: ['tail', '-f', '/dev/null'],
              envFrom: [{ secretRef: { name } }],
              resources: {
                limits: { cpu: String(spec.limits.cpus), memory: `${spec.limits.memoryMb}Mi` },
              },
              securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } },
              ...(spec.shmMb > 0 ? { volumeMounts: [{ name: 'shm', mountPath: '/dev/shm' }] } : {}),
            },
          ],
          // memory-backed, so it counts against the pod's memory limit like the browser itself
          ...(spec.shmMb > 0 ? { volumes: [{ name: 'shm', emptyDir: { medium: 'Memory', sizeLimit: `${spec.shmMb}Mi` } }] } : {}),
        },
      },
    },
  }
}

export class K8sHost implements GeneratorHost {
  readonly kind = 'k8s'
  readonly addressGuardInEnv = true
  private name: string | null = null
  private pod: string | null = null

  constructor(
    private readonly cluster: ClusterRow,
    private readonly namespace: string,
    readonly label: string,
    readonly runnerId: string | null,
  ) {}

  async start(spec: HostSpec): Promise<void> {
    const apis = await apisFor(this.cluster)
    const name = `ibr-lt-${spec.runId.slice(0, 8)}-${spec.runId.slice(-6)}-${spec.index}`
    this.name = name
    // The Job first, so the Secret can be born owned by it: whatever becomes of
    // this worker, the cluster removes the two together. The pod waits for the
    // Secret for a moment, which the kubelet retries by itself.
    const job = await apis.batch.createNamespacedJob({ namespace: this.namespace, body: generatorJob(name, this.namespace, spec) })
    // Variables and secrets ride in a Secret, not in the pod spec, where anyone
    // who can read pods in the namespace would read them too.
    await apis.core.createNamespacedSecret({
      namespace: this.namespace,
      body: {
        apiVersion: 'v1',
        kind: 'Secret',
        metadata: {
          name,
          namespace: this.namespace,
          labels: { 'app.kubernetes.io/managed-by': 'ibrahim', 'ibrahim.io/loadtest-run': spec.runId },
          ...(job.metadata?.uid ? { ownerReferences: [{ apiVersion: 'batch/v1', kind: 'Job', name, uid: job.metadata.uid }] } : {}),
        },
        type: 'Opaque',
        stringData: spec.env,
      },
    })
    this.pod = await this.waitForPod(name)

    for (const file of spec.files) {
      const written = await this.run(['sh', '-c', 'mkdir -p "$1" && cat > "$1/$2"', 'sh', spec.dir, file.name], { timeoutMs: 120_000 }, file.content)
      // the write went over a stream that closes when the input ends; ask what arrived
      const size = await this.run(['sh', '-c', 'wc -c < "$1"', 'sh', `${spec.dir}/${file.name}`], { timeoutMs: 15_000 })
      const expected = Buffer.byteLength(file.content)
      if (written.exitCode !== 0 || Number(size.stdout.trim()) !== expected) {
        throw new Error(`${this.label}: ${file.name} did not arrive whole in the generator pod (${size.stdout.trim() || '0'} of ${expected} bytes)`)
      }
    }
  }

  private async waitForPod(jobName: string): Promise<string> {
    const apis = await apisFor(this.cluster)
    const started = Date.now()
    for (;;) {
      const elapsed = (Date.now() - started) / 1000
      const pods = await apis.core.listNamespacedPod({ namespace: this.namespace, labelSelector: `job-name=${jobName}` })
      const pod = pods.items?.[0]
      const container = pod?.status?.containerStatuses?.find((c) => c.name === CONTAINER)
      if (pod?.metadata?.name && pod.status?.phase === 'Running' && container?.state?.running) return pod.metadata.name
      if (pod?.status?.phase === 'Failed' || pod?.status?.phase === 'Succeeded') {
        throw new Error(`${this.label}: the generator pod ended before the test started (${pod.status.reason ?? pod.status.phase})`)
      }
      if (elapsed > PATIENCE_SECONDS) {
        const waiting = container?.state?.waiting
        if (waiting?.reason && WAITING_FATAL.includes(waiting.reason)) {
          throw new Error(`${this.label}: the generator pod cannot start — ${waiting.reason}${waiting.message ? `: ${waiting.message}` : ''}`)
        }
        const unschedulable = pod?.status?.conditions?.find((c) => c.type === 'PodScheduled' && c.status === 'False')
        if (unschedulable) {
          throw new Error(`${this.label}: no node can take the generator pod — ${unschedulable.message ?? unschedulable.reason ?? 'unschedulable'}`)
        }
      }
      if (elapsed > POD_READY_SECONDS) {
        throw new Error(`${this.label}: the generator pod was not running after ${POD_READY_SECONDS}s`)
      }
      await new Promise((resolve) => setTimeout(resolve, 1500))
    }
  }

  exec(cmd: string[], opts: ExecOptions): Promise<ExecResult> {
    return this.run(cmd, opts)
  }

  private async run(cmd: string[], opts: ExecOptions, input?: string, raw?: { chunks: Buffer[]; max: number }): Promise<ExecResult> {
    if (!this.pod) throw new Error('the load generator was not started')
    const exec = new Exec(await kubeConfigFor(this.cluster))
    let stdout = ''
    let rawBytes = 0
    const out = raw
      ? new Writable({
          write(chunk: Buffer, _enc, cb) {
            rawBytes += chunk.length
            if (rawBytes <= raw.max) raw.chunks.push(chunk)
            cb()
          },
        })
      : lineSink((line) => {
          if (opts.keepStdout !== false && stdout.length < 2_000_000) stdout += `${line}\n`
          opts.onLine?.('stdout', line)
        })
    const err = lineSink((line) => opts.onLine?.('stderr', line))
    const stdin =
      input === undefined
        ? null
        : Readable.from(
            (function* () {
              const bytes = Buffer.from(input, 'utf8')
              for (let at = 0; at < bytes.length; at += STDIN_CHUNK) yield bytes.subarray(at, at + STDIN_CHUNK)
            })(),
          )

    return new Promise<ExecResult>((resolve) => {
      let settled = false
      let socket: { close(): void; on(event: string, fn: () => void): void } | null = null
      const finish = (exitCode: number, timedOut = false): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try {
          socket?.close()
        } catch {
          // already gone
        }
        // flush the last unterminated line before the caller reads `stdout`
        out.end(() => err.end(() => resolve({ exitCode, stdout, timedOut })))
      }
      const timer = setTimeout(() => finish(-1, true), opts.timeoutMs)
      exec
        .exec(this.namespace, this.pod!, CONTAINER, cmd, out, err, stdin, false, (status) => finish(exitCodeOf(status)))
        .then((ws) => {
          socket = ws as unknown as typeof socket
          // the status frame normally arrives first; a close without one is an unknown exit
          socket!.on('close', () => setTimeout(() => finish(-1), 250))
          socket!.on('error', () => finish(-1))
        })
        .catch(() => finish(-1))
    })
  }

  async readFile(path: string, maxBytes: number): Promise<string | null> {
    const raw = { chunks: [] as Buffer[], max: maxBytes }
    const result = await this.run(['cat', path], { timeoutMs: 30_000 }, undefined, raw)
    if (result.exitCode !== 0) return null
    return Buffer.concat(raw.chunks).toString('utf8')
  }

  async remove(): Promise<void> {
    if (!this.name) return
    const apis = await apisFor(this.cluster).catch(() => null)
    if (!apis) return
    await apis.batch
      .deleteNamespacedJob({ name: this.name, namespace: this.namespace, propagationPolicy: 'Background', gracePeriodSeconds: 0 })
      .catch(() => {})
    await apis.core.deleteNamespacedSecret({ name: this.name, namespace: this.namespace }).catch(() => {})
  }
}

/** What a k8s runner's Test reads off the cluster, and whether the credential can do what a run needs. */
export async function probeK8sRunner(cluster: ClusterRow, namespace: string): Promise<{ version: string; missing: string[] }> {
  const apis = await apisFor(cluster)
  const version = await apis.version.getCode()
  await apis.core.readNamespace({ name: namespace })
  // "connected" in front of a locked door is worse than no answer: ask whether
  // this credential may do each thing a run does, by name
  const auth = apis.kc.makeApiClient(AuthorizationV1Api)
  const needs: Array<{ label: string; group: string; resource: string; subresource?: string; verb: string }> = [
    { label: 'create jobs', group: 'batch', resource: 'jobs', verb: 'create' },
    { label: 'delete jobs', group: 'batch', resource: 'jobs', verb: 'delete' },
    { label: 'create secrets', group: '', resource: 'secrets', verb: 'create' },
    { label: 'delete secrets', group: '', resource: 'secrets', verb: 'delete' },
    { label: 'list pods', group: '', resource: 'pods', verb: 'list' },
    { label: 'exec into pods', group: '', resource: 'pods', subresource: 'exec', verb: 'create' },
  ]
  const missing: string[] = []
  for (const need of needs) {
    const review = await auth.createSelfSubjectAccessReview({
      body: {
        apiVersion: 'authorization.k8s.io/v1',
        kind: 'SelfSubjectAccessReview',
        spec: {
          resourceAttributes: { namespace, group: need.group, resource: need.resource, subresource: need.subresource, verb: need.verb },
        },
      },
    })
    if (!review.status?.allowed) missing.push(need.label)
  }
  return { version: version.gitVersion ?? '', missing }
}
