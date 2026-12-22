import { X509Certificate, createPrivateKey } from 'node:crypto'
import { stringify } from 'yaml'
import { errors } from '../../lib/errors.js'

/**
 * KUBERNETES.md §28 CS2/CS3 — the curated add-on entries.
 *
 * Code, not a table (the pipeline-template precedent): a pinned chart version
 * and a values template per add-on. Nothing here talks to a cluster or a
 * repository — every function returns TEXT (Helm values, a manifest) that the
 * caller hands to §9 Helm or the §4 apply engine, so preview, drift refusal,
 * `k8s_operations` and audit are the shipped ones. There is no second installer.
 *
 * §11's blueprints ("every cluster runs Traefik vX") should reuse these entries.
 */

export const ADDON_IDS = ['traefik', 'cert-manager', 'metrics-server', 'external-secrets', 'kyverno'] as const
export type AddonId = (typeof ADDON_IDS)[number]

export interface AddonEntry {
  id: AddonId
  title: string
  /** what a blueprint groups by — the §11 catalog's own headings */
  category: 'ingress' | 'certificates' | 'metrics' | 'secrets' | 'policy'
  description: string
  repo: { name: string; url: string }
  chart: string
  /** pinned: an upgrade is a deliberate edit here, never "whatever is latest today" */
  version: string
  releaseName: string
  namespace: string
  /**
   * What a blueprint starts from: the keys that must hold on EVERY cluster.
   * Anything that differs per cluster (which servers take traffic, an entry
   * address) is a per-cluster override, never a default here.
   */
  defaultValues: string
  /** things worth knowing before this lands on a cluster — shown, never applied */
  notes: string[]
}

export const ADDONS: Record<AddonId, AddonEntry> = {
  traefik: {
    id: 'traefik',
    title: 'Traefik ingress controller',
    category: 'ingress',
    description: 'Routes app domains to Services. The controller the application deploy path writes Ingresses for.',
    repo: { name: 'traefik', url: 'https://traefik.github.io/charts' },
    chart: 'traefik',
    version: '41.6.1',
    releaseName: 'traefik',
    namespace: 'traefik',
    defaultValues: stringify({ ingressClass: { enabled: true, isDefaultClass: true } }),
    notes: [
      'Which servers take traffic, and how it reaches them, differs per cluster — install it from the cluster\'s setup checklist, or give each cluster its own values here.',
      'k3s ships its own Traefik in kube-system; a cluster that has one is reported as "installed elsewhere", not offered a second.',
    ],
  },
  'cert-manager': {
    id: 'cert-manager',
    title: 'cert-manager',
    category: 'certificates',
    description: "Issues and renews TLS certificates (Let's Encrypt). An issuer is created per cluster from the setup checklist.",
    repo: { name: 'jetstack', url: 'https://charts.jetstack.io' },
    chart: 'cert-manager',
    version: 'v1.21.2',
    releaseName: 'cert-manager',
    namespace: 'cert-manager',
    defaultValues: stringify({ crds: { enabled: true } }),
    notes: ["cert-manager's startup self-check is a Helm hook — listed and not run."],
  },
  'metrics-server': {
    id: 'metrics-server',
    title: 'metrics-server',
    category: 'metrics',
    description: 'CPU and memory per node and pod. Autoscaling (HPA) and the node/pod metrics views read it.',
    repo: { name: 'metrics-server', url: 'https://kubernetes-sigs.github.io/metrics-server' },
    chart: 'metrics-server',
    version: '3.14.0',
    releaseName: 'metrics-server',
    namespace: 'kube-system',
    defaultValues: '',
    notes: [
      'Managed clusters (EKS add-on, GKE, AKS, DOKS) and k3s usually run one already — those are reported as "installed elsewhere" only when Helm installed them.',
      'On kubeadm clusters with self-signed kubelet certificates it stays not-ready until `args: ["--kubelet-insecure-tls"]` is set — a per-cluster override, not a default.',
    ],
  },
  'external-secrets': {
    id: 'external-secrets',
    title: 'External Secrets Operator',
    category: 'secrets',
    description: 'Syncs Secrets into the cluster from an external store (AWS Secrets Manager, Vault, GCP, Azure Key Vault).',
    repo: { name: 'external-secrets', url: 'https://charts.external-secrets.io' },
    chart: 'external-secrets',
    version: '2.11.0',
    releaseName: 'external-secrets',
    namespace: 'external-secrets',
    defaultValues: stringify({ installCRDs: true }),
    notes: ['Installs the operator only. A SecretStore naming your provider and its credential is yours to apply.'],
  },
  kyverno: {
    id: 'kyverno',
    title: 'Kyverno',
    category: 'policy',
    description: 'Policy engine: validate, mutate and generate objects at admission.',
    repo: { name: 'kyverno', url: 'https://kyverno.github.io/kyverno' },
    chart: 'kyverno',
    version: '3.9.1',
    releaseName: 'kyverno',
    namespace: 'kyverno',
    defaultValues: '',
    notes: [
      'Installs the engine with no policies, so nothing is enforced yet.',
      'Its admission webhooks default to failing closed: while its pods are down, writes to the cluster can be refused.',
      'Its post-upgrade and pre-delete Jobs are Helm hooks — listed and not run. The pre-delete hook is what removes the webhook configurations Kyverno registers at runtime, so after an uninstall delete those yourself (the ones labelled webhook.kyverno.io/managed-by=kyverno), or they keep refusing writes.',
    ],
  },
}

export const TRAEFIK_INGRESS_CLASS = 'traefik'

// ---- Traefik (CS2) --------------------------------------------------------------------

export interface NodeChoice {
  name: string
  /** `kubernetes.io/hostname` label — what the affinity matches on */
  hostname: string
  controlPlane: boolean
  /** ExternalIP when the node reports one, else InternalIP */
  address: string
}

export interface TraefikAnswers {
  /** which servers take traffic from the internet */
  nodes: NodeChoice[]
  /** how traffic reaches them */
  exposure: 'hostPort' | 'loadBalancer'
  /** hostPort only: the address DNS records should point at. Blank = the first node's own. */
  address?: string
}

export interface AddonPlan {
  values: string
  warnings: string[]
}

const IPV4_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/

/**
 * The values for one install. Two judgements live here:
 *
 * - Placement is `nodeAffinity` on `kubernetes.io/hostname`, never a label we
 *   add: labelling a node is a write to an object we do not own.
 * - With `hostPort` there is no LoadBalancer Service to read an address from, so
 *   Traefik is told which address to publish on every Ingress it serves. Without
 *   that, an app domain waits forever for "the load balancer to get an address".
 */
export function traefikValues(answers: TraefikAnswers): AddonPlan {
  const warnings: string[] = []
  if (answers.nodes.length === 0) {
    throw errors.badRequest('addon_nodes_required', 'Pick at least one server to take traffic')
  }
  const controlPlane = answers.nodes.filter((n) => n.controlPlane)

  const values: Record<string, unknown> = {
    ingressClass: { enabled: true, isDefaultClass: true },
    affinity: {
      nodeAffinity: {
        requiredDuringSchedulingIgnoredDuringExecution: {
          nodeSelectorTerms: [
            {
              matchExpressions: [
                { key: 'kubernetes.io/hostname', operator: 'In', values: answers.nodes.map((n) => n.hostname) },
              ],
            },
          ],
        },
      },
    },
  }

  if (controlPlane.length > 0) {
    // without the toleration the pod never schedules there and nothing says why
    values.tolerations = [
      { key: 'node-role.kubernetes.io/control-plane', operator: 'Exists', effect: 'NoSchedule' },
      { key: 'node-role.kubernetes.io/master', operator: 'Exists', effect: 'NoSchedule' },
    ]
    if (answers.exposure === 'hostPort') {
      warnings.push(
        `${controlPlane.map((n) => n.name).join(', ')} is a control-plane node. Ports 80 and 443 there are often already taken (for example by whatever serves Ibrahim itself), and Traefik would fail to bind them.`,
      )
    }
  }

  if (answers.exposure === 'hostPort') {
    const address = (answers.address ?? '').trim() || answers.nodes[0]!.address
    if (address && !IPV4_RE.test(address)) {
      throw errors.badRequest('addon_address_invalid', 'The entry address must be an IPv4 address')
    }
    values.deployment = { kind: 'DaemonSet' }
    values.ports = { web: { hostPort: 80 }, websecure: { hostPort: 443 } }
    values.service = { type: 'ClusterIP' }
    // a surge pod cannot bind a host port its predecessor still holds, so the
    // chart's default (surge 1, unavailable 0) would hang every upgrade
    values.updateStrategy = { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 1, maxSurge: 0 } }
    values.providers = { kubernetesIngress: { publishedService: { enabled: false } } }
    if (address) {
      values.additionalArguments = [`--providers.kubernetesingress.ingressendpoint.ip=${address}`]
    } else {
      warnings.push('The chosen server reports no address, so app domains will not know where to point. Set the entry address.')
    }
    if (answers.nodes.length > 1) {
      warnings.push(`DNS records will point at ${address || 'one address'}; the other chosen servers also answer on 80/443 but nothing sends them traffic unless you add their addresses to DNS yourself.`)
    }
  } else {
    values.service = { type: 'LoadBalancer' }
    values.providers = { kubernetesIngress: { publishedService: { enabled: true } } }
  }

  return { values: stringify(values), warnings }
}

// ---- cert-manager + ClusterIssuer (CS3a) -------------------------------------------------

export const certManagerValues = (): AddonPlan => ({
  values: stringify({ crds: { enabled: true } }),
  // §9 runs no hooks. cert-manager's only post-install hook is `startupapicheck`,
  // a self-check; skipping it is harmless and saying so beats a silent omission.
  warnings: ["cert-manager's startup self-check (a Helm hook) is listed and not run — the HTTPS line reports readiness instead."],
})

export const DEFAULT_CLUSTER_ISSUER = 'ibrahim-letsencrypt'

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * One field — the email — makes an issuer. The HTTP-01 solver must answer
 * through the SAME controller the app Ingresses use, so its class is the
 * target's, not a guess.
 */
export function clusterIssuerManifest(input: { email: string; ingressClass: string; name?: string; staging?: boolean }): string {
  const email = input.email.trim()
  if (!EMAIL_RE.test(email)) throw errors.badRequest('issuer_email_invalid', "Let's Encrypt needs a valid email address")
  if (!input.ingressClass) {
    throw errors.badRequest(
      'issuer_class_required',
      'This target has no ingress class yet — install or pick an ingress controller first, so the certificate challenge can be answered',
    )
  }
  const name = input.name ?? DEFAULT_CLUSTER_ISSUER
  return stringify({
    apiVersion: 'cert-manager.io/v1',
    kind: 'ClusterIssuer',
    metadata: { name, labels: { 'app.kubernetes.io/managed-by': 'ibrahim' } },
    spec: {
      acme: {
        email,
        server: input.staging
          ? 'https://acme-staging-v02.api.letsencrypt.org/directory'
          : 'https://acme-v02.api.letsencrypt.org/directory',
        privateKeySecretRef: { name: `${name}-account-key` },
        solvers: [{ http01: { ingress: { ingressClassName: input.ingressClass } } }],
      },
    },
  })
}

// ---- uploaded certificate (CS3c) ------------------------------------------------------------

export const DEFAULT_TLS_SECRET = 'ibrahim-default-tls'

export interface CertificateInfo {
  subject: string
  /** DNS names the certificate covers (SAN, else the CN) */
  names: string[]
  notBefore: string
  notAfter: string
}

const PEM_CERT_RE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g

/** Read the LEAF of a PEM chain. Never logs or returns the input. */
export function readCertificate(pem: string): CertificateInfo {
  const blocks = pem.match(PEM_CERT_RE)
  if (!blocks?.length) throw errors.badRequest('certificate_invalid', 'The certificate is not PEM — it should start with -----BEGIN CERTIFICATE-----')
  let cert: X509Certificate
  try {
    cert = new X509Certificate(blocks[0]!)
  } catch {
    throw errors.badRequest('certificate_invalid', 'The certificate could not be read')
  }
  const san = (cert.subjectAltName ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.startsWith('DNS:'))
    .map((s) => s.slice(4).toLowerCase())
  const cn = /CN=([^\n,]+)/.exec(cert.subject)?.[1]?.trim().toLowerCase()
  return {
    subject: cert.subject.replace(/\n/g, ', '),
    names: san.length ? san : cn ? [cn] : [],
    notBefore: new Date(cert.validFrom).toISOString(),
    notAfter: new Date(cert.validTo).toISOString(),
  }
}

/** A certificate and a key that do not belong together fail at the controller, silently, as a self-signed fallback. */
export function assertKeyMatches(certPem: string, keyPem: string): void {
  const blocks = certPem.match(PEM_CERT_RE)
  if (!blocks?.length) throw errors.badRequest('certificate_invalid', 'The certificate is not PEM')
  let ok = false
  try {
    ok = new X509Certificate(blocks[0]!).checkPrivateKey(createPrivateKey(keyPem))
  } catch {
    throw errors.badRequest('certificate_key_invalid', 'The private key could not be read — it should be an unencrypted PEM key')
  }
  if (!ok) throw errors.badRequest('certificate_key_mismatch', 'This private key does not belong to this certificate')
}

/** `*.example.com` covers exactly one label, as browsers read it. */
export function certificateCovers(names: string[], host: string): boolean {
  const h = host.toLowerCase()
  return names.some((n) => {
    if (n === h) return true
    if (!n.startsWith('*.')) return false
    const rest = n.slice(2)
    return h.endsWith(`.${rest}`) && !h.slice(0, -rest.length - 1).includes('.')
  })
}

/**
 * The Secret, plus — on Traefik — the `TLSStore` that makes it the controller's
 * default certificate. The key exists in this string and in the request to the
 * API server, and nowhere else: not the database, not the vault, not a log.
 */
export function defaultCertificateManifest(input: {
  certPem: string
  keyPem: string
  namespace: string
  controller: 'traefik' | 'other'
  secretName?: string
}): string {
  const name = input.secretName ?? DEFAULT_TLS_SECRET
  const docs: unknown[] = [
    {
      apiVersion: 'v1',
      kind: 'Secret',
      type: 'kubernetes.io/tls',
      metadata: { name, namespace: input.namespace, labels: { 'app.kubernetes.io/managed-by': 'ibrahim' } },
      stringData: { 'tls.crt': input.certPem.trim() + '\n', 'tls.key': input.keyPem.trim() + '\n' },
    },
  ]
  if (input.controller === 'traefik') {
    docs.push({
      apiVersion: 'traefik.io/v1alpha1',
      kind: 'TLSStore',
      // Traefik only honours a store named `default`
      metadata: { name: 'default', namespace: input.namespace, labels: { 'app.kubernetes.io/managed-by': 'ibrahim' } },
      spec: { defaultCertificate: { secretName: name } },
    })
  }
  return docs.map((d) => stringify(d)).join('---\n')
}

export const namespaceManifest = (name: string): string =>
  stringify({
    apiVersion: 'v1',
    kind: 'Namespace',
    metadata: { name, labels: { 'app.kubernetes.io/managed-by': 'ibrahim' } },
  })
