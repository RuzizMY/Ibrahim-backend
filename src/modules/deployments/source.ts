import { inArray } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { pipelineRuns, releases } from '../../db/schema/pipelines.js'

type DeploymentLike = { id: string; releaseId: string | null; triggeredBy: unknown }

/** Where a deployment's code came from — read off its release and the build that made it. */
export interface DeploymentSource {
  branch: string | null
  commitMessage: string | null
  runNumber: number | null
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
        .select({ id: pipelineRuns.id, number: pipelineRuns.number, commit: pipelineRuns.commit })
        .from(pipelineRuns)
        .where(inArray(pipelineRuns.id, [...runIds]))
    : []
  const runById = new Map(runs.map((r) => [r.id, r]))

  for (const row of rows) {
    const rel = row.releaseId ? relById.get(row.releaseId) : undefined
    const run = runById.get(rel?.runId ?? runIdOf(row.triggeredBy) ?? '')
    const commit = (run?.commit ?? null) as { message?: string; branch?: string | null } | null
    out.set(row.id, {
      branch: rel?.branch ?? commit?.branch ?? null,
      commitMessage: commit?.message ?? null,
      runNumber: run?.number ?? null,
    })
  }
  return out
}

export const NO_SOURCE: DeploymentSource = { branch: null, commitMessage: null, runNumber: null }
