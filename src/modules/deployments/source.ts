import { inArray } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { pipelineRuns, releases } from '../../db/schema/pipelines.js'
import { users } from '../../db/schema/auth.js'

type DeploymentLike = { id: string; releaseId: string | null; triggeredBy: unknown }

/** Where a deployment's code came from — read off its release and the build that made it. */
export interface DeploymentSource {
  branch: string | null
  commitMessage: string | null
  runNumber: number | null
  /** the build behind it: id + status, for "open pipeline" */
  run: { id: string; status: string } | null
  /** every step of that build, in order — the stage bar. Empty without a build */
  stages: DeploymentStage[]
  /** who shipped it: the commit author for a build, the user for a manual deploy */
  author: { name: string; avatarUrl: string | null } | null
}

export interface DeploymentStage {
  job: string
  name: string
  status: string
}

type RunStepLike = { name?: string; status?: string }
type RunJobLike = { id?: string; name?: string; status?: string; steps?: RunStepLike[] }

const stagesOf = (jobs: unknown): DeploymentStage[] =>
  ((jobs as RunJobLike[] | null) ?? []).flatMap((job) => {
    const jobName = job.name ?? job.id ?? 'job'
    const steps = job.steps ?? []
    // a job that never expanded into steps (skipped before it started) is still one stage
    if (steps.length === 0) return [{ job: jobName, name: jobName, status: job.status ?? 'queued' }]
    return steps.map((st, i) => ({ job: jobName, name: st.name ?? `step-${i + 1}`, status: st.status ?? 'queued' }))
  })

const manualUserOf = (triggeredBy: unknown): string | null => {
  const t = triggeredBy as { kind?: string; userId?: string } | null
  return t?.kind === 'manual' && typeof t.userId === 'string' ? t.userId : null
}

const runIdOf = (triggeredBy: unknown): string | null => {
  const t = triggeredBy as { kind?: string; runId?: string } | null
  return t?.kind === 'pipeline' && typeof t.runId === 'string' ? t.runId : null
}

/**
 * `deployments` stores the sha and nothing else about the commit. The branch
 * lives on the release and the message on the run's commit, so both are joined
 * on read (two batched queries) instead of copied into a column that would
 * need backfilling. A rollback or a manual version string has neither: null.
 */
export async function deploymentSources(rows: DeploymentLike[]): Promise<Map<string, DeploymentSource>> {
  const out = new Map<string, DeploymentSource>()
  const releaseIds = [...new Set(rows.map((r) => r.releaseId).filter((v): v is string => !!v))]
  const rels = releaseIds.length
    ? await db
        .select({ id: releases.id, branch: releases.branch, runId: releases.runId })
        .from(releases)
        .where(inArray(releases.id, releaseIds))
    : []
  const relById = new Map(rels.map((r) => [r.id, r]))

  const runIds = new Set<string>()
  for (const row of rows) {
    const runId = (row.releaseId ? relById.get(row.releaseId)?.runId : null) ?? runIdOf(row.triggeredBy)
    if (runId) runIds.add(runId)
  }
  const runs = runIds.size
    ? await db
        .select({
          id: pipelineRuns.id,
          number: pipelineRuns.number,
          status: pipelineRuns.status,
          commit: pipelineRuns.commit,
          jobs: pipelineRuns.jobs,
        })
        .from(pipelineRuns)
        .where(inArray(pipelineRuns.id, [...runIds]))
    : []
  const runById = new Map(runs.map((r) => [r.id, r]))

  const userIds = [...new Set(rows.map((r) => manualUserOf(r.triggeredBy)).filter((v): v is string => !!v))]
  const people = userIds.length
    ? await db.select({ id: users.id, name: users.name, avatarUrl: users.avatarUrl }).from(users).where(inArray(users.id, userIds))
    : []
  const personById = new Map(people.map((p) => [p.id, p]))

  for (const row of rows) {
    const rel = row.releaseId ? relById.get(row.releaseId) : undefined
    const run = runById.get(rel?.runId ?? runIdOf(row.triggeredBy) ?? '')
    const commit = (run?.commit ?? null) as {
      message?: string
      branch?: string | null
      author?: string | null
      authorAvatar?: string | null
    } | null
    const person = personById.get(manualUserOf(row.triggeredBy) ?? '')
    out.set(row.id, {
      branch: rel?.branch ?? commit?.branch ?? null,
      commitMessage: commit?.message ?? null,
      runNumber: run?.number ?? null,
      run: run ? { id: run.id, status: run.status } : null,
      stages: run ? stagesOf(run.jobs) : [],
      author: person
        ? { name: person.name, avatarUrl: person.avatarUrl }
        : commit?.author
          ? { name: commit.author, avatarUrl: commit.authorAvatar ?? null }
          : null,
    })
  }
  return out
}

export const NO_SOURCE: DeploymentSource = {
  branch: null,
  commitMessage: null,
  runNumber: null,
  run: null,
  stages: [],
  author: null,
}
