import { config } from '../../config.js'
import { errors } from '../../lib/errors.js'

/**
 * KUBERNETES.md §28 CS1 — per-target routing settings.
 *
 * `APP_INGRESS_CLASS` and `APP_ACME_CLUSTER_ISSUER` were one value for every
 * workspace and every cluster, set by whoever can restart the API. They are now
 * DEFAULTS: a kubernetes target's own `config.ingressClass` / `config.tls` win,
 * and a target that carries neither resolves exactly as it did before, so every
 * stored target and every install that set the env vars is untouched.
 */

export const TLS_MODES = ['acme', 'external', 'certificate', 'none'] as const
export type TlsMode = (typeof TLS_MODES)[number]

export interface TargetRouting {
  /** blank = the cluster's default IngressClass */
  ingressClass: string
  tlsMode: TlsMode
  /** set only for `acme` */
  clusterIssuer: string
  /** where each answer came from — the setup checklist prints it */
  source: { ingressClass: 'target' | 'env' | 'none'; tls: 'target' | 'env' | 'none' }
}

const DNS_LABEL_RE = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

export function routingFor(targetConfig: unknown): TargetRouting {
  const cfg = (targetConfig as Record<string, unknown> | null) ?? {}
  const ownClass = str(cfg.ingressClass)
  const envClass = config.APP_INGRESS_CLASS.trim()
  const ingressClass = ownClass || envClass
  const classSource = ownClass ? 'target' : envClass ? 'env' : 'none'

  const tls = (cfg.tls as { mode?: unknown; clusterIssuer?: unknown } | null | undefined) ?? null
  const envIssuer = config.APP_ACME_CLUSTER_ISSUER.trim()
  if (tls && typeof tls.mode === 'string' && (TLS_MODES as readonly string[]).includes(tls.mode)) {
    const mode = tls.mode as TlsMode
    // an `acme` target that names no issuer falls back to the deployment's — and
    // with neither there is nothing to annotate, which is plain HTTP, not a lie
    const clusterIssuer = mode === 'acme' ? str(tls.clusterIssuer) || envIssuer : ''
    return {
      ingressClass,
      tlsMode: mode === 'acme' && !clusterIssuer ? 'none' : mode,
      clusterIssuer,
      source: { ingressClass: classSource, tls: 'target' },
    }
  }
  // no per-target answer: today's behaviour — ACME when the env issuer is set
  return {
    ingressClass,
    tlsMode: envIssuer ? 'acme' : 'none',
    clusterIssuer: envIssuer,
    source: { ingressClass: classSource, tls: envIssuer ? 'env' : 'none' },
  }
}

/** Shape check for the two keys, on create and patch of a kubernetes target. */
export function validateRoutingConfig(cfg: Record<string, unknown>): void {
  if (cfg.ingressClass !== undefined && cfg.ingressClass !== '') {
    if (typeof cfg.ingressClass !== 'string' || !DNS_LABEL_RE.test(cfg.ingressClass)) {
      throw errors.badRequest('ingress_class_invalid', 'config.ingressClass must be an IngressClass name')
    }
  }
  if (cfg.tls === undefined || cfg.tls === null) return
  const tls = cfg.tls as { mode?: unknown; clusterIssuer?: unknown }
  if (typeof tls !== 'object' || typeof tls.mode !== 'string' || !(TLS_MODES as readonly string[]).includes(tls.mode)) {
    throw errors.badRequest('tls_mode_invalid', `config.tls.mode must be one of ${TLS_MODES.join(', ')}`)
  }
  if (tls.clusterIssuer !== undefined && tls.clusterIssuer !== '') {
    if (typeof tls.clusterIssuer !== 'string' || !DNS_LABEL_RE.test(tls.clusterIssuer)) {
      throw errors.badRequest('cluster_issuer_invalid', 'config.tls.clusterIssuer must be a ClusterIssuer name')
    }
    if (tls.mode !== 'acme') {
      throw errors.badRequest('cluster_issuer_unused', `config.tls.clusterIssuer only applies to mode "acme", not "${tls.mode}"`)
    }
  }
}
