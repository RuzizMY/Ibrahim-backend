import http from 'node:http'
import https from 'node:https'
import type { KubeConfig } from '@kubernetes/client-node'
import { parseAllDocuments, stringify } from 'yaml'
import { db } from '../../db/index.js'
import { k8sOperations } from '../../db/schema/k8s.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { kubeConfigFor, type ClusterRow } from './client.js'
import type { OperationActor, OperationRow } from './ops.js'
import { assertOperationAllowed, type WorkspaceRole } from './rbac.js'
import { getResource } from './reader.js'
import type { ApplyManifestInput, ApplyMode } from './schemas.js'

/**
 * KUBERNETES.md §4–§6 — manifest apply, object edit, and the creation wizards'
 * submit path. One engine, three modes:
 *
 *   apply    server-side apply (`kubectl apply --server-side`), field manager `ibrahim`
 *   replace  PUT the whole object — the detail panel's YAML edit, with the
 *            object's resourceVersion as the optimistic-concurrency precondition
 *   delete   `kubectl delete -f`, in reverse dependency order
 *
 * Four rules shape the file:
 *
 *   1. **Every write is previewed by the API server itself.** The plan is a
 *      `dryRun=All` request per object, so admission webhooks, defaulting,
 *      schema validation (`fieldValidation=Strict`) and immutability checks all
 *      run exactly as they would for real. Nothing here re-implements
 *      Kubernetes validation, and a local opinion never overrides the server's.
 *   2. **A real apply re-plans first and refuses the batch if any object would
 *      fail**, so a ten-object manifest with a typo in object nine does not
 *      leave eight objects half-rolled-out. When the caller hands back the
 *      resourceVersions its preview saw (`expected`), an object that moved in
 *      between refuses the batch too: the diff a person approved is the diff
 *      that gets applied, or nothing is (the Cloudflare C4 precedent).
 *   3. **Secret values never leave the backend.** A diff of a Secret says which
 *      keys changed, never what they hold, and the edit flow round-trips the
 *      reader's `**redacted**` placeholder: a key still carrying it keeps its
 *      live value, so editing a Secret's labels cannot blank its data.
 *   4. **It is recorded like every other verb** — a `k8s_operations` row and an
 *      audit entry per attempted write, listing every object touched. The rows
 *      hold object REFERENCES, never the manifest: a manifest is where a Secret's
 *      stringData lives.
 *
 * Requests go out over `https.request` with the KubeConfig's own TLS and auth
 * applied, not through `KubernetesObjectApi`: the generated serializer drops
 * any field its model does not know, which would turn a typo'd field into a
 * silent no-op instead of the validation error an operator needs to see, and it
 * throws away the `Warning` headers the API server sends for deprecated APIs.
 */

export const FIELD_MANAGER = 'ibrahim'
export const MAX_MANIFEST_OBJECTS = 200
/** the reader's Secret placeholder (reader.ts → maskSecret) — the edit flow sends it back */
export const REDACTED = '**redacted**'
const REQUEST_TIMEOUT_MS = 30_000

export interface ManifestObject {
  apiVersion: string
  kind: string
  metadata: { name: string; namespace?: string; [k: string]: unknown }
  [k: string]: unknown
}

export type ApplyAction = 'create' | 'update' | 'unchanged' | 'delete' | 'absent'
export type ApplyObjectStatus = 'ok' | 'failed' | 'skipped' | 'not_run'

export interface ApplyObjectResult {
  /** `apiVersion/Kind/namespace/name` — what `expected` is keyed by */
  key: string
  /** position in the manifest as written, before dependency ordering */
  index: number
  apiVersion: string
  kind: string
  namespace: string | null
  name: string
  /** reader-registry kind when one exists (`deployments`), so the UI can open the object */
  resource: string | null
  action: ApplyAction | null
  status: ApplyObjectStatus
  /** live resourceVersion when the plan ran; '' = the object did not exist */
  liveVersion: string | null
  error: string | null
  hint: string | null
  causes: Array<{ field: string; message: string }>
  warnings: string[]
  /** normalized YAML — status, managedFields and server bookkeeping stripped, Secret values masked */
  before: string | null
  after: string | null
}

export type ApplyOutcome = 'validated' | 'invalid' | 'stale' | 'applied' | 'failed'

export interface ApplyResult {
  mode: ApplyMode
  dryRun: boolean
  outcome: ApplyOutcome
  operationId: string | null
  summary: Record<ApplyAction | 'failed', number>
  objects: ApplyObjectResult[]
}

// ---- manifest parsing ---------------------------------------------------------------

function assertObjectShape(raw: unknown, where: string): ManifestObject {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw errors.badRequest('manifest_invalid', `${where}: expected a Kubernetes object, got ${Array.isArray(raw) ? 'a list' : typeof raw}`)
  }
  const obj = raw as Record<string, unknown>
  if (typeof obj.apiVersion !== 'string' || !obj.apiVersion) {
    throw errors.badRequest('manifest_invalid', `${where}: apiVersion is required`)
  }
  if (typeof obj.kind !== 'string' || !obj.kind) {
    throw errors.badRequest('manifest_invalid', `${where}: kind is required`)
  }
  const meta = obj.metadata as Record<string, unknown> | undefined
  if (!meta || typeof meta !== 'object') {
    throw errors.badRequest('manifest_invalid', `${where}: metadata is required`)
  }
  if (typeof meta.name !== 'string' || !meta.name) {
    // generateName makes a new object on every apply — the opposite of what an
    // apply means, and the second run would quietly double the workload
    throw errors.badRequest(
      'manifest_invalid',
      meta.generateName
        ? `${where}: generateName is not supported — give the object a name so a re-apply updates it instead of creating another`
        : `${where}: metadata.name is required`,
    )
  }
  if (meta.namespace !== undefined && typeof meta.namespace !== 'string') {
    throw errors.badRequest('manifest_invalid', `${where}: metadata.namespace must be a string`)
  }
  return obj as ManifestObject
}

/**
 * YAML (any number of `---` documents) or JSON, since JSON is YAML. A `List`
 * (`kind: List`, or anything `…List` carrying `items`) is expanded, because
 * `kubectl get -o yaml` of more than one object produces exactly that and it is
 * the most likely thing somebody pastes.
 */
export function parseManifest(text: string): ManifestObject[] {
  const docs = parseAllDocuments(text, { uniqueKeys: true })
  const out: ManifestObject[] = []
  const list = Array.isArray(docs) ? docs : [docs]
  list.forEach((doc, i) => {
    const where = `document ${i + 1}`
    if (doc.errors.length > 0) {
      const err = doc.errors[0]!
      const line = err.linePos?.[0]?.line
      throw errors.badRequest('manifest_invalid', `${where}${line ? ` (line ${line})` : ''}: ${err.message.split('\n')[0]}`)
    }
    const value = doc.toJS({ maxAliasCount: 50 }) as unknown
    if (value === null || value === undefined) return // an empty document between two `---`
    const push = (raw: unknown, at: string) => {
      // a List wrapper carries no name of its own, so it is unwrapped before the shape check
      const list = raw as { kind?: unknown; items?: unknown } | null
      if (list && typeof list.kind === 'string' && /List$/.test(list.kind) && Array.isArray(list.items)) {
        list.items.forEach((item, j) => push(item, `${at} item ${j + 1}`))
        return
      }
      out.push(assertObjectShape(raw, at))
    }
    push(value, where)
  })
  if (out.length === 0) throw errors.badRequest('manifest_empty', 'the manifest contains no objects')
  if (out.length > MAX_MANIFEST_OBJECTS) {
    throw errors.badRequest('manifest_too_large', `${out.length} objects — one apply takes at most ${MAX_MANIFEST_OBJECTS}`)
  }
  const seen = new Set<string>()
  for (const obj of out) {
    const key = `${obj.apiVersion}/${obj.kind}/${obj.metadata.namespace ?? ''}/${obj.metadata.name}`
    if (seen.has(key)) {
      throw errors.badRequest('manifest_duplicate', `${obj.kind} "${obj.metadata.name}" appears twice — the second would silently win`)
    }
    seen.add(key)
  }
  return out
}

// ---- ordering ------------------------------------------------------------------------

/**
 * Helm's install order: what other objects reference goes first. A Deployment
 * applied before its Namespace, ConfigMap or ServiceAccount is rejected (or
 * worse, starts and crashloops), and a custom resource needs its CRD. Kinds not
 * listed — custom resources — go last. Deletion runs the list backwards.
 */
const APPLY_ORDER = [
  'Namespace',
  'NetworkPolicy',
  'ResourceQuota',
  'LimitRange',
  'PodDisruptionBudget',
  'ServiceAccount',
  'Secret',
  'ConfigMap',
  'StorageClass',
  'PersistentVolume',
  'PersistentVolumeClaim',
  'CustomResourceDefinition',
  'ClusterRole',
  'ClusterRoleBinding',
  'Role',
  'RoleBinding',
  'Service',
  'DaemonSet',
  'Pod',
  'ReplicationController',
  'ReplicaSet',
  'Deployment',
  'HorizontalPodAutoscaler',
  'StatefulSet',
  'Job',
  'CronJob',
  'IngressClass',
  'Ingress',
  'APIService',
  'MutatingWebhookConfiguration',
  'ValidatingWebhookConfiguration',
]

const orderOf = (kind: string): number => {
  const i = APPLY_ORDER.indexOf(kind)
  return i === -1 ? APPLY_ORDER.length : i
}

/** Stable: objects of the same rank keep the order they were written in. */
export function orderForMode<T extends { kind: string; index: number }>(items: T[], mode: ApplyMode): T[] {
  const sorted = items.slice().sort((a, b) => orderOf(a.kind) - orderOf(b.kind) || a.index - b.index)
  return mode === 'delete' ? sorted.reverse() : sorted
}

// ---- privilege ------------------------------------------------------------------------

/**
 * Kinds that change WHO may do WHAT in the cluster, or intercept every other
 * write. A K2 binding narrows which verbs an editor may run; it was never meant
 * to let one write a ClusterRoleBinding that hands their service account
 * cluster-admin, or a webhook that sees every Secret. So these need an admin,
 * whatever the binding says — the same reason pod exec is admin-only.
 */
export const ESCALATION_KINDS = new Set([
  'Role',
  'ClusterRole',
  'RoleBinding',
  'ClusterRoleBinding',
  'CustomResourceDefinition',
  'MutatingWebhookConfiguration',
  'ValidatingWebhookConfiguration',
  'ValidatingAdmissionPolicy',
  'ValidatingAdmissionPolicyBinding',
  'APIService',
])

// ---- normalization + masking -----------------------------------------------------------

const STRIP_METADATA = ['managedFields', 'resourceVersion', 'generation', 'uid', 'creationTimestamp', 'selfLink']
/** holds the previous manifest verbatim — for a Secret that is its values, in plain text */
const STRIP_ANNOTATIONS = ['kubectl.kubernetes.io/last-applied-configuration']

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T

/**
 * The shape a person diffs: what they wrote plus what the server defaulted, minus
 * bookkeeping that changes on every write (resourceVersion, managedFields) and
 * `status`, which a manifest never sets and which would bury the real change.
 */
export function normalizeForDiff(obj: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!obj) return null
  const out = clone(obj)
  delete out.status
  const meta = out.metadata as Record<string, unknown> | undefined
  if (meta) {
    for (const k of STRIP_METADATA) delete meta[k]
    const ann = meta.annotations as Record<string, string> | undefined
    if (ann) {
      for (const k of STRIP_ANNOTATIONS) delete ann[k]
      if (Object.keys(ann).length === 0) delete meta.annotations
    }
  }
  return out
}

const isSecret = (obj: { apiVersion?: unknown; kind?: unknown } | null): boolean =>
  Boolean(obj && obj.kind === 'Secret' && obj.apiVersion === 'v1')

/**
 * Mask a Secret pair for display. Each value becomes a placeholder that still
 * says whether it CHANGED — "the password key moved" is the whole review for a
 * Secret, and the value is the one thing the reviewer must not see.
 */
export function maskSecretPair(
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
): [Record<string, unknown> | null, Record<string, unknown> | null] {
  if (!isSecret(before) && !isSecret(after)) return [before, after]
  const b = before ? clone(before) : null
  const a = after ? clone(after) : null
  const bData = ((b?.data ?? {}) as Record<string, string>)
  // stringData is merged into data by the API server on write; an object the
  // server has not seen yet (a deferred create) still carries it, so it is folded
  // in here the same way — base64'd, so "changed" compares like with like
  const aData = {
    ...((a?.data ?? {}) as Record<string, string>),
    ...Object.fromEntries(
      Object.entries((a?.stringData ?? {}) as Record<string, unknown>).map(([k, v]) => [k, Buffer.from(String(v)).toString('base64')]),
    ),
  }
  if (b) {
    b.data = Object.fromEntries(Object.keys(bData).map((k) => [k, REDACTED]))
    delete b.stringData
    if (Object.keys(bData).length === 0) delete b.data
  }
  if (a) {
    a.data = Object.fromEntries(
      Object.keys(aData).map((k) => [
        k,
        !(k in bData) && b ? `${REDACTED} (new)` : b && bData[k] !== aData[k] ? `${REDACTED} (changed)` : REDACTED,
      ]),
    )
    delete a.stringData
    if (Object.keys(aData).length === 0) delete a.data
  }
  return [b, a]
}

/**
 * The edit flow's half of Secret masking. A `data` value still equal to the
 * placeholder means "leave this key as it is", so it takes the live value; a key
 * the caller dropped is dropped (that is an edit), and a placeholder with no live
 * value behind it is refused rather than written as the literal string.
 */
export function restoreRedacted(obj: ManifestObject, live: Record<string, unknown> | null): ManifestObject {
  if (!isSecret(obj)) return obj
  const data = (obj.data ?? {}) as Record<string, unknown>
  const stringData = (obj.stringData ?? {}) as Record<string, unknown>
  for (const [k, v] of Object.entries(stringData)) {
    if (typeof v === 'string' && v.startsWith(REDACTED)) {
      throw errors.badRequest('secret_redacted_value', `Secret "${obj.metadata.name}": stringData.${k} is a redaction placeholder, not a value`)
    }
  }
  const redactedKeys = Object.entries(data).filter(([, v]) => typeof v === 'string' && v.startsWith(REDACTED))
  if (redactedKeys.length === 0) return obj
  const liveData = ((live?.data ?? {}) as Record<string, string>)
  const out = clone(obj)
  const outData = out.data as Record<string, string>
  for (const [k] of redactedKeys) {
    if (liveData[k] === undefined) {
      throw errors.badRequest(
        'secret_redacted_value',
        `Secret "${obj.metadata.name}": data.${k} is a redaction placeholder and the live Secret has no such key — give it a value`,
      )
    }
    outData[k] = liveData[k]
  }
  return out
}

function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(v)
}

export const sameObject = (a: unknown, b: unknown): boolean => stableStringify(a) === stableStringify(b)

/**
 * The detail panel's "Edit YAML" source: the reader's object (Secret values
 * already masked there) minus bookkeeping — but KEEPING `resourceVersion`. That
 * one field is the optimistic lock: the edit goes back as a PUT carrying it, and
 * the API server refuses the save if anyone wrote the object in between.
 */
export async function editableManifest(
  cluster: ClusterRow,
  kind: string,
  namespace: string,
  name: string,
): Promise<{ manifest: string; resourceVersion: string; object: Record<string, unknown> }> {
  const { object } = await getResource(cluster, kind, name, namespace)
  const raw = object as unknown as Record<string, unknown>
  const resourceVersion = (raw.metadata as { resourceVersion?: string } | undefined)?.resourceVersion ?? ''
  const out = normalizeForDiff(JSON.parse(JSON.stringify(raw)) as Record<string, unknown>)!
  ;(out.metadata as Record<string, unknown>).resourceVersion = resourceVersion
  // `object` is the same buffer as data: a form editor changes fields on it and sends the whole thing back
  return { manifest: stringify(out, { lineWidth: 0 }), resourceVersion, object: out }
}

const toYaml = (obj: Record<string, unknown> | null): string | null => (obj ? stringify(obj, { lineWidth: 0 }) : null)

// ---- errors -> something a person can act on -------------------------------------------

interface StatusBody {
  message?: string
  reason?: string
  details?: { causes?: Array<{ field?: string; message?: string; reason?: string }> }
}

export function explainFailure(code: number, body: unknown): { error: string; hint: string | null; causes: Array<{ field: string; message: string }> } {
  const status = (body && typeof body === 'object' ? body : {}) as StatusBody
  const error = status.message ?? (typeof body === 'string' && body ? body.slice(0, 500) : `the API server answered ${code}`)
  const causes = (status.details?.causes ?? [])
    .filter((c) => c.message)
    .map((c) => ({ field: c.field ?? '', message: c.message ?? '' }))
  let hint: string | null = null
  if (code === 409 && /Apply failed with \d+ conflict/i.test(error)) {
    hint = 'Another tool (kubectl, a controller, a Helm release) owns some of these fields. Re-run with "Take ownership" to move them to Ibrahim, or leave those fields out.'
  } else if (code === 409 && /has been modified|resourceVersion/i.test(error)) {
    hint = 'Someone changed this object after you opened it. Reload it, re-make your edit, and save again.'
  } else if (code === 409 && status.reason === 'AlreadyExists') {
    hint = 'An object with this name already exists.'
  } else if (/field is immutable|immutable/i.test(error) || causes.some((c) => /immutable/i.test(c.message))) {
    hint = 'This field cannot change on a live object. Delete and recreate the object (or give it a new name) to change it.'
  } else if (code === 404 && /namespaces? "[^"]+" not found/i.test(error)) {
    hint = 'The namespace does not exist yet. Create it first, or add a Namespace object to this manifest.'
  } else if (code === 403) {
    hint = "The credential Ibrahim uses for this cluster is not allowed to do this by the cluster's own RBAC. Grant it on the cluster side, or use a credential that has it."
  } else if (/unknown field|field not declared in schema/i.test(error)) {
    hint = 'A field is misspelled or does not exist in this apiVersion.'
  }
  return { error, hint, causes }
}

// ---- raw API access -------------------------------------------------------------------

export interface KubeResponse {
  status: number
  body: unknown
  warnings: string[]
}

/** `Warning: 299 - "apps/v1beta1 Deployment is deprecated…"`, possibly several per header. */
export function parseWarnings(header: string | string[] | undefined): string[] {
  if (!header) return []
  const raw = Array.isArray(header) ? header.join(', ') : header
  const out: string[] = []
  const re = /\d{3} \S+ "((?:[^"\\]|\\.)*)"/g
  let m: RegExpExecArray | null
  while ((m = re.exec(raw))) out.push(m[1]!.replace(/\\"/g, '"'))
  return out
}

export async function kubeRequest(
  kc: KubeConfig,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  opts: { query?: Record<string, string | undefined>; body?: unknown; contentType?: string } = {},
): Promise<KubeResponse> {
  const cluster = kc.getCurrentCluster()
  if (!cluster) throw errors.badRequest('invalid_kubeconfig', 'kubeconfig has no usable current context')
  const base = new URL(cluster.server)
  const url = new URL(`${base.pathname.replace(/\/$/, '')}${path}`, base)
  for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, v)

  const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body)
  const reqOpts: https.RequestOptions = { method, headers: { accept: 'application/json' } }
  await kc.applyToHTTPSOptions(reqOpts)
  reqOpts.headers = {
    ...(reqOpts.headers as Record<string, string>),
    accept: 'application/json',
    ...(payload !== undefined
      ? { 'content-type': opts.contentType ?? 'application/json', 'content-length': String(Buffer.byteLength(payload)) }
      : {}),
  }
  const transport = url.protocol === 'http:' ? http : https

  return new Promise<KubeResponse>((resolve, reject) => {
    const req = transport.request(url, reqOpts, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let body: unknown = text
        try {
          body = text ? JSON.parse(text) : null
        } catch {
          /* not JSON — keep the text; explainFailure shows it */
        }
        resolve({ status: res.statusCode ?? 0, body, warnings: parseWarnings(res.headers.warning) })
      })
      res.on('error', reject)
    })
    req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error('the Kubernetes API server did not answer in time')))
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

// ---- discovery ------------------------------------------------------------------------

interface ApiResource {
  name: string
  kind: string
  namespaced: boolean
}

export interface ResolvedKind {
  plural: string
  namespaced: boolean
}

/**
 * apiVersion + Kind → URL segment + scope, asked of the cluster rather than a
 * table in this file: it is the only way a custom resource can be applied, and
 * the only honest answer to "does this cluster serve policy/v1beta1".
 */
class Discovery {
  private cache = new Map<string, ApiResource[] | null>()
  constructor(private kc: KubeConfig) {}

  invalidate(): void {
    this.cache.clear()
  }

  async resolve(apiVersion: string, kind: string): Promise<ResolvedKind | null> {
    let list = this.cache.get(apiVersion)
    if (list === undefined) {
      const res = await kubeRequest(this.kc, 'GET', apiVersion === 'v1' ? '/api/v1' : `/apis/${apiVersion}`)
      if (res.status === 404) list = null
      else if (res.status >= 400) {
        const { error } = explainFailure(res.status, res.body)
        throw errors.badRequest('k8s_discovery_failed', `could not read the API server's resource list for ${apiVersion}: ${error}`)
      } else {
        list = (((res.body as { resources?: ApiResource[] })?.resources ?? []) as ApiResource[]).filter((r) => !r.name.includes('/'))
      }
      this.cache.set(apiVersion, list)
    }
    const hit = list?.find((r) => r.kind === kind)
    return hit ? { plural: hit.name, namespaced: hit.namespaced } : null
  }
}

export function resourcePath(apiVersion: string, resolved: ResolvedKind, namespace: string, name?: string): string {
  const root = apiVersion === 'v1' ? '/api/v1' : `/apis/${apiVersion}`
  const ns = resolved.namespaced ? `/namespaces/${encodeURIComponent(namespace)}` : ''
  return `${root}${ns}/${resolved.plural}${name ? `/${encodeURIComponent(name)}` : ''}`
}

/** `apps/v1` + `Deployment` → the reader's `deployments`, when the reader serves it. */
const READER_KINDS: Record<string, string> = {
  Namespace: 'namespaces',
  Node: 'nodes',
  Pod: 'pods',
  Deployment: 'deployments',
  StatefulSet: 'statefulsets',
  DaemonSet: 'daemonsets',
  ReplicaSet: 'replicasets',
  Job: 'jobs',
  CronJob: 'cronjobs',
  Service: 'services',
  Endpoints: 'endpoints',
  Ingress: 'ingresses',
  NetworkPolicy: 'networkpolicies',
  ConfigMap: 'configmaps',
  Secret: 'secrets',
  ServiceAccount: 'serviceaccounts',
  PersistentVolumeClaim: 'persistentvolumeclaims',
  PersistentVolume: 'persistentvolumes',
  StorageClass: 'storageclasses',
  HorizontalPodAutoscaler: 'horizontalpodautoscalers',
  PodDisruptionBudget: 'poddisruptionbudgets',
  CustomResourceDefinition: 'crds',
}

// ---- the engine ------------------------------------------------------------------------

interface Planned {
  index: number
  obj: ManifestObject
  kind: string
  namespace: string
  resolved: ResolvedKind | null
  /**
   * The server cannot dry-run this object because something it needs is created
   * by this same batch: its CRD (the kind is not served yet), or its Namespace
   * (a dry-run create of the namespace persists nothing, so objects inside it
   * 404). It is shown as a create and validated for real when it is applied —
   * after the thing it depends on, which the ordering guarantees.
   */
  deferred: 'crd' | 'namespace' | null
  result: ApplyObjectResult
  live: Record<string, unknown> | null
}

const keyOf = (apiVersion: string, kind: string, namespace: string, name: string) => `${apiVersion}/${kind}/${namespace}/${name}`

/** Group + Kind a CustomResourceDefinition in the batch will make servable. */
function crdProvides(objects: ManifestObject[]): Set<string> {
  const out = new Set<string>()
  for (const o of objects) {
    if (o.kind !== 'CustomResourceDefinition') continue
    const spec = o.spec as { group?: string; names?: { kind?: string } } | undefined
    if (spec?.group && spec.names?.kind) out.add(`${spec.group}/${spec.names.kind}`)
  }
  return out
}

const groupOf = (apiVersion: string) => (apiVersion.includes('/') ? apiVersion.split('/')[0]! : '')

function blankResult(index: number, obj: ManifestObject, namespace: string): ApplyObjectResult {
  return {
    key: keyOf(obj.apiVersion, obj.kind, namespace, obj.metadata.name),
    index,
    apiVersion: obj.apiVersion,
    kind: obj.kind,
    namespace: namespace || null,
    name: obj.metadata.name,
    resource: READER_KINDS[obj.kind] ?? null,
    action: null,
    status: 'ok',
    liveVersion: null,
    error: null,
    hint: null,
    causes: [],
    warnings: [],
    before: null,
    after: null,
  }
}

function fail(p: Planned, code: number, body: unknown): void {
  const { error, hint, causes } = explainFailure(code, body)
  p.result.status = 'failed'
  p.result.error = error
  p.result.hint = hint
  p.result.causes = causes
}

/** One write, with or without `dryRun=All`. Returns the server's answer, never throws for an HTTP failure. */
async function write(kc: KubeConfig, mode: ApplyMode, p: Planned, opts: { dryRun: boolean; force: boolean }): Promise<KubeResponse> {
  const resolved = p.resolved!
  const path = resourcePath(p.obj.apiVersion, resolved, p.namespace, p.obj.metadata.name)
  const dryRun = opts.dryRun ? 'All' : undefined
  switch (mode) {
    case 'apply':
      return kubeRequest(kc, 'PATCH', path, {
        query: { fieldManager: FIELD_MANAGER, fieldValidation: 'Strict', force: opts.force ? 'true' : undefined, dryRun },
        body: p.obj,
        // JSON is valid YAML, and apply-patch+yaml is the server-side apply content type
        contentType: 'application/apply-patch+yaml',
      })
    case 'replace':
      return kubeRequest(kc, 'PUT', path, {
        query: { fieldManager: FIELD_MANAGER, fieldValidation: 'Strict', dryRun },
        body: p.obj,
      })
    case 'delete':
      return kubeRequest(kc, 'DELETE', path, { query: { dryRun, propagationPolicy: 'Background' } })
  }
}

async function planOne(kc: KubeConfig, mode: ApplyMode, p: Planned, force: boolean): Promise<void> {
  const resolved = p.resolved!
  const live = await kubeRequest(kc, 'GET', resourcePath(p.obj.apiVersion, resolved, p.namespace, p.obj.metadata.name))
  if (live.status === 404) p.live = null
  else if (live.status >= 400) return fail(p, live.status, live.body)
  else p.live = live.body as Record<string, unknown>
  p.result.liveVersion = ((p.live?.metadata as { resourceVersion?: string } | undefined)?.resourceVersion ?? '') || ''

  if (mode === 'delete' && !p.live) {
    p.result.action = 'absent'
    return
  }
  if (mode === 'replace' && !p.live) {
    p.result.status = 'failed'
    p.result.error = `${p.obj.kind} "${p.obj.metadata.name}" does not exist`
    p.result.hint = 'Saving an edit replaces an existing object. Use Apply to create it.'
    return
  }

  try {
    p.obj = restoreRedacted(p.obj, p.live)
  } catch (err) {
    p.result.status = 'failed'
    p.result.error = (err as Error).message
    return
  }

  const res = await write(kc, mode, p, { dryRun: true, force })
  p.result.warnings.push(...res.warnings)
  if (res.status >= 400) return fail(p, res.status, res.body)

  const before = normalizeForDiff(p.live)
  const after = mode === 'delete' ? null : normalizeForDiff(res.body as Record<string, unknown>)
  p.result.action = mode === 'delete' ? 'delete' : !before ? 'create' : sameObject(before, after) ? 'unchanged' : 'update'
  const [b, a] = maskSecretPair(before, after)
  p.result.before = toYaml(b)
  p.result.after = toYaml(a)
}

function summarize(objects: ApplyObjectResult[]): ApplyResult['summary'] {
  const summary: ApplyResult['summary'] = { create: 0, update: 0, unchanged: 0, delete: 0, absent: 0, failed: 0 }
  for (const o of objects) {
    if (o.status === 'failed') summary.failed++
    else if (o.action) summary[o.action]++
  }
  return summary
}

export interface ApplyAuthz {
  userId: string
  role: WorkspaceRole
}

/**
 * Plan (always) and, unless `dryRun`, apply. `authz` is checked only for a real
 * write: a dry run touches nothing, and letting an editor without a binding SEE
 * what their manifest would do is the useful half of asking an admin for one.
 */
export async function runApply(
  cluster: ClusterRow,
  actor: OperationActor,
  input: ApplyManifestInput,
  authz: ApplyAuthz,
): Promise<ApplyResult> {
  const objects = parseManifest(input.manifest)
  const kc = await kubeConfigFor(cluster)
  const discovery = new Discovery(kc)
  const provided = crdProvides(objects)
  const defaultNs = input.defaultNamespace ?? 'default'

  const planned: Planned[] = []
  for (const [index, raw] of objects.entries()) {
    const obj = clone(raw)
    const resolved = await discovery.resolve(obj.apiVersion, obj.kind)
    const pendingCrd = !resolved && provided.has(`${groupOf(obj.apiVersion)}/${obj.kind}`)
    const warnings: string[] = []
    let namespace = ''
    if (resolved?.namespaced || (pendingCrd && obj.metadata.namespace)) {
      namespace = obj.metadata.namespace || defaultNs
      obj.metadata.namespace = namespace
    } else if (resolved && obj.metadata.namespace) {
      warnings.push(`${obj.kind} is cluster-scoped — metadata.namespace "${obj.metadata.namespace}" was ignored`)
      delete obj.metadata.namespace
    }
    const result = blankResult(index, obj, namespace)
    result.warnings.push(...warnings)
    if (!resolved && !pendingCrd) {
      result.status = 'failed'
      result.error = `this cluster does not serve ${obj.kind} in ${obj.apiVersion}`
      result.hint = groupOf(obj.apiVersion)
        ? 'Check the apiVersion (it may have been removed in this Kubernetes version), or install the CRD that defines it.'
        : 'Check the apiVersion and kind spelling.'
    }
    planned.push({ index, obj, kind: obj.kind, namespace, resolved, deferred: pendingCrd ? 'crd' : null, result, live: null })
  }

  const ordered = orderForMode(planned, input.mode)

  if (!input.dryRun) assertBatchAllowed(authz, ordered, input.mode)
  if (!input.dryRun) await assertBindings(cluster, authz, ordered, input.mode)

  const newNamespaces = new Set<string>()
  for (const p of ordered) {
    if (p.result.status === 'failed') continue
    if (!p.deferred && input.mode === 'apply' && p.namespace && newNamespaces.has(p.namespace)) p.deferred = 'namespace'
    if (p.deferred) {
      defer(p)
      continue
    }
    await planOne(kc, input.mode, p, input.force)
    if (p.kind === 'Namespace' && p.result.action === 'create') newNamespaces.add(p.obj.metadata.name)
  }

  const results = () => planned.map((p) => p.result)
  const invalid = ordered.some((p) => p.result.status === 'failed')

  if (input.dryRun) {
    return { mode: input.mode, dryRun: true, outcome: invalid ? 'invalid' : 'validated', operationId: null, summary: summarize(results()), objects: results() }
  }

  let outcome: ApplyOutcome = 'applied'
  let error: string | null = null
  const started = Date.now()

  const stale = input.expected
    ? ordered.filter((p) => !p.deferred && p.result.status !== 'failed' && input.expected![p.result.key] !== undefined && input.expected![p.result.key] !== p.result.liveVersion)
    : []
  if (invalid) {
    outcome = 'invalid'
    error = `${ordered.filter((p) => p.result.status === 'failed').length} object(s) failed validation — nothing was applied`
  } else if (stale.length > 0) {
    outcome = 'stale'
    error = `${stale.length} object(s) changed since the preview — nothing was applied`
    for (const p of stale) {
      p.result.status = 'failed'
      p.result.error = 'changed on the cluster since the preview'
      p.result.hint = 'Run the preview again and review the new diff.'
    }
  }

  if (outcome === 'applied') {
    for (const p of ordered) {
      if (outcome === 'failed') {
        p.result.status = 'not_run'
        continue
      }
      if (p.result.action === 'absent' || p.result.action === 'unchanged') continue
      if (p.deferred === 'crd') {
        p.resolved = await waitForKind(discovery, p.obj.apiVersion, p.obj.kind)
        if (!p.resolved) {
          p.result.status = 'failed'
          p.result.error = `the API server did not start serving ${p.obj.kind} after its CRD was applied`
          p.result.hint = 'The CRD may still be establishing. Apply again in a few seconds.'
          outcome = 'failed'
          continue
        }
        if (!p.resolved.namespaced) {
          delete p.obj.metadata.namespace
          p.namespace = ''
          p.result.namespace = null
        } else if (!p.namespace) {
          p.namespace = defaultNs
          p.obj.metadata.namespace = defaultNs
          p.result.namespace = defaultNs
        }
      }
      if (p.deferred) {
        // nothing live to diff against or to restore a Secret placeholder from —
        // defer() already refused a placeholder, so this cannot throw here
        p.obj = restoreRedacted(p.obj, null)
      }
      const res = await write(kc, input.mode, p, { dryRun: false, force: input.force })
      for (const w of res.warnings) if (!p.result.warnings.includes(w)) p.result.warnings.push(w)
      if (res.status >= 400) {
        fail(p, res.status, res.body)
        outcome = 'failed'
        error = `${p.obj.kind} "${p.obj.metadata.name}": ${p.result.error}`
        continue
      }
      p.result.status = 'ok'
      if (input.mode !== 'delete') {
        const [b, a] = maskSecretPair(normalizeForDiff(p.live), normalizeForDiff(res.body as Record<string, unknown>))
        p.result.before = toYaml(b)
        p.result.after = toYaml(a)
      }
      if (p.kind === 'CustomResourceDefinition') discovery.invalidate()
    }
  }

  const operation = await recordApply(cluster, actor, input, ordered, outcome, error, Date.now() - started)
  return {
    mode: input.mode,
    dryRun: false,
    outcome,
    operationId: operation.id,
    summary: summarize(results()),
    objects: results(),
  }
}

function defer(p: Planned): void {
  p.result.status = 'skipped'
  p.result.action = 'create'
  p.result.liveVersion = null
  p.result.warnings.push(
    p.deferred === 'crd'
      ? 'Its CustomResourceDefinition is created by this manifest, so the server can only validate it when it is applied.'
      : `Its namespace "${p.namespace}" is created by this manifest, so the server can only validate it when it is applied.`,
  )
  try {
    restoreRedacted(p.obj, null)
  } catch (err) {
    p.result.status = 'failed'
    p.result.error = (err as Error).message
    return
  }
  const [, a] = maskSecretPair(null, normalizeForDiff(p.obj))
  p.result.after = toYaml(a)
}

async function waitForKind(discovery: Discovery, apiVersion: string, kind: string): Promise<ResolvedKind | null> {
  // a CRD is served a moment after it is created, once it reports Established;
  // polling discovery is the same thing `kubectl wait --for condition=established` does
  for (let i = 0; i < 10; i++) {
    discovery.invalidate()
    const hit = await discovery.resolve(apiVersion, kind)
    if (hit) return hit
    await new Promise((r) => setTimeout(r, 1000))
  }
  return null
}

function assertBatchAllowed(authz: ApplyAuthz, ordered: Planned[], mode: ApplyMode): void {
  if (authz.role === 'owner' || authz.role === 'admin') return
  const escalating = ordered.find((p) => ESCALATION_KINDS.has(p.kind))
  if (escalating) {
    throw errors.forbidden(
      `${mode === 'delete' ? 'Deleting' : 'Writing'} ${escalating.kind} objects needs a workspace admin — they change who can do what in the cluster, which a Kubernetes role binding in Ibrahim does not cover`,
    )
  }
}

/** The K2 binding check, once per distinct namespace in the batch. */
async function assertBindings(cluster: ClusterRow, authz: ApplyAuthz, ordered: Planned[], mode: ApplyMode): Promise<void> {
  const verb = mode === 'delete' ? 'delete' : 'apply'
  const namespaces = new Set(ordered.map((p) => p.namespace))
  for (const namespace of namespaces) {
    await assertOperationAllowed(cluster.workspaceId, authz.userId, authz.role, { clusterId: cluster.id, namespace, verb })
  }
}

async function recordApply(
  cluster: ClusterRow,
  actor: OperationActor,
  input: ApplyManifestInput,
  ordered: Planned[],
  outcome: ApplyOutcome,
  error: string | null,
  durationMs: number,
): Promise<OperationRow> {
  const single = ordered.length === 1 ? ordered[0]! : null
  const refs = ordered.map((p) => ({ apiVersion: p.obj.apiVersion, kind: p.kind, namespace: p.namespace, name: p.obj.metadata.name }))
  const status = outcome === 'applied' ? 'ok' : 'failed'
  const [row] = await db
    .insert(k8sOperations)
    .values({
      workspaceId: cluster.workspaceId,
      clusterId: cluster.id,
      actorType: actor.type,
      actorId: actor.id,
      verb: 'apply',
      kind: single ? (single.result.resource ?? single.kind) : 'manifest',
      namespace: single?.namespace ?? input.defaultNamespace ?? '',
      name: single ? single.obj.metadata.name : `${ordered.length} objects`,
      // references only — the manifest itself can hold a Secret's stringData
      params: { mode: input.mode, force: input.force, objects: refs },
      status,
      result: {
        outcome,
        objects: ordered.map((p) => ({ key: p.result.key, action: p.result.action, status: p.result.status, error: p.result.error })),
      },
      error,
      durationMs,
      ip: actor.ip ?? null,
    })
    .returning()
  if (!row) throw errors.internal('operation insert failed')

  await writeAudit({
    workspaceId: cluster.workspaceId,
    actorId: actor.id,
    action: input.mode === 'delete' ? 'k8s.manifest_delete' : input.mode === 'replace' ? 'k8s.edit' : 'k8s.apply',
    resourceType: 'k8s_cluster',
    resourceId: cluster.id,
    metadata: {
      operationId: row.id,
      actorType: actor.type,
      outcome,
      objects: ordered
        .filter((p) => p.result.status === 'ok' && p.result.action !== 'unchanged' && p.result.action !== 'absent')
        .slice(0, 100)
        .map((p) => ({ key: p.result.key, action: p.result.action })),
      error,
    },
    ...(actor.ip ? { ip: actor.ip } : {}),
  })
  return row
}
