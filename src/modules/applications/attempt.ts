import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { db } from '../../db/index.js'
import type { ApplicationRow } from './service.js'
import { deployments } from '../../db/schema/deployments.js'
import { pipelineRuns, releases } from '../../db/schema/pipelines.js'
import { errors } from '../../lib/errors.js'
import { NO_SOURCE, deploymentSources } from '../deployments/source.js'
import { eventsForDeployments, phaseOf } from './timeline.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * One attempt at shipping an application, by reference.
 *
 * `ref` is a deployment id, or the id of a build that may or may not have led
 * to one. The page that opens an attempt used to resolve this itself against the
 * newest 50 deployments, so an older link read as "not found" — and, worse, an
 * old build that DID deploy read as "nothing was deployed", because its
 * deployment had scrolled out of the list. Both are answered here from the rows,
 * at any age.
 *
 * It answers for THIS application only: a deployment of another service, or a
 * build of another project, is not found — the ids are workspace-wide, and a
 * page under /apps/<a> must not render <b>'s attempt.
 *
 * `live` is whether this deployment is what its environment is serving now: the
 * newest healthy deployment of that environment (lib/app-live.ts's rule, read
 * from the table instead of from a list that may not reach far enough).
 */
export async function resolveAttempt(app: ApplicationRow, ref: string) {
  if (!UUID.test(ref)) throw errors.notFound('attempt', ref)
  const mine = app.serviceId
    ? and(eq(deployments.serviceId, app.serviceId), eq(deployments.workspaceId, app.workspaceId))
    : null

  let row = mine
    ? (await db.select().from(deployments).where(and(mine, eq(deployments.id, ref))).limit(1))[0]
    : undefined

  let runId: string | null = null
  if (!row) {
    // not a deployment of ours — is it one of this application's builds?
    const [run] = app.projectId
      ? await db
          .select({ id: pipelineRuns.id })
          .from(pipelineRuns)
          .where(
            and(
              eq(pipelineRuns.id, ref),
              eq(pipelineRuns.projectId, app.projectId),
              eq(pipelineRuns.workspaceId, app.workspaceId),
            ),
          )
          .limit(1)
      : []
    if (!run) throw errors.notFound('attempt', ref)
    runId = run.id

    // the deployment that build led to, if any: through its release, or named
    // directly as the trigger (deployments/source.ts reads it the same two ways).
    // The newest wins — a build promoted to a second environment has several.
    if (mine) {
      const rels = await db.select({ id: releases.id }).from(releases).where(eq(releases.runId, ref))
      const viaRelease = rels.length ? inArray(deployments.releaseId, rels.map((r) => r.id)) : sql`false`
      const viaTrigger = sql`${deployments.triggeredBy}->>'kind' = 'pipeline' and ${deployments.triggeredBy}->>'runId' = ${ref}`
      row = (
        await db
          .select()
          .from(deployments)
          .where(and(mine, sql`(${viaRelease} or ${viaTrigger})`))
          .orderBy(desc(deployments.createdAt))
          .limit(1)
      )[0]
    }
  }

  if (!row) return { deployment: null, runId, live: false }

  const [sources, events, newestHealthy] = await Promise.all([
    deploymentSources([row]),
    eventsForDeployments(app.workspaceId, [row.id]),
    db
      .select({ id: deployments.id })
      .from(deployments)
      .where(and(mine!, eq(deployments.environment, row.environment), eq(deployments.status, 'healthy')))
      .orderBy(desc(deployments.createdAt))
      .limit(1),
  ])
  const source = sources.get(row.id) ?? NO_SOURCE
  return {
    deployment: { ...row, ...source, phase: phaseOf(events.get(row.id) ?? []) },
    runId: source.run?.id ?? runId,
    live: newestHealthy[0]?.id === row.id,
  }
}
