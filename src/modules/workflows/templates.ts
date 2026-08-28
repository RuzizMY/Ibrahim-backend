/**
 * §8.1 template variables: `{{path}}` resolved by pure path lookup — no eval.
 * Context = transform output (object keys at top level) + `rows`, `run.*`,
 * `workflow.*`, `output`, `ctx.*` and `tasks.<id>` — so `{{n}}`,
 * `{{rows.length}}`, `{{rows.0.field}}`, `{{run.id}}`, `{{workflow.name}}` and
 * `{{tasks.classify.category}}` all resolve.
 */

export interface TemplateContext {
  run: { id: string; trigger: string; startedAt: string | null }
  workflow: { id: string; name: string; slug: string }
  rows: unknown[]
  output: unknown
  ctx: unknown
  /**
   * Upstream task outputs by task id — the same `tasks.<id>` channel a `when`
   * guard reads. Without it a template could only see the ONE upstream that
   * `output` collapses to, so "notify with what the model classified" was
   * unreachable from a task that also depends on the fetch.
   */
  tasks: Record<string, unknown>
}

const VAR_RE = /\{\{\s*([\w.$-]+)\s*\}\}/g

export function buildTemplateScope(context: TemplateContext): Record<string, unknown> {
  const scope: Record<string, unknown> = {
    run: context.run,
    workflow: context.workflow,
    rows: context.rows,
    output: context.output,
    ctx: context.ctx,
    tasks: context.tasks,
  }
  // transform output object keys are addressable directly ({{n}})
  if (context.output !== null && typeof context.output === 'object' && !Array.isArray(context.output)) {
    for (const [key, value] of Object.entries(context.output as Record<string, unknown>)) {
      if (!(key in scope)) scope[key] = value
    }
  }
  return scope
}

export function lookupPath(scope: Record<string, unknown>, path: string): unknown {
  let current: unknown = scope
  for (const part of path.split('.')) {
    if (current === null || current === undefined) return undefined
    if (Array.isArray(current)) {
      if (part === 'length') {
        current = current.length
        continue
      }
      const idx = Number(part)
      current = Number.isInteger(idx) ? current[idx] : undefined
      continue
    }
    if (typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

const stringify = (value: unknown): string => {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

export function renderTemplate(template: string, context: TemplateContext): string {
  const scope = buildTemplateScope(context)
  return template.replace(VAR_RE, (_match, path: string) => stringify(lookupPath(scope, path)))
}
