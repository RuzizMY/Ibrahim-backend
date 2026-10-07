import { z } from 'zod'

/**
 * PLAN_5 K0/K1 shapes.
 *
 * The one decision worth spelling out is `connection`: a cluster is defined by
 * HOW it is reached, and the three ways differ in where the credential lives, not
 * in what the caller does afterwards. Modelling that as a discriminated union
 * (rather than a pile of optional columns) is what keeps `client.ts` a switch
 * instead of a guessing game.
 */

export const K8S_PROVIDERS = ['aws', 'gcp', 'azure', 'digitalocean', 'onprem', 'other'] as const
export type K8sProvider = (typeof K8S_PROVIDERS)[number]

export const K8S_DISTRIBUTIONS = ['eks', 'gke', 'aks', 'doks', 'rke2', 'k3s', 'openshift', 'vanilla'] as const
export type K8sDistribution = (typeof K8S_DISTRIBUTIONS)[number]

export const K8S_CLUSTER_STATUSES = ['unknown', 'connected', 'degraded', 'error'] as const
export type K8sClusterStatus = (typeof K8S_CLUSTER_STATUSES)[number]

// ---- connection modes ---------------------------------------------------------------

/** Kubeconfig pasted by the operator; stored in the vault under ('cluster', clusterId, 'kubeconfig'). */
const kubeconfigConnection = z.object({
  mode: z.literal('kubeconfig'),
  /** which context inside the kubeconfig to use — absent means the file's current-context */
  context: z.string().max(253).optional(),
})

/**
 * Adopted from a `deploy_targets` row. The kubeconfig is NOT copied: it stays in
 * the vault under ('deployment', targetId), exactly where the deploy driver reads
 * it from, so rotating it in one place rotates it for both.
 */
const deployTargetConnection = z.object({
  mode: z.literal('deploy_target'),
  targetId: z.string().uuid(),
  context: z.string().max(253).optional(),
})

/** EKS: server + CA captured at import, bearer token minted per use from the cloud account's IAM creds. */
const eksConnection = z.object({
  mode: z.literal('cloud_eks'),
  cloudAccountId: z.string().uuid(),
  region: z.string().min(1).max(64),
  clusterName: z.string().min(1).max(253),
  server: z.string().url(),
  /** PEM certificate authority — public material, not a secret */
  caData: z.string().min(1),
})

/** DOKS: the DO API mints a short-lived kubeconfig on demand from the account token. */
const doksConnection = z.object({
  mode: z.literal('cloud_doks'),
  cloudAccountId: z.string().uuid(),
  clusterId: z.string().min(1).max(64),
})

export const clusterConnectionSchema = z.discriminatedUnion('mode', [
  kubeconfigConnection,
  deployTargetConnection,
  eksConnection,
  doksConnection,
])
export type ClusterConnection = z.infer<typeof clusterConnectionSchema>

// ---- cluster CRUD -------------------------------------------------------------------

const clusterName = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._\- ]*$/, 'invalid cluster name')

/**
 * Create input. `connect` carries the credential (kubeconfig text) where the
 * stored `connection` carries only the addressing — the split is what keeps
 * secret material out of the row.
 */
export const createClusterSchema = z.object({
  name: clusterName,
  provider: z.enum(K8S_PROVIDERS).default('other'),
  region: z.string().max(64).default(''),
  distribution: z.enum(K8S_DISTRIBUTIONS).default('vanilla'),
  labels: z.record(z.string().max(500)).default({}),
  connect: z.discriminatedUnion('mode', [
    z.object({
      mode: z.literal('kubeconfig'),
      kubeconfig: z.string().min(1).max(1024 * 1024),
      context: z.string().max(253).optional(),
    }),
    z.object({
      mode: z.literal('deploy_target'),
      targetId: z.string().uuid(),
      context: z.string().max(253).optional(),
    }),
    z.object({
      mode: z.literal('cloud'),
      cloudAccountId: z.string().uuid(),
      /** EKS cluster name / DOKS cluster uuid, as returned by /k8s/adoptable */
      clusterRef: z.string().min(1).max(253),
      /** required for EKS (regional API), ignored for DOKS */
      region: z.string().max(64).optional(),
    }),
  ]),
  /** the workspace's first cluster installs the default alert rules; false opts out */
  defaultAlerts: z.boolean().default(true),
})
export type CreateClusterInput = z.infer<typeof createClusterSchema>

export const patchClusterSchema = z
  .object({
    name: clusterName,
    provider: z.enum(K8S_PROVIDERS),
    region: z.string().max(64),
    distribution: z.enum(K8S_DISTRIBUTIONS),
    labels: z.record(z.string().max(500)),
    /** replace the stored kubeconfig (mode 'kubeconfig' only) */
    kubeconfig: z.string().min(1).max(1024 * 1024),
    context: z.string().max(253),
  })
  .partial()
export type PatchClusterInput = z.infer<typeof patchClusterSchema>

export const clusterListQuerySchema = z.object({
  status: z.enum(K8S_CLUSTER_STATUSES).optional(),
  provider: z.enum(K8S_PROVIDERS).optional(),
  q: z.string().max(120).optional(),
})

export const healthQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(1),
})

export const adoptableQuerySchema = z.object({
  /** enumerate live clusters from this cloud account too — costs a provider API call */
  cloudAccountId: z.string().uuid().optional(),
  region: z.string().max(64).optional(),
})

// ---- K1 read model ------------------------------------------------------------------

/**
 * Every kind the generic reader can serve, addressed the way kubectl addresses
 * them (lowercase plural). The registry in reader.ts must have an entry for each.
 */
export const K8S_KINDS = [
  'namespaces',
  'nodes',
  'pods',
  'deployments',
  'statefulsets',
  'daemonsets',
  'replicasets',
  'jobs',
  'cronjobs',
  'services',
  'endpoints',
  'ingresses',
  'networkpolicies',
  'configmaps',
  'secrets',
  'serviceaccounts',
  'persistentvolumeclaims',
  'persistentvolumes',
  'storageclasses',
  'horizontalpodautoscalers',
  'poddisruptionbudgets',
  'events',
  'crds',
] as const
export type K8sKind = (typeof K8S_KINDS)[number]

/**
 * Kinds the poll-sync keeps in `k8s_resource_cache`. Deliberately short: hot,
 * bounded, and useful cold. K3 added `persistentvolumeclaims` — cross-cluster
 * search and the `pvc-unbound` alert check both read storage, and a PVC list is
 * small even on a busy cluster.
 */
export const K8S_CACHED_KINDS: K8sKind[] = [
  'nodes',
  'namespaces',
  'pods',
  'deployments',
  'statefulsets',
  'daemonsets',
  'services',
  'ingresses',
  'cronjobs',
  'jobs',
  'persistentvolumeclaims',
]

export const resourceListQuerySchema = z.object({
  /** omitted on a namespaced kind = across all namespaces */
  namespace: z.string().max(253).optional(),
  labelSelector: z.string().max(1000).optional(),
  fieldSelector: z.string().max(1000).optional(),
  limit: z.coerce.number().int().min(1).max(2000).default(500),
})
export type ResourceListQuery = z.infer<typeof resourceListQuerySchema>

export const logQuerySchema = z.object({
  namespace: z.string().min(1).max(253),
  pod: z.string().min(1).max(253),
  container: z.string().max(253).optional(),
  /** the crashloop case: read the logs of the container that already died */
  previous: z.coerce.boolean().default(false),
  tailLines: z.coerce.number().int().min(1).max(5000).default(500),
  sinceSeconds: z.coerce.number().int().min(1).max(7 * 24 * 3600).optional(),
  timestamps: z.coerce.boolean().default(false),
})
export type LogQuery = z.infer<typeof logQuerySchema>

export const eventQuerySchema = z.object({
  namespace: z.string().max(253).optional(),
  /** narrow to one object — `involvedObject.name`, which is how kubectl describe does it */
  name: z.string().max(253).optional(),
  kind: z.string().max(63).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
})

export const metricsQuerySchema = z.object({
  namespace: z.string().max(253).optional(),
})

/** KUBERNETES.md §7/§8/§20 — the traffic-path view. */
export const trafficQuerySchema = z.object({
  /** omit for every namespace; route conflicts are always computed cluster-wide */
  namespace: z.string().max(253).optional(),
})

export const trafficTimelineQuerySchema = z.object({
  namespace: z.string().min(1).max(253),
  /** the Service whose path is being debugged */
  service: z.string().min(1).max(253),
  hours: z.coerce.number().int().min(1).max(168).default(24),
})
export type TrafficTimelineQuery = z.infer<typeof trafficTimelineQuerySchema>

export const customResourceQuerySchema = z.object({
  group: z.string().min(1).max(253),
  version: z.string().min(1).max(63),
  plural: z.string().min(1).max(253),
  namespace: z.string().max(253).optional(),
  limit: z.coerce.number().int().min(1).max(2000).default(500),
})

// ---- K2 operations ------------------------------------------------------------------

/**
 * Mutating verbs. `rollout-status` is deliberately NOT here: it changes nothing,
 * and putting a poll loop through the operations log would bury the rows that
 * matter under thousands that do not. It is a read route instead.
 */
export const K8S_VERBS = [
  'restart',
  'scale',
  'rollout-undo',
  'delete',
  'cordon',
  'uncordon',
  'drain',
  'trigger-cronjob',
  'edit-configmap',
] as const
export type K8sVerb = (typeof K8S_VERBS)[number]

/**
 * What a role binding can name. `apply` is not an `/ops/:verb` verb — it is the
 * manifest route (apply.ts), which covers create, update and edit through one
 * door — but a binding has to be able to grant it, so the binding vocabulary is
 * the verb list plus it. A manifest DELETE is checked against `delete`, so a
 * binding that could delete one object from the detail panel can delete the same
 * object from a manifest, and no more.
 */
export const K8S_BINDING_VERBS = [...K8S_VERBS, 'apply'] as const
export type K8sBindingVerb = (typeof K8S_BINDING_VERBS)[number]

/** Which kinds each verb accepts. Rejecting early beats a confusing API-server error. */
export const VERB_KINDS: Record<K8sVerb, readonly string[]> = {
  restart: ['deployments', 'statefulsets', 'daemonsets'],
  scale: ['deployments', 'statefulsets', 'replicasets'],
  'rollout-undo': ['deployments'],
  // generic: the object registry decides what can be addressed at all
  delete: K8S_KINDS,
  cordon: ['nodes'],
  uncordon: ['nodes'],
  drain: ['nodes'],
  'trigger-cronjob': ['cronjobs'],
  'edit-configmap': ['configmaps'],
}

const objectRef = {
  namespace: z.string().max(253).default(''),
  name: z.string().min(1).max(253),
}

const restartSchema = z.object({ verb: z.literal('restart'), kind: z.string().min(1).max(63), ...objectRef })

const scaleSchema = z.object({
  verb: z.literal('scale'),
  kind: z.string().min(1).max(63),
  ...objectRef,
  replicas: z.number().int().min(0).max(1000),
})

const rollbackSchema = z.object({
  verb: z.literal('rollout-undo'),
  kind: z.literal('deployments').default('deployments'),
  ...objectRef,
  /** omit to step back one revision, the way `kubectl rollout undo` does */
  toRevision: z.number().int().min(1).optional(),
})

const deleteSchema = z.object({
  verb: z.literal('delete'),
  kind: z.string().min(1).max(63),
  ...objectRef,
  gracePeriodSeconds: z.number().int().min(0).max(3600).optional(),
})

const nodeVerbSchema = z.object({
  verb: z.enum(['cordon', 'uncordon']),
  kind: z.literal('nodes').default('nodes'),
  namespace: z.literal('').default(''),
  name: z.string().min(1).max(253),
})

const drainSchema = z.object({
  verb: z.literal('drain'),
  kind: z.literal('nodes').default('nodes'),
  namespace: z.literal('').default(''),
  name: z.string().min(1).max(253),
  gracePeriodSeconds: z.number().int().min(0).max(3600).default(30),
  /** DaemonSet pods come back immediately; kubectl skips them unless told otherwise */
  ignoreDaemonSets: z.boolean().default(true),
  /** a pod with local storage cannot be rescheduled with its data — refuse unless acknowledged */
  deleteEmptyDirData: z.boolean().default(false),
  /** stop after this many evictions so one call cannot walk a 500-pod node unattended */
  maxPods: z.number().int().min(1).max(500).default(100),
})

const triggerCronJobSchema = z.object({
  verb: z.literal('trigger-cronjob'),
  kind: z.literal('cronjobs').default('cronjobs'),
  ...objectRef,
})

const editConfigMapSchema = z.object({
  verb: z.literal('edit-configmap'),
  kind: z.literal('configmaps').default('configmaps'),
  ...objectRef,
  data: z.record(z.string().max(1024 * 1024)),
  /** replace the whole map instead of merging the given keys */
  replace: z.boolean().default(false),
})

export const operationSchema = z.discriminatedUnion('verb', [
  restartSchema,
  scaleSchema,
  rollbackSchema,
  deleteSchema,
  nodeVerbSchema,
  drainSchema,
  triggerCronJobSchema,
  editConfigMapSchema,
])
export type OperationInput = z.infer<typeof operationSchema>

/** Per-verb body schemas, keyed for the `/ops/:verb` route — the path picks the parser. */
export const OPERATION_SCHEMAS: Record<K8sVerb, z.ZodTypeAny> = {
  restart: restartSchema,
  scale: scaleSchema,
  'rollout-undo': rollbackSchema,
  delete: deleteSchema,
  cordon: nodeVerbSchema,
  uncordon: nodeVerbSchema,
  drain: drainSchema,
  'trigger-cronjob': triggerCronJobSchema,
  'edit-configmap': editConfigMapSchema,
}

export const operationListQuerySchema = z.object({
  clusterId: z.string().uuid().optional(),
  verb: z.enum(K8S_BINDING_VERBS).optional(),
  namespace: z.string().max(253).optional(),
  status: z.enum(['ok', 'failed']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
})

export const rolloutStatusQuerySchema = z.object({
  kind: z.enum(['deployments', 'statefulsets', 'daemonsets']).default('deployments'),
  namespace: z.string().min(1).max(253),
  name: z.string().min(1).max(253),
})

// ---- manifest apply (KUBERNETES.md §4–§6) ------------------------------------------------

/**
 * One route for every write that starts from a manifest: `kubectl apply -f`,
 * `kubectl replace` (the detail panel's YAML edit), and `kubectl delete -f`.
 *
 * `dryRun` defaults to TRUE. The cheap mistake is previewing when you meant to
 * apply; the expensive one is the reverse, so the default is the cheap one.
 */
export const APPLY_MODES = ['apply', 'replace', 'delete'] as const
export type ApplyMode = (typeof APPLY_MODES)[number]

export const applyManifestSchema = z.object({
  /** YAML (multi-document) or JSON — a single object or a `List` */
  manifest: z.string().min(1).max(2 * 1024 * 1024),
  mode: z.enum(APPLY_MODES).default('apply'),
  dryRun: z.boolean().default(true),
  /** where a namespaced object without `metadata.namespace` lands */
  defaultNamespace: z
    .string()
    .max(63)
    .regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, 'invalid namespace')
    .optional(),
  /** server-side apply only: take ownership of fields another manager holds */
  force: z.boolean().default(false),
  /**
   * The live resourceVersion of each object as the preview saw it (`''` = it did
   * not exist), keyed like `ApplyObjectResult.key`. When present, an object that
   * moved since the preview refuses the whole batch — the diff somebody approved
   * is the diff that gets applied, or nothing is.
   */
  expected: z.record(z.string().max(64)).optional(),
})
export type ApplyManifestInput = z.infer<typeof applyManifestSchema>

export const editableQuerySchema = z.object({
  kind: z.string().min(1).max(63),
  namespace: z.string().max(253).default(''),
  name: z.string().min(1).max(253),
})

// ---- K2 RBAC bindings ----------------------------------------------------------------

const namespacePattern = z
  .string()
  .min(1)
  .max(253)
  .regex(/^[a-z0-9*][a-z0-9*.\-]*$/, 'invalid namespace pattern')

export const createBindingSchema = z.object({
  subjectType: z.enum(['user', 'team']).default('user'),
  subjectId: z.string().uuid(),
  /** omit for every cluster in the workspace */
  clusterId: z.string().uuid().nullable().default(null),
  namespacePattern: namespacePattern.default('*'),
  verbs: z.array(z.union([z.enum(K8S_BINDING_VERBS), z.literal('*')])).min(1).max(32),
  description: z.string().max(500).default(''),
})
export type CreateBindingInput = z.infer<typeof createBindingSchema>

export const patchBindingSchema = createBindingSchema.partial()

export const bindingListQuerySchema = z.object({
  subjectId: z.string().uuid().optional(),
  clusterId: z.string().uuid().optional(),
})

// ---- K2 exec / kubectl session ---------------------------------------------------------

/**
 * Two session kinds over one socket. `exec` is a real pod exec through the API
 * server; `kubectl` is a server-side command interpreter over the same reader and
 * ops primitives — see exec.ts for exactly which commands it understands and why
 * it is not a kubectl binary.
 */
export const execSessionSchema = z.object({
  mode: z.enum(['exec', 'kubectl']).default('exec'),
  namespace: z.string().max(253).default(''),
  /** required for mode 'exec' */
  pod: z.string().max(253).optional(),
  container: z.string().max(253).optional(),
  /** shell to run in the container; ignored by the kubectl interpreter */
  command: z.array(z.string().min(1).max(500)).max(20).default(['/bin/sh']),
  record: z.boolean().default(false),
  cols: z.number().int().min(20).max(500).default(100),
  rows: z.number().int().min(5).max(200).default(28),
})
export type ExecSessionInput = z.infer<typeof execSessionSchema>

// ---- K3 fleet: search, compare, bulk ------------------------------------------------

/**
 * A repeated query parameter arrives as a string when it appears once and an
 * array when it appears twice. Normalizing here means every consumer sees a list.
 */
const repeatable = <T extends z.ZodTypeAny>(inner: T) =>
  z
    .union([inner, z.array(inner)])
    .transform((v): Array<z.infer<T>> => (Array.isArray(v) ? (v as Array<z.infer<T>>) : [v as z.infer<T>]))

/**
 * Cross-cluster search. It is served from `k8s_resource_cache` on purpose: the
 * whole point is one query instead of a fan-out to N API servers, and the answer
 * stays renderable while a cluster is unreachable. The `seenAt` on every row is
 * what keeps that honest — the caller can see how old the answer is.
 */
export const fleetSearchQuerySchema = z.object({
  /** substring of the object name */
  q: z.string().max(253).optional(),
  kind: repeatable(z.string().min(1).max(63)).optional(),
  namespace: z.string().max(253).optional(),
  clusterId: repeatable(z.string().uuid()).optional(),
  /** exact status word as the reader produced it: Running, CrashLoopBackOff, … */
  status: z.string().max(63).optional(),
  /** `app=web,tier=frontend`; a bare `key` matches on presence */
  labelSelector: z.string().max(1000).optional(),
  /** only objects whose status is in the unhealthy vocabulary */
  unhealthy: z.coerce.boolean().default(false),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
})
export type FleetSearchQuery = z.infer<typeof fleetSearchQuerySchema>

export const fleetCompareQuerySchema = z.object({
  clusterId: repeatable(z.string().uuid()),
})

/**
 * Who a fleet-wide action applies to. Two ways to say it, because they answer
 * different questions: a checkbox list is "these ones", a filter is "everything
 * that looks like this" — and the second is what makes an action repeatable as
 * the fleet grows.
 */
export const clusterSelectorSchema = z
  .object({
    clusterIds: z.array(z.string().uuid()).max(200).optional(),
    filter: z
      .object({
        status: z.enum(K8S_CLUSTER_STATUSES).optional(),
        provider: z.enum(K8S_PROVIDERS).optional(),
        distribution: z.enum(K8S_DISTRIBUTIONS).optional(),
        q: z.string().max(120).optional(),
        /** cluster labels, not object labels — `env=prod,team=platform` */
        labelSelector: z.string().max(1000).optional(),
      })
      .optional(),
  })
  .refine((s) => (s.clusterIds?.length ?? 0) > 0 || s.filter !== undefined, {
    message: 'select clusters by id or by filter',
  })
export type ClusterSelector = z.infer<typeof clusterSelectorSchema>

/**
 * The K3 bulk primitive. Later phases (addon install, blueprint bind, upgrade,
 * policy push) add an `action` variant here rather than inventing their own
 * fan-out — that reuse is the reason this exists in K3 and not in K4.
 *
 * `maxClusters` is not a rate limit, it is a blast-radius assertion: a filter
 * that quietly grew from 3 clusters to 60 between the preview and the click
 * fails loudly instead of acting on 57 unexpected ones.
 */
export const bulkActionSchema = z.object({
  target: clusterSelectorSchema,
  action: z.discriminatedUnion('type', [
    z.object({ type: z.literal('sync') }),
    z.object({ type: z.literal('probe') }),
    z.object({ type: z.literal('op'), op: operationSchema }),
  ]),
  /** resolve the selection and return it without doing anything */
  dryRun: z.boolean().default(false),
  maxClusters: z.number().int().min(1).max(200).default(50),
})
export type BulkActionInput = z.infer<typeof bulkActionSchema>

/** Normalized row shape returned for every kind — the table renders it without knowing the kind. */
export interface ResourceSummary {
  kind: K8sKind | string
  apiVersion: string
  name: string
  namespace: string | null
  uid: string
  resourceVersion: string
  /** short health word the UI badges on */
  status: string
  createdAt: string | null
  labels: Record<string, string>
  ownerReferences: Array<{ kind: string; name: string; uid: string; controller: boolean }>
  /** kind-specific columns (replicas, phase, node, restarts, …) */
  detail: Record<string, unknown>
}

// ---- §9 Helm -----------------------------------------------------------------------

const helmName = z
  .string()
  .min(1)
  .max(53)
  .regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, 'must be lowercase letters, digits and dashes (Helm release names are capped at 53 characters)')
const helmNamespace = z
  .string()
  .min(1)
  .max(63)
  .regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, 'invalid namespace')

export const createHelmRepoSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(63)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'letters, digits, dot, dash and underscore only'),
  url: z.string().min(1).max(2048),
})

export const helmChartQuerySchema = z.object({ q: z.string().max(200).default('') })
export const helmChartDetailQuerySchema = z.object({ version: z.string().max(128).optional() })
export const helmReleaseListQuerySchema = z.object({ namespace: helmNamespace.optional() })
export const helmReleaseGetQuerySchema = z.object({ revision: z.coerce.number().int().min(1).optional() })

const helmWriteBase = {
  releaseName: helmName,
  namespace: helmNamespace,
  /** preview first, always — a real write is `dryRun: false` and carries the preview's `expected` */
  dryRun: z.boolean().default(true),
  force: z.boolean().default(false),
  expected: z.record(z.string().max(64)).optional(),
}
const helmChartFields = {
  repoId: z.string().uuid(),
  chart: z.string().min(1).max(253),
  version: z.string().max(128).optional(),
  /** YAML mapping — the whole configuration for this revision, not a diff from the chart's defaults */
  values: z.string().max(256 * 1024).default(''),
}

export const helmReleaseSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('install'), ...helmWriteBase, ...helmChartFields, createNamespace: z.boolean().default(false) }),
  z.object({ op: z.literal('upgrade'), ...helmWriteBase, ...helmChartFields }),
  z.object({ op: z.literal('rollback'), ...helmWriteBase, revision: z.number().int().min(1) }),
  z.object({ op: z.literal('uninstall'), ...helmWriteBase }),
])
export type HelmReleaseInput = z.infer<typeof helmReleaseSchema>
