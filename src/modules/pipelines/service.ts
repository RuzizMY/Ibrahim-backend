import { randomBytes } from 'node:crypto'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { gitConnections, pipelineRuns, projects } from '../../db/schema/pipelines.js'
import { expandLibraryRefs } from './library.js'
import { errors } from '../../lib/errors.js'
import { slugify } from '../../lib/ids.js'
import { vault } from '../../lib/vault.js'
import { getGitDriver, type GitProviderDriver } from './providers.js'
import { githubAppDriver } from './github-app.js'
import { oauthAccessToken } from '../connect/oauth.js'
import { normalizePipelineDef, parsePipelineYaml, type PipelineDef, type PipelineSource } from './schemas.js'

export type GitConnectionRow = typeof gitConnections.$inferSelect
export type ProjectRow = typeof projects.$inferSelect
export type PipelineRunRow = typeof pipelineRuns.$inferSelect

export async function loadConnection(workspaceId: string, id: string): Promise<GitConnectionRow> {
  const [row] = await db
    .select()
    .from(gitConnections)
    .where(and(eq(gitConnections.id, id), eq(gitConnections.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('git connection', id)
  return row
}

export async function loadProject(workspaceId: string, id: string): Promise<ProjectRow> {
  const [row] = await db
    .select()
    .from(projects)
    .where(and(eq(projects.id, id), eq(projects.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('project', id)
  return row
}

export async function loadRun(workspaceId: string, runId: string): Promise<PipelineRunRow> {
  const [row] = await db
    .select()
    .from(pipelineRuns)
    .where(and(eq(pipelineRuns.id, runId), eq(pipelineRuns.workspaceId, workspaceId)))
    .limit(1)
  if (!row) throw errors.notFound('pipeline run', runId)
  return row
}

/** Driver for a stored connection — token comes out of the vault (§12.1). */
export async function driverForConnection(conn: GitConnectionRow): Promise<GitProviderDriver> {
  // docs/CONNECT_APPS.md §3 — no stored token: every call mints an installation token
  if (conn.authType === 'app') {
    if (!conn.installationId) throw errors.internal('GitHub App connection has no installation id')
    return githubAppDriver(conn.installationId)
  }
  // docs/CONNECT_APPS.md §4 — a "Connect with GitLab/Bitbucket" token is refreshed
  // here when it is about to expire; a pasted token comes back exactly as stored
  const token = await oauthAccessToken({ workspaceId: conn.workspaceId, ownerType: 'pipeline', ownerId: conn.id })
  const username = conn.provider === 'bitbucket' ? await vault.get('pipeline', conn.id, 'username') : null
  return getGitDriver(conn.provider, token, conn.baseUrl, username)
}

export async function driverForProject(project: ProjectRow): Promise<GitProviderDriver> {
  const conn = await loadConnection(project.workspaceId, project.gitConnectionId)
  return driverForConnection(conn)
}

/**
 * Latest pipeline run per commit sha for a project — the "did this commit build"
 * status the commit list and a linked commit both render. The sha lives inside
 * the `commit` jsonb, so this is a JSON-path lookup rather than a column join.
 */
export async function latestRunsBySha(
  projectId: string,
  shas: string[],
): Promise<Map<string, { id: string; number: number; status: string }>> {
  const latest = new Map<string, { id: string; number: number; status: string }>()
  if (shas.length === 0) return latest
  const rows = await db
    .select({
      id: pipelineRuns.id,
      number: pipelineRuns.number,
      status: pipelineRuns.status,
      sha: sql<string>`${pipelineRuns.commit}->>'sha'`,
      createdAt: pipelineRuns.createdAt,
    })
    .from(pipelineRuns)
    .where(and(eq(pipelineRuns.projectId, projectId), inArray(sql`${pipelineRuns.commit}->>'sha'`, shas)))
    .orderBy(desc(pipelineRuns.createdAt))
  // ordered newest first, so the first row seen for a sha is the latest one
  for (const run of rows) if (!latest.has(run.sha)) latest.set(run.sha, { id: run.id, number: run.number, status: run.status })
  return latest
}

export const newProjectToken = (): string => 'plt_' + randomBytes(24).toString('base64url')

/** Per-workspace unique project slug (§3.1) — suffix on collision. */
export async function uniqueProjectSlug(workspaceId: string, name: string, excludeId?: string): Promise<string> {
  const base = slugify(name) || 'project'
  for (let i = 0; i < 20; i++) {
    const candidate = i === 0 ? base : `${base}-${i + 1}`
    const [hit] = await db
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.workspaceId, workspaceId), eq(projects.slug, candidate)))
      .limit(1)
    if (!hit || hit.id === excludeId) return candidate
  }
  return `${base}-${randomBytes(3).toString('hex')}`
}

/**
 * Framework autodetect (§12.1): lockfile/config probing on the default branch.
 * Best-effort — provider hiccups must not fail project creation.
 */
export async function detectFramework(driver: GitProviderDriver, repo: string, ref: string): Promise<string | null> {
  try {
    const pkgRaw = await driver.fetchFile(repo, ref, 'package.json')
    if (pkgRaw) {
      try {
        const pkg = JSON.parse(pkgRaw) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }
        const deps = { ...pkg.dependencies, ...pkg.devDependencies }
        if (deps.next) return 'nextjs'
        if (deps.astro) return 'astro'
        if (deps.vite) return 'vite'
      } catch {
        // unparseable package.json still means a node project
      }
      return 'node'
    }
    if (await driver.fetchFile(repo, ref, 'go.mod')) return 'go'
    if ((await driver.fetchFile(repo, ref, 'requirements.txt')) || (await driver.fetchFile(repo, ref, 'pyproject.toml'))) {
      return 'python'
    }
    return null
  } catch {
    return null
  }
}

/**
 * Resolve the project's PipelineDef (§12.1): yaml → fetched from the repo at
 * the run's ref; visual → stored definition. Both zod-validated + DAG-checked.
 */
export async function resolvePipelineDef(
  project: ProjectRow,
  driver: GitProviderDriver,
  ref: string,
): Promise<PipelineDef> {
  const source = project.pipelineSource as PipelineSource
  // docs/CI_GAPS.md G8 — library references expand here, so the runner never sees one
  if (source.type === 'visual') return expandLibraryRefs(project.workspaceId, normalizePipelineDef(source.definition))
  const text = await driver.fetchFile(project.repo, ref, source.path)
  if (text === null) {
    throw errors.badRequest('pipeline_file_missing', `${source.path} not found in ${project.repo}@${ref}`)
  }
  return expandLibraryRefs(project.workspaceId, parsePipelineYaml(text))
}

export interface CommitRef {
  sha: string
  shortSha: string
  message: string
  author: string
  authorAvatar: string | null
  branch: string | null
  /**
   * docs/CI.md — the pull request a `pr`-triggered run was built for, so its
   * summary can be posted back there. Absent on push/tag/manual runs and on
   * every run recorded before this field existed. Rides in the `commit` jsonb:
   * no column.
   */
  pr?: { number: number; url: string | null }
  /**
   * docs/CI_GAPS.md G4 — what this commit's changes are measured against: the
   * sha a push moved the branch FROM, or the branch a pull request merges INTO.
   * Absent where the provider sent neither (a new branch, a manual run); path
   * filters then fall back to the default branch or simply build.
   */
  compareBase?: string
  /**
   * docs/CI_GAPS.md G7 — a pull request from another repository. Absent on
   * everything that is not a PR and on PRs recorded before the field existed;
   * "Debug this job" refuses unless it is explicitly false.
   */
  fork?: boolean
  /**
   * docs/CI_GAPS.md B1/B3 — the COMPLETE changed-file list, recorded by the
   * runner the first time it reads one (path filter, `changed()`, `test-split`).
   * Absent when the list was never read or was truncated — absent means "not
   * known", never "nothing changed".
   */
  changedFiles?: string[]
  /**
   * "Deploy without cache" / "Build again without cache": a person asked for a
   * build from nothing. The run READS no cache (layer cache, BuildKit's own,
   * the dependency cache, `.next/cache`) and still WRITES the ones it may, so
   * the fresh results replace whatever was suspected. Set only by those two
   * buttons, never copied onto a retry. Rides in the `commit` jsonb: no column.
   */
  noCache?: true
}

/**
 * Create a numbered run row (§12.1). Numbering is the project's atomic
 * counter — safe under concurrent webhooks.
 */
export async function createRun(
  project: ProjectRow,
  trigger: 'push' | 'pr' | 'tag' | 'manual' | 'schedule',
  commit: CommitRef | null,
  environment: string | null = null,
): Promise<PipelineRunRow> {
  const [bumped] = await db
    .update(projects)
    .set({ lastRunNumber: sql`${projects.lastRunNumber} + 1` })
    .where(eq(projects.id, project.id))
    .returning({ number: projects.lastRunNumber })
  if (!bumped) throw errors.internal('run number bump failed')
  const [run] = await db
    .insert(pipelineRuns)
    .values({
      projectId: project.id,
      workspaceId: project.workspaceId,
      number: bumped.number,
      trigger,
      commit,
      environment,
      status: 'queued',
    })
    .returning()
  if (!run) throw errors.internal('pipeline run insert failed')
  return run
}

/** §12.4 monthly partitions — same scheme as workflow_runs (plan 06). */
export async function ensurePipelineRunPartitions(now = new Date()): Promise<void> {
  for (const offset of [0, 1]) {
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1))
    const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset + 1, 1))
    const suffix = `${from.getUTCFullYear()}_${String(from.getUTCMonth() + 1).padStart(2, '0')}`
    await db.execute(
      sql.raw(
        `CREATE TABLE IF NOT EXISTS "pipeline_runs_${suffix}" PARTITION OF "pipeline_runs" ` +
          `FOR VALUES FROM ('${from.toISOString()}') TO ('${to.toISOString()}')`,
      ),
    )
  }
}
