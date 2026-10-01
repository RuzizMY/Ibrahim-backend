import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { and, eq } from 'drizzle-orm'
import { parse as parseYaml, stringify } from 'yaml'
import { config } from '../../config.js'
import { db } from '../../db/index.js'
import { helmRepositories } from '../../db/schema/k8s.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { guardedFetch } from '../../lib/ssrf.js'
import { kubeConfigFor, type ClusterRow } from './client.js'
import {
  kubeRequest,
  parseManifest,
  runApply,
  type ApplyAuthz,
  type ApplyResult,
  type ManifestObject,
} from './apply.js'
import type { OperationActor } from './ops.js'
import type { HelmReleaseInput } from './schemas.js'

/**
 * KUBERNETES.md §9 — Helm releases.
 *
 * Helm is a renderer here and nothing else. The shape, and why:
 *
 *   1. **`helm` never touches the network.** Charts are fetched by us through
 *      `guardedFetch` (the SSRF guard every other server-side fetch passes) and
 *      handed to the binary as a file; `helm template` / `helm show` only read
 *      it. A chart repository is customer-typed input, and `helm install
 *      --repo <url>` would resolve it with no guard at all.
 *   2. **Writes go through the §4 apply engine.** A release install is a manifest
 *      apply: the preview is the API server's own dry run with the same diff,
 *      the same drift refusal (`expected`), the same K2 binding and admin gate,
 *      the same `k8s_operations` row. There is no second write path to a cluster.
 *   3. **A release is recorded in Helm's own format** — a `helm.sh/release.v1`
 *      Secret per revision — so `helm list`, `helm history` and a `helm rollback`
 *      run from a laptop see exactly what this screen sees, and nothing here owns
 *      state the cluster does not. No table of releases: a database copy would
 *      drift from the cluster the first time somebody used the CLI.
 *   4. **Hooks are listed and not run.** Running a Job to completion with hook
 *      weights and delete policies is the CLI's controller loop; a half-version
 *      of it is worse than a plain statement. They are split out of the manifest
 *      and named in every response.
 */

const SECRET_TYPE = 'helm.sh/release.v1'
const HISTORY_MAX = 10
/** Helm's own storage ceiling — an etcd object cannot exceed 1MiB */
const RECORD_MAX_BYTES = 900 * 1024
const INDEX_MAX_BYTES = 64 * 1024 * 1024
const INDEX_TTL_MS = 5 * 60 * 1000

export type ReleaseStatus = 'deployed' | 'superseded' | 'failed' | 'uninstalled' | 'pending-install' | 'pending-upgrade'

// ---- repositories -------------------------------------------------------------------

export type RepoRow = typeof helmRepositories.$inferSelect

export function normalizeRepoUrl(raw: string): string {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    throw errors.badRequest('helm_repo_invalid', 'repository URL is not a valid URL')
  }
  if (url.protocol === 'oci:') {
    throw errors.badRequest('helm_repo_oci', 'OCI registries are not supported yet — add an HTTP(S) chart repository (one with an index.yaml)')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw errors.badRequest('helm_repo_invalid', 'repository URL must be http(s)')
  }
  if (url.username || url.password) {
    throw errors.badRequest('helm_repo_invalid', 'credentials in the URL are not accepted — private repositories are not supported yet')
  }
  url.hash = ''
  url.search = ''
  return url.toString().replace(/\/$/, '')
}

export async function listRepos(workspaceId: string): Promise<RepoRow[]> {
  return db.select().from(helmRepositories).where(eq(helmRepositories.workspaceId, workspaceId)).orderBy(helmRepositories.name)
}

export async function loadRepo(workspaceId: string, id: string): Promise<RepoRow> {
  const [row] = await db
    .select()
    .from(helmRepositories)
    .where(and(eq(helmRepositories.workspaceId, workspaceId), eq(helmRepositories.id, id)))
    .limit(1)
  if (!row) throw errors.notFound('helm repository')
  return row
}

export async function createRepo(workspaceId: string, userId: string, input: { name: string; url: string }): Promise<RepoRow> {
  const url = normalizeRepoUrl(input.url)
  // read the index BEFORE storing: a repository that cannot be read is a typo, not a catalog entry
  await fetchIndex(workspaceId, `probe:${url}`, url)
  try {
    const [row] = await db
      .insert(helmRepositories)
      .values({ workspaceId, name: input.name, url, createdBy: userId, lastSyncedAt: new Date().toISOString() })
      .returning()
    return row!
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw errors.conflict('helm_repo_exists', `a repository named "${input.name}" already exists`)
    throw err
  }
}

export async function deleteRepo(workspaceId: string, id: string): Promise<void> {
  const row = await loadRepo(workspaceId, id)
  indexCache.delete(row.id)
  await db.delete(helmRepositories).where(eq(helmRepositories.id, row.id))
}

// ---- index + chart download ---------------------------------------------------------

export interface ChartVersion {
  version: string
  appVersion: string
  description: string
  urls: string[]
  digest: string
  icon: string
  created: string
  deprecated: boolean
}

type Index = Map<string, ChartVersion[]>

const indexCache = new Map<string, { at: number; index: Index }>()

async function readCapped(res: Response, max: number, what: string): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length') ?? 0)
  if (declared > max) throw errors.badRequest('helm_too_large', `${what} is ${declared} bytes, over the ${max} byte limit`)
  if (!res.body) return Buffer.alloc(0)
  const chunks: Buffer[] = []
  let total = 0
  const reader = res.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      await reader.cancel()
      throw errors.badRequest('helm_too_large', `${what} is over the ${max} byte limit`)
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks)
}

export function parseIndex(text: string): Index {
  let doc: unknown
  try {
    doc = parseYaml(text, { maxAliasCount: 100 })
  } catch (err) {
    throw errors.badRequest('helm_index_invalid', `index.yaml is not valid YAML: ${(err as Error).message.split('\n')[0]}`)
  }
  const entries = (doc as { entries?: Record<string, unknown[]> } | null)?.entries
  if (!entries || typeof entries !== 'object') throw errors.badRequest('helm_index_invalid', 'index.yaml has no `entries` — this is not a Helm chart repository')
  const out: Index = new Map()
  for (const [name, versions] of Object.entries(entries)) {
    if (!Array.isArray(versions)) continue
    const list: ChartVersion[] = []
    for (const v of versions as Array<Record<string, unknown>>) {
      if (!v || typeof v.version !== 'string') continue
      list.push({
        version: v.version,
        appVersion: typeof v.appVersion === 'string' || typeof v.appVersion === 'number' ? String(v.appVersion) : '',
        description: typeof v.description === 'string' ? v.description : '',
        urls: Array.isArray(v.urls) ? v.urls.filter((u): u is string => typeof u === 'string') : [],
        digest: typeof v.digest === 'string' ? v.digest : '',
        icon: typeof v.icon === 'string' ? v.icon : '',
        created: typeof v.created === 'string' ? v.created : '',
        deprecated: v.deprecated === true,
      })
    }
    list.sort((a, b) => compareSemver(b.version, a.version))
    if (list.length > 0) out.set(name, list)
  }
  return out
}

async function fetchIndex(workspaceId: string, cacheKey: string, repoUrl: string): Promise<Index> {
  const hit = indexCache.get(cacheKey)
  if (hit && Date.now() - hit.at < INDEX_TTL_MS) return hit.index
  const res = await guardedFetch(workspaceId, new URL(`${repoUrl}/index.yaml`), { timeoutMs: 30_000 })
  if (!res.ok) {
    await res.body?.cancel()
    throw errors.badRequest('helm_repo_unreachable', `${repoUrl}/index.yaml answered ${res.status}`)
  }
  const index = parseIndex((await readCapped(res, INDEX_MAX_BYTES, 'index.yaml')).toString('utf8'))
  indexCache.set(cacheKey, { at: Date.now(), index })
  return index
}

export async function repoIndex(workspaceId: string, repo: RepoRow): Promise<Index> {
  try {
    const index = await fetchIndex(workspaceId, repo.id, repo.url)
    await db.update(helmRepositories).set({ lastSyncedAt: new Date().toISOString(), lastError: null }).where(eq(helmRepositories.id, repo.id))
    return index
  } catch (err) {
    await db.update(helmRepositories).set({ lastError: (err as Error).message.slice(0, 500) }).where(eq(helmRepositories.id, repo.id))
    throw err
  }
}

export interface ChartSummary {
  name: string
  version: string
  appVersion: string
  description: string
  icon: string
  deprecated: boolean
  versions: number
}

export function searchCharts(index: Index, q: string, limit = 200): ChartSummary[] {
  const needle = q.trim().toLowerCase()
  const out: ChartSummary[] = []
  for (const [name, versions] of index) {
    const latest = pickVersion(versions, null)
    if (!latest) continue
    if (needle && !name.toLowerCase().includes(needle) && !latest.description.toLowerCase().includes(needle)) continue
    out.push({
      name,
      version: latest.version,
      appVersion: latest.appVersion,
      description: latest.description,
      icon: latest.icon,
      deprecated: latest.deprecated,
      versions: versions.length,
    })
  }
  out.sort((a, b) => a.name.localeCompare(b.name))
  return out.slice(0, limit)
}

/** Newest stable version, or the exact one asked for. Prereleases are never picked implicitly. */
export function pickVersion(versions: ChartVersion[], wanted: string | null): ChartVersion | null {
  if (wanted) return versions.find((v) => v.version === wanted || v.version === wanted.replace(/^v/, '')) ?? null
  return versions.find((v) => !v.version.includes('-')) ?? versions[0] ?? null
}

/** semver precedence, enough for ordering a chart's versions — build metadata is ignored, as in the spec */
export function compareSemver(a: string, b: string): number {
  const parse = (v: string) => {
    const [core, pre = ''] = v.replace(/^v/, '').split('+')[0]!.split(/-(.*)/s)
    return { nums: core!.split('.').map((n) => Number.parseInt(n, 10) || 0), pre }
  }
  const x = parse(a)
  const y = parse(b)
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0)
    if (d !== 0) return d
  }
  if (x.pre === y.pre) return 0
  if (!x.pre) return 1
  if (!y.pre) return -1
  const xs = x.pre.split('.')
  const ys = y.pre.split('.')
  for (let i = 0; i < Math.max(xs.length, ys.length); i++) {
    const p = xs[i]
    const q = ys[i]
    if (p === undefined) return -1
    if (q === undefined) return 1
    const pn = /^\d+$/.test(p)
    const qn = /^\d+$/.test(q)
    if (pn && qn) {
      const d = Number(p) - Number(q)
      if (d !== 0) return d
    } else if (pn) return -1
    else if (qn) return 1
    else if (p !== q) return p < q ? -1 : 1
  }
  return 0
}

export interface ChartSource {
  repoId: string
  repoName: string
  repoUrl: string
  chart: string
  version: string
  appVersion: string
  description: string
  icon: string
}

export async function downloadChart(
  workspaceId: string,
  repo: RepoRow,
  chart: string,
  version: string | null,
): Promise<{ tgz: Buffer; source: ChartSource }> {
  const index = await repoIndex(workspaceId, repo)
  const versions = index.get(chart)
  if (!versions) throw errors.notFound(`chart "${chart}" in ${repo.name}`)
  const entry = pickVersion(versions, version)
  if (!entry) throw errors.notFound(`chart "${chart}" version ${version} in ${repo.name}`)
  const rel = entry.urls[0]
  if (!rel) throw errors.badRequest('helm_chart_invalid', `${chart} ${entry.version} lists no download URL`)
  if (rel.startsWith('oci://')) throw errors.badRequest('helm_repo_oci', 'this chart is served from an OCI registry, which is not supported yet')
  const url = new URL(rel, `${repo.url}/`)
  const res = await guardedFetch(workspaceId, url, { timeoutMs: 60_000 })
  if (!res.ok) {
    await res.body?.cancel()
    throw errors.badRequest('helm_chart_unreachable', `${url.toString()} answered ${res.status}`)
  }
  const tgz = await readCapped(res, config.HELM_CHART_MAX_BYTES, 'chart archive')
  if (entry.digest) {
    const got = createHash('sha256').update(tgz).digest('hex')
    if (got !== entry.digest.toLowerCase()) {
      throw errors.badRequest('helm_digest_mismatch', `the downloaded archive does not match the digest ${repo.name} published for ${chart} ${entry.version}`)
    }
  }
  return {
    tgz,
    source: {
      repoId: repo.id,
      repoName: repo.name,
      repoUrl: repo.url,
      chart,
      version: entry.version,
      appVersion: entry.appVersion,
      description: entry.description,
      icon: entry.icon,
    },
  }
}

// ---- the helm binary ----------------------------------------------------------------

async function runHelm(args: string[], files: Record<string, Buffer | string>): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ibrahim-helm-'))
  try {
    for (const [name, data] of Object.entries(files)) await writeFile(path.join(dir, name), data)
    return await new Promise<string>((resolve, reject) => {
      execFile(
        config.HELM_BIN,
        args,
        {
          cwd: dir,
          timeout: config.HELM_RENDER_TIMEOUT_MS,
          maxBuffer: 64 * 1024 * 1024,
          // no kubeconfig, no repo config, no plugins: the renderer is offline by construction
          env: {
            PATH: process.env.PATH ?? '',
            HOME: dir,
            HELM_CACHE_HOME: path.join(dir, 'cache'),
            HELM_CONFIG_HOME: path.join(dir, 'config'),
            HELM_DATA_HOME: path.join(dir, 'data'),
          },
        },
        (err, stdout, stderr) => {
          if (!err) return resolve(stdout)
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            return reject(errors.badRequest('helm_unavailable', `the helm binary "${config.HELM_BIN}" is not installed on the server (set HELM_BIN)`))
          }
          if ((err as { killed?: boolean }).killed) {
            return reject(errors.badRequest('helm_timeout', `helm did not finish within ${config.HELM_RENDER_TIMEOUT_MS}ms`))
          }
          reject(errors.badRequest('helm_render_failed', cleanHelmError(stderr || err.message)))
        },
      )
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** helm's stderr leads with `Error:` and a stack of `at <…>` lines; keep the part a person acts on */
function cleanHelmError(text: string): string {
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.startsWith('Error:'))
  return (line ?? text.trim().split('\n')[0] ?? 'helm failed').replace(/^Error:\s*/, '').slice(0, 800)
}

export async function showChart(tgz: Buffer): Promise<{ values: string; readme: string }> {
  const [values, readme] = await Promise.all([
    runHelm(['show', 'values', 'chart.tgz'], { 'chart.tgz': tgz }),
    runHelm(['show', 'readme', 'chart.tgz'], { 'chart.tgz': tgz }).catch(() => ''),
  ])
  return { values, readme }
}

export interface Rendered {
  /** every object that is part of the release — what gets applied */
  objects: ManifestObject[]
  /** `helm.sh/hook` objects: listed, never applied */
  hooks: Array<{ kind: string; name: string; hook: string }>
}

export function parseValues(text: string): Record<string, unknown> {
  if (!text.trim()) return {}
  let doc: unknown
  try {
    doc = parseYaml(text, { maxAliasCount: 50 })
  } catch (err) {
    throw errors.badRequest('helm_values_invalid', `values are not valid YAML: ${(err as Error).message.split('\n')[0]}`)
  }
  if (doc === null || doc === undefined) return {}
  if (typeof doc !== 'object' || Array.isArray(doc)) throw errors.badRequest('helm_values_invalid', 'values must be a YAML mapping')
  return doc as Record<string, unknown>
}

export async function renderChart(args: {
  tgz: Buffer
  releaseName: string
  namespace: string
  values: Record<string, unknown>
  kubeVersion: string | null
}): Promise<Rendered> {
  const argv = ['template', args.releaseName, 'chart.tgz', '--namespace', args.namespace, '--include-crds', '-f', 'values.yaml']
  const kv = args.kubeVersion?.match(/^v?(\d+\.\d+\.\d+)/)
  if (kv) argv.push('--kube-version', `v${kv[1]}`)
  const out = await runHelm(argv, { 'chart.tgz': args.tgz, 'values.yaml': stringify(args.values) })
  const all = parseManifest(out)
  const objects: ManifestObject[] = []
  const hooks: Rendered['hooks'] = []
  for (const obj of all) {
    const ann = (obj.metadata.annotations ?? {}) as Record<string, unknown>
    const hook = ann['helm.sh/hook']
    if (typeof hook === 'string' && hook) hooks.push({ kind: obj.kind, name: obj.metadata.name, hook })
    else objects.push(obj)
  }
  return { objects, hooks }
}

/** what makes `helm list` (and the next `helm upgrade`) recognise these objects as the release's */
export function ownObjects(objects: ManifestObject[], releaseName: string, namespace: string): ManifestObject[] {
  return objects.map((o) => {
    const copy = structuredClone(o)
    const meta = copy.metadata as Record<string, unknown>
    meta.labels = { ...((meta.labels as Record<string, string>) ?? {}), 'app.kubernetes.io/managed-by': 'Helm' }
    meta.annotations = {
      ...((meta.annotations as Record<string, string>) ?? {}),
      'meta.helm.sh/release-name': releaseName,
      'meta.helm.sh/release-namespace': namespace,
    }
    return copy
  })
}

export const toManifest = (objects: ManifestObject[]): string => objects.map((o) => stringify(o)).join('---\n')

// ---- release records ----------------------------------------------------------------

export interface ReleaseRecord {
  name: string
  namespace: string
  version: number
  info: { first_deployed: string; last_deployed: string; deleted: string; description: string; status: ReleaseStatus; notes?: string }
  chart: { metadata: { name: string; version: string; appVersion: string; description: string; icon: string; apiVersion: string } }
  config: Record<string, unknown>
  manifest: string
  hooks: Array<{ name: string; kind: string; events: string[] }>
  /** ours — Helm ignores unknown fields, and it is what lets Upgrade prefill the chart's source */
  ibrahim?: { source: ChartSource }
}

const secretName = (release: string, rev: number) => `sh.helm.release.v1.${release}.v${rev}`

export function encodeRecord(rec: ReleaseRecord): string {
  const helmLevel = Buffer.from(gzipSync(Buffer.from(JSON.stringify(rec)))).toString('base64')
  if (helmLevel.length > RECORD_MAX_BYTES) {
    throw errors.badRequest('helm_release_too_large', 'the rendered release is too large to record in a Secret (Helm has the same 1MiB limit) — split the chart or trim its values')
  }
  // the Secret API base64s again on top of Helm's own base64
  return Buffer.from(helmLevel).toString('base64')
}

export function decodeRecord(data: string): ReleaseRecord {
  const helmLevel = Buffer.from(data, 'base64')
  const text = Buffer.from(helmLevel.toString('utf8'), 'base64')
  const json = text[0] === 0x1f && text[1] === 0x8b ? gunzipSync(text) : text
  return JSON.parse(json.toString('utf8')) as ReleaseRecord
}

interface SecretItem {
  metadata: { name: string; namespace: string; labels?: Record<string, string>; resourceVersion?: string }
  data?: { release?: string }
}

const asArray = <T>(v: unknown): T[] => ((v as { items?: T[] } | null)?.items ?? []) as T[]

function failure(res: { status: number; body: unknown }, what: string): never {
  const msg = (res.body as { message?: string } | null)?.message ?? `HTTP ${res.status}`
  if (res.status === 403) throw errors.forbidden(`kubernetes denied ${what}: ${msg}`)
  throw errors.badRequest('k8s_error', `${what}: ${msg}`)
}

async function listSecrets(cluster: ClusterRow, namespace: string | null, selector: string): Promise<SecretItem[]> {
  const kc = await kubeConfigFor(cluster)
  const base = namespace ? `/api/v1/namespaces/${encodeURIComponent(namespace)}/secrets` : '/api/v1/secrets'
  const res = await kubeRequest(kc, 'GET', base, { query: { labelSelector: selector } })
  if (res.status >= 400) failure(res, 'listing Helm release records')
  return asArray<SecretItem>(res.body).filter((s) => s.data?.release)
}

export interface ReleaseSummary {
  name: string
  namespace: string
  revision: number
  status: ReleaseStatus
  chart: string
  chartVersion: string
  appVersion: string
  description: string
  updated: string
  firstDeployed: string
}

const summarize = (rec: ReleaseRecord): ReleaseSummary => ({
  name: rec.name,
  namespace: rec.namespace,
  revision: rec.version,
  status: rec.info.status,
  chart: rec.chart.metadata.name,
  chartVersion: rec.chart.metadata.version,
  appVersion: rec.chart.metadata.appVersion,
  description: rec.info.description,
  updated: rec.info.last_deployed,
  firstDeployed: rec.info.first_deployed,
})

/**
 * Latest revision of every release, decoded — one decode per release, not per
 * revision. Server-side only: a record carries the values, and values are where
 * credentials live.
 */
export async function latestRecords(cluster: ClusterRow, namespace: string | null): Promise<ReleaseRecord[]> {
  const secrets = await listSecrets(cluster, namespace, 'owner=helm')
  const latest = new Map<string, SecretItem>()
  for (const s of secrets) {
    const key = `${s.metadata.namespace}/${s.metadata.labels?.name ?? ''}`
    const cur = latest.get(key)
    if (!cur || Number(s.metadata.labels?.version ?? 0) > Number(cur.metadata.labels?.version ?? 0)) latest.set(key, s)
  }
  const out: ReleaseRecord[] = []
  for (const s of latest.values()) {
    try {
      out.push(decodeRecord(s.data!.release!))
    } catch {
      // an undecodable record (a foreign storage driver, a truncated write) must not hide every other release
    }
  }
  return out
}

export async function listReleases(cluster: ClusterRow, namespace: string | null): Promise<ReleaseSummary[]> {
  return (await latestRecords(cluster, namespace))
    .map(summarize)
    .sort((a, b) => a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name))
}

async function loadHistory(cluster: ClusterRow, namespace: string, name: string): Promise<Array<{ secret: SecretItem; rec: ReleaseRecord }>> {
  const secrets = await listSecrets(cluster, namespace, `owner=helm,name=${name}`)
  const out: Array<{ secret: SecretItem; rec: ReleaseRecord }> = []
  for (const secret of secrets) {
    try {
      out.push({ secret, rec: decodeRecord(secret.data!.release!) })
    } catch {
      /* skipped — see listReleases */
    }
  }
  return out.sort((a, b) => a.rec.version - b.rec.version)
}

const maskObject = (o: ManifestObject): ManifestObject => {
  if (o.kind !== 'Secret' || o.apiVersion !== 'v1') return o
  const copy = structuredClone(o) as Record<string, unknown>
  for (const f of ['data', 'stringData']) {
    const d = copy[f] as Record<string, unknown> | undefined
    if (d) copy[f] = Object.fromEntries(Object.keys(d).map((k) => [k, '**redacted**']))
  }
  return copy as ManifestObject
}

export interface ReleaseDetail {
  release: ReleaseSummary
  history: Array<Pick<ReleaseSummary, 'revision' | 'status' | 'chart' | 'chartVersion' | 'appVersion' | 'updated' | 'description'>>
  /** editor+ only — values routinely carry credentials */
  values: string | null
  valuesHidden: boolean
  /** the applied manifest, Secret values masked */
  manifest: string
  objects: Array<{ apiVersion: string; kind: string; name: string; namespace: string | null }>
  hooks: ReleaseRecord['hooks']
  source: ChartSource | null
}

export async function getRelease(cluster: ClusterRow, namespace: string, name: string, canSeeValues: boolean, revision?: number): Promise<ReleaseDetail> {
  const history = await loadHistory(cluster, namespace, name)
  if (history.length === 0) throw errors.notFound(`helm release ${name}`)
  const picked = revision ? history.find((h) => h.rec.version === revision) : history[history.length - 1]
  if (!picked) throw errors.notFound(`helm release ${name} revision ${revision}`)
  const rec = picked.rec
  const objects = parseManifest(rec.manifest || '---\n')
  return {
    release: summarize(rec),
    history: history
      .map((h) => summarize(h.rec))
      .map(({ revision: r, status, chart, chartVersion, appVersion, updated, description }) => ({ revision: r, status, chart, chartVersion, appVersion, updated, description }))
      .reverse(),
    values: canSeeValues ? stringify(rec.config ?? {}) : null,
    valuesHidden: !canSeeValues,
    manifest: toManifest(objects.map(maskObject)),
    objects: objects.map((o) => ({ apiVersion: o.apiVersion, kind: o.kind, name: o.metadata.name, namespace: o.metadata.namespace ?? null })),
    hooks: rec.hooks ?? [],
    source: rec.ibrahim?.source ?? null,
  }
}

async function writeRecord(cluster: ClusterRow, rec: ReleaseRecord, mode: 'create' | 'replace'): Promise<void> {
  const kc = await kubeConfigFor(cluster)
  const name = secretName(rec.name, rec.version)
  const body = {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: {
      name,
      namespace: rec.namespace,
      labels: { name: rec.name, owner: 'helm', status: rec.info.status, version: String(rec.version) },
    },
    type: SECRET_TYPE,
    data: { release: encodeRecord(rec) },
  }
  const ns = encodeURIComponent(rec.namespace)
  const res =
    mode === 'create'
      ? await kubeRequest(kc, 'POST', `/api/v1/namespaces/${ns}/secrets`, { body })
      : await kubeRequest(kc, 'PUT', `/api/v1/namespaces/${ns}/secrets/${encodeURIComponent(name)}`, { body })
  if (res.status >= 400) failure(res, `recording release ${rec.name} revision ${rec.version}`)
}

async function deleteRecord(cluster: ClusterRow, namespace: string, name: string, rev: number): Promise<void> {
  const kc = await kubeConfigFor(cluster)
  const res = await kubeRequest(kc, 'DELETE', `/api/v1/namespaces/${encodeURIComponent(namespace)}/secrets/${encodeURIComponent(secretName(name, rev))}`)
  if (res.status >= 400 && res.status !== 404) failure(res, `removing release record ${name} revision ${rev}`)
}

// ---- operations ---------------------------------------------------------------------

const objectKey = (o: ManifestObject, ns: string): string =>
  `${o.apiVersion.split('/')[0] === 'v1' ? '' : o.apiVersion.split('/')[0]}/${o.kind}/${o.metadata.namespace ?? ns}/${o.metadata.name}`

export interface ReleaseOutcome {
  op: HelmReleaseInput['op']
  dryRun: boolean
  /** the release as it stands after a real write; null for a preview or an uninstall */
  release: ReleaseSummary | null
  apply: ApplyResult
  /** objects the previous revision had and this one does not — deleted after the apply */
  prune: ApplyResult | null
  hooksSkipped: Rendered['hooks']
  warnings: string[]
}

export async function runRelease(
  cluster: ClusterRow,
  actor: OperationActor,
  authz: ApplyAuthz,
  input: HelmReleaseInput,
  workspaceId: string,
): Promise<ReleaseOutcome> {
  const { namespace, releaseName: name } = input
  const history = await loadHistory(cluster, namespace, name)
  const current = history[history.length - 1]?.rec ?? null
  const live = current && current.info.status !== 'uninstalled' ? current : null
  const warnings: string[] = []

  if (input.op === 'install' && live) {
    throw errors.conflict('helm_release_exists', `release "${name}" already exists in ${namespace} (revision ${live.version}) — upgrade it instead`)
  }
  if (input.op !== 'install' && !live) throw errors.notFound(`helm release ${name} in ${namespace}`)
  if (live && (live.info.status === 'pending-install' || live.info.status === 'pending-upgrade')) {
    throw errors.conflict('helm_release_pending', `release "${name}" has an operation in flight (${live.info.status})`)
  }

  let rendered: Rendered
  let source: ChartSource | null
  let valuesObj: Record<string, unknown>
  let description: string
  let chartMeta: ReleaseRecord['chart']['metadata']

  if (input.op === 'uninstall') {
    rendered = { objects: parseManifest(live!.manifest || '---\n'), hooks: [] }
    source = live!.ibrahim?.source ?? null
    valuesObj = live!.config
    chartMeta = live!.chart.metadata
    description = 'Uninstallation complete'
  } else if (input.op === 'rollback') {
    const target = history.find((h) => h.rec.version === input.revision)?.rec
    if (!target) throw errors.notFound(`helm release ${name} revision ${input.revision}`)
    rendered = { objects: parseManifest(target.manifest || '---\n'), hooks: [] }
    source = target.ibrahim?.source ?? null
    valuesObj = target.config
    chartMeta = target.chart.metadata
    description = `Rollback to ${target.version}`
  } else {
    const repo = await loadRepo(workspaceId, input.repoId)
    const { tgz, source: src } = await downloadChart(workspaceId, repo, input.chart, input.version ?? null)
    valuesObj = parseValues(input.values)
    rendered = await renderChart({ tgz, releaseName: name, namespace, values: valuesObj, kubeVersion: cluster.version })
    source = src
    chartMeta = { name: src.chart, version: src.version, appVersion: src.appVersion, description: src.description, icon: src.icon, apiVersion: 'v2' }
    description = input.op === 'install' ? 'Install complete' : 'Upgrade complete'
    if (rendered.objects.length === 0) throw errors.badRequest('helm_empty_release', 'the chart rendered no objects with these values')
  }

  let objects = input.op === 'uninstall' ? rendered.objects : ownObjects(rendered.objects, name, namespace)
  if (input.op === 'install' && input.createNamespace && !objects.some((o) => o.kind === 'Namespace' && o.metadata.name === namespace)) {
    objects = [{ apiVersion: 'v1', kind: 'Namespace', metadata: { name: namespace } }, ...objects]
  }

  const applyBase = { defaultNamespace: namespace, force: input.force, expected: input.expected }

  // objects the previous revision owned that this one drops — Helm deletes them after the apply
  let removed: ManifestObject[] = []
  if (live && (input.op === 'upgrade' || input.op === 'rollback')) {
    const keep = new Set(objects.map((o) => objectKey(o, namespace)))
    removed = parseManifest(live.manifest || '---\n').filter((o) => !keep.has(objectKey(o, namespace)))
  }

  const mode = input.op === 'uninstall' ? 'delete' : 'apply'
  const apply = await runApply(
    cluster,
    actor,
    { ...applyBase, manifest: toManifest(objects), mode, dryRun: input.dryRun },
    authz,
  )
  let prune: ApplyResult | null = null
  const hooksSkipped = rendered.hooks
  if (hooksSkipped.length > 0) {
    warnings.push(`${hooksSkipped.length} hook${hooksSkipped.length === 1 ? '' : 's'} (${hooksSkipped.map((h) => h.hook).join(', ')}) listed but not run — Ibrahim does not execute Helm hooks`)
  }

  if (input.dryRun) {
    if (removed.length > 0) {
      prune = await runApply(cluster, actor, { manifest: toManifest(removed), mode: 'delete', dryRun: true, defaultNamespace: namespace, force: false }, authz)
    }
    return { op: input.op, dryRun: true, release: null, apply: apply, prune, hooksSkipped, warnings }
  }

  // nothing was applied (the plan refused, or the cluster moved since the preview): no record, no half-state to name
  if (apply.outcome === 'invalid' || apply.outcome === 'stale') {
    return { op: input.op, dryRun: false, release: null, apply, prune: null, hooksSkipped, warnings }
  }

  if (input.op === 'uninstall') {
    if (apply.outcome === 'applied') {
      for (const h of history) await deleteRecord(cluster, namespace, name, h.rec.version)
    }
    await audit(workspaceId, actor, cluster, input, apply.outcome, null)
    return { op: input.op, dryRun: false, release: null, apply, prune: null, hooksSkipped, warnings }
  }

  if (apply.outcome === 'applied' && removed.length > 0) {
    prune = await runApply(cluster, actor, { manifest: toManifest(removed), mode: 'delete', dryRun: false, defaultNamespace: namespace, force: false }, authz)
    if (prune.outcome !== 'applied') warnings.push('some objects the previous revision owned could not be removed — see the prune result')
  }

  const now = new Date().toISOString()
  const failed = apply.outcome !== 'applied'
  const rec: ReleaseRecord = {
    name,
    namespace,
    version: (current?.version ?? 0) + 1,
    info: {
      first_deployed: history[0]?.rec.info.first_deployed ?? now,
      last_deployed: now,
      deleted: '',
      description: failed ? `${input.op} failed` : description,
      status: failed ? 'failed' : 'deployed',
    },
    chart: { metadata: chartMeta },
    config: valuesObj,
    manifest: toManifest(objects),
    hooks: hooksSkipped.map((h) => ({ name: h.name, kind: h.kind, events: [h.hook] })),
    ...(source ? { ibrahim: { source } } : {}),
  }
  await writeRecord(cluster, rec, 'create')

  if (live && !failed) {
    live.info.status = 'superseded'
    await writeRecord(cluster, live, 'replace').catch(() => warnings.push(`revision ${live.version} could not be marked superseded`))
  }
  const keepFrom = rec.version - HISTORY_MAX
  for (const h of history) if (h.rec.version <= keepFrom) await deleteRecord(cluster, namespace, name, h.rec.version)

  await audit(workspaceId, actor, cluster, input, apply.outcome, rec.version)
  return { op: input.op, dryRun: false, release: summarize(rec), apply, prune, hooksSkipped, warnings }
}

async function audit(
  workspaceId: string,
  actor: OperationActor,
  cluster: ClusterRow,
  input: HelmReleaseInput,
  outcome: string,
  revision: number | null,
): Promise<void> {
  await writeAudit({
    workspaceId,
    actorId: actor.id,
    action: `k8s.helm_${input.op}`,
    resourceType: 'k8s_cluster',
    resourceId: cluster.id,
    // names and revisions only — values are where credentials live
    metadata: { release: input.releaseName, namespace: input.namespace, revision, outcome, ...('chart' in input ? { chart: input.chart, version: input.version ?? null } : {}) },
    ip: actor.ip,
  })
}
