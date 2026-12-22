import {
  AppsV1Api,
  AutoscalingV2Api,
  PatchStrategy,
  setHeaderOptions,
  PolicyV1Api,
  type KubeConfig,
  type V1Deployment,
  type V1LabelSelector,
  type V1PodDisruptionBudget,
  type V1Toleration,
  type V1TopologySpreadConstraint,
} from '@kubernetes/client-node'

/**
 * Resilience defaults for Kubernetes workloads (R1).
 *
 * A single-copy Deployment on a node that stops answering is down for the
 * whole eviction delay plus the replacement's image pull — about nine minutes
 * on 2026-12-22, on two apps, twice. Autoscaling does not help: an HPA reacts
 * to load, not to a dead node. What helps is having the second copy already
 * running ELSEWHERE, and getting rid of a dead node's pods sooner.
 *
 * So three things, none of which costs capacity on its own:
 *
 * - **spread**: copies prefer different nodes (`ScheduleAnyway`, so a cluster
 *   with one schedulable node still schedules — a preference, never a refusal).
 *   With one copy it changes nothing.
 * - **faster eviction**: a pod tolerates `not-ready` / `unreachable` for 60s
 *   instead of the cluster's default 300s before it is replaced elsewhere.
 * - **disruption budget**: `minAvailable: 1`, only while the workload runs two
 *   or more copies. With one copy a budget would block every node drain.
 *
 * Only on Deployments Ibrahim created (`app.kubernetes.io/managed-by: ibrahim`).
 * An adopted Deployment is somebody else's spec, and the tolerations list has no
 * merge key — a patch replaces it whole.
 */

export const RESILIENCE_TOLERATION_SECONDS = 60
const HOSTNAME = 'kubernetes.io/hostname'
const TOLERATION_KEYS = ['node.kubernetes.io/not-ready', 'node.kubernetes.io/unreachable'] as const
const MANAGED = { 'app.kubernetes.io/managed-by': 'ibrahim' }

export const pdbNameFor = (deploymentName: string): string => `${deploymentName}-ibrahim`

export const isManagedDeployment = (dep: V1Deployment | null | undefined): boolean =>
  dep?.metadata?.labels?.['app.kubernetes.io/managed-by'] === 'ibrahim'

const isOurSpread = (c: V1TopologySpreadConstraint): boolean =>
  c.topologyKey === HOSTNAME && c.whenUnsatisfiable === 'ScheduleAnyway' && c.maxSkew === 1

/** The toleration list with ours in place of whatever the two keys had. */
export function resilientTolerations(existing: V1Toleration[] | undefined): V1Toleration[] {
  const keep = (existing ?? []).filter((t) => !TOLERATION_KEYS.includes(t.key as (typeof TOLERATION_KEYS)[number]))
  return [
    ...keep,
    ...TOLERATION_KEYS.map((key) => ({
      key,
      operator: 'Exists',
      effect: 'NoExecute',
      tolerationSeconds: RESILIENCE_TOLERATION_SECONDS,
    })),
  ]
}

/** The toleration list with ours taken out (opt-out). */
export function plainTolerations(existing: V1Toleration[] | undefined): V1Toleration[] {
  return (existing ?? []).filter(
    (t) =>
      !(
        TOLERATION_KEYS.includes(t.key as (typeof TOLERATION_KEYS)[number]) &&
        t.tolerationSeconds === RESILIENCE_TOLERATION_SECONDS
      ),
  )
}

/**
 * The spread list with ours added. A hostname constraint somebody already wrote
 * wins — two on one key would be ANDed and the stricter one decides anyway.
 */
export function resilientSpread(
  existing: V1TopologySpreadConstraint[] | undefined,
  selector: Record<string, string>,
): V1TopologySpreadConstraint[] {
  const list = existing ?? []
  if (list.some((c) => c.topologyKey === HOSTNAME)) return list
  return [
    ...list,
    { maxSkew: 1, topologyKey: HOSTNAME, whenUnsatisfiable: 'ScheduleAnyway', labelSelector: { matchLabels: selector } },
  ]
}

export const plainSpread = (existing: V1TopologySpreadConstraint[] | undefined): V1TopologySpreadConstraint[] =>
  (existing ?? []).filter((c) => !isOurSpread(c))

export interface TemplateState {
  tolerations: boolean
  spread: boolean
}

/** What the pod template carries of ours right now. */
export function templateState(dep: V1Deployment | null | undefined): TemplateState {
  const spec = dep?.spec?.template.spec
  const tol = spec?.tolerations ?? []
  return {
    tolerations: TOLERATION_KEYS.every((key) =>
      tol.some((t) => t.key === key && t.tolerationSeconds != null && t.tolerationSeconds <= RESILIENCE_TOLERATION_SECONDS),
    ),
    spread: (spec?.topologySpreadConstraints ?? []).some((c) => c.topologyKey === HOSTNAME),
  }
}

/**
 * The pod-template fields to strategic-merge, or null when the template already
 * says that. `tolerations` has no merge key, so it is sent WHOLE, built from what
 * the Deployment carries now so nobody else's entry is lost.
 * `topologySpreadConstraints` merges on `topologyKey`, so ours is added as one
 * item and taken out with a `$patch: delete` item.
 */
export function resilienceTemplateFields(
  dep: V1Deployment,
  enabled: boolean,
): { tolerations?: V1Toleration[]; topologySpreadConstraints?: Array<Record<string, unknown>> } | null {
  const spec = dep.spec?.template.spec
  const selector = dep.spec?.selector?.matchLabels ?? {}
  const out: { tolerations?: V1Toleration[]; topologySpreadConstraints?: Array<Record<string, unknown>> } = {}

  const tolerations = enabled ? resilientTolerations(spec?.tolerations) : plainTolerations(spec?.tolerations)
  if (JSON.stringify(tolerations) !== JSON.stringify(spec?.tolerations ?? [])) out.tolerations = tolerations

  const spread = spec?.topologySpreadConstraints ?? []
  if (enabled && !spread.some((c) => c.topologyKey === HOSTNAME)) {
    out.topologySpreadConstraints = resilientSpread([], selector) as unknown as Array<Record<string, unknown>>
  } else if (!enabled && spread.some(isOurSpread)) {
    out.topologySpreadConstraints = [{ topologyKey: HOSTNAME, $patch: 'delete' }]
  }
  return Object.keys(out).length ? out : null
}

/** Write the template fields and the budget now (Scaling, the resilience switch). */
export async function applyResilience(
  kc: KubeConfig,
  namespace: string,
  deploymentName: string,
  enabled: boolean,
): Promise<{ applied: boolean; templateChanged: boolean; budget: PdbSync | null; message: string }> {
  const apps = kc.makeApiClient(AppsV1Api)
  const dep = await apps.readNamespacedDeployment({ name: deploymentName, namespace })
  if (!isManagedDeployment(dep)) {
    return {
      applied: false,
      templateChanged: false,
      budget: null,
      message: 'This Deployment was not created by Ibrahim, so its spec is left as it is.',
    }
  }
  const fields = resilienceTemplateFields(dep, enabled)
  if (fields) {
    await apps.patchNamespacedDeployment(
      { name: deploymentName, namespace, body: { spec: { template: { spec: fields } } } },
      setHeaderOptions('Content-Type', PatchStrategy.StrategicMergePatch),
    )
  }
  const fresh = fields ? await apps.readNamespacedDeployment({ name: deploymentName, namespace }) : dep
  const budget = await syncDisruptionBudget(kc, namespace, fresh, {
    enabled,
    floor: await floorReplicas(kc, namespace, fresh),
  }).catch((err: unknown) => ({ state: 'skipped' as const, message: `disruption budget not updated: ${(err as Error).message}` }))
  return {
    applied: true,
    templateChanged: !!fields,
    budget,
    message: fields
      ? enabled
        ? 'Copies now prefer different servers; instances are being replaced one at a time.'
        : 'Spread and fast eviction removed; instances are being replaced one at a time.'
      : '',
  }
}

// ---- disruption budget ----------------------------------------------------------------------

/** Does a label selector select a pod with these labels? */
export function selectorMatches(selector: V1LabelSelector | undefined, labels: Record<string, string>): boolean {
  if (!selector) return false
  const ml = selector.matchLabels ?? {}
  const me = selector.matchExpressions ?? []
  // an empty selector selects every pod in the namespace
  for (const [k, v] of Object.entries(ml)) if (labels[k] !== v) return false
  for (const e of me) {
    const has = e.key in labels
    const v = labels[e.key]
    if (e.operator === 'In' && !(has && (e.values ?? []).includes(v!))) return false
    if (e.operator === 'NotIn' && has && (e.values ?? []).includes(v!)) return false
    if (e.operator === 'Exists' && !has) return false
    if (e.operator === 'DoesNotExist' && has) return false
  }
  return true
}

/**
 * The fewest copies this Deployment is meant to run: the HPA's floor when an
 * HPA scales it, else `spec.replicas`. A budget is only safe above one.
 */
export async function floorReplicas(kc: KubeConfig, namespace: string, dep: V1Deployment): Promise<number> {
  const name = dep.metadata?.name
  const hpas = await kc
    .makeApiClient(AutoscalingV2Api)
    .listNamespacedHorizontalPodAutoscaler({ namespace })
    .then((r) => r.items)
    .catch(() => [])
  const hpa = hpas.find((h) => h.spec?.scaleTargetRef?.kind === 'Deployment' && h.spec.scaleTargetRef.name === name)
  if (hpa) return hpa.spec?.minReplicas ?? 1
  return dep.spec?.replicas ?? 1
}

export interface PdbSync {
  state: 'created' | 'kept' | 'removed' | 'none' | 'foreign' | 'skipped'
  message: string
}

/**
 * Create, keep or remove `<deployment>-ibrahim`. Never touches a budget that is
 * not ours, and stands aside when one of those already covers the pods — two
 * budgets over one pod make the eviction API refuse every eviction.
 */
export async function syncDisruptionBudget(
  kc: KubeConfig,
  namespace: string,
  dep: V1Deployment,
  opts: { enabled: boolean; floor: number },
): Promise<PdbSync> {
  const name = dep.metadata?.name ?? ''
  const pdbName = pdbNameFor(name)
  const policy = kc.makeApiClient(PolicyV1Api)
  const budgets: V1PodDisruptionBudget[] = (await policy.listNamespacedPodDisruptionBudget({ namespace })).items
  const ours = budgets.find((b) => b.metadata?.name === pdbName && b.metadata?.labels?.['app.kubernetes.io/managed-by'] === 'ibrahim')
  const podLabels = dep.spec?.template.metadata?.labels ?? {}
  const foreign = budgets.find((b) => b.metadata?.name !== pdbName && selectorMatches(b.spec?.selector, podLabels))

  const remove = async (why: string): Promise<PdbSync> => {
    if (!ours) return { state: foreign ? 'foreign' : 'none', message: why }
    await policy.deleteNamespacedPodDisruptionBudget({ name: pdbName, namespace })
    return { state: 'removed', message: why }
  }

  if (foreign) return remove(`disruption budget ${foreign.metadata?.name} already covers these pods — left to it`)
  if (!opts.enabled) return remove('resilience defaults are off for this environment — no disruption budget')
  if (opts.floor < 2) return remove('one copy — no disruption budget (it would block every node drain)')
  if (ours) return { state: 'kept', message: `disruption budget ${pdbName} keeps at least 1 copy running during node maintenance` }

  const selector = dep.spec?.selector?.matchLabels ?? {}
  if (!Object.keys(selector).length) return { state: 'skipped', message: 'the Deployment has no label selector to budget over' }
  await policy.createNamespacedPodDisruptionBudget({
    namespace,
    body: {
      apiVersion: 'policy/v1',
      kind: 'PodDisruptionBudget',
      metadata: { name: pdbName, namespace, labels: MANAGED },
      spec: { minAvailable: 1, selector: { matchLabels: selector } },
    },
  })
  return { state: 'created', message: `disruption budget ${pdbName} created — node maintenance keeps at least 1 copy running` }
}
