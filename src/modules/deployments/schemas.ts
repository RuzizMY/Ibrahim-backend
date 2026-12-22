import { z } from 'zod'
import { errors } from '../../lib/errors.js'
import { validateEntryAddress, validateRoutingConfig } from './routing-config.js'

/** §13.1 shapes — validated at the route layer, stored as jsonb. */

export const DEPLOY_ENVIRONMENTS = ['dev', 'staging', 'production'] as const
export type DeployEnvironment = (typeof DEPLOY_ENVIRONMENTS)[number]
export const environmentSchema = z.enum(DEPLOY_ENVIRONMENTS)

export const TARGET_TYPES = ['kubernetes', 'docker_swarm', 'ssh', 'vercel', 'railway', 'agent'] as const
export type TargetType = (typeof TARGET_TYPES)[number]

/**
 * PLAN_11 R3 §27 — how a canary's weight is actually honoured on this target.
 *
 * Probed on connect and stored on `deploy_targets.config.trafficRouting`, the
 * way Cloudflare capabilities already are. `replicas` is the honest name for
 * what every cluster without a canary-capable ingress does: approximate a
 * percentage by pod count. It is a fallback that SAYS it is one, rather than a
 * UI implying a weight the cluster is not honouring.
 *
 * PLAN_11 R4 adds `none`, for a target that cannot split traffic at all: Vercel
 * and Railway promote a whole deployment or none of it. Reporting that as
 * `replicas` would be a second, quieter version of the same lie.
 */
export const TRAFFIC_ROUTING = ['ingress-nginx', 'traefik', 'aws-alb', 'replicas', 'none'] as const
export type TrafficRouting = (typeof TRAFFIC_ROUTING)[number]
export const trafficRoutingSchema = z.enum(TRAFFIC_ROUTING)

export const STRATEGIES = ['rolling', 'blue_green', 'canary'] as const
export type DeployStrategy = (typeof STRATEGIES)[number]

export const DEPLOYMENT_STATUSES = ['pending', 'in_progress', 'healthy', 'unhealthy', 'rolled_back', 'failed'] as const

// ---- targets (§13.1–13.2) ---------------------------------------------------------

/** secret material — write-only, stored in the vault under the target id */
export const targetSecretsSchema = z
  .object({
    /** kubernetes: full kubeconfig yaml */
    kubeconfig: z.string().max(256 * 1024),
    /** ssh: private key (PEM) */
    sshKey: z.string().max(64 * 1024),
    /** ssh: password auth alternative */
    sshPassword: z.string().max(1024),
    /** vercel/railway: API token */
    token: z.string().max(4096),
    /**
     * PLAN_11 R4 docker_swarm: client TLS for the manager's Docker API. All
     * three or none — a half-configured mTLS client fails at connect time with
     * a message about certificates that says nothing about which one is missing.
     */
    dockerCa: z.string().max(64 * 1024),
    dockerCert: z.string().max(64 * 1024),
    dockerKey: z.string().max(64 * 1024),
  })
  .partial()
export type TargetSecrets = z.infer<typeof targetSecretsSchema>

export const createTargetSchema = z.object({
  name: z.string().min(1).max(200),
  type: z.enum(TARGET_TYPES),
  config: z.record(z.unknown()).default({}),
  secrets: targetSecretsSchema.default({}),
})

export const patchTargetSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  config: z.record(z.unknown()).optional(),
  secrets: targetSecretsSchema.optional(),
})

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** per-type required fields — checked on create (patch may omit already-set secrets) */
export function validateTargetInput(
  type: TargetType,
  config: Record<string, unknown>,
  secrets: TargetSecrets,
  isCreate: boolean,
): void {
  if (type === 'kubernetes' && isCreate && !secrets.kubeconfig) {
    throw errors.badRequest('kubeconfig_required', 'kubernetes targets require secrets.kubeconfig')
  }
  // KUBERNETES.md §28 CS1: per-target ingress class + TLS mode
  // the public address is for every target: off a cluster it is the only way DNS gets an answer
  if (type === 'kubernetes') validateRoutingConfig(config)
  else validateEntryAddress(config)
  if (type === 'ssh') {
    if (typeof config.host !== 'string' || !config.host || typeof config.user !== 'string' || !config.user) {
      throw errors.badRequest('ssh_config_invalid', 'ssh targets require config.host and config.user')
    }
    if (isCreate && !secrets.sshKey && !secrets.sshPassword) {
      throw errors.badRequest('ssh_credentials_required', 'ssh targets require secrets.sshKey or secrets.sshPassword')
    }
  }
  if ((type === 'vercel' || type === 'railway') && isCreate && !secrets.token) {
    throw errors.badRequest('token_required', `${type} targets require secrets.token`)
  }
  /**
   * An agent target names a node and nothing else. There is deliberately no
   * secret: the credential is the node's own enrollment, and inventing a second
   * one here would mean two answers to "may the platform run this script on that
   * host" — the node policy is the only one that gets to answer.
   */
  if (type === 'agent') {
    const nodeId = config.nodeId
    if (typeof nodeId !== 'string' || !UUID_RE.test(nodeId)) {
      throw errors.badRequest('agent_config_invalid', 'agent targets require config.nodeId (an enrolled Fleet Agent node)')
    }
    if (config.cwd !== undefined && (typeof config.cwd !== 'string' || !config.cwd.startsWith('/'))) {
      throw errors.badRequest('agent_cwd_invalid', 'config.cwd must be an absolute path')
    }
  }
  if (type === 'docker_swarm') {
    if (typeof config.host !== 'string' || !config.host) {
      throw errors.badRequest('swarm_config_invalid', 'docker_swarm targets require config.host (a manager node)')
    }
    // partial TLS is the failure that costs an afternoon: the connection is
    // refused for a reason the error never names
    const provided = [secrets.dockerCa, secrets.dockerCert, secrets.dockerKey].filter(Boolean).length
    if (provided > 0 && provided < 3) {
      throw errors.badRequest(
        'swarm_tls_incomplete',
        'docker_swarm TLS needs all three of secrets.dockerCa, secrets.dockerCert and secrets.dockerKey',
      )
    }
  }
}

// ---- deployable services (§13.1) ---------------------------------------------------

/**
 * PLAN_11 R3 §27 — metric-based canary analysis.
 *
 * Optional. Without it a canary behaves exactly as it did: step, hold, probe.
 * With it, each hold window is also judged against the telemetry we already
 * collect, so a release that is up but wrong — 500s, or twice the latency —
 * fails the canary without any probe ever going red.
 *
 * `minSamples` is the honesty valve. Below it there is not enough traffic to
 * judge anything, and the step reports **inconclusive** rather than reading
 * "healthy" out of an absence of data.
 */
/** docs/ANALYTICS.md R5 — the real-user ceilings a canary step is also judged by. */
export const canaryRumSchema = z.object({
  /** % of canary sessions that saw an error; null = do not judge it */
  maxErrorRatePct: z.number().min(0).max(100).nullable().default(5),
  /** canary error rate minus stable's, in points; null = no comparison */
  maxErrorRateIncreasePct: z.number().min(0).max(100).nullable().default(null),
  /** absolute p75 ceilings, ms; null = not judged */
  maxInpP75Ms: z.number().min(1).max(60_000).nullable().default(null),
  maxLcpP75Ms: z.number().min(1).max(120_000).nullable().default(null),
  /** canary p75 against stable's, in %; null = no comparison */
  maxInpIncreasePct: z.number().min(0).max(1000).nullable().default(null),
  /** canary sessions needed before anything is judged */
  minSessions: z.number().int().min(1).max(1_000_000).default(20),
  /** RUM's own environment text (`data-env`); omit to read every environment */
  env: z.string().min(1).max(64).optional(),
})
export type CanaryRumConfig = z.infer<typeof canaryRumSchema>

export const canaryAnalysisSchema = z.object({
  /** absolute ceiling on the error rate during the hold */
  maxErrorRatePct: z.number().min(0).max(100).default(5),
  /** absolute ceiling on p95 latency; null = do not judge latency */
  maxLatencyP95Ms: z.number().min(1).max(600_000).nullable().default(null),
  /**
   * Also compare against the window BEFORE the deploy: a service that always
   * runs at 4% errors should not pass a 5% bar while doubling to 8%. null
   * disables the comparison and leaves only the absolute ceilings.
   */
  maxErrorRateIncreasePct: z.number().min(0).max(100).nullable().default(null),
  maxLatencyIncreasePct: z.number().min(0).max(1000).nullable().default(null),
  /** how far back the baseline window reaches, ending when this deploy started */
  baselineMinutes: z.number().min(1).max(24 * 60).default(30),
  /** requests needed in the hold window before a verdict means anything */
  minSamples: z.number().int().min(0).max(1_000_000).default(50),
  /**
   * How long an inconclusive step keeps waiting for traffic before
   * `onInconclusive` decides. Extends the hold; it never shortens it.
   */
  maxExtraHoldMinutes: z.number().min(0).max(24 * 60).default(15),
  /**
   * What to do when the extra hold expires and there is still not enough
   * traffic. `fail` by default — "we could not verify this release" must not
   * quietly become "shipped it". A genuinely low-traffic service says
   * `promote` (or `minSamples: 0`) on purpose.
   */
  onInconclusive: z.enum(['fail', 'promote']).default('fail'),
  /** telemetry service name; defaults to the deployable service's slug */
  service: z.string().max(200).optional(),
  /**
   * docs/ANALYTICS.md R5 — real users as an extra signal. The sessions that ran THIS
   * release (`app.version` matching the deployment's version or commit, the R3 join) are
   * compared with every other version live in the same hold window. It can only FAIL a
   * step: too few canary sessions is logged and never holds the canary, because a 5%
   * weight on a quiet site may see no browser at all inside a hold. Needs the service to
   * belong to an Application with RUM installed and `data-version` stamped.
   */
  rum: canaryRumSchema.nullable().optional(),
})
export type CanaryAnalysisConfig = z.infer<typeof canaryAnalysisSchema>

export const canarySchema = z.object({
  steps: z
    .array(
      z.object({
        weightPct: z.number().int().min(1).max(100),
        holdMinutes: z.number().min(0).max(24 * 60),
      }),
    )
    .min(1)
    .max(10),
  analysis: canaryAnalysisSchema.nullable().optional(),
})
export type CanaryConfig = z.infer<typeof canarySchema>

/**
 * PLAN_11 R3 §29 — graceful shutdown.
 *
 * Kubernetes sends SIGTERM and removes the pod from the Service endpoints at the
 * same moment, and those two propagate at different speeds: for a second or so
 * the kube-proxy rules on some nodes still point at a pod that has already begun
 * shutting down. `preStopSleepSeconds` is the pod doing nothing while that
 * settles — it is the whole reason a rolling deploy drops requests without one.
 */
export const drainSchema = z
  .object({
    /** k8s `terminationGracePeriodSeconds` — how long SIGTERM has before SIGKILL */
    gracePeriodSeconds: z.number().int().min(0).max(3600).default(30),
    /** preStop sleep, so endpoint removal wins the race against SIGTERM */
    preStopSleepSeconds: z.number().int().min(0).max(300).default(5),
  })
  .nullable()
export type DrainConfig = z.infer<typeof drainSchema>

export const healthCheckSchema = z
  .discriminatedUnion('type', [
    z.object({
      type: z.literal('http'),
      path: z.string().min(1).max(500).default('/'),
      port: z.number().int().min(1).max(65535),
      /** probe origin host — defaults to the ssh target host; k8s needs it set */
      host: z.string().max(500).optional(),
      intervalSeconds: z.number().min(1).max(300).default(10),
      failureThreshold: z.number().int().min(1).max(20).default(3),
    }),
    z.object({
      type: z.literal('tcp'),
      port: z.number().int().min(1).max(65535),
      host: z.string().max(500).optional(),
      intervalSeconds: z.number().min(1).max(300).default(10),
      failureThreshold: z.number().int().min(1).max(20).default(3),
    }),
  ])
  .nullable()
export type HealthCheckConfig = z.infer<typeof healthCheckSchema>

const serviceBase = {
  name: z.string().min(1).max(200),
  projectId: z.string().uuid().nullable().optional(),
  targetId: z.string().uuid(),
  strategy: z.enum(STRATEGIES).default('rolling'),
  canary: canarySchema.nullable().optional(),
  healthCheck: healthCheckSchema.default(null),
  /** PLAN_11 R3 §29 — graceful shutdown; null keeps the cluster's own defaults */
  drain: drainSchema.default(null),
  /**
   * driver-specific shape:
   *  kubernetes: { namespace, deployment, container?, image: "repo/app:{version}", manifest? }
   *  ssh:        { deployScript, promoteScript? }
   */
  deployConfig: z.record(z.unknown()).default({}),
  autoRollback: z.boolean().default(false),
}

export const createServiceSchema = z.object(serviceBase).superRefine((val, ctx) => {
  if (val.strategy === 'canary' && !val.canary) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['canary'], message: 'canary strategy requires canary.steps' })
  }
})

export const patchServiceSchema = z
  .object(serviceBase)
  .partial()
  .superRefine((val, ctx) => {
    if (val.strategy === 'canary' && val.canary === null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['canary'], message: 'canary strategy requires canary.steps' })
    }
  })

// ---- deployments (§13.2) -----------------------------------------------------------

/**
 * PLAN_11 §22: deploy a release, or deploy a bare version string.
 *
 * `releaseId` is the promotion path — the same immutable artifact moving from
 * staging to production, with its version and commit read from the release
 * rather than retyped by the caller. `version` remains for services that have
 * no CI project behind them.
 */
export const deployRequestSchema = z
  .object({
    environment: environmentSchema,
    version: z.string().min(1).max(200).optional(),
    commitSha: z.string().max(64).default(''),
    releaseId: z.string().uuid().optional(),
  })
  .refine((v) => Boolean(v.version) || Boolean(v.releaseId), {
    message: 'deploy needs either `version` or `releaseId`',
  })

export type TriggeredBy =
  | { kind: 'pipeline'; runId: string }
  | { kind: 'manual'; userId: string }
  | { kind: 'rollback'; fromDeploymentId: string }

export const deploymentsQuerySchema = z.object({
  serviceId: z.string().uuid().optional(),
  environment: environmentSchema.optional(),
  status: z.enum(DEPLOYMENT_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
})

// ---- env vars & secret groups (§13.4) ----------------------------------------------

export const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/

export const envVarsPutSchema = z.object({
  vars: z
    .array(
      z.object({
        key: z.string().regex(ENV_KEY_RE),
        value: z.string().max(65536),
        isSecret: z.boolean().default(false),
      }),
    )
    .min(1)
    .max(200),
})

export const envQuerySchema = z.object({ environment: environmentSchema })

export const createSecretGroupSchema = z
  .object({
    name: z.string().min(1).max(200),
    scope: z.enum(['workspace', 'project', 'service']),
    projectId: z.string().uuid().nullable().optional(),
    serviceId: z.string().uuid().nullable().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.scope === 'project' && !val.projectId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['projectId'], message: 'project scope requires projectId' })
    }
    if (val.scope === 'service' && !val.serviceId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['serviceId'], message: 'service scope requires serviceId' })
    }
  })

export const patchSecretGroupSchema = z.object({ name: z.string().min(1).max(200) })

export const secretGroupKeySchema = z.object({
  key: z.string().regex(ENV_KEY_RE),
  value: z.string().max(65536),
})

// ---- deployment events (§13.2 → plan 08 annotations, plan 15 service events) --------

export const deploymentEventsQuerySchema = z.object({
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  serviceId: z.string().uuid().optional(),
})
