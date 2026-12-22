import { docker } from './dockerhost.js'
import { upstreamJobs, type PipelineDef, type PipelineJob } from './schemas.js'

/**
 * docs/CI_GAPS.md G12 — hand files from one job to the jobs that need it, so a
 * `build` job's `dist/` reaches `deploy` and `e2e` without each one rebuilding.
 *
 * One named docker volume per RUN, mounted into every job of that run at
 * `/ibrahim-run`; a job's persisted paths land under `/ibrahim-run/<jobId>/`
 * and an attaching job copies everything upstream of it back into its checkout,
 * farthest first, so a nearer job's copy of the same path wins. The volume is
 * removed when the run ends, whatever the outcome — a workspace is scratch
 * space between jobs of one build, not an artifact. What should outlive the
 * build is `upload-artifact`'s job.
 *
 * A volume rather than object storage: the jobs of a run share one docker host
 * (one worker runs the whole run), so this is a local copy instead of an upload
 * and a download, and there is nothing to expire. The trust boundary is the
 * run: every job in it already ran from the same commit with the same secrets.
 */

export const RUN_WORKSPACE_DIR = '/ibrahim-run'

export interface RunWorkspace {
  volume: string
  bind: string
}

const volumeName = (runId: string) => `ibrahim-run-${runId}`

/** The run's workspace volume, or null when no job persists anything. */
export function runWorkspaceFor(def: Pick<PipelineDef, 'jobs'>, runId: string): RunWorkspace | null {
  if (!def.jobs.some((j) => j.persist.length > 0)) return null
  const volume = volumeName(runId)
  return { volume, bind: `${volume}:${RUN_WORKSPACE_DIR}` }
}

export async function removeRunWorkspace(workspace: RunWorkspace | null): Promise<void> {
  if (!workspace) return
  await docker()
    .getVolume(workspace.volume)
    .remove({ force: true })
    .catch(() => {})
}

/** Single-quote for sh. The schema's alphabet already excludes quotes; this is the belt. */
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`
const bare = (p: string) => p.replace(/\/+$/, '')

/**
 * Run as root before the first step: this job's slot in the volume, writable by
 * whatever user the image runs as.
 */
export function workspacePrepareScript(job: PipelineJob): string | null {
  if (job.persist.length === 0) return null
  const slot = `${RUN_WORKSPACE_DIR}/${job.id}`
  return `mkdir -p ${q(slot)} && chmod 0777 ${q(RUN_WORKSPACE_DIR)} ${q(slot)}`
}

/** Copy what upstream jobs persisted into /workspace. Null when nothing upstream persists. */
export function attachScript(def: Pick<PipelineDef, 'jobs'>, job: PipelineJob): { script: string; from: string[] } | null {
  if (!job.attach) return null
  const from = upstreamJobs(def, job.id)
    .filter((id) => (def.jobs.find((j) => j.id === id)?.persist.length ?? 0) > 0)
    // nearest first from upstreamJobs → copy farthest first so the nearest wins
    .reverse()
  if (from.length === 0) return null
  const script = [
    'mkdir -p /workspace',
    ...from.map((id) => {
      const slot = `${RUN_WORKSPACE_DIR}/${id}`
      return `if [ -d ${q(slot)} ]; then cp -a ${q(`${slot}/.`)} /workspace/; fi`
    }),
  ].join('\n')
  return { script, from }
}

/** Copy this job's `persist` paths into its slot. A path that does not exist fails the job. */
export function persistScript(job: PipelineJob): string | null {
  if (job.persist.length === 0) return null
  const slot = `${RUN_WORKSPACE_DIR}/${job.id}`
  const lines = ['set -e']
  for (const raw of job.persist) {
    const path = bare(raw)
    const source = `/workspace/${path}`
    const target = `${slot}/${path}`
    lines.push(
      `if [ ! -e ${q(source)} ]; then echo ${q(`persist: ${path} does not exist after this job's steps`)} >&2; exit 1; fi`,
      `mkdir -p "$(dirname ${q(target)})"`,
      `rm -rf ${q(target)}`,
      `cp -a ${q(source)} ${q(target)}`,
    )
  }
  return lines.join('\n')
}
