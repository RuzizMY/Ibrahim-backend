import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { appEnvironments, applications } from '../../db/schema/applications.js'
import { projects } from '../../db/schema/pipelines.js'
import type { BranchRule } from '../pipelines/schemas.js'
import { loadProject } from '../pipelines/service.js'
import { listEnvironments, type ApplicationRow } from './service.js'

const isGlob = (pattern: string): boolean => /[*?[\]{}]/.test(pattern)

/** What an environment that no longer exists (or no longer looks like this) used to be. */
export interface EnvironmentBefore {
  slot: string
  branchPattern: string
}

/**
 * The rules an application's environments imply, in matching order: exact
 * branches first, so `release/*` on one environment cannot swallow `release/2`
 * named by another. One rule per pattern — the environment listed first wins.
 */
export function rulesForEnvironments(
  envs: Array<{ slot: string; branchPattern: string; autoDeploy: boolean; order: number }>,
): BranchRule[] {
  const seen = new Set<string>()
  const rules: BranchRule[] = []
  for (const env of [...envs].sort((a, b) => a.order - b.order)) {
    const pattern = env.branchPattern.trim()
    if (!pattern || seen.has(pattern)) continue
    seen.add(pattern)
    rules.push({ pattern, environment: env.slot, autoDeploy: env.autoDeploy })
  }
  return [...rules.filter((r) => !isGlob(r.pattern)), ...rules.filter((r) => isGlob(r.pattern))]
}

/**
 * Merge environment-derived rules into a project's stored rules. A rule naming
 * one of the application's environments (or one it just lost) is the
 * environment's to decide and is replaced; any other rule is somebody's own
 * (`preview/*` → a hand-made environment) and is kept, after the exact
 * environment branches and before the environment globs.
 */
export function mergeBranchRules(current: BranchRule[], desired: BranchRule[], ownedSlots: Set<string>): BranchRule[] {
  const custom = current.filter((r) => !ownedSlots.has(r.environment))
  return [
    ...desired.filter((r) => !isGlob(r.pattern)),
    ...custom,
    ...desired.filter((r) => isGlob(r.pattern)),
  ]
}

/**
 * Push branches on a generated pipeline: every environment's branch, plus
 * whatever else the definition already listed — minus a pattern an environment
 * just stopped using. `*` already covers everything and is left alone.
 */
export function mergePushBranches(current: string[], desired: string[], dropped: Set<string>): string[] {
  if (current.includes('*')) return current
  const keep = current.filter((b) => !dropped.has(b) || desired.includes(b))
  return [...keep, ...desired.filter((b) => !keep.includes(b))]
}

/**
 * Environments are where a user says "staging deploys from `staging`"; the
 * pipeline reads `projects.branchRules` and the definition's push trigger.
 * Provisioning wrote both once, for one environment — so an environment added
 * or re-pointed later was never built on push. Called after every environment
 * write; a no-op without a repository or when nothing changed.
 */
export async function syncEnvironmentBranches(app: ApplicationRow, before: EnvironmentBefore[] = []): Promise<void> {
  if (!app.projectId) return
  const project = await loadProject(app.workspaceId, app.projectId)
  const envs = await listEnvironments(app.workspaceId, app.id)

  const desired = rulesForEnvironments(envs)
  const ownedSlots = new Set([...envs.map((e) => e.slot), ...before.map((b) => b.slot)])
  const current = (project.branchRules as BranchRule[] | null) ?? []
  const rules = mergeBranchRules(current, desired, ownedSlots)

  const set: Partial<typeof projects.$inferInsert> = {}
  if (JSON.stringify(rules) !== JSON.stringify(current)) set.branchRules = rules

  // a yaml definition lives in the repository — only the stored visual one is ours to edit
  const source = project.pipelineSource as { type: string; definition?: unknown }
  const def = source.type === 'visual' ? (source.definition as { triggers?: { push?: { branches?: unknown } } } | null) : null
  const branches = def?.triggers?.push?.branches
  if (def && Array.isArray(branches) && branches.every((b) => typeof b === 'string')) {
    const dropped = new Set(before.map((b) => b.branchPattern))
    const next = mergePushBranches(branches as string[], desired.map((r) => r.pattern), dropped)
    if (JSON.stringify(next) !== JSON.stringify(branches)) {
      set.pipelineSource = {
        // keep the YAML tier's text + take-over record (applications/pipeline-source.ts)
        ...(source as Record<string, unknown>),
        type: 'visual',
        definition: { ...def, triggers: { ...def.triggers, push: { ...def.triggers!.push, branches: next } } },
      }
    }
  }

  if (Object.keys(set).length === 0) return
  await db
    .update(projects)
    .set(set)
    .where(and(eq(projects.id, project.id), eq(projects.workspaceId, app.workspaceId)))
}

/**
 * Provisioning copied the repository default into production's branch, so a
 * later change of default left production (and the overview's commit list and
 * Deploy) on the old one. An environment still pointing at the old default
 * follows the new one; one somebody re-pointed elsewhere keeps its branch.
 */
export async function followDefaultBranch(
  workspaceId: string,
  projectId: string,
  from: string,
  to: string,
): Promise<void> {
  if (!from || from === to) return
  const apps = await db
    .select()
    .from(applications)
    .where(and(eq(applications.workspaceId, workspaceId), eq(applications.projectId, projectId)))
  for (const app of apps) {
    const moved = await db
      .update(appEnvironments)
      .set({ branchPattern: to })
      .where(
        and(
          eq(appEnvironments.workspaceId, workspaceId),
          eq(appEnvironments.appId, app.id),
          eq(appEnvironments.branchPattern, from),
        ),
      )
      .returning({ slot: appEnvironments.slot })
    if (moved.length === 0) continue
    await syncEnvironmentBranches(
      app,
      moved.map((m) => ({ slot: m.slot, branchPattern: from })),
    )
  }
}
