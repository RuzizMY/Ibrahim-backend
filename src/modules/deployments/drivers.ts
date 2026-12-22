import { createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  AppsV1Api,
  CoreV1Api,
  KubeConfig,
  KubernetesObjectApi,
  NetworkingV1Api,
  PatchStrategy,
  loadAllYaml,
  setHeaderOptions,
  VersionApi,
  type KubernetesObject,
  type V1Deployment,
} from '@kubernetes/client-node'
import { Client, type ConnectConfig } from 'ssh2'
import { config } from '../../config.js'
import type { DeploymentRow, DeployTargetRow, ServiceDeployRow } from './service.js'
import type { DrainConfig, TargetType, TargetSecrets, TrafficRouting } from './schemas.js'
import { railwayDriver, vercelDriver } from './providers.js'
import { dockerSwarmDriver } from './swarm.js'
import { agentDriver } from './agent.js'

/**
 * §13.1–13.3 deploy target drivers. All five target types are implemented as of
 * PLAN_11 R4: kubernetes and ssh here, the hosted providers in `providers.ts`
 * and Swarm in `swarm.ts`, all behind this one interface. Secret material comes
 * in via `secrets` — read from the vault by the caller, never from target.config.
 */

import {
  applyVolumePatch,
  diagnoseVolumes,
  ensureVolumes,
  problemLogLines,
  needsRecreate,
  newWorkloadVolumeFields,
  volumePatchFor,
  type WorkloadVolume,
} from './volumes.js'
import {
  floorReplicas,
  isManagedDeployment,
  RESILIENCE_TOLERATION_SECONDS,
  resilienceTemplateFields,
  syncDisruptionBudget,
} from './resilience.js'

export type DeployLogSink = (stream: 'stdout' | 'stderr' | 'system', line: string) => void

export interface DeployContext {
  target: DeployTargetRow
  service: ServiceDeployRow
  deployment: DeploymentRow
  /** vault secrets of the TARGET (kubeconfig / ssh key / provider token) */
  secrets: TargetSecrets
  /** resolved env vars + secret groups for the deployment's environment */
  env: Record<string, string>
  /**
   * PLAN_6 × PLAN_7 — the application identity this workload runs as, when the
   * service belongs to an Application. `labels` go on the pod template (the only
   * carrier plain stdout logs have); `env` is the OTLP resource block, and is a
   * SUBSET of `env` above — repeated here because a driver may write it into a
   * workload spec, where the rest of `env` (secrets included) must never go.
   */
  identity?: { labels: Record<string, string>; env: Record<string, string> }
  /**
   * The container `resources` block the application's Scaling tab asked for.
   * Absent = nothing was set there, and the driver writes no resources at all —
   * whatever the Deployment already carries stays.
   */
  resources?: { requests: Record<string, string>; limits?: Record<string, string> }
  /**
   * docs/APP_STORAGE.md — the persistent disks this environment of the
   * application mounts. Absent = the service belongs to no Application and the
   * driver leaves volumes alone; an EMPTY list means "none of ours", so a disk
   * that was detached is unmounted.
   */
  volumes?: WorkloadVolume[]
  /**
   * Resilience defaults (deployments/resilience.ts): spread copies across nodes,
   * evict from a dead node after 60s, and a disruption budget while two or more
   * copies run. Absent = on. `false` = the environment opted out, and what we
   * wrote earlier is taken back out. Only ever applied to Deployments Ibrahim
   * created.
   */
  resilience?: boolean
  log: DeployLogSink
  isCanceled?: () => boolean
  /**
   * The STORED deploy script, when the one in `service.deployConfig` is the
   * platform's per-environment projection of it (applications/env-workload.ts:
   * the same script with this environment's container name, folder and port).
   * A dual-control approval was taken on the stored script, so it is checked
   * against this one — like `{version}`, substituted after the hash.
   */
  approvalScript?: string
  /**
   * PLAN_11 R4 — the provider's own id for what `deploy()` just created (a Vercel
   * deployment id, a Railway deployment id). Written by the driver, read by its
   * own `promote()`.
   *
   * Deliberately on the context and not a new column: the only consumer is the
   * promote step of this same deployment, and a rollback re-creates from the
   * release's commit rather than reusing an id we would then have to keep true
   * against someone else's retention policy forever.
   */
  providerRef?: string | null
  /**
   * docs/CI_GAPS.md B6 — the URL the provider says the new deployment answers on
   * (Vercel's `deployment.url`). Written by the driver; read by the preview
   * module, which is the only caller that needs it outside the deploy log.
   */
  providerUrl?: string | null
  /**
   * The build outputs of the release being deployed, each with a short-lived
   * signed URL. Present only for targets that run a SCRIPT (ssh · agent), and
   * deliberately not folded into `env`: a signed URL is a bearer credential, and
   * the container drivers write `env` into a workload spec that outlives the
   * deploy.
   *
   * This is what makes a non-container deploy possible at all — a pm2 or systemd
   * host can fetch what CI built instead of rebuilding on the box.
   */
  artifacts?: DeployArtifact[]
  /**
   * What the release's push step actually published: the tag it pushed and the
   * registry digest that tag pointed at right after. Absent when the deployment
   * has no release, or the release pushed no image.
   *
   * The digest is what makes a commit-sha tag safe to deploy. The same commit
   * rebuilt (a recreated application, a template change) pushes a DIFFERENT image
   * under the SAME tag, and a node that already holds the old one starts it again
   * under `IfNotPresent` — no pull, no error, just the wrong container.
   */
  releaseImage?: { ref: string | null; digest: string | null }
}

export interface DeployArtifact {
  /** the `with.name` of the upload-artifact step */
  name: string
  /** presigned GET, valid for the length of this deploy */
  url: string
  /** lowercase hex, computed while the bytes streamed to S3 */
  sha256: string
  sizeBytes: number
}

/**
 * The artifact half of a deploy script's environment.
 *
 * `IBRAHIM_ARTIFACTS` is always the complete answer (a JSON array), and the
 * singular `IBRAHIM_ARTIFACT_*` variables exist only when there is exactly ONE
 * artifact — with several, "the artifact" has no meaning, and picking the first
 * would silently deploy whichever one the pipeline happened to upload first.
 */
/**
 * The NAMES of the variables a deploy script was given, space-separated.
 *
 * A script that runs a container has to forward the application's variables
 * into it, and cannot know which they are: they are exported into its shell
 * beside everything the host already had. This is the list. Names only — a
 * script forwards with `-e KEY`, so no value is ever written into a command.
 */
export function envKeysEnv(env: Record<string, string>): Record<string, string> {
  const keys = Object.keys(env).filter((key) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
  return { IBRAHIM_ENV_KEYS: keys.join(' ') }
}

export function artifactEnv(artifacts: DeployArtifact[] | undefined): Record<string, string> {
  if (!artifacts || artifacts.length === 0) return {}
  const env: Record<string, string> = { IBRAHIM_ARTIFACTS: JSON.stringify(artifacts) }
  if (artifacts.length === 1) {
    const only = artifacts[0]!
    env.IBRAHIM_ARTIFACT_NAME = only.name
    env.IBRAHIM_ARTIFACT_URL = only.url
    env.IBRAHIM_ARTIFACT_SHA256 = only.sha256
  }
  return env
}

/**
 * PLAN_11 R3 §27 — what actually happened when a weight was set.
 *
 * The UI has been implying a percentage the cluster was not honouring. A driver
 * now has to say which mechanism carried the shift, so "20%" can be rendered as
 * a real weight or as an approximation, and never as a claim we cannot back.
 */
export interface TrafficShift {
  weightPct: number
  routing: TrafficRouting
  /** true when the number is a real share of requests, not a replica ratio */
  honored: boolean
  detail: string
}

export interface DeployDriver {
  /** POST /deploy-targets/:id/test — cheap connectivity probe */
  test(target: DeployTargetRow, secrets: TargetSecrets): Promise<{ ok: boolean; message: string }>
  /** roll the new version out and block until it is live (rollout watched / script done) */
  deploy(ctx: DeployContext): Promise<void>
  /** canary: route weightPct of traffic to the new version */
  setTrafficWeight?(ctx: DeployContext, weightPct: number): Promise<TrafficShift | void>
  /** blue_green: switch traffic to the new version after it proved healthy */
  promote?(ctx: DeployContext): Promise<void>
  /**
   * PLAN_11 R3 §27 — which weighted-routing mechanism this target supports.
   * Probed on connect and cached on `config.trafficRouting`, the way Cloudflare
   * capabilities are: a capability nobody probed is a capability nobody can
   * trust.
   */
  probeTrafficRouting?(target: DeployTargetRow, secrets: TargetSecrets): Promise<TrafficRouting>
}

const deployCfg = (service: ServiceDeployRow): Record<string, unknown> =>
  (service.deployConfig as Record<string, unknown> | null) ?? {}

// ---- kubernetes (@kubernetes/client-node) -------------------------------------------

export function kubeClientFor(target: DeployTargetRow, secrets: TargetSecrets): KubeConfig {
  if (!secrets.kubeconfig) throw new Error('kubeconfig missing from vault')
  const kc = new KubeConfig()
  kc.loadFromString(secrets.kubeconfig)
  const cfg = (target.config as Record<string, unknown> | null) ?? {}
  if (typeof cfg.context === 'string' && cfg.context) kc.setCurrentContext(cfg.context)
  return kc
}

function rolloutComplete(dep: V1Deployment): boolean {
  const want = dep.spec?.replicas ?? 1
  const status = dep.status
  if (!status) return false
  if ((status.observedGeneration ?? 0) < (dep.metadata?.generation ?? 0)) return false
  return (
    (status.updatedReplicas ?? 0) >= want &&
    (status.availableReplicas ?? 0) >= want &&
    (status.unavailableReplicas ?? 0) === 0
  )
}

async function watchRollout(apps: AppsV1Api, namespace: string, name: string, ctx: DeployContext): Promise<void> {
  const deadline = Date.now() + config.DEPLOY_ROLLOUT_TIMEOUT_MS
  for (;;) {
    if (ctx.isCanceled?.()) throw new Error('deployment canceled')
    const dep = await apps.readNamespacedDeployment({ name, namespace })
    if (rolloutComplete(dep)) {
      ctx.log('system', `rollout complete: ${name} (${dep.status?.availableReplicas ?? 0} available)`)
      return
    }
    ctx.log(
      'system',
      `rollout: updated=${dep.status?.updatedReplicas ?? 0} available=${dep.status?.availableReplicas ?? 0} want=${dep.spec?.replicas ?? 1}`,
    )
    if (Date.now() > deadline) throw new Error(`rollout of ${name} timed out after ${config.DEPLOY_ROLLOUT_TIMEOUT_MS}ms`)
    await sleep(2000)
  }
}

/** `registry:5000/team/app:tag` → `registry:5000/team/app` — a port is not a tag */
function imageRepo(image: string): string {
  const name = image.split('@')[0]!
  const colon = name.lastIndexOf(':')
  return colon > name.lastIndexOf('/') ? name.slice(0, colon) : name
}

/**
 * The image reference a container deploy should write, and the pull policy that
 * goes with it.
 *
 * Pinned (`repo:tag@sha256:…`) when the release pushed this very repository and
 * recorded a digest: kubelet resolves by digest and ignores the tag, so a stale
 * image cached under the same tag can never be started, and `IfNotPresent` is
 * then exactly right. The tag stays in the reference for whoever reads the spec.
 *
 * Otherwise — an external image, a release without a push step, a digest the
 * push could not read back — there is nothing immutable to point at, and the
 * only safe policy is `Always`: one registry round-trip per pod start, against
 * silently running whatever the node had last time.
 */
export function pinnedImage(
  image: string,
  release?: DeployContext['releaseImage'],
): { image: string; pullPolicy: 'IfNotPresent' | 'Always'; pinned: boolean } {
  if (image.includes('@')) return { image, pullPolicy: 'IfNotPresent', pinned: true }
  const digest = release?.digest
  if (digest && release?.ref && imageRepo(release.ref) === imageRepo(image)) {
    return { image: `${image}@${digest}`, pullPolicy: 'IfNotPresent', pinned: true }
  }
  return { image, pullPolicy: 'Always', pinned: false }
}

/**
 * The strategic-merge patch one deploy sends: the new image, and — when the service
 * belongs to an Application — the identity that makes its output findable.
 *
 * ONE patch, because the identity is not a separate operation: pod labels for the
 * DaemonSet's kubernetes filter (a stdout line carries nothing else) and the OTLP
 * resource block for anything the app sends itself. `env` strategic-merges on
 * `name`, so a variable the workload already declares is untouched.
 *
 * Extracted so it can be asserted without a cluster: this shape is the difference
 * between an app whose logs land on its own Logs tab and one whose lines sit
 * unattributed in `/logs`.
 */
/**
 * The identity labels a pod template may carry under a given selector. The
 * selector is IMMUTABLE and the template must keep matching it, so a selector
 * key always keeps the selector's value: the identity's `app.kubernetes.io/name`
 * is the app's telemetry name (`shop`), while a non-production environment's
 * Deployment selects on its own workload name (`shop-staging`) —
 * applications/env-workload.ts. The env and app-id labels still ride along.
 */
export function identityUnderSelector(
  identity: DeployContext['identity'],
  selector: Record<string, string> | undefined,
): DeployContext['identity'] {
  if (!identity || !selector) return identity
  const labels = Object.fromEntries(
    Object.entries(identity.labels).filter(([key, value]) => !(key in selector) || selector[key] === value),
  )
  // the displaced name is still the app's `service.name` — kept on a label the
  // log normalizer reads first, so staging's pods report as the same service
  const displacedName = identity.labels['app.kubernetes.io/name']
  if (displacedName && selector['app.kubernetes.io/name'] && selector['app.kubernetes.io/name'] !== displacedName) {
    labels['ibrahim.io/service'] = displacedName
  }
  return { ...identity, labels: { ...labels, ...selector } }
}

export function deploymentPatchBody(
  containerName: string,
  image: string,
  identity?: DeployContext['identity'],
  drain?: DrainConfig,
  portMove?: PortMove | null,
  envSecret?: EnvSecretPatch | null,
  resources?: DeployContext['resources'],
  pullPolicy?: 'IfNotPresent' | 'Always',
): V1Deployment {
  // `ports` strategic-merges on containerPort, so the old entry has to be
  // deleted by name — otherwise two ports would both be called `http`
  const port = portMove
    ? {
        ports: [
          ...(portMove.from !== null ? [{ containerPort: portMove.from, $patch: 'delete' }] : []),
          { containerPort: portMove.to, name: 'http' },
        ],
        readinessProbe: { tcpSocket: { port: portMove.to } },
      }
    : {}
  // an inline `env` entry beats `envFrom`, so an identity variable the user
  // overrode has to LEAVE the inline list or their value would never be read
  const overridden = new Set(envSecret?.overrides ?? [])
  const env: Array<Record<string, string>> = [
    ...Object.entries(identity?.env ?? {})
      .filter(([name]) => !overridden.has(name))
      .map(([name, value]) => ({ name, value })),
    ...[...overridden].map((name) => ({ name, $patch: 'delete' })),
  ]
  const annotations = envSecret ? { annotations: { [ENV_HASH_ANNOTATION]: envSecret.hash } } : {}
  // PLAN_11 R3 §29: endpoint removal and SIGTERM are dispatched together and
  // arrive at different speeds. The preStop sleep is the pod doing nothing while
  // the kube-proxy rules on every node catch up, which is what stops a rolling
  // deploy from cutting off requests that were already on their way.
  const lifecycle =
    drain && drain.preStopSleepSeconds > 0
      ? { lifecycle: { preStop: { exec: { command: ['/bin/sh', '-c', `sleep ${drain.preStopSleepSeconds}`] } } } }
      : {}
  return {
    spec: {
      template: {
        ...(identity || envSecret
          ? { metadata: { ...(identity ? { labels: identity.labels } : {}), ...annotations } }
          : {}),
        spec: {
          ...(drain ? { terminationGracePeriodSeconds: drain.gracePeriodSeconds } : {}),
          containers: [
            {
              name: containerName,
              image,
              ...(pullPolicy ? { imagePullPolicy: pullPolicy } : {}),
              ...(env.length ? { env } : {}),
              ...(envSecret ? { envFrom: envSecret.envFrom } : {}),
              ...(resources ? { resources } : {}),
              ...lifecycle,
              ...port,
            },
          ],
        },
      },
    },
  } as V1Deployment
}

/**
 * The application's own variables (the Environment tab + secret groups), which
 * the kubernetes driver resolved and then never delivered: only the identity
 * block was written, so a pod started without a single variable its owner set.
 *
 * They travel as a Secret referenced by `envFrom`, never as inline `env` — the
 * Deployment spec is readable by anyone who can read workloads, and half of
 * these are secrets.
 */
export interface EnvSecretPatch {
  /**
   * The container's WHOLE envFrom list. It has no strategic-merge key, so a patch
   * replaces it: sending only our entry would delete the ones an adopted
   * Deployment already had.
   */
  envFrom: Array<Record<string, unknown>>
  /** changes when a value does — a Secret edit alone never restarts a pod */
  hash: string
  /** identity variables the user set themselves; removed from inline `env` */
  overrides: string[]
}

const ENV_HASH_ANNOTATION = 'ibrahim.env-hash'

export const envSecretName = (deployment: string): string => `${deployment}-env`

/** What goes in the Secret: everything except identity values still at their default (those are inline). */
export function envSecretData(env: Record<string, string>, identity?: DeployContext['identity']): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (identity?.env[key] === value) continue
    out[key] = value
  }
  return out
}

export function envSecretPatch(
  secretName: string,
  data: Record<string, string>,
  existingEnvFrom: Array<Record<string, unknown>>,
  identity?: DeployContext['identity'],
): EnvSecretPatch {
  const isOurs = (entry: Record<string, unknown>) => (entry.secretRef as { name?: string } | undefined)?.name === secretName
  const hash = createHash('sha256')
    .update(JSON.stringify(Object.entries(data).sort(([a], [b]) => a.localeCompare(b))))
    .digest('hex')
  return {
    envFrom: [...existingEnvFrom.filter((entry) => !isOurs(entry)), { secretRef: { name: secretName } }],
    hash,
    overrides: Object.keys(identity?.env ?? {}).filter((key) => key in data),
  }
}

/**
 * Write the Secret and say how the Deployment should reference it. Returns null
 * when there is nothing to deliver and nothing was delivered before, so a
 * workload with no variables is patched exactly as it always was.
 */
async function syncEnvSecret(
  kc: KubeConfig,
  namespace: string,
  deployment: string,
  existingEnvFrom: Array<Record<string, unknown>>,
  ctx: DeployContext,
): Promise<EnvSecretPatch | null> {
  const name = envSecretName(deployment)
  const data = envSecretData(ctx.env, ctx.identity)
  const referenced = existingEnvFrom.some((entry) => (entry.secretRef as { name?: string } | undefined)?.name === name)
  if (!Object.keys(data).length && !referenced) return null

  const core = kc.makeApiClient(CoreV1Api)
  const existing = await core.readNamespacedSecret({ name, namespace }).catch((err: unknown) => {
    const code = (err as { code?: number; statusCode?: number })?.code ?? (err as { statusCode?: number })?.statusCode
    if (code === 404) return null
    throw err
  })
  // a Secret of that name somebody else wrote is theirs — overwriting it would
  // destroy values we cannot give back
  if (existing && existing.metadata?.labels?.[MANAGED_BY] !== 'ibrahim') {
    throw new Error(
      `secret ${namespace}/${name} exists and was not created by Ibrahim — rename or delete it so the application's variables can be written`,
    )
  }
  const body = {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: { name, namespace, labels: { [MANAGED_BY]: 'ibrahim', 'app.kubernetes.io/name': deployment } },
    type: 'Opaque',
    stringData: data,
  }
  if (existing) await core.replaceNamespacedSecret({ name, namespace, body })
  else await core.createNamespacedSecret({ namespace, body })
  // names only: the values are what the Secret exists to keep out of a log
  ctx.log('system', `environment: ${Object.keys(data).length} variable(s) → secret ${namespace}/${name}`)
  return envSecretPatch(name, data, existingEnvFrom, ctx.identity)
}

export interface PortMove {
  /** the containerPort currently named `http`, when there is one */
  from: number | null
  to: number
}

const MANAGED_BY = 'app.kubernetes.io/managed-by'

/**
 * Does the workload still wait on a port the service no longer names?
 *
 * Only for a Deployment WE created (the managed-by label) whose readiness probe
 * is still the TCP check `newDeploymentBody` wrote: one somebody else authored,
 * or a probe somebody replaced with their own, is not ours to rewrite.
 */
export function portMoveFor(dep: V1Deployment, containerName: string, port: number | undefined): PortMove | null {
  if (!port || dep.metadata?.labels?.[MANAGED_BY] !== 'ibrahim') return null
  const container = dep.spec?.template.spec?.containers.find((c) => c.name === containerName)
  const probed = container?.readinessProbe?.tcpSocket?.port
  if (typeof probed !== 'number' || probed === port) return null
  const http = container?.ports?.find((p) => p.name === 'http')
  return { from: http && http.containerPort !== port ? http.containerPort : null, to: port }
}

/**
 * The Service half of a port move. The old port number stays as a second entry
 * pointing at the new target, so an Ingress written against it keeps routing.
 */
async function moveServicePort(kc: KubeConfig, namespace: string, name: string, move: PortMove, ctx: DeployContext): Promise<void> {
  const core = kc.makeApiClient(CoreV1Api)
  const service = await core.readNamespacedService({ name, namespace }).catch(() => null)
  if (!service || service.metadata?.labels?.[MANAGED_BY] !== 'ibrahim') return
  const ports = service.spec?.ports ?? []
  const http = ports.find((p) => p.name === 'http')
  if (!http || http.targetPort === move.to) return
  service.spec!.ports = [
    { name: 'http', port: move.to, targetPort: move.to, protocol: 'TCP' },
    ...(http.port !== move.to ? [{ name: `http-${http.port}`, port: http.port, targetPort: move.to, protocol: 'TCP' }] : []),
  ]
  await core.replaceNamespacedService({ name, namespace, body: service })
  ctx.log('system', `service ${namespace}/${name} now forwards to :${move.to}`)
}

/**
 * The workload a first deploy creates when the namespace has nothing in it yet.
 *
 * Provisioning writes `{ deployment, image, port }` and the driver has always
 * PATCHED that Deployment, which is correct for a cluster where somebody already
 * ran `kubectl apply` — and a 404 for every application created by the wizard.
 * This is the missing half: the smallest Deployment the patch path can then own.
 *
 * Deliberately minimal. No probes beyond a TCP readiness check on the detected
 * port (an HTTP path we do not know fails a healthy rollout — the same reason
 * `provisionApplication` chooses a tcp health check), no resource limits, no
 * strategy override: everything else is the cluster's default, and a field we
 * invent here is a field the user has to discover and undo.
 */
export function newDeploymentBody(
  name: string,
  namespace: string,
  containerName: string,
  image: string,
  opts: {
    port?: number
    replicas?: number
    imagePullSecret?: string
    identity?: DeployContext['identity']
    resources?: DeployContext['resources']
    pullPolicy?: 'IfNotPresent' | 'Always'
    volumes?: WorkloadVolume[]
  },
): V1Deployment {
  const vol = opts.volumes?.length ? newWorkloadVolumeFields(name, opts.volumes) : null
  // the selector is IMMUTABLE once created, so it carries only what will never
  // need to change — never the identity labels, which a redeploy rewrites
  const selector = { 'app.kubernetes.io/name': name, 'app.kubernetes.io/managed-by': 'ibrahim' }
  const port = opts.port
  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: {
      name,
      namespace,
      labels: selector,
      ...(vol && Object.keys(vol.annotations).length ? { annotations: vol.annotations } : {}),
    },
    spec: {
      replicas: opts.replicas ?? 1,
      selector: { matchLabels: selector },
      ...(vol?.strategy ? { strategy: vol.strategy } : {}),
      template: {
        metadata: { labels: identityUnderSelector(opts.identity, selector)?.labels ?? selector },
        spec: {
          ...(opts.imagePullSecret ? { imagePullSecrets: [{ name: opts.imagePullSecret }] } : {}),
          ...(vol ? { volumes: vol.podVolumes } : {}),
          ...(vol?.securityContext ? { securityContext: vol.securityContext } : {}),
          containers: [
            {
              name: containerName,
              image,
              ...(opts.pullPolicy ? { imagePullPolicy: opts.pullPolicy } : {}),
              ...(opts.resources ? { resources: opts.resources } : {}),
              ...(port ? { ports: [{ containerPort: port, name: 'http' }] } : {}),
              ...(port
                ? {
                    readinessProbe: {
                      tcpSocket: { port },
                      initialDelaySeconds: 5,
                      periodSeconds: 5,
                      failureThreshold: 12,
                    },
                  }
                : {}),
              ...(Object.keys(opts.identity?.env ?? {}).length
                ? { env: Object.entries(opts.identity!.env).map(([k, v]) => ({ name: k, value: v })) }
                : {}),
              ...(vol ? { volumeMounts: vol.mounts } : {}),
            },
          ],
        },
      },
    },
  } as V1Deployment
}

/**
 * Create the Deployment (and, only when we created it, a ClusterIP Service) if
 * the cluster has neither. Returns true when something was made.
 *
 * The Service is created on the CREATE path only: a Deployment somebody else
 * wrote is routed by whatever they already put in front of it, and adding a
 * Service beside it is not this driver's business. `applications/domains.ts`
 * still ensures one when a domain is added, which covers the adopted case.
 */
async function ensureWorkload(
  kc: KubeConfig,
  namespace: string,
  name: string,
  containerName: string,
  image: string,
  cfg: Record<string, unknown>,
  ctx: DeployContext,
  pullPolicy?: 'IfNotPresent' | 'Always',
): Promise<boolean> {
  const apps = kc.makeApiClient(AppsV1Api)
  const existing = await apps.readNamespacedDeployment({ name, namespace }).catch((err: unknown) => {
    // only "it is not there" is ours to fix — a 403 or an unreachable API server
    // must surface as itself rather than as a confusing create attempt
    const code = (err as { code?: number; statusCode?: number })?.code ?? (err as { statusCode?: number })?.statusCode
    if (code === 404) return null
    throw err
  })
  if (existing) return false

  const port = typeof cfg.port === 'number' ? cfg.port : undefined
  const replicas = typeof cfg.replicas === 'number' ? cfg.replicas : undefined
  const imagePullSecret = typeof cfg.imagePullSecret === 'string' ? cfg.imagePullSecret : undefined
  ctx.log('system', `deployment ${namespace}/${name} does not exist — creating it`)
  await apps.createNamespacedDeployment({
    namespace,
    body: newDeploymentBody(name, namespace, containerName, image, {
      port,
      replicas,
      imagePullSecret,
      identity: ctx.identity,
      resources: ctx.resources,
      pullPolicy,
      volumes: ctx.volumes,
    }),
  })

  if (port) {
    const core = kc.makeApiClient(CoreV1Api)
    const service = await core.readNamespacedService({ name, namespace }).catch(() => null)
    if (!service) {
      ctx.log('system', `service ${namespace}/${name} does not exist — creating it (ClusterIP :${port})`)
      await core.createNamespacedService({
        namespace,
        body: {
          apiVersion: 'v1',
          kind: 'Service',
          metadata: { name, namespace, labels: { 'app.kubernetes.io/managed-by': 'ibrahim' } },
          spec: {
            type: 'ClusterIP',
            selector: { 'app.kubernetes.io/name': name, 'app.kubernetes.io/managed-by': 'ibrahim' },
            ports: [{ name: 'http', port, targetPort: port, protocol: 'TCP' }],
          },
        },
      })
    }
  }
  return true
}

async function setDeploymentImage(
  kc: KubeConfig,
  namespace: string,
  name: string,
  container: string | undefined,
  image: string,
  ctx: DeployContext,
  port?: number,
  pullPolicy?: 'IfNotPresent' | 'Always',
): Promise<void> {
  const apps = kc.makeApiClient(AppsV1Api)
  const dep = await apps.readNamespacedDeployment({ name, namespace })
  const containerName = container ?? dep.spec?.template.spec?.containers[0]?.name
  if (!containerName) throw new Error(`deployment ${name} has no containers`)
  const drain = (ctx.service.drain as DrainConfig) ?? null
  const portMove = portMoveFor(dep, containerName, port)
  if (portMove) {
    ctx.log('system', `port changed: readiness now checks :${portMove.to}${portMove.from !== null ? ` (was :${portMove.from})` : ''}`)
    await moveServicePort(kc, namespace, name, portMove, ctx)
  }
  ctx.log(
    'system',
    `set image ${namespace}/${name} container=${containerName} → ${image}${
      drain ? ` (drain: ${drain.preStopSleepSeconds}s preStop, ${drain.gracePeriodSeconds}s grace)` : ''
    }`,
  )
  const current = dep.spec?.template.spec?.containers.find((c) => c.name === containerName)
  const envSecret = await syncEnvSecret(
    kc,
    namespace,
    name,
    (current?.envFrom ?? []) as unknown as Array<Record<string, unknown>>,
    ctx,
  )
  const body = deploymentPatchBody(
    containerName,
    image,
    identityUnderSelector(ctx.identity, dep.spec?.selector?.matchLabels),
    drain,
    portMove,
    envSecret,
    ctx.resources,
    pullPolicy,
  )
  if (ctx.volumes) {
    const patch = volumePatchFor(name, ctx.volumes, dep, containerName)
    applyVolumePatch(body, patch, containerName)
    if (patch.strategy?.type === 'Recreate' && dep.spec?.strategy?.type !== 'Recreate') {
      ctx.log('system', 'this app has a single-node disk, so each deploy now stops the old copy before starting the new one (a few seconds of downtime)')
    } else if (patch.strategy?.type === 'RollingUpdate') {
      ctx.log('system', 'no single-node disk left — deploys roll one copy at a time again')
    }
  }
  const resilient = ctx.resilience !== false
  if (isManagedDeployment(dep)) {
    const fields = resilienceTemplateFields(dep, resilient)
    if (fields) {
      Object.assign(body.spec!.template.spec as object, fields)
      ctx.log(
        'system',
        resilient
          ? `resilience: copies prefer different nodes, and a copy on a node that stops answering is replaced after ${RESILIENCE_TOLERATION_SECONDS}s (default 300s)`
          : 'resilience defaults are off for this environment — spread and fast eviction removed',
      )
    }
  }
  await apps.patchNamespacedDeployment(
    {
      name,
      namespace,
      body,
    },
    setHeaderOptions('Content-Type', PatchStrategy.StrategicMergePatch),
  )
  await watchRollout(apps, namespace, name, ctx)
  if (isManagedDeployment(dep)) {
    // best-effort: a cluster role without poddisruptionbudgets must not fail a
    // deploy that already rolled out
    try {
      const fresh = await apps.readNamespacedDeployment({ name, namespace })
      const sync = await syncDisruptionBudget(kc, namespace, fresh, {
        enabled: resilient,
        floor: await floorReplicas(kc, namespace, fresh),
      })
      if (sync.state !== 'none') ctx.log('system', sync.message)
    } catch (err) {
      ctx.log('system', `disruption budget not updated: ${(err as Error).message}`)
    }
  }
}

/** server-side apply of a manifest with {version} interpolated (kubectl-apply style). */
async function applyManifest(kc: KubeConfig, manifest: string, ctx: DeployContext): Promise<void> {
  const client = KubernetesObjectApi.makeApiClient(kc)
  const specs = loadAllYaml(manifest).filter(Boolean) as KubernetesObject[]
  for (const spec of specs) {
    spec.metadata = spec.metadata ?? {}
    spec.metadata.annotations = {
      ...spec.metadata.annotations,
      'ibrahim.deployment-id': ctx.deployment.id,
    }
    try {
      await client.read(spec as never)
      ctx.log('system', `apply (patch): ${spec.kind}/${spec.metadata.name}`)
      await client.patch(spec, undefined, undefined, undefined, undefined, PatchStrategy.MergePatch)
    } catch {
      ctx.log('system', `apply (create): ${spec.kind}/${spec.metadata.name}`)
      await client.create(spec)
    }
  }
}

// ---- PLAN_11 R3 §27: weighted routing -----------------------------------------------

/**
 * Which controller is installed. Read off IngressClasses, which every controller
 * registers and which needs no CRD-specific permission to list.
 *
 * A cluster we cannot read is `replicas`, not an assumption: claiming a
 * capability we failed to verify is exactly the state R3 exists to end.
 */
export function routingFromControllers(controllers: string[]): TrafficRouting {
  const all = controllers.map((c) => c.toLowerCase())
  if (all.some((c) => c.includes('ingress-nginx') || c.includes('nginx.org/ingress-controller'))) return 'ingress-nginx'
  if (all.some((c) => c.includes('traefik'))) return 'traefik'
  return 'replicas'
}

export async function probeKubeRouting(kc: KubeConfig): Promise<TrafficRouting> {
  try {
    const classes = await kc.makeApiClient(NetworkingV1Api).listIngressClass()
    return routingFromControllers(classes.items.map((item) => item.spec?.controller ?? ''))
  } catch {
    return 'replicas'
  }
}

const configuredRouting = (target: DeployTargetRow): TrafficRouting => {
  const cfg = (target.config as Record<string, unknown> | null) ?? {}
  const value = cfg.trafficRouting
  return value === 'ingress-nginx' || value === 'traefik' ? value : 'replicas'
}

const namespaceFor = (ctx: DeployContext): string => {
  const cfg = deployCfg(ctx.service)
  const targetCfg = (ctx.target.config as Record<string, unknown> | null) ?? {}
  if (typeof cfg.namespace === 'string' && cfg.namespace) return cfg.namespace
  if (typeof targetCfg.namespace === 'string' && targetCfg.namespace) return targetCfg.namespace
  return 'default'
}

/**
 * nginx-ingress splits traffic between two Ingresses for the same host: the
 * stable one, and a second carrying `canary: "true"`. An explicit name wins;
 * otherwise it is the stable Ingress's name with `-canary`, which is the
 * convention every nginx canary example uses.
 */
export function canaryIngressName(cfg: Record<string, unknown>): string | null {
  if (typeof cfg.canaryIngress === 'string' && cfg.canaryIngress) return cfg.canaryIngress
  if (typeof cfg.ingress === 'string' && cfg.ingress) return `${cfg.ingress}-canary`
  return null
}

/**
 * The fallback, and the honest one: approximate a share of traffic with a share
 * of the pods. It returns `honored: false` and says why in the log, so the UI can
 * stop rendering a percentage as though the cluster agreed to it.
 */
async function replicaWeight(
  ctx: DeployContext,
  kc: KubeConfig,
  weightPct: number,
  why: string,
): Promise<TrafficShift> {
  const cfg = deployCfg(ctx.service)
  const namespace = namespaceFor(ctx)
  if (typeof cfg.canaryDeployment !== 'string' || !cfg.canaryDeployment) {
    ctx.log('system', `canary weight ${weightPct}%: ${why}, and no canaryDeployment to scale — the weight is advisory`)
    return { weightPct, routing: 'replicas', honored: false, detail: `${why}; nothing to scale` }
  }
  const apps = kc.makeApiClient(AppsV1Api)
  const base = typeof cfg.deployment === 'string' ? cfg.deployment : ''
  const baseReplicas = base ? ((await apps.readNamespacedDeployment({ name: base, namespace })).spec?.replicas ?? 1) : 1
  const replicas = Math.max(1, Math.ceil((baseReplicas * weightPct) / 100))
  ctx.log(
    'system',
    `canary weight ${weightPct}%: ${why} — approximating with ${replicas} of ${baseReplicas} replicas on ${cfg.canaryDeployment}`,
  )
  await apps.patchNamespacedDeployment(
    { name: cfg.canaryDeployment, namespace, body: { spec: { replicas } } },
    setHeaderOptions('Content-Type', PatchStrategy.StrategicMergePatch),
  )
  return {
    weightPct,
    routing: 'replicas',
    honored: false,
    detail: `${replicas} of ${baseReplicas} instances on the new version (${why})`,
  }
}

const kubernetesDriver: DeployDriver = {
  async test(target, secrets) {
    try {
      const kc = kubeClientFor(target, secrets)
      const version = await kc.makeApiClient(VersionApi).getCode()
      const cfg = (target.config as Record<string, unknown> | null) ?? {}
      const namespace = typeof cfg.namespace === 'string' ? cfg.namespace : 'default'
      try {
        await kc.makeApiClient(CoreV1Api).readNamespace({ name: namespace })
      } catch (err) {
        const e = err as { code?: number; statusCode?: number; body?: { code?: number } }
        // §28 CS1: the raw answer is `namespaces "production" not found`, which
        // names the object and not what to do about it
        if ((e.body?.code ?? e.statusCode ?? e.code) === 404) {
          return {
            ok: false,
            message: `connected: ${version.gitVersion}, but namespace ${namespace} does not exist — create it from Cluster setup`,
          }
        }
        throw err
      }
      return { ok: true, message: `connected: ${version.gitVersion}, namespace ${namespace} reachable` }
    } catch (err) {
      return { ok: false, message: (err as Error).message }
    }
  },

  async deploy(ctx) {
    const kc = kubeClientFor(ctx.target, ctx.secrets)
    const targetCfg = (ctx.target.config as Record<string, unknown> | null) ?? {}
    const cfg = deployCfg(ctx.service)
    const namespace =
      typeof cfg.namespace === 'string' && cfg.namespace
        ? cfg.namespace
        : typeof targetCfg.namespace === 'string' && targetCfg.namespace
          ? targetCfg.namespace
          : 'default'

    if (typeof cfg.manifest === 'string' && cfg.manifest) {
      const manifest = cfg.manifest.replaceAll('{version}', ctx.deployment.version)
      await applyManifest(kc, manifest, ctx)
      if (typeof cfg.deployment === 'string' && cfg.deployment) {
        await watchRollout(kc.makeApiClient(AppsV1Api), namespace, cfg.deployment, ctx)
      }
      return
    }

    if (typeof cfg.deployment !== 'string' || !cfg.deployment || typeof cfg.image !== 'string' || !cfg.image) {
      throw new Error('kubernetes deployConfig requires { deployment, image } or { manifest }')
    }
    const pin = pinnedImage(cfg.image.replaceAll('{version}', ctx.deployment.version), ctx.releaseImage)
    if (!pin.pinned) ctx.log('system', `no release digest for ${pin.image} — imagePullPolicy=Always`)
    const container = typeof cfg.container === 'string' && cfg.container ? cfg.container : undefined
    if (ctx.volumes?.length) {
      // a canary or blue/green runs two versions at once; the second cannot
      // attach a single-node disk the first still holds, so the rollout would hang
      if (needsRecreate(ctx.volumes) && ctx.deployment.strategy !== 'rolling') {
        throw new Error(
          `this environment has a single-node disk, which cannot be shared by the two versions a ${ctx.deployment.strategy} deploy runs — use a rolling deploy or make the disk shared (ReadWriteMany)`,
        )
      }
      await ensureVolumes(kc, namespace, cfg.deployment, ctx.volumes, ctx.log)
    }
    try {
      // first deploy into an empty namespace: make the workload the patch below
      // needs, instead of 404ing on something nobody was told to create by hand
      await ensureWorkload(kc, namespace, cfg.deployment, container ?? cfg.deployment, pin.image, cfg, ctx, pin.pullPolicy)
      await setDeploymentImage(
        kc,
        namespace,
        cfg.deployment,
        container,
        pin.image,
        ctx,
        typeof cfg.port === 'number' ? cfg.port : undefined,
        pin.pullPolicy,
      )
    } catch (err) {
      // docs/APP_STORAGE.md S3 — a rollout that times out says nothing about why;
      // when the app has disks, the reason is usually one of them, so ask the
      // cluster and put the answer where the failure catalog and the user read
      if (!ctx.volumes?.length) throw err
      const diagnosis = await diagnoseVolumes(kc, namespace, cfg.deployment, ctx.volumes).catch(() => null)
      const lines = diagnosis ? problemLogLines(diagnosis.problems) : []
      for (const line of lines) ctx.log('system', line)
      if (!lines.length) throw err
      throw new Error(`${(err as Error).message} — ${lines[0]}`)
    }
  },

  async probeTrafficRouting(target, secrets) {
    return probeKubeRouting(kubeClientFor(target, secrets))
  },

  async setTrafficWeight(ctx, weightPct) {
    const kc = kubeClientFor(ctx.target, ctx.secrets)
    const cfg = deployCfg(ctx.service)
    const namespace = namespaceFor(ctx)
    const routing = configuredRouting(ctx.target)

    // PLAN_11 R3 §27: a real weight when the cluster can carry one. The
    // annotation is a single patch and needs nothing installed on the majority
    // of clusters, which already run nginx-ingress.
    if (routing === 'ingress-nginx') {
      const canaryIngress = canaryIngressName(cfg)
      if (!canaryIngress) {
        return replicaWeight(ctx, kc, weightPct, 'no deployConfig.ingress to derive a canary Ingress from')
      }
      const networking = kc.makeApiClient(NetworkingV1Api)
      try {
        await networking.patchNamespacedIngress(
          {
            name: canaryIngress,
            namespace,
            body: {
              metadata: {
                annotations: {
                  'nginx.ingress.kubernetes.io/canary': 'true',
                  'nginx.ingress.kubernetes.io/canary-weight': String(weightPct),
                },
              },
            },
          },
          setHeaderOptions('Content-Type', PatchStrategy.MergePatch),
        )
      } catch (err) {
        // a missing canary Ingress is a configuration problem, not a cluster
        // problem — approximate, and say exactly what is missing
        return replicaWeight(ctx, kc, weightPct, `could not patch Ingress ${canaryIngress}: ${(err as Error).message}`)
      }
      ctx.log('system', `canary weight ${weightPct}% → Ingress ${namespace}/${canaryIngress} canary-weight annotation`)
      return {
        weightPct,
        routing,
        honored: true,
        detail: `nginx-ingress canary-weight on ${canaryIngress}`,
      }
    }

    if (routing === 'traefik') {
      const weighted = typeof cfg.traefikService === 'string' && cfg.traefikService ? cfg.traefikService : null
      const stable = typeof cfg.service === 'string' ? cfg.service : null
      const canaryService = typeof cfg.canaryService === 'string' ? cfg.canaryService : null
      const port = typeof cfg.servicePort === 'number' ? cfg.servicePort : 80
      if (!weighted || !stable || !canaryService) {
        return replicaWeight(
          ctx,
          kc,
          weightPct,
          'traefik weighting needs deployConfig.traefikService, .service and .canaryService',
        )
      }
      const client = KubernetesObjectApi.makeApiClient(kc)
      const body = {
        apiVersion: 'traefik.io/v1alpha1',
        kind: 'TraefikService',
        metadata: { name: weighted, namespace },
        spec: {
          weighted: {
            services: [
              { name: stable, port, weight: 100 - weightPct },
              { name: canaryService, port, weight: weightPct },
            ],
          },
        },
      } as unknown as KubernetesObject
      try {
        await client.read(body as never)
        await client.patch(body, undefined, undefined, undefined, undefined, PatchStrategy.MergePatch)
      } catch {
        try {
          await client.create(body)
        } catch (err) {
          return replicaWeight(ctx, kc, weightPct, `could not write TraefikService ${weighted}: ${(err as Error).message}`)
        }
      }
      ctx.log('system', `canary weight ${weightPct}% → TraefikService ${namespace}/${weighted}`)
      return { weightPct, routing, honored: true, detail: `traefik weighted service ${weighted}` }
    }

    return replicaWeight(ctx, kc, weightPct, 'no canary-capable ingress controller on this target')
  },

  async promote(ctx) {
    // blue/green switch: repoint the Service selector at the new version label
    const cfg = deployCfg(ctx.service)
    if (typeof cfg.service !== 'string' || !cfg.service) {
      ctx.log('system', 'promote: no deployConfig.service configured — nothing to switch')
      return
    }
    const kc = kubeClientFor(ctx.target, ctx.secrets)
    const core = kc.makeApiClient(CoreV1Api)
    const namespace = typeof cfg.namespace === 'string' && cfg.namespace ? cfg.namespace : 'default'
    const selectorKey = typeof cfg.selectorKey === 'string' && cfg.selectorKey ? cfg.selectorKey : 'version'
    ctx.log('system', `promote: ${cfg.service} selector ${selectorKey}=${ctx.deployment.version}`)
    await core.patchNamespacedService(
      { name: cfg.service, namespace, body: { spec: { selector: { [selectorKey]: ctx.deployment.version } } } },
      setHeaderOptions('Content-Type', PatchStrategy.StrategicMergePatch),
    )
  },
}

// ---- ssh (ssh2) ---------------------------------------------------------------------

function sshConnectConfig(target: DeployTargetRow, secrets: TargetSecrets): ConnectConfig {
  const cfg = (target.config as Record<string, unknown> | null) ?? {}
  const conn: ConnectConfig = {
    host: String(cfg.host ?? ''),
    port: typeof cfg.port === 'number' ? cfg.port : 22,
    username: String(cfg.user ?? ''),
    readyTimeout: 15_000,
  }
  if (secrets.sshKey) conn.privateKey = secrets.sshKey
  else if (secrets.sshPassword) conn.password = secrets.sshPassword
  else throw new Error('ssh credentials missing from vault')
  return conn
}

function sshConnect(conn: ConnectConfig): Promise<Client> {
  return new Promise((resolve, reject) => {
    const client = new Client()
    client.on('ready', () => resolve(client))
    client.on('error', reject)
    client.connect(conn)
  })
}

/** split a byte stream into lines and forward each one to the sink */
function lineSplitter(onLine: (line: string) => void): { push: (chunk: Buffer) => void; flush: () => void } {
  let buf = ''
  return {
    push(chunk) {
      buf += chunk.toString('utf8')
      let nl: number
      while ((nl = buf.indexOf('\n')) !== -1) {
        onLine(buf.slice(0, nl).replace(/\r$/, ''))
        buf = buf.slice(nl + 1)
      }
    },
    flush() {
      if (buf.length > 0) onLine(buf)
      buf = ''
    },
  }
}

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`

async function sshExec(
  client: Client,
  script: string,
  env: Record<string, string>,
  log: DeployLogSink,
): Promise<number> {
  // env via export prefix — sshd AcceptEnv is usually locked down, inline is portable
  const exports = Object.entries(env)
    .map(([k, v]) => `export ${k}=${shellQuote(v)}`)
    .join('\n')
  const full = exports ? `${exports}\n${script}` : script
  return new Promise((resolve, reject) => {
    client.exec(full, (err, stream) => {
      if (err) return reject(err)
      const stdout = lineSplitter((line) => log('stdout', line))
      const stderr = lineSplitter((line) => log('stderr', line))
      const timer = setTimeout(() => {
        log('system', `ssh script timed out after ${config.DEPLOY_ROLLOUT_TIMEOUT_MS}ms`)
        stream.close()
        reject(new Error('ssh script timed out'))
      }, config.DEPLOY_ROLLOUT_TIMEOUT_MS)
      stream.on('data', (chunk: Buffer) => stdout.push(chunk))
      stream.stderr.on('data', (chunk: Buffer) => stderr.push(chunk))
      stream.on('close', (code: number | null) => {
        clearTimeout(timer)
        stdout.flush()
        stderr.flush()
        resolve(code ?? -1)
      })
      stream.on('error', (streamErr: Error) => {
        clearTimeout(timer)
        reject(streamErr)
      })
    })
  })
}

async function runSshScript(ctx: DeployContext, script: string): Promise<void> {
  const client = await sshConnect(sshConnectConfig(ctx.target, ctx.secrets))
  try {
    const env = {
      ...ctx.env,
      ...envKeysEnv(ctx.env),
      IBRAHIM_ENVIRONMENT: ctx.deployment.environment,
      IBRAHIM_VERSION: ctx.deployment.version,
      IBRAHIM_COMMIT_SHA: ctx.deployment.commitSha,
      IBRAHIM_DEPLOYMENT_ID: ctx.deployment.id,
      ...artifactEnv(ctx.artifacts),
    }
    // `{version}` is the platform's release placeholder everywhere else a deploy
    // config carries one (`cfg.image` on kubernetes, swarm and railway). The
    // generated ssh script has always contained it and nothing ever substituted
    // it, so an app on an ssh target ran `docker pull repo/app:{version}`.
    const exit = await sshExec(client, script.replaceAll('{version}', ctx.deployment.version), env, ctx.log)
    if (exit !== 0) throw new Error(`deploy script exited with code ${exit}`)
  } finally {
    client.end()
  }
}

/**
 * One short command on an ssh target outside a deploy — the application power
 * switch (`docker stop`/`docker start`). Output is collected rather than
 * streamed, because there is no deployment log to stream it into.
 */
export async function sshRun(
  target: DeployTargetRow,
  secrets: TargetSecrets,
  script: string,
): Promise<{ exit: number; output: string }> {
  const client = await sshConnect(sshConnectConfig(target, secrets))
  try {
    const lines: string[] = []
    const exit = await sshExec(client, script, {}, (_stream, line) => lines.push(line))
    return { exit, output: lines.join('\n').trim() }
  } finally {
    client.end()
  }
}

const sshDriver: DeployDriver = {
  async test(target, secrets) {
    try {
      const client = await sshConnect(sshConnectConfig(target, secrets))
      try {
        const exit = await sshExec(client, 'echo connectivity-ok', {}, () => {})
        return exit === 0
          ? { ok: true, message: 'ssh connection ok' }
          : { ok: false, message: `probe command exited with code ${exit}` }
      } finally {
        client.end()
      }
    } catch (err) {
      return { ok: false, message: (err as Error).message }
    }
  },

  async deploy(ctx) {
    const cfg = deployCfg(ctx.service)
    if (typeof cfg.deployScript !== 'string' || !cfg.deployScript) {
      throw new Error('ssh deployConfig requires { deployScript }')
    }
    ctx.log('system', `ssh deploy → ${(ctx.target.config as Record<string, unknown>).host}`)
    await runSshScript(ctx, cfg.deployScript)
  },

  async promote(ctx) {
    const cfg = deployCfg(ctx.service)
    if (typeof cfg.promoteScript !== 'string' || !cfg.promoteScript) {
      ctx.log('system', 'promote: no deployConfig.promoteScript configured — nothing to switch')
      return
    }
    await runSshScript(ctx, cfg.promoteScript)
  },
}

// ---- the registry -------------------------------------------------------------------

/**
 * PLAN_11 R4 — every target type is implemented. The three that used to throw
 * `not implemented yet` live in their own files: the hosted providers speak
 * HTTP through the shared egress guard, Swarm speaks the Docker API.
 *
 * Imported at the bottom so the modules can import `DeployContext`/`DeployDriver`
 * from here without a cycle at module-init time.
 */

/** mutable registry — tests may swap entries for fakes */
export const deployDrivers: Record<TargetType, DeployDriver> = {
  kubernetes: kubernetesDriver,
  ssh: sshDriver,
  docker_swarm: dockerSwarmDriver,
  vercel: vercelDriver,
  railway: railwayDriver,
  // a host we already own a signed channel into — see `agent.ts`
  agent: agentDriver,
}
