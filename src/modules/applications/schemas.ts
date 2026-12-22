import { z } from 'zod'
import { JAVA_DISTRIBUTIONS } from './java.js'
import { APP_RUNTIMES, SCRIPT_RECIPES } from './recipes.js'
import { drainSchema } from '../deployments/schemas.js'

/**
 * PLAN_6 A0 — zod for the Application façade. Every jsonb column on
 * `applications` is validated here rather than in the DB (§3 convention).
 */

export const APP_KINDS = ['web', 'api', 'static', 'docker', 'worker', 'k8s'] as const
export const APP_ENV_SLOTS = ['dev', 'staging', 'production'] as const
export const APP_STATUSES = ['never_deployed', 'deploying', 'healthy', 'failed'] as const

export type AppKind = (typeof APP_KINDS)[number]
export type AppEnvSlot = (typeof APP_ENV_SLOTS)[number]
export type AppStatus = (typeof APP_STATUSES)[number]

/** A1 detection output, stored verbatim so the wizard can show what was found. */
export const detectedSchema = z
  .object({
    stack: z.array(z.string()).optional(),
    framework: z.string().nullable().optional(),
    language: z.string().nullable().optional(),
    kind: z.enum(APP_KINDS).optional(),
    packageManager: z.string().nullable().optional(),
    installCommand: z.string().nullable().optional(),
    buildCommand: z.string().nullable().optional(),
    startCommand: z.string().nullable().optional(),
    testCommand: z.string().nullable().optional(),
    port: z.number().int().min(1).max(65535).nullable().optional(),
    rootDir: z.string().optional(),
    dockerfilePath: z.string().nullable().optional(),
    nodeVersion: z.string().nullable().optional(),
    nextStandalone: z.boolean().optional(),
    javaVersion: z.string().nullable().optional(),
    pythonVersion: z.string().nullable().optional(),
    healthPath: z.string().nullable().optional(),
    monorepo: z.boolean().optional(),
    monorepoPackages: z.array(z.string()).optional(),
    monorepoNote: z.string().nullable().optional(),
    confidence: z.number().min(0).max(1).optional(),
    needsReview: z.boolean().optional(),
    evidence: z.array(z.string()).optional(),
    probedAt: z.string().optional(),
  })
  .passthrough()

/**
 * A1 — `POST /applications/detect`. Creates nothing: connection + repo + ref in,
 * a recommendation out. `rootDir` re-runs detection inside a monorepo package.
 */
export const detectRequestSchema = z.object({
  connectionId: z.string().uuid(),
  repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/, 'repo must be "org/name"'),
  ref: z.string().min(1).max(200).optional(),
  rootDir: z.string().max(512).optional(),
  /**
   * PLAN_11 R5 §9 — what the user said they are deploying. It BIASES the answer,
   * it does not decide it: a tie between rules is broken toward the kind the
   * user picked, and the recommended kind stays theirs. Evidence still wins,
   * because the repository is the thing that knows.
   */
  kind: z.enum(APP_KINDS).optional(),
})

/**
 * The repository binding a new Application is created with. Creating it writes a
 * CI `projects` row through the shipped pipeline conventions — the Application
 * points at it, exactly as an adopted one does.
 */
export const applicationSourceSchema = z.object({
  connectionId: z.string().uuid(),
  repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/, 'repo must be "org/name"'),
  defaultBranch: z.string().min(1).max(200).default('main'),
})

/**
 * A prebuilt image, named WITHOUT its tag: `quay.io/debezium/connect`,
 * `registry.local:5000/team/app`. Both halves end up inside a generated shell
 * script on ssh and agent targets, so the grammar is the registry's own and
 * nothing wider — no spaces, no quotes, nothing a shell would read.
 */
export const IMAGE_REPOSITORY_RE = /^[a-z0-9][a-z0-9._-]*(:[0-9]{1,5})?(\/[a-z0-9][a-z0-9._-]*)*$/
export const IMAGE_TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/

/** The reviewed config A2 provisions a pipeline + deploy service from. */
export const appConfigSchema = z
  .object({
    /**
     * Run an image somebody else already built. There is no repository, no
     * pipeline and no registry of ours in the path: a deploy is "pull this tag
     * and run it". Mutually exclusive with a repository — an application is
     * built here or it is not.
     */
    image: z
      .string()
      .max(255)
      .regex(IMAGE_REPOSITORY_RE, 'an image name without its tag, e.g. "quay.io/debezium/connect"')
      .nullable()
      .optional(),
    /** `image` only — the tag a Deploy with no arguments runs; absent reads as `latest` */
    imageTag: z.string().regex(IMAGE_TAG_RE, 'an image tag, e.g. "3.0" or "latest"').nullable().optional(),
    buildCommand: z.string().max(2000).nullable().optional(),
    startCommand: z.string().max(2000).nullable().optional(),
    installCommand: z.string().max(2000).nullable().optional(),
    port: z.number().int().min(1).max(65535).nullable().optional(),
    rootDir: z.string().max(512).optional(),
    /**
     * Repository-relative. Absent or null follows detection; an EMPTY string is
     * "do not use the repository's Dockerfile" — the one way to opt out of one
     * detection found.
     */
    dockerfilePath: z.string().max(512).nullable().optional(),
    /** folder the image is built from, repository-relative; '' is the whole checkout */
    dockerContext: z
      .string()
      .max(512)
      .refine((v) => !v.split('/').includes('..'), 'must stay inside the repository')
      .nullable()
      .optional(),
    nodeVersion: z.string().max(32).nullable().optional(),
    /** a JDK major (`17`, `21`); absent follows detection */
    javaVersion: z.string().max(32).nullable().optional(),
    /** whose JDK build the generated image runs on; absent reads as `temurin` */
    javaDistribution: z.enum(JAVA_DISTRIBUTIONS).nullable().optional(),
    /** a Python minor (`3.11`, `3.13`); absent follows detection */
    pythonVersion: z.string().max(32).nullable().optional(),
    /** where the application answers "are you up"; absent follows detection */
    healthPath: z
      .string()
      .max(500)
      .regex(/^\/[^\s]*$/, 'must be a path starting with /')
      .nullable()
      .optional(),
    /** which A7 template generates this app's pipeline definition */
    template: z.enum(['simple', 'automatic', 'safe', 'enterprise']).optional(),
    /**
     * PLAN_13 S0 — HOW it runs, beside the target's WHERE. Absent reads as
     * `container`, which is what every application stored before this shipped.
     */
    runtime: z.enum(APP_RUNTIMES).optional(),
    /** `runtime: 'script'` only — which starting script we generate */
    scriptRecipe: z.enum(SCRIPT_RECIPES).optional(),
    /** where releases are unpacked on the host (script / static runtimes) */
    installDir: z.string().max(512).nullable().optional(),
    /** `runtime: 'static'` only — the web root the host already serves */
    webRoot: z.string().max(512).nullable().optional(),
    /** `runtime: 'static'` only — the folder the build writes, relative to rootDir */
    outputDir: z.string().max(512).nullable().optional(),
    /**
     * slim-image.ts — a Next.js app whose next.config does not set
     * `output: 'standalone'` builds as one anyway (NEXT_PRIVATE_STANDALONE on the
     * Build step) and ships the standalone server when the build wrote one; when
     * it did not, the usual image. Per app, turned on by a person ("Try standalone").
     */
    tryStandalone: z.boolean().optional(),
  })
  .passthrough()

export type AppConfig = z.infer<typeof appConfigSchema>
export type AppDetected = z.infer<typeof detectedSchema>

export const trafficRouterSchema = z
  .object({
    type: z.enum(['none', 'aws_alb', 'kubernetes_ingress', 'host_proxy']),
    strategy: z.enum(['instant', 'rolling', 'gradual']),
    preset: z.enum(['5-25-50-100', '10-50-100', 'manual']).optional(),
    autoRollback: z.boolean().optional(),
    healthCheckPath: z.string().min(1).max(500).optional(),
    aws: z
      .object({
        cloudAccountId: z.string().uuid().optional(),
        region: z.string().min(1).max(80).optional(),
        listenerArn: z.string().min(1).max(2048).optional(),
        ruleArn: z.string().min(1).max(2048).optional(),
        stableTargetGroupArn: z.string().min(1).max(2048).optional(),
        canaryTargetGroupArn: z.string().min(1).max(2048).optional(),
        stickinessSeconds: z.number().int().min(1).max(604800).optional(),
      })
      .optional(),
    hostProxy: z
      .object({
        kind: z.enum(['nginx', 'haproxy', 'traefik']).optional(),
        configPath: z.string().max(1024).optional(),
        reloadCommand: z.string().max(2000).optional(),
      })
      .optional(),
  })
  .superRefine((val, ctx) => {
    if (val.type === 'none' && val.strategy === 'gradual') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['strategy'], message: 'gradual rollout needs a traffic router' })
    }
    if (val.type === 'aws_alb') {
      if (val.strategy !== 'gradual') {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['strategy'], message: 'aws_alb requires strategy=gradual' })
      }
      for (const key of ['cloudAccountId', 'region', 'ruleArn', 'stableTargetGroupArn', 'canaryTargetGroupArn'] as const) {
        if (!val.aws?.[key]) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['aws', key], message: `${key} is required for aws_alb` })
        }
      }
    }
    if (val.type === 'kubernetes_ingress' && val.strategy !== 'gradual') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['strategy'], message: 'kubernetes_ingress requires strategy=gradual' })
    }
  })
export type TrafficRouterConfig = z.infer<typeof trafficRouterSchema>

/**
 * Kubernetes namespace an environment deploys into (env-workload.ts). Null keeps
 * the service's namespace; an RFC 1123 label, as the API server requires.
 */
export const envNamespaceSchema = z
  .string()
  .trim()
  .max(63)
  .regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, 'a namespace is lowercase letters, digits and dashes, starting and ending with a letter or digit')
  .nullable()

const envBase = {
  name: z.string().min(1).max(80),
  slot: z.enum(APP_ENV_SLOTS),
  branchPattern: z.string().min(1).max(200).default('main'),
  autoDeploy: z.boolean().default(false),
  targetId: z.string().uuid().nullable().optional(),
  namespace: envNamespaceSchema.optional(),
  trafficRouter: trafficRouterSchema.nullable().default(null),
  requiresApproval: z.boolean().default(false),
  order: z.number().int().min(0).max(999).default(0),
}

export const createEnvironmentSchema = z.object(envBase)

export const patchEnvironmentSchema = z.object({
  name: envBase.name.optional(),
  slot: z.enum(APP_ENV_SLOTS).optional(),
  branchPattern: z.string().min(1).max(200).optional(),
  autoDeploy: z.boolean().optional(),
  targetId: z.string().uuid().nullable().optional(),
  namespace: envNamespaceSchema.optional(),
  trafficRouter: trafficRouterSchema.nullable().optional(),
  requiresApproval: z.boolean().optional(),
  order: z.number().int().min(0).max(999).optional(),
})

/**
 * Which default environments to create with the app. `production` always exists —
 * an application with nowhere to deploy is not an application.
 */
export const environmentSlotsSchema = z.array(z.enum(APP_ENV_SLOTS)).default(['production'])

// declared above its first use: the create schema and the A4 variable schemas share it
const ENV_KEY = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'variable names are letters, digits and underscores, not starting with a digit')

export const createApplicationSchema = z.object({
  name: z.string().min(1).max(120),
  slug: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'slug must be lowercase alphanumeric with dashes')
    .optional(),
  description: z.string().max(2000).default(''),
  kind: z.enum(APP_KINDS).default('web'),
  projectId: z.string().uuid().nullable().optional(),
  serviceId: z.string().uuid().nullable().optional(),
  detected: detectedSchema.optional(),
  config: appConfigSchema.default({}),
  labels: z.array(z.string().max(60)).max(20).default([]),
  /** convenience: default env rows created alongside the app */
  environments: environmentSlotsSchema,
  /** applied to every default environment created above */
  targetId: z.string().uuid().nullable().optional(),
  /** A1 — bind a repository at create time; mutually exclusive with `projectId` */
  source: applicationSourceSchema.optional(),
  /**
   * Variables given in the wizard. `scope` is where each one is needed:
   * `runtime` → the running application (every environment created here),
   * `build` → a build secret on the pipeline, `both` → both. Asked once per
   * variable so nobody has to learn two screens to answer one question.
   */
  vars: z
    .array(
      z.object({
        key: ENV_KEY,
        value: z.string().max(65536),
        isSecret: z.boolean().default(false),
        scope: z.enum(['runtime', 'build', 'both']).default('runtime'),
      }),
    )
    .max(200)
    .default([]),
})

export const patchApplicationSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(2000).optional(),
  kind: z.enum(APP_KINDS).optional(),
  projectId: z.string().uuid().nullable().optional(),
  serviceId: z.string().uuid().nullable().optional(),
  detected: detectedSchema.optional(),
  config: appConfigSchema.optional(),
  labels: z.array(z.string().max(60)).max(20).optional(),
  archived: z.boolean().optional(),
})

/**
 * Adoption (§A0). Wraps rows the user already has instead of migrating them:
 * nothing is copied, nothing is deleted, and the CI/deploy pages keep working.
 */
export const adoptApplicationSchema = z
  .object({
    projectId: z.string().uuid().optional(),
    serviceId: z.string().uuid().optional(),
    name: z.string().min(1).max(120).optional(),
    kind: z.enum(APP_KINDS).optional(),
    environments: environmentSlotsSchema,
  })
  .refine((v) => v.projectId || v.serviceId, {
    message: 'projectId or serviceId is required',
  })

/**
 * A2 — `POST /applications/:id/deploy`. Everything is optional: the whole point
 * of Magic Deploy is that pressing the button with no arguments works.
 */
export const deployRequestSchema = z
  .object({
    environmentId: z.string().uuid().optional(),
    branch: z.string().min(1).max(200).optional(),
    sha: z.string().min(7).max(64).optional(),
    /** a prebuilt-image application only: run this tag instead of the configured one */
    tag: z.string().regex(IMAGE_TAG_RE, 'an image tag, e.g. "3.0" or "latest"').optional(),
    /** production only: the environment's name typed back (required from a browser session) */
    confirmEnvironment: z.string().max(200).optional(),
    /**
     * PLAN_11 §22 promotion through the application: deploy this exact release
     * (the image another environment already runs) instead of building a commit.
     * Every guard the Deploy button has still applies — access, the production
     * name typed back, the environment's approval gate.
     */
    releaseId: z.string().uuid().optional(),
    /** "Deploy without cache": build the commit reading no cache (pipelines CommitRef.noCache) */
    noCache: z.boolean().optional(),
  })
  .refine((b) => !b.releaseId || (!b.sha && !b.branch && !b.tag), {
    message: 'releaseId names what to deploy; it cannot be combined with sha, branch or tag',
    path: ['releaseId'],
  })
  // a release is already built: there is no build to run without cache
  .refine((b) => !(b.releaseId && b.noCache), {
    message: 'a release is already built; noCache applies only to a deploy that builds',
    path: ['noCache'],
  })
  .default({})

export const timelineQuerySchema = z.object({
  deploymentId: z.string().uuid().optional(),
  runId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
})

/**
 * A3 — "Fix Automatically" (§14). The ACTION is never in the request: it is
 * read off the stored failure row. The caller may only supply what a human has
 * to (the variable's value) and the production confirmation §38 Rule 8 demands.
 */
export const autofixRequestSchema = z
  .object({
    value: z.string().max(8192).optional(),
    isSecret: z.boolean().optional(),
    /** must equal the environment's name for production changes */
    confirmEnvironment: z.string().max(80).optional(),
  })
  .default({})

/** A3 §15 — two-mode logs. `simple` summarizes; `technical` is the raw stream. */
export const appLogsQuerySchema = z.object({
  mode: z.enum(['simple', 'technical']).default('simple'),
  deploymentId: z.string().uuid().optional(),
  runId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(5000).default(500),
})

/** Live instance output — a tail read from the cluster, not a search. */
export const appInstanceLogsQuerySchema = z.object({
  environmentId: z.string().uuid().optional(),
  tailLines: z.coerce.number().int().min(10).max(2000).default(300),
  /** the container's PREVIOUS run — what it printed before it last restarted */
  // NOT z.coerce.boolean(): a query string arrives as text and Boolean("false")
  // is true, which asked every pod for a previous run it never had
  previous: z
    .enum(['true', 'false', '1', '0'])
    .default('false')
    .transform((v) => v === 'true' || v === '1'),
})

export const failuresQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
})

export const listApplicationsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().optional(),
  status: z.enum(APP_STATUSES).optional(),
  kind: z.enum(APP_KINDS).optional(),
  label: z.string().max(60).optional(),
  q: z.string().max(120).optional(),
  /** archived apps are hidden unless asked for */
  includeArchived: z.coerce.boolean().default(false),
})

// ---- A4: variables, secrets, promotion (§16) ------------------------------------------------

/**
 * A variable write. `value` is optional ONLY to allow flipping an existing plain
 * variable to secret without retyping it — every other path needs the value,
 * and the route says so rather than silently storing an empty string.
 */
export const appVarsPutSchema = z.object({
  vars: z
    .array(
      z.object({
        key: ENV_KEY,
        value: z.string().max(65536).optional(),
        isSecret: z.boolean().default(false),
      }),
    )
    .min(1)
    .max(200),
  /** §38 Rule 8 — production writes want the environment name typed back */
  confirmEnvironment: z.string().max(80).optional(),
  /** §16 — offer to redeploy immediately instead of leaving a "pending restart" badge */
  redeploy: z.boolean().default(false),
})

export const appVarDeleteSchema = z.object({
  confirmEnvironment: z.string().max(80).optional(),
})

export const appVarsDiffQuerySchema = z.object({
  fromEnvironmentId: z.string().uuid(),
})

/**
 * Copy Development → Staging → Production. `keys` narrows it to what the user
 * ticked in the diff; `prune` is off by default because deleting a variable the
 * target has and the source does not is the one irreversible move here.
 */
export const appVarsCopySchema = z.object({
  fromEnvironmentId: z.string().uuid(),
  keys: z.array(ENV_KEY).max(500).optional(),
  overwrite: z.boolean().default(true),
  prune: z.boolean().default(false),
  confirmEnvironment: z.string().max(80).optional(),
  redeploy: z.boolean().default(false),
})

// ---- guided "New environment" setup (env-setup.ts) ------------------------------------------

const setupVar = z.object({
  key: ENV_KEY,
  value: z.string().max(65536),
  isSecret: z.boolean().default(false),
})

export const envSetupPreviewQuerySchema = z.object({
  fromEnvironmentId: z.string().uuid().optional(),
  name: z.string().max(80).default(''),
})

/**
 * One request for the whole wizard. Only the environment row is all-or-nothing;
 * settings, domain and the first deploy each report their own outcome.
 */
export const envSetupSchema = z.object({
  name: z.string().trim().min(1).max(80),
  slot: z.enum(APP_ENV_SLOTS),
  branchPattern: z.string().min(1).max(200),
  autoDeploy: z.boolean().default(true),
  targetId: z.string().uuid().nullable().optional(),
  /** Kubernetes: the environment's own namespace; null/absent = the service's */
  namespace: envNamespaceSchema.optional(),
  requiresApproval: z.boolean().default(false),
  settings: z
    .object({
      fromEnvironmentId: z.string().uuid(),
      keys: z.array(ENV_KEY).max(500).optional(),
      overrides: z.array(setupVar).max(200).default([]),
    })
    .nullable()
    .optional(),
  vars: z.array(setupVar).max(200).default([]),
  domain: z.string().max(460).nullable().optional(),
  deploy: z.boolean().default(true),
})
export type EnvSetupInput = z.infer<typeof envSetupSchema>

// ---- A5: domains + SSL (§17) ------------------------------------------------------------------

export const APP_DOMAIN_PROVIDERS = ['manual', 'cloudflare'] as const

export const createDomainSchema = z
  .object({
    /** a hostname, or `host/path` — the path half is the same thing as `pathPrefix` */
    domain: z.string().min(3).max(460),
    /** `/service-a` — share the hostname with other applications, routed by path. Blank = the whole hostname */
    pathPrefix: z.string().max(200).optional(),
    /** remove the prefix before the request reaches the app. Defaults to true when there is a prefix */
    stripPrefix: z.boolean().optional(),
    environmentId: z.string().uuid().optional(),
    /** `manual` prints the record; `cloudflare` publishes it through a cloud account */
    /** `auto` = the server looks up which connected account holds the zone, else prints the record */
    provider: z.enum([...APP_DOMAIN_PROVIDERS, 'auto']).default('manual'),
    cloudAccountId: z.string().uuid().nullable().optional(),
  })
  .refine((v) => v.provider !== 'cloudflare' || !!v.cloudAccountId, {
    message: 'cloudAccountId is required when the provider publishes the record',
    path: ['cloudAccountId'],
  })

// ---- A5: scaling (§18) ------------------------------------------------------------------------

export const scalingQuerySchema = z.object({
  environmentId: z.string().uuid().optional(),
})

/**
 * ONE row, TWO renderings (§3): the simple UI sends `instances`/`autoscale`,
 * Advanced sends the same body plus the CPU/memory targets. There is no second
 * "advanced" endpoint to drift from this one.
 */
/**
 * What one instance asks the scheduler for. Requests only, plus an optional
 * memory ceiling: a CPU limit throttles a healthy pod and is left to the YAML
 * editor for the people who want one.
 */
export const instanceResourcesSchema = z
  .object({
    cpuMillis: z.number().int().min(10).max(64_000),
    memoryMb: z.number().int().min(16).max(262_144),
    memoryLimitMb: z.number().int().min(16).max(262_144).nullable().default(null),
  })
  .strict()
  .refine((r) => r.memoryLimitMb === null || r.memoryLimitMb >= r.memoryMb, {
    message: 'The memory limit must be at least the memory request',
    path: ['memoryLimitMb'],
  })
export type InstanceResources = z.infer<typeof instanceResourcesSchema>

export const scalingPutSchema = z.object({
  environmentId: z.string().uuid().optional(),
  instances: z.number().int().min(0).max(100).default(1),
  autoscale: z.boolean().default(false),
  minInstances: z.number().int().min(1).max(100).default(1),
  maxInstances: z.number().int().min(1).max(100).default(3),
  cpuTargetPct: z.number().int().min(1).max(100).default(70),
  memoryTargetPct: z.number().int().min(1).max(100).nullable().optional(),
  /**
   * PLAN_11 R3 §29 — graceful shutdown for the app's workload. Omitted leaves it
   * as it is; explicit `null` clears it back to the cluster's own defaults.
   */
  drain: drainSchema.optional(),
  /**
   * Omitted leaves the stored value as it is; explicit `null` clears it and
   * removes the requests this screen wrote.
   */
  resources: instanceResourcesSchema.nullable().optional(),
  confirmEnvironment: z.string().max(80).optional(),
})

// ---- A6: metrics (§21) + infrastructure summary (§20) ---------------------------------------

export const appMetricsQuerySchema = z.object({
  environmentId: z.string().uuid().optional(),
  range: z.enum(['15m', '1h', '6h', '24h', '7d']).default('1h'),
})

// ---- A7: pipeline builder + templates (§10, §11, §12) ---------------------------------------

export const APP_PIPELINE_TEMPLATES = ['simple', 'automatic', 'safe', 'enterprise'] as const

export const pipelineQuerySchema = z.object({
  environmentId: z.string().uuid().optional(),
})

/**
 * Switching a template REGENERATES the definition, so `apply` defaults to false:
 * the first call previews the diff, the second one commits to it (§11).
 */
export const switchTemplateSchema = z.object({
  template: z.enum(APP_PIPELINE_TEMPLATES),
  environmentId: z.string().uuid().optional(),
  apply: z.boolean().default(false),
  /** enterprise promotes through this slot before the target environment */
  stagingSlot: z.enum(APP_ENV_SLOTS).nullable().optional(),
})

/**
 * PLAN_11 R5 §38 — `POST /applications/detect/pipeline`. Creates nothing unless
 * `apply` says so, and `apply` needs an application to apply TO.
 *
 * `definition` is how a proposal the user already reviewed gets applied: it is
 * re-validated and re-pinned against the real project rather than re-generated,
 * so what ships is what was on screen.
 */
export const generatePipelineSchema = z
  .object({
    appId: z.string().uuid().optional(),
    environmentId: z.string().uuid().optional(),
    /** used before the app exists — the wizard has no environment row yet */
    environmentSlot: z.enum(APP_ENV_SLOTS).default('production'),
    stagingSlot: z.enum(APP_ENV_SLOTS).nullable().optional(),
    branch: z.string().min(1).max(200).optional(),
    kind: z.enum(APP_KINDS).optional(),
    detected: detectedSchema.optional(),
    config: appConfigSchema.optional(),
    template: z.enum(APP_PIPELINE_TEMPLATES).optional(),
    /** false produces the deterministic template without spending a model call */
    useModel: z.boolean().default(true),
    definition: z.unknown().optional(),
    apply: z.boolean().default(false),
  })
  .refine((v) => !v.apply || Boolean(v.appId), {
    message: 'apply requires an appId — there is nothing to save a pipeline onto without one',
    path: ['appId'],
  })

export type GeneratePipelineInput = z.infer<typeof generatePipelineSchema>

/** The canvas saves the whole definition; the shipped pipeline schema validates it. */
export const savePipelineSchema = z.object({
  definition: z.unknown(),
})

/** The YAML tier — text, the version it was loaded at, and whether to only check it. */
export const savePipelineSourceSchema = z.object({
  source: z.string().max(256 * 1024),
  hash: z.string().max(64).optional(),
  dryRun: z.boolean().default(false),
})

/** "Manage in Ibrahim" — previews unless `apply`; `expectedSourceHash` pins the file the preview showed. */
export const takeOverPipelineSchema = z.object({
  apply: z.boolean().default(false),
  expectedSourceHash: z.string().max(64).optional(),
})

export const changesQuerySchema = z.object({
  environmentId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(50).default(10),
  /** list another branch's commits (the overview's branch picker); git ref charset only */
  branch: z.string().trim().min(1).max(255).regex(/^[\w./-]+$/).optional(),
})

const commitShaSchema = z.string().regex(/^[0-9a-f]{7,64}$/i, 'a commit sha')

export const commitDiffParamsSchema = z.object({ id: z.string(), sha: commitShaSchema })

export const commitDiffQuerySchema = z.object({
  /** compare `base...sha` instead of `sha` against its parent */
  base: commitShaSchema.optional(),
})

export const approvalDecisionSchema = z
  .object({
    reason: z.string().max(1000).optional(),
  })
  .default({})

export const approvalsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
})

export type SwitchTemplateInput = z.infer<typeof switchTemplateSchema>

export type AppVarsPutInput = z.infer<typeof appVarsPutSchema>
export type AppVarsCopyInput = z.infer<typeof appVarsCopySchema>
export type CreateDomainInput = z.infer<typeof createDomainSchema>
export type ScalingPutInput = z.infer<typeof scalingPutSchema>

/** The wizard's folder browser: the sub-folders of one path in a repository. */
export const repoFoldersSchema = z.object({
  connectionId: z.string().uuid(),
  repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/, 'repo must be "org/name"'),
  ref: z.string().min(1).max(200),
  // a path the provider resolves inside the repo — never a host, never `..`
  path: z
    .string()
    .max(512)
    .refine((p) => !p.split('/').includes('..'), 'path must stay inside the repository')
    .default(''),
})

export type DetectRequest = z.infer<typeof detectRequestSchema>
export type ApplicationSource = z.infer<typeof applicationSourceSchema>
export type CreateApplicationInput = z.infer<typeof createApplicationSchema>
export type PatchApplicationInput = z.infer<typeof patchApplicationSchema>
export type AdoptApplicationInput = z.infer<typeof adoptApplicationSchema>

/** PLAN_13 S0 — preview the deploy script a runtime would generate. */
export const runtimeScriptSchema = z.object({
  slug: z
    .string()
    .min(1)
    .max(120)
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'slug must be lowercase alphanumeric with dashes'),
  config: appConfigSchema,
  /** what detection found, when the caller has it — Next standalone changes the script */
  detected: detectedSchema.optional(),
})

// ---- docs/APP_STORAGE.md: persistent disks ------------------------------------------------

export const storageQuerySchema = z.object({
  environmentId: z.string().uuid().optional(),
})

export const storagePutSchema = z
  .object({
    environmentId: z.string().uuid().optional(),
    confirmEnvironment: z.string().optional(),
    mountPath: z.string().min(1).max(256),
    sizeGb: z.number().int().min(1).max(1024),
    /** null / omitted = the cluster's default class */
    storageClass: z
      .string()
      .regex(/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/, 'not a storage class name')
      .nullable()
      .default(null),
    accessMode: z.enum(['ReadWriteOnce', 'ReadWriteMany']).default('ReadWriteOnce'),
    /** pod securityContext.fsGroup — the group a non-root app writes the disk as */
    fsGroup: z.number().int().min(1).max(2_147_483_647).nullable().default(null),
  })
  .strict()

export const storageDeleteSchema = z.object({
  environmentId: z.string().uuid().optional(),
  confirmEnvironment: z.string().optional(),
})

export const storageDeleteDataSchema = storageDeleteSchema.extend({
  /** the disk's name typed back */
  confirmName: z.string(),
})
