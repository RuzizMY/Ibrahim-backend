import { and, eq } from 'drizzle-orm'
import { stringify } from 'yaml'
import { z } from 'zod'
import { db } from '../../db/index.js'
import { deployTargets } from '../../db/schema/deployments.js'
import { errors } from '../../lib/errors.js'
import { credentialsFor, ensurePullSecret } from '../applications/registry.js'
import { probeKubeRouting } from '../deployments/drivers.js'
import { routingFor, TLS_MODES, validateRoutingConfig, type TargetRouting } from '../deployments/routing-config.js'
import {
  ADDONS,
  assertKeyMatches,
  certManagerValues,
  clusterIssuerManifest,
  DEFAULT_CLUSTER_ISSUER,
  DEFAULT_TLS_SECRET,
  defaultCertificateManifest,
  namespaceManifest,
  readCertificate,
  traefikValues,
  type AddonEntry,
  type CertificateInfo,
} from './addons.js'
import { runApply, type ApplyAuthz, type ApplyResult } from './apply.js'
import { kubeConfigFor, type ClusterRow } from './client.js'
import { mergeValues } from './blueprints.js'
import { createRepo, latestRecords, listRepos, normalizeRepoUrl, type ChartSource } from './helm.js'
import type { OperationActor } from './ops.js'
import { assertOperationAllowed } from './rbac.js'
import { gatherFacts } from './setup.js'

/**
 * KUBERNETES.md §28 CS1–CS3 — the Fix half of the checklist.
 *
 * A fix here never writes to a cluster on its own. It returns a PLAN — a
 * manifest for the §4 apply dialog, or a prefilled §9 Helm install — and the
 * screen runs it through the shipped preview → diff → apply path. Two
 * exceptions, both stated: the pull secret is the shipped `ensurePullSecret`
 * (what a first deploy already does), and an uploaded certificate is applied
 * from HERE, because its private key must not make a round trip through the
 * browser's manifest editor.
 */

const nodeName = z.string().min(1).max(253)

export const setupFixSchema = z.discriminatedUnion('fix', [
  z.object({ fix: z.literal('namespace') }),
  z.object({ fix: z.literal('pull-secret') }),
  z.object({
    fix: z.literal('traefik'),
    nodes: z.array(nodeName).min(1).max(50),
    exposure: z.enum(['hostPort', 'loadBalancer']),
    address: z.string().max(64).optional(),
  }),
  z.object({ fix: z.literal('cert-manager') }),
  /** switch the controller's Service to a cloud load balancer the cluster creates itself */
  z.object({ fix: z.literal('entry-loadbalancer') }),
  z.object({
    fix: z.literal('cluster-issuer'),
    email: z.string().min(3).max(320),
    staging: z.boolean().default(false),
  }),
  z.object({
    fix: z.literal('certificate'),
    certificate: z.string().min(1).max(64 * 1024),
    privateKey: z.string().min(1).max(64 * 1024),
    dryRun: z.boolean().default(true),
    expected: z.record(z.string().max(64)).optional(),
  }),
])
export type SetupFixInput = z.infer<typeof setupFixSchema>

export const setupRoutingSchema = z.object({
  ingressClass: z.string().max(253).optional(),
  /** the public address app domains point at; '' goes back to what the cluster reports */
  entryAddress: z.string().max(253).optional(),
  tls: z
    .object({ mode: z.enum(TLS_MODES), clusterIssuer: z.string().max(253).optional() })
    .optional(),
})
export type SetupRoutingInput = z.infer<typeof setupRoutingSchema>

export type FixPlan =
  | { kind: 'manifest'; title: string; manifest: string; defaultNamespace?: string; warnings: string[] }
  | {
      kind: 'helm'
      title: string
      addon: AddonEntry['id']
      repoId: string
      chart: string
      version: string
      releaseName: string
      namespace: string
      createNamespace: boolean
      values: string
      warnings: string[]
    }
  | {
      /** an upgrade of a release that is already there, prefilled — reviewed in the §9 dialog like any other */
      kind: 'helm-upgrade'
      title: string
      releaseName: string
      namespace: string
      source: ChartSource | null
      values: string
      warnings: string[]
    }
  | { kind: 'done'; message: string }
  | { kind: 'applied'; certificate: CertificateInfo; secret: { namespace: string; name: string }; result: ApplyResult }

export interface FixContext {
  workspaceId: string
  userId: string
  role: ApplyAuthz['role']
  actor: OperationActor
}

const isAdmin = (role: string): boolean => role === 'owner' || role === 'admin'

/** CRDs, ClusterRoles and webhooks are admin-only in §4; an install that carries them is too. */
function assertAdmin(ctx: FixContext, what: string): void {
  if (!isAdmin(ctx.role)) throw errors.forbidden(`${what} needs a workspace admin`)
}

/**
 * The curated repository, registered on demand. Registering makes the SERVER
 * fetch a URL, which is why this path is admin-only — the same gate
 * `POST /k8s/helm/repositories` has.
 */
async function ensureRepo(ctx: FixContext, addon: AddonEntry): Promise<string> {
  const wanted = normalizeRepoUrl(addon.repo.url)
  const repos = await listRepos(ctx.workspaceId)
  const hit = repos.find((r) => r.url === wanted)
  if (hit) return hit.id
  // the name is unique per workspace; somebody may already hold it for another URL
  const taken = new Set(repos.map((r) => r.name))
  let name = addon.repo.name
  for (let i = 2; taken.has(name); i++) name = `${addon.repo.name}-${i}`
  return (await createRepo(ctx.workspaceId, ctx.userId, { name, url: addon.repo.url })).id
}

function helmPlan(addon: AddonEntry, repoId: string, plan: { values: string; warnings: string[] }): FixPlan {
  return {
    kind: 'helm',
    title: `Install ${addon.title}`,
    addon: addon.id,
    repoId,
    chart: addon.chart,
    version: addon.version,
    releaseName: addon.releaseName,
    namespace: addon.namespace,
    createNamespace: true,
    values: plan.values,
    warnings: plan.warnings,
  }
}

export async function planFix(cluster: ClusterRow, ctx: FixContext, input: SetupFixInput): Promise<FixPlan> {
  const facts = await gatherFacts(cluster)

  switch (input.fix) {
    case 'namespace': {
      if (!facts.target) throw errors.conflict('setup_no_target', 'No deploy target uses this cluster, so there is no namespace to create')
      return {
        kind: 'manifest',
        title: `Create namespace ${facts.target.namespace}`,
        manifest: namespaceManifest(facts.target.namespace),
        warnings: [],
      }
    }

    case 'pull-secret': {
      if (!facts.target) throw errors.conflict('setup_no_target', 'No deploy target uses this cluster')
      await assertOperationAllowed(ctx.workspaceId, ctx.userId, ctx.role, {
        clusterId: cluster.id,
        namespace: facts.target.namespace,
        verb: 'apply',
      })
      const creds = await credentialsFor(ctx.workspaceId)
      if (!creds) throw errors.badRequest('registry_unconfigured', 'Add a container registry under Settings first')
      const [target] = await db.select().from(deployTargets).where(eq(deployTargets.id, facts.target.id)).limit(1)
      if (!target) throw errors.notFound('deploy target', facts.target.id)
      await ensurePullSecret(target, facts.target.namespace, creds)
      return { kind: 'done', message: `Pull secret written to ${facts.target.namespace}` }
    }

    case 'traefik': {
      assertAdmin(ctx, 'Installing an ingress controller')
      if (!facts.nodes.ok) throw errors.badRequest('setup_nodes_unreadable', `The cluster's servers could not be read: ${facts.nodes.error}`)
      const byName = new Map(facts.nodes.value.map((n) => [n.name, n]))
      const nodes = input.nodes.map((name) => {
        const node = byName.get(name)
        if (!node) throw errors.badRequest('setup_node_unknown', `This cluster has no server named "${name}"`)
        return { name: node.name, hostname: node.hostname, controlPlane: node.controlPlane, address: node.address }
      })
      const plan = traefikValues({ nodes, exposure: input.exposure, address: input.address })
      return helmPlan(ADDONS.traefik, await ensureRepo(ctx, ADDONS.traefik), plan)
    }

    case 'entry-loadbalancer': {
      assertAdmin(ctx, "Changing the ingress controller's Service")
      if (!facts.controller.ok) throw errors.badRequest('setup_unreadable', `The ingress controller could not be read: ${facts.controller.error}`)
      const controller = facts.controller.value
      if (!controller) throw errors.conflict('ingress_missing', 'Install an ingress controller first')
      if (controller.kind !== 'traefik') {
        throw errors.conflict('entry_unsupported', `This cluster runs ${controller.kind}. Change its Service from the Helm tab, or state the load balancer address instead.`)
      }
      const release = (await latestRecords(cluster, controller.namespace)).find((r) => r.chart.metadata.name === 'traefik')
      if (!release) {
        // k3s ships Traefik through its own HelmChart object, which leaves no release record we can upgrade
        throw errors.conflict(
          'entry_not_helm',
          `Traefik in ${controller.namespace} was not installed as a Helm release this platform can read (k3s ships its own), so it cannot be upgraded from here. State the load balancer address instead.`,
        )
      }
      return {
        kind: 'helm-upgrade',
        title: 'Let the cluster create a load balancer',
        releaseName: release.name,
        namespace: release.namespace,
        source: release.ibrahim?.source ?? null,
        values: stringify(loadBalancerValues(release.config)),
        warnings: [
          'This only works where something in the cluster creates load balancers: built in on EKS, GKE, AKS and DigitalOcean. On servers you run yourself on EC2 it needs the AWS cloud controller or the AWS Load Balancer Controller, with an IAM role on the NODES — never a key given to this platform. Without one the address stays pending.',
          'Your cloud bills for the load balancer it creates.',
          ...(controller.usesHostPort
            ? ['The controller stops listening on ports 80 and 443 of the servers themselves. Domains pointing at a server address stop answering until their DNS moves to the load balancer — records this platform published through Cloudflare move by themselves on the next check.']
            : []),
          ...(facts.routing.entryAddress
            ? [`App domains currently point at ${facts.routing.entryAddress}, which was set by hand. Clear it afterwards (Set address → use what the cluster reports), or they keep pointing there.`]
            : []),
        ],
      }
    }

    case 'cert-manager': {
      assertAdmin(ctx, 'Installing cert-manager')
      return helmPlan(ADDONS['cert-manager'], await ensureRepo(ctx, ADDONS['cert-manager']), certManagerValues())
    }

    case 'cluster-issuer': {
      assertAdmin(ctx, 'Creating a certificate issuer')
      if (!facts.certManager.ok) throw errors.badRequest('setup_unreadable', `cert-manager could not be read: ${facts.certManager.error}`)
      if (!facts.certManager.value.crd) throw errors.conflict('cert_manager_missing', 'Install cert-manager first')
      // a ClusterIssuer dry-run is answered by the webhook; before it is up the
      // API server reports a connection error that names neither
      if (!facts.certManager.value.webhookReady) {
        throw errors.conflict('cert_manager_starting', 'cert-manager is still starting — its webhook is not ready yet. Try again in a moment.')
      }
      const ingressClass =
        facts.routing.ingressClass ||
        (facts.ingressClasses.ok && facts.ingressClasses.value.length === 1 ? facts.ingressClasses.value[0]!.name : '')
      return {
        kind: 'manifest',
        title: "Create the Let's Encrypt issuer",
        manifest: clusterIssuerManifest({ email: input.email, ingressClass, staging: input.staging }),
        warnings: input.staging ? ['The staging issuer hands out certificates browsers do not trust — for testing only.'] : [],
      }
    }

    case 'certificate': {
      assertAdmin(ctx, 'Uploading a certificate')
      if (!facts.controller.ok) throw errors.badRequest('setup_unreadable', `The ingress controller could not be read: ${facts.controller.error}`)
      const controller = facts.controller.value
      if (!controller) throw errors.conflict('ingress_missing', 'Install an ingress controller first — the certificate becomes its default')
      const certificate = readCertificate(input.certificate)
      assertKeyMatches(input.certificate, input.privateKey)
      const manifest = defaultCertificateManifest({
        certPem: input.certificate,
        keyPem: input.privateKey,
        namespace: controller.namespace,
        controller: controller.kind === 'traefik' ? 'traefik' : 'other',
      })
      const result = await runApply(
        cluster,
        ctx.actor,
        { manifest, mode: 'apply', dryRun: input.dryRun, force: false, ...(input.expected ? { expected: input.expected } : {}) },
        { userId: ctx.userId, role: ctx.role },
      )
      // the diff is dropped on purpose: masked or not, a certificate upload has
      // nothing in it worth sending back, and the key must not ride along
      for (const o of result.objects) {
        o.before = null
        o.after = null
      }
      return { kind: 'applied', certificate, secret: { namespace: controller.namespace, name: DEFAULT_TLS_SECRET }, result }
    }
  }
}
/**
 * The release's own values with the Service turned into a LoadBalancer. A MERGE:
 * which servers Traefik runs on, its resources and anything else somebody set
 * survive. What is removed is exactly what contradicts the new shape — the host
 * ports, and the fixed address Traefik was told to publish instead of the
 * Service's.
 */
export function loadBalancerValues(live: Record<string, unknown>): Record<string, unknown> {
  const merged = mergeValues(structuredClone(live), {
    service: { type: 'LoadBalancer' },
    providers: { kubernetesIngress: { publishedService: { enabled: true } } },
  })
  const ports = merged.ports as Record<string, Record<string, unknown> | undefined> | undefined
  for (const entry of ['web', 'websecure']) {
    if (ports?.[entry] && 'hostPort' in ports[entry]!) delete ports[entry]!.hostPort
  }
  if (Array.isArray(merged.additionalArguments)) {
    merged.additionalArguments = merged.additionalArguments.filter(
      (arg) => !(typeof arg === 'string' && arg.toLowerCase().startsWith('--providers.kubernetesingress.ingressendpoint')),
    )
    if ((merged.additionalArguments as unknown[]).length === 0) delete merged.additionalArguments
  }
  return merged
}

/**
 * Write the routing answers onto the linked target — a MERGE, so the namespace,
 * context and probed capability already in `config` survive. Also re-probes the
 * weighted-routing capability: a controller that was just installed is exactly
 * when the cached `replicas` answer goes stale.
 */
export async function saveRouting(
  cluster: ClusterRow,
  input: SetupRoutingInput,
): Promise<{ targetId: string; routing: TargetRouting; trafficRouting: string | null }> {
  if (!cluster.deployTargetId) {
    throw errors.conflict('setup_no_target', 'This cluster was not adopted from a deploy target, so there is no target to store routing on')
  }
  const [target] = await db
    .select()
    .from(deployTargets)
    .where(and(eq(deployTargets.id, cluster.deployTargetId), eq(deployTargets.workspaceId, cluster.workspaceId)))
    .limit(1)
  if (!target) throw errors.notFound('deploy target', cluster.deployTargetId)

  const config: Record<string, unknown> = { ...((target.config as Record<string, unknown> | null) ?? {}) }
  if (input.ingressClass !== undefined) {
    if (input.ingressClass) config.ingressClass = input.ingressClass
    else delete config.ingressClass
  }
  if (input.entryAddress !== undefined) {
    const address = input.entryAddress.trim().toLowerCase().replace(/\.$/, '')
    if (address) config.entryAddress = address
    else delete config.entryAddress
  }
  if (input.tls) {
    config.tls =
      input.tls.mode === 'acme'
        ? { mode: 'acme', clusterIssuer: input.tls.clusterIssuer || DEFAULT_CLUSTER_ISSUER }
        : { mode: input.tls.mode }
  }
  validateRoutingConfig(config)

  const trafficRouting = await kubeConfigFor(cluster)
    .then((kc) => probeKubeRouting(kc))
    .catch(() => null)
  if (trafficRouting) {
    config.trafficRouting = trafficRouting
    config.trafficRoutingProbedAt = new Date().toISOString()
  }
  await db.update(deployTargets).set({ config }).where(eq(deployTargets.id, target.id))
  return { targetId: target.id, routing: routingFor(config), trafficRouting }
}
