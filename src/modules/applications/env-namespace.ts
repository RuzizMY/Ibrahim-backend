import { CoreV1Api } from '@kubernetes/client-node'
import { kubeClientFor } from '../deployments/drivers.js'
import type { TargetSecrets } from '../deployments/schemas.js'
import type { DeployTargetRow } from '../deployments/service.js'
import { credentialsFor, ensurePullSecret, PULL_SECRET_NAME } from './registry.js'

/** Marks a namespace Ibrahim created for an environment, the way previews mark theirs. */
export const ENV_NAMESPACE_LABELS = (slot: string): Record<string, string> => ({
  'app.kubernetes.io/managed-by': 'ibrahim',
  'ibrahim.io/environment': slot,
})

const statusOf = (err: unknown): number | undefined =>
  (err as { code?: number })?.code ?? (err as { statusCode?: number })?.statusCode

/**
 * Before an environment deploys into a namespace of its own: create it when it
 * is missing, then write the registry pull secret into it — the one provisioning
 * wrote only into the target's namespace, without which every pod in the new
 * namespace would fail at image pull. An existing namespace is used as it is
 * (never relabelled, never adopted into anything); only its pull secret is kept
 * current.
 *
 * Not best-effort: a namespace that cannot be created is a deploy that cannot
 * succeed, and the API server's 403 names the permission the target lacks.
 */
export async function ensureEnvironmentNamespace(
  target: DeployTargetRow,
  secrets: TargetSecrets,
  workspaceId: string,
  namespace: string,
  slot: string,
  usesPullSecret: boolean,
  log: (line: string) => void,
): Promise<void> {
  const core = kubeClientFor(target, secrets).makeApiClient(CoreV1Api)
  const existing = await core.readNamespace({ name: namespace }).catch((err: unknown) => {
    if (statusOf(err) === 404) return null
    throw err
  })
  if (!existing) {
    log(`namespace ${namespace} does not exist — creating it`)
    try {
      await core.createNamespace({ body: { metadata: { name: namespace, labels: ENV_NAMESPACE_LABELS(slot) } } })
    } catch (err) {
      // created by a concurrent deploy of another app in the same environment
      if (statusOf(err) !== 409) {
        throw new Error(
          `could not create namespace ${namespace} on ${target.name}: ${(err as Error).message}. ` +
            'Create it from Cluster setup, or give the target permission to create namespaces.',
        )
      }
    }
  }
  if (!usesPullSecret) return
  const creds = await credentialsFor(workspaceId)
  if (!creds) return
  try {
    await ensurePullSecret(target, namespace, creds)
  } catch (err) {
    // the image may be public; the pull itself will say so if it is not
    log(`could not write the ${PULL_SECRET_NAME} pull secret into ${namespace}: ${(err as Error).message}`)
  }
}
