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
  /**
   * The public address DNS records point at, when somebody stated it: a load
   * balancer made outside the cluster, or a fixed IP. Blank = read it off the
   * Ingress, which is right whenever the cluster knows its own front door.
   */
  entryAddress: string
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

  const entryAddress = str(cfg.entryAddress).toLowerCase().replace(/\.$/, '')

  const tls = (cfg.tls as { mode?: unknown; clusterIssuer?: unknown } | null | undefined) ?? null
  const envIssuer = config.APP_ACME_CLUSTER_ISSUER.trim()
  if (tls && typeof tls.mode === 'string' && (TLS_MODES as readonly string[]).includes(tls.mode)) {
    const mode = tls.mode as TlsMode
    // an `acme` target that names no issuer falls back to the deployment's — and
    // with neither there is nothing to annotate, which is plain HTTP, not a lie
    const clusterIssuer = mode === 'acme' ? str(tls.clusterIssuer) || envIssuer : ''
    return {
      ingressClass,
      entryAddress,
      tlsMode: mode === 'acme' && !clusterIssuer ? 'none' : mode,
      clusterIssuer,
      source: { ingressClass: classSource, tls: 'target' },
    }
  }
  // no per-target answer: today's behaviour — ACME when the env issuer is set
  return {
    ingressClass,
    entryAddress,
    tlsMode: envIssuer ? 'acme' : 'none',
    clusterIssuer: envIssuer,
    source: { ingressClass: classSource, tls: envIssuer ? 'env' : 'none' },
  }
}

/** Shape check for the two keys, on create and patch of a kubernetes target. */
const IPV4_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/
const HOSTNAME_RE = /^(?=.{1,253}$)([a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/

/** An IPv4 address or a hostname — never a URL, a port or a path, which no DNS record can hold. */
export const isEntryAddress = (value: string): boolean => IPV4_RE.test(value) || HOSTNAME_RE.test(value.toLowerCase())

/** Any target type may state where its public traffic arrives (an ALB, a host IP). */
export function validateEntryAddress(cfg: Record<string, unknown>): void {
  if (cfg.entryAddress === undefined || cfg.entryAddress === '') return
  if (typeof cfg.entryAddress !== 'string' || !isEntryAddress(cfg.entryAddress.trim().replace(/\.$/, ''))) {
    throw errors.badRequest(
      'entry_address_invalid',
      'The public address must be an IP address or a hostname, without http:// or a port',
    )
  }
}

export function validateRoutingConfig(cfg: Record<string, unknown>): void {
  validateEntryAddress(cfg)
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
