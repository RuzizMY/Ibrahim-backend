import { createHash } from 'node:crypto'
import { promises as dns } from 'node:dns'
import { config } from '../../../config.js'
import { currentBuildHost } from '../build-host-context.js'

/**
 * docs/BUILDKIT.md B5 — more than one buildkitd.
 *
 * Where the builders come from (`PIPELINE_BUILDKIT_POOL`, else the single
 * `PIPELINE_BUILDKIT_ADDR`):
 *   - a comma list of addresses: `tcp://bk-a:1234,tcp://bk-b:1234`
 *   - JSON: `[{"addr":"tcp://bk-a:1234","name":"bk-a","concurrency":6,"workspaces":["<id>"]}]`
 *   - discovery: `srv+tcp://_buildkit._tcp.buildkitd.ci.svc.cluster.local` — the
 *     SRV records of a Kubernetes headless Service in front of a StatefulSet,
 *     whose targets are the pods' STABLE names (`buildkitd-0.buildkitd…`), so a
 *     restarted pod keeps its projects. Re-read every PIPELINE_BUILDKIT_DISCOVERY_MS,
 *     which is how the pool follows the StatefulSet when it scales.
 *
 * Which builder a build goes to:
 *   1. **tenancy** — a workspace named by any builder's `workspaces` uses those
 *      builders only, and no other workspace uses them (§6 rule 1: a shared
 *      buildkitd shares cache-mount directories a repository's own Dockerfile
 *      can read). Everyone else uses the builders with no `workspaces`.
 *   2. **affinity** — rendezvous hashing on the project id: every builder gets a
 *      score from hash(project, builder), highest first. A project lands on the
 *      same builder build after build, so its local cache is warm, and adding or
 *      removing one builder moves only the projects that scored it highest.
 *   3. **health** — a builder that did not answer is put last for
 *      PIPELINE_BUILDKIT_DOWN_MS, in this process.
 */

export interface Builder {
  /** stable identity: what affinity hashes, what the logs and CI insights show */
  name: string
  addr: string
  /** builds at once on this builder; 0 = no limit */
  concurrency: number
  /** dedicated to these workspaces; null = shared */
  workspaces: string[] | null
}

type PoolSource = { kind: 'static'; builders: Builder[] } | { kind: 'srv'; record: string }

const ADDR = /^tcp:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?$/

/** `tcp://host:port` → `host` (the default name of an unnamed builder) */
const hostOf = (addr: string): string => addr.replace(/^tcp:\/\//, '').replace(/:\d+$/, '')

/** Read the pool setting. Throws with the reason a setting cannot be used. Pure. */
export function parsePool(text: string, defaults: { concurrency: number }): PoolSource[] {
  const value = text.trim()
  if (!value) return []
  if (value.startsWith('[')) {
    let list: unknown
    try {
      list = JSON.parse(value)
    } catch {
      throw new Error('PIPELINE_BUILDKIT_POOL: not valid JSON')
    }
    if (!Array.isArray(list)) throw new Error('PIPELINE_BUILDKIT_POOL: expected a JSON array')
    const builders = list.map((raw, i): Builder => {
      const o = (raw ?? {}) as Record<string, unknown>
      const addr = typeof o.addr === 'string' ? o.addr.trim() : ''
      if (!ADDR.test(addr)) throw new Error(`PIPELINE_BUILDKIT_POOL[${i}]: addr must be tcp://host:port`)
      const workspaces = Array.isArray(o.workspaces) ? o.workspaces.filter((w): w is string => typeof w === 'string' && w.length > 0) : null
      return {
        name: typeof o.name === 'string' && o.name.trim() ? o.name.trim().slice(0, 64) : hostOf(addr),
        addr,
        concurrency: typeof o.concurrency === 'number' && o.concurrency >= 0 ? Math.floor(o.concurrency) : defaults.concurrency,
        workspaces: workspaces && workspaces.length > 0 ? workspaces : null,
      }
    })
    assertUniqueNames(builders)
    return [{ kind: 'static', builders }]
  }
  const sources: PoolSource[] = []
  const statics: Builder[] = []
  for (const part of value.split(',').map((p) => p.trim()).filter(Boolean)) {
    if (part.startsWith('srv+tcp://')) {
      const record = part.slice('srv+tcp://'.length)
      if (!/^[A-Za-z0-9._-]+$/.test(record)) throw new Error(`PIPELINE_BUILDKIT_POOL: "${part}" is not an SRV name`)
      sources.push({ kind: 'srv', record })
    } else if (ADDR.test(part)) {
      statics.push({ name: hostOf(part), addr: part, concurrency: defaults.concurrency, workspaces: null })
    } else {
      throw new Error(`PIPELINE_BUILDKIT_POOL: "${part}" is neither tcp://host:port nor srv+tcp://<record>`)
    }
  }
  if (statics.length > 0) {
    assertUniqueNames(statics)
    sources.unshift({ kind: 'static', builders: statics })
  }
  return sources
}

function assertUniqueNames(builders: Builder[]): void {
  const seen = new Set<string>()
  for (const b of builders) {
    if (seen.has(b.name)) throw new Error(`PIPELINE_BUILDKIT_POOL: two builders are named "${b.name}" — give each a name`)
    seen.add(b.name)
  }
}

// ---- resolution -----------------------------------------------------------------------

type SrvResolver = (record: string) => Promise<Array<{ name: string; port: number }>>
let resolveSrv: SrvResolver = (record) => dns.resolveSrv(record)
/** tests only */
export function setSrvResolver(fn: SrvResolver | null): void {
  resolveSrv = fn ?? ((record) => dns.resolveSrv(record))
  srvCache.clear()
}

const srvCache = new Map<string, { at: number; builders: Builder[] }>()

async function discover(record: string): Promise<{ builders: Builder[]; error: string | null }> {
  const cached = srvCache.get(record)
  if (cached && Date.now() - cached.at < config.PIPELINE_BUILDKIT_DISCOVERY_MS) return { builders: cached.builders, error: null }
  try {
    const answers = await resolveSrv(record)
    const builders = answers
      .map((a) => ({ name: a.name.replace(/\.$/, ''), port: a.port }))
      .filter((a) => /^[A-Za-z0-9.-]+$/.test(a.name) && a.port > 0)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((a): Builder => ({ name: a.name.split('.')[0]!, addr: `tcp://${a.name}:${a.port}`, concurrency: config.PIPELINE_BUILDKIT_CONCURRENCY, workspaces: null }))
    srvCache.set(record, { at: Date.now(), builders })
    return { builders, error: null }
  } catch (err) {
    // a DNS hiccup keeps the last answer rather than emptying the pool
    if (cached) return { builders: cached.builders, error: null }
    return { builders: [], error: `discovery of ${record} failed: ${(err as Error).message}` }
  }
}

export interface ResolvedPool {
  builders: Builder[]
  /** why the pool is smaller than configured (a setting or a lookup that failed) */
  problems: string[]
}

/** Every builder the deployment names, discovery included. */
export async function resolvePool(): Promise<ResolvedPool> {
  // docs/PLATFORM_SETTINGS.md P1 — a run placed on a registry build host builds on
  // THAT host's buildkitd: the helper container runs on the host and dials it over
  // the host's own network, so the deployment-wide pool means nothing there.
  const host = currentBuildHost()
  if (host.source === 'registry') {
    if (!host.buildkitAddr) return { builders: [], problems: [] }
    return {
      builders: [{ name: host.name, addr: host.buildkitAddr, concurrency: host.buildkitConcurrency, workspaces: null }],
      problems: [],
    }
  }
  const text = config.PIPELINE_BUILDKIT_POOL.trim() || config.PIPELINE_BUILDKIT_ADDR.trim()
  let sources: PoolSource[]
  try {
    sources = parsePool(text, { concurrency: config.PIPELINE_BUILDKIT_CONCURRENCY })
  } catch (err) {
    return { builders: [], problems: [(err as Error).message] }
  }
  const builders: Builder[] = []
  const problems: string[] = []
  for (const source of sources) {
    if (source.kind === 'static') builders.push(...source.builders)
    else {
      const found = await discover(source.record)
      if (found.error) problems.push(found.error)
      builders.push(...found.builders.filter((b) => !builders.some((x) => x.name === b.name)))
    }
  }
  return { builders, problems }
}

// ---- choice ---------------------------------------------------------------------------

/** The builders a workspace may use (tenancy rule above). Pure. */
export function eligibleBuilders(builders: Builder[], workspaceId: string): Builder[] {
  const dedicated = builders.filter((b) => b.workspaces?.includes(workspaceId))
  if (dedicated.length > 0) return dedicated
  return builders.filter((b) => b.workspaces === null)
}

const score = (key: string, builder: Builder): bigint =>
  BigInt(`0x${createHash('sha256').update(`${key}\u0000${builder.name}`).digest('hex').slice(0, 15)}`)

/** Builders in the order this key should try them: rendezvous order, down builders last. Pure. */
export function rankBuilders(builders: Builder[], key: string, isDown: (name: string) => boolean = () => false): Builder[] {
  const ranked = [...builders].sort((a, b) => {
    const d = score(key, b) - score(key, a)
    return d > 0n ? 1 : d < 0n ? -1 : a.name.localeCompare(b.name)
  })
  return [...ranked.filter((b) => !isDown(b.name)), ...ranked.filter((b) => isDown(b.name))]
}

const downUntil = new Map<string, number>()

export function markDown(name: string): void {
  downUntil.set(name, Date.now() + config.PIPELINE_BUILDKIT_DOWN_MS)
}

export function isDown(name: string): boolean {
  const until = downUntil.get(name)
  if (until === undefined) return false
  if (Date.now() >= until) {
    downUntil.delete(name)
    return false
  }
  return true
}

/** tests only */
export function resetBuilderHealth(): void {
  downUntil.clear()
}
