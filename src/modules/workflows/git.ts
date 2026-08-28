import { errors } from '../../lib/errors.js'
import { driverForConnection, loadConnection } from '../pipelines/service.js'
import { fromYaml } from './dsl.js'
import type { GitSource, WorkflowDefinition } from './schemas.js'

/**
 * WORKFLOW_DAG W7 — git-backed definitions.
 *
 * The point of "review workflows in PRs like Airflow DAG files, without giving
 * anyone a shell": the definition lives in a repo, a human reviews the diff on
 * the platform they already review code on, and Ibrahim PULLS the approved file.
 *
 * One-way on purpose. A two-way sync means the platform pushes commits, which
 * needs write scopes on someone's repo and produces merge conflicts nobody asked
 * for; pulling needs read access and has exactly one failure mode ("the file did
 * not parse"), which is reportable. When a workflow has a git source, the repo is
 * the source of truth and the canvas is a viewer.
 *
 * Nothing here is on the run path: a sync writes `tasks` like any other save, so
 * a git outage cannot stop a workflow from running.
 */

export interface FetchedSource {
  content: string
  /** the commit the file was read at — what `syncedSha` records */
  sha: string | null
  path: string
  repo: string
  ref: string
}

export async function fetchSource(
  workspaceId: string,
  pointer: Pick<GitSource, 'connectionId' | 'repo' | 'ref' | 'path'>,
): Promise<FetchedSource> {
  const connection = await loadConnection(workspaceId, pointer.connectionId)
  const driver = await driverForConnection(connection)

  const content = await driver.fetchFile(pointer.repo, pointer.ref, pointer.path)
  if (content === null) {
    throw errors.notFound('workflow definition', `${pointer.repo}@${pointer.ref}:${pointer.path}`)
  }

  // the commit is display + idempotence ("already up to date"), never a gate:
  // a provider that will not list commits must not block a sync that worked
  const sha = await driver
    .listCommits(pointer.repo, pointer.ref, 1)
    .then((commits) => commits[0]?.sha ?? null)
    .catch(() => null)

  return { content, sha, path: pointer.path, repo: pointer.repo, ref: pointer.ref }
}

export interface GitPreview extends FetchedSource {
  definition: WorkflowDefinition
  warnings: string[]
}

/** Fetch + parse without writing — the "show me what this PR would do" path. */
export async function previewFromGit(
  workspaceId: string,
  pointer: Pick<GitSource, 'connectionId' | 'repo' | 'ref' | 'path'>,
): Promise<GitPreview> {
  const fetched = await fetchSource(workspaceId, pointer)
  const { definition, warnings } = fromYaml(fetched.content)
  return { ...fetched, definition, warnings }
}

/** Merge a partial pointer from a request onto the stored one. */
export function resolvePointer(
  stored: GitSource | null,
  override: Partial<Pick<GitSource, 'connectionId' | 'repo' | 'ref' | 'path'>>,
): Pick<GitSource, 'connectionId' | 'repo' | 'ref' | 'path'> {
  const connectionId = override.connectionId ?? stored?.connectionId
  const repo = override.repo ?? stored?.repo
  const path = override.path ?? stored?.path
  const ref = override.ref ?? stored?.ref ?? 'main'
  if (!connectionId || !repo || !path) {
    throw errors.badRequest(
      'no_git_source',
      'this workflow has no git source — pass connectionId, repo and path to point it at one',
    )
  }
  return { connectionId, repo, ref, path }
}
