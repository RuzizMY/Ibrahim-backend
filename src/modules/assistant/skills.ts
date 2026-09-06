import { and, desc, eq, ilike, or, sql } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { assistantSkills } from '../../db/schema.js'
import { errors } from '../../lib/errors.js'
import type { AssistantSettings } from './service.js'
import { deleteDocument, indexDocument, resolveEmbedder, type Embedder } from './context.js'
import type { CreateSkillInput, PatchSkillInput } from './schemas.js'

export type SkillRow = typeof assistantSkills.$inferSelect

const skillPath = (id: string): string => `skill:${id}`

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function steps(value: unknown): Array<{ title: string; detail?: string }> {
  if (!Array.isArray(value)) return []
  return value
    .filter((item): item is { title: string; detail?: string } => !!item && typeof item === 'object' && typeof (item as { title?: unknown }).title === 'string')
    .map((item) => ({ title: item.title, detail: typeof item.detail === 'string' ? item.detail : '' }))
}

export function renderSkill(row: SkillRow): string {
  const body = [
    `# ${row.title}`,
    row.description ? `\n${row.description}` : '',
    row.trigger ? `\n## When to use\n${row.trigger}` : '',
    '\n## Steps',
    ...steps(row.steps).map((step, index) => `${index + 1}. ${step.title}${step.detail ? `\n   ${step.detail}` : ''}`),
    strings(row.tools).length > 0 ? `\n## Useful tools\n${strings(row.tools).join(', ')}` : '',
    strings(row.tags).length > 0 ? `\n## Tags\n${strings(row.tags).join(', ')}` : '',
  ]
  return body.filter(Boolean).join('\n')
}

async function embedderFor(workspaceId: string, settings: AssistantSettings): Promise<Embedder | null> {
  if (!settings.embeddingModelId) return null
  try {
    return await resolveEmbedder(workspaceId, settings)
  } catch {
    return null
  }
}

export const serializeSkill = (row: SkillRow) => ({
  id: row.id,
  title: row.title,
  description: row.description,
  trigger: row.trigger,
  steps: steps(row.steps),
  tools: strings(row.tools),
  tags: strings(row.tags),
  sourceRefs: strings(row.sourceRefs),
  status: row.status,
  version: row.version,
  confidence: row.confidence,
  uses: row.uses,
  successes: row.successes,
  failures: row.failures,
  lastUsedAt: row.lastUsedAt,
  createdFrom: row.createdFrom,
  publishedBy: row.publishedBy,
  publishedAt: row.publishedAt,
  archivedAt: row.archivedAt,
  createdBy: row.createdBy,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
})

export async function listSkills(
  workspaceId: string,
  args: { status?: string; q?: string; limit: number },
): Promise<SkillRow[]> {
  const conds = [eq(assistantSkills.workspaceId, workspaceId)]
  if (args.status) conds.push(eq(assistantSkills.status, args.status))
  if (args.q) {
    conds.push(or(ilike(assistantSkills.title, `%${args.q}%`), ilike(assistantSkills.trigger, `%${args.q}%`))!)
  }
  return db.select().from(assistantSkills).where(and(...conds)).orderBy(desc(assistantSkills.updatedAt)).limit(args.limit)
}

export async function loadSkill(workspaceId: string, id: string): Promise<SkillRow> {
  const [row] = await db
    .select()
    .from(assistantSkills)
    .where(and(eq(assistantSkills.workspaceId, workspaceId), eq(assistantSkills.id, id)))
    .limit(1)
  if (!row) throw errors.notFound('assistant skill', id)
  return row
}

export async function createSkill(workspaceId: string, input: CreateSkillInput, createdBy: string): Promise<SkillRow> {
  const [row] = await db
    .insert(assistantSkills)
    .values({
      workspaceId,
      title: input.title,
      description: input.description,
      trigger: input.trigger,
      steps: input.steps,
      tools: input.tools,
      tags: input.tags,
      sourceRefs: input.sourceRefs,
      confidence: input.confidence,
      createdFrom: input.createdFrom ?? null,
      createdBy,
    })
    .returning()
  if (!row) throw errors.internal('assistant skill insert failed')
  return row
}

export async function updateSkill(
  workspaceId: string,
  id: string,
  patch: PatchSkillInput,
  actorId: string,
  settings: AssistantSettings,
): Promise<SkillRow> {
  const current = await loadSkill(workspaceId, id)
  const now = new Date().toISOString()
  const nextStatus = patch.status ?? current.status
  const contentChanged = ['title', 'description', 'trigger', 'steps', 'tools', 'tags', 'sourceRefs'].some((key) => key in patch)
  const values = {
    title: patch.title ?? current.title,
    description: patch.description ?? current.description,
    trigger: patch.trigger ?? current.trigger,
    steps: patch.steps ?? current.steps,
    tools: patch.tools ?? current.tools,
    tags: patch.tags ?? current.tags,
    sourceRefs: patch.sourceRefs ?? current.sourceRefs,
    confidence: patch.confidence ?? current.confidence,
    status: nextStatus,
    version: contentChanged ? current.version + 1 : current.version,
    publishedBy: nextStatus === 'published' && current.status !== 'published' ? actorId : current.publishedBy,
    publishedAt: nextStatus === 'published' && current.status !== 'published' ? now : current.publishedAt,
    archivedAt: nextStatus === 'archived' && current.status !== 'archived' ? now : current.archivedAt,
    updatedAt: now,
  }
  const [row] = await db
    .update(assistantSkills)
    .set(values)
    .where(and(eq(assistantSkills.workspaceId, workspaceId), eq(assistantSkills.id, id)))
    .returning()
  if (!row) throw errors.notFound('assistant skill', id)
  if (row.status === 'published') await indexSkill(workspaceId, row, settings)
  else await deleteDocument(workspaceId, skillPath(row.id))
  return row
}

export async function deleteSkill(workspaceId: string, id: string): Promise<void> {
  const [row] = await db
    .delete(assistantSkills)
    .where(and(eq(assistantSkills.workspaceId, workspaceId), eq(assistantSkills.id, id)))
    .returning({ id: assistantSkills.id })
  if (!row) throw errors.notFound('assistant skill', id)
  await deleteDocument(workspaceId, skillPath(id))
}

export async function indexSkill(workspaceId: string, row: SkillRow, settings: AssistantSettings): Promise<void> {
  await indexDocument(
    workspaceId,
    {
      source: 'runbook',
      path: skillPath(row.id),
      title: row.title,
      text: renderSkill(row),
      metadata: {
        skillId: row.id,
        memoryTier: 'procedural',
        status: row.status,
        version: row.version,
        confidence: row.confidence,
        priority: Math.round((row.confidence - 50) / 5),
        tools: strings(row.tools),
        tags: strings(row.tags),
        sourceRefs: strings(row.sourceRefs),
      },
    },
    await embedderFor(workspaceId, settings),
  )
}

export async function recordSkillUse(workspaceId: string, id: string): Promise<SkillRow> {
  const [row] = await db
    .update(assistantSkills)
    .set({
      uses: sql`${assistantSkills.uses} + 1`,
      lastUsedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    .where(and(eq(assistantSkills.workspaceId, workspaceId), eq(assistantSkills.id, id)))
    .returning()
  if (!row) throw errors.notFound('assistant skill', id)
  return row
}

export async function recordSkillFeedback(workspaceId: string, id: string, outcome: 'success' | 'failure'): Promise<SkillRow> {
  const field = outcome === 'success' ? assistantSkills.successes : assistantSkills.failures
  const confidenceDelta = outcome === 'success' ? 2 : -10
  const [row] = await db
    .update(assistantSkills)
    .set({
      uses: sql`${assistantSkills.uses} + 1`,
      [outcome === 'success' ? 'successes' : 'failures']: sql`${field} + 1`,
      confidence: sql`least(100, greatest(0, ${assistantSkills.confidence} + ${confidenceDelta}))`,
      lastUsedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    .where(and(eq(assistantSkills.workspaceId, workspaceId), eq(assistantSkills.id, id)))
    .returning()
  if (!row) throw errors.notFound('assistant skill', id)
  return row
}
