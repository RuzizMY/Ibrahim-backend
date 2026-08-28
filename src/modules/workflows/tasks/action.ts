import { dispatchAction, renderAction } from '../actions.js'
import type { TemplateContext } from '../templates.js'
import type { TaskContext, TaskResult } from './index.js'

/**
 * Action task — the six shipped action types, unchanged, wrapped so they are
 * schedulable like anything else.
 *
 * An action PASSES ITS INPUT THROUGH as its output. That is what keeps a
 * compiled legacy workflow's run output equal to its transform output (the
 * action is the leaf), and it is the sane general rule: notifying about data
 * should not destroy the data for a task that runs after the notification.
 */
export async function runActionTask(ctx: TaskContext): Promise<TaskResult> {
  const spec = ctx.spec.run
  if (spec.kind !== 'action') throw new Error('runActionTask called with a non-action task')
  const action = spec.action

  const tpl: TemplateContext = {
    run: { id: ctx.runId, trigger: ctx.trigger, startedAt: ctx.runStartedAt },
    workflow: { id: ctx.workflow.id, name: ctx.workflow.name, slug: ctx.workflow.slug },
    rows: ctx.rows,
    output: ctx.input,
    ctx: ctx.payload,
    tasks: ctx.inputs,
  }

  // render → deliver, always in that order: a dry run renders and stops (§8.3)
  const rendered = renderAction(action, tpl)
  if (ctx.dryRun) {
    ctx.log('system', `dry-run: action ${action.type} skipped (preview stored)`)
    return { output: ctx.input, preview: rendered.preview, rowCount: ctx.rows.length, dryRunSkipped: true }
  }

  const result = await dispatchAction(ctx.workspaceId, action, rendered, tpl)
  ctx.log('system', `action ${action.type} delivered`)
  return {
    output: ctx.input,
    preview: { ...rendered.preview, ...result.detail },
    rowCount: ctx.rows.length,
  }
}
