import type { Redis } from 'ioredis'
import { MODULES, type Level, type ModuleKey } from '../../lib/modules.js'
import { canUse, getAccess } from '../teams/access.js'
import { errors } from '../../lib/errors.js'
import { config } from '../../config.js'
import { guardedFetch } from '../../lib/ssrf.js'
import { webhookHeaders } from '../../lib/webhook-signing.js'
import { createRedis } from '../../redis.js'
import { issueCommand } from '../infra/command-service.js'
import { parseParams } from '../infra/protocol.js'
import { getPool } from '../../modules/data-sources/pools.js'
import type { Config as DriverConfig } from '../data-sources/drivers.js'
import { canSend, sendNotification } from '../data-sources/senders.js'
import { loadSource, loadSourceSecrets, loadWebhookSigningSecret } from '../data-sources/service.js'
import { and, eq, or } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { k8sClusters } from '../../db/schema/k8s.js'
import { runOperation } from '../k8s/ops.js'
import { K8S_VERBS, OPERATION_SCHEMAS, type K8sVerb, type OperationInput } from '../k8s/schemas.js'
import type { ClusterRow } from '../k8s/client.js'
import { runSupportAiOp, runSupportOp, type SupportAiOpSpec, type SupportOpSpec } from '../support/workflow-actions.js'
import { runTrackerOp, type TrackerOpSpec } from '../trackers/workflow-actions.js'
import { automationActor, baselineSummary, gateVerdict, resolveTest, runAndWait, runDigest } from '../loadtests/automation.js'
import { startRun } from '../loadtests/service.js'
import { buildDigest, deliverDigest, digestSpecSchema } from '../dashboards/digest.js'
import { workflows } from '../../db/schema/workflows.js'
import type { WorkflowAction } from './schemas.js'
import { renderTemplate, type TemplateContext } from './templates.js'

/**
 * A `k8s` action names a `targetId`. Before K0 that could only mean a deploy
 * target; now it may also be a cluster id. Accepting both keeps every workflow
 * written against the old shape working.
 */
async function resolveWorkflowCluster(workspaceId: string, targetId: string): Promise<ClusterRow> {
  const [row] = await db
    .select()
    .from(k8sClusters)
    .where(
      and(
        eq(k8sClusters.workspaceId, workspaceId),
        or(eq(k8sClusters.id, targetId), eq(k8sClusters.deployTargetId, targetId))!,
      ),
    )
    .limit(1)
  if (!row) {
    throw errors.notFound(
      'kubernetes cluster for this action — register the cluster under /k8s/clusters (adopting the deploy target links the two)',
      targetId,
    )
  }
  return row
}

/** The payload is free-form jsonb on the action; the verb's own schema is the validator. */
function parseOperation(payload: Record<string, unknown>): OperationInput {
  const verb = payload.verb
  if (typeof verb !== 'string' || !K8S_VERBS.includes(verb as K8sVerb)) {
    throw errors.badRequest('unknown_verb', `unsupported k8s operation "${String(verb)}" — expected one of ${K8S_VERBS.join(', ')}`)
  }
  return OPERATION_SCHEMAS[verb as K8sVerb].parse(payload) as OperationInput
}

/**
 * Action dispatch (plan 06 task 5). Every dispatcher first RENDERS (template →
 * concrete payload), then DELIVERS — dry-run stores the rendered preview and
 * never calls deliver (§8.3). slack/email/k8s are stubs behind the same
 * interface: they render fine, delivery lands in plans 17/10.
 */

export interface RenderedAction {
  type: WorkflowAction['type']
  /** what would be sent — stored on the run as the dry-run preview */
  preview: Record<string, unknown>
}

export interface ActionResult {
  delivered: boolean
  detail?: Record<string, unknown>
}

export function renderAction(action: WorkflowAction, tpl: TemplateContext): RenderedAction {
  switch (action.type) {
    case 'slack':
      return { type: 'slack', preview: { sourceId: action.sourceId, channel: action.channel, text: renderTemplate(action.template, tpl) } }
    case 'email':
      return {
        type: 'email',
        preview: { sourceId: action.sourceId, to: action.to, subject: renderTemplate(action.subject, tpl), body: renderTemplate(action.template, tpl) },
      }
    case 'telegram':
      return { type: 'telegram', preview: { sourceId: action.sourceId, text: renderTemplate(action.template, tpl) } }
    case 'webhook':
      return {
        type: 'webhook',
        preview: { url: action.url, method: action.method, headers: action.headers, body: renderTemplate(action.bodyTemplate, tpl) },
      }
    case 'index': {
      const output = tpl.output
      const docs = Array.isArray(output) ? output : [output ?? { rows: tpl.rows.length }]
      return { type: 'index', preview: { sourceId: action.sourceId, index: action.index, docCount: docs.length, sample: docs[0] ?? null } }
    }
    case 'k8s':
      return { type: 'k8s', preview: { targetId: action.targetId, operation: action.operation, payload: action.payload } }
    case 'node-command': {
      // render = validate the params against the action's protocol schema, so a
      // dry run surfaces a malformed payload without touching the host
      const params = parseParams(action.action, action.params)
      return { type: 'node-command', preview: { nodeId: action.nodeId, action: action.action, params } }
    }
    case 'support': {
      // render resolves the case reference and the templated text; per-op
      // required fields are checked at dispatch so the message names the op
      const caseId = renderTemplate(action.caseId, tpl).trim()
      if (!caseId) throw new Error('support action rendered an empty caseId — is ctx.caseId present on this trigger?')
      return {
        type: 'support',
        preview: {
          op: action.op,
          caseId,
          text: renderTemplate(action.template, tpl),
          ...(action.assigneeId ? { assigneeId: action.assigneeId } : {}),
          ...(action.status ? { status: action.status } : {}),
          ...(action.priority ? { priority: action.priority } : {}),
        },
      }
    }
    case 'report': {
      // Render validates and templates; it does NOT run the panels. A dry run
      // must not mail anybody, and reading a dashboard is the cheap half —
      // holding both here would make the preview the expensive one.
      return {
        type: 'report',
        preview: {
          dashboardId: action.dashboardId,
          panelIds: action.panelIds,
          channels: action.channels.map((c) => c.sourceId),
          subject: renderTemplate(action.subject, tpl),
          intro: renderTemplate(action.template, tpl),
          ...(action.dashboardUrl ? { dashboardUrl: action.dashboardUrl } : {}),
        },
      }
    }
    case 'tracker': {
      // render resolves the case reference and the templated text. Nothing here
      // talks to a tracker, so a dry run previews without creating anything.
      const caseId = renderTemplate(action.caseId, tpl).trim()
      if (!caseId) throw new Error('tracker action rendered an empty caseId — is ctx.caseId present on this trigger?')
      return {
        type: 'tracker',
        preview: {
          op: action.op,
          caseId,
          text: renderTemplate(action.template, tpl),
          ...(action.sourceId ? { connectorId: action.sourceId } : {}),
          ...(action.target ? { target: action.target } : {}),
          ...(action.status ? { status: action.status } : {}),
        },
      }
    }
    case 'support_ai': {
      const caseId = renderTemplate(action.caseId, tpl).trim()
      if (!caseId) throw new Error('support_ai action rendered an empty caseId — is ctx.caseId present on this trigger?')
      return {
        type: 'support_ai',
        preview: { op: action.op, caseId, ...(action.modelId ? { modelId: action.modelId } : {}) },
      }
    }
    case 'loadtest':
      // nothing to template and nothing to send: a dry run names the test and
      // generates no traffic, which is the whole point of previewing this one
      return {
        type: 'loadtest',
        preview: { testId: action.testId, wait: action.wait, failOnRegression: action.failOnRegression },
      }
  }
}

/**
 * PLAN_2 P4 — worker-side redis for the node-command action. The workflow runner
 * has its own connection but does not pass it down, and `issueCommand` needs one
 * to publish the command; a lazily-created singleton keeps the action dispatcher
 * signature unchanged for the other six action types.
 */
let actionRedis: Redis | null = null
function commandRedis(): Redis {
  if (!actionRedis) actionRedis = createRedis('workflow-node-command')
  return actionRedis
}

export function closeActionRedis(): void {
  actionRedis?.disconnect()
  actionRedis = null
}

/**
 * docs/TEAMS.md §6.3 — an action that reaches into another module runs within the
 * AUTHOR's module access as it is today, re-read at send time (the `report` /
 * `investigate` precedent). A workflow whose author has left the workspace keeps
 * its pre-teams behaviour: membership was never a condition for these actions, and
 * teams must not quietly stop someone's automation.
 */
const ACTION_MODULE: Partial<Record<WorkflowAction['type'], [ModuleKey, Level]>> = {
  index: ['data', 'operate'],
  k8s: ['kubernetes', 'operate'],
  'node-command': ['fleet', 'operate'],
  support: ['support', 'operate'],
  support_ai: ['support', 'operate'],
  tracker: ['support', 'operate'],
  report: ['dashboards', 'view'],
  loadtest: ['testing', 'operate'],
}

async function assertAuthorModule(workspaceId: string, action: WorkflowAction, workflowId: string): Promise<void> {
  const need = ACTION_MODULE[action.type]
  if (!need) return
  const [row] = await db.select({ createdBy: workflows.createdBy }).from(workflows).where(eq(workflows.id, workflowId)).limit(1)
  if (!row?.createdBy) return
  const access = await getAccess(workspaceId, row.createdBy)
  if (!access || canUse(access, need[0], need[1])) return
  throw errors.forbidden(
    `This workflow runs as its author, who no longer has "${need[1]}" access to ${MODULES[need[0]].name} — a ${action.type} action needs it`,
  )
}

export async function dispatchAction(
  workspaceId: string,
  action: WorkflowAction,
  rendered: RenderedAction,
  tpl: TemplateContext,
): Promise<ActionResult> {
  await assertAuthorModule(workspaceId, action, tpl.workflow.id)
  switch (action.type) {
    case 'telegram': {
      const source = await loadSource(workspaceId, action.sourceId)
      if (source.type !== 'telegram') throw errors.badRequest('wrong_source_type', 'Action requires a telegram source')
      const secrets = await loadSourceSecrets(source.id)
      if (!secrets.botToken) throw errors.badRequest('missing_secret', 'telegram source has no botToken secret')
      const cfg = source.config as { chatId?: string; parseMode?: string }
      if (!cfg.chatId) throw errors.badRequest('missing_config', 'telegram source has no chatId configured')
      const body: Record<string, unknown> = { chat_id: cfg.chatId, text: rendered.preview.text }
      if (cfg.parseMode && cfg.parseMode !== 'none') body.parse_mode = cfg.parseMode
      const res = await fetch(`${config.TELEGRAM_API_BASE}/bot${secrets.botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      })
      const payload = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string }
      if (!res.ok || payload.ok === false) {
        throw new Error(`telegram sendMessage failed: ${payload.description ?? `HTTP ${res.status}`}`)
      }
      return { delivered: true, detail: { status: res.status } }
    }
    case 'webhook': {
      // SSRF-guarded (§22.4) — same module as the HTTP proxy (plan 03)
      const method = action.method
      const body = method === 'GET' ? undefined : String(rendered.preview.body ?? '')
      const secret = action.signingSourceId ? await loadWebhookSigningSecret(workspaceId, action.signingSourceId) : null
      // retries are the task's own (spec.retries) — each attempt is a fresh delivery id
      const signed = webhookHeaders({ rawBody: body ?? '', event: 'workflow.action', secret })
      const res = await guardedFetch(workspaceId, new URL(action.url), {
        method,
        // ours last: a user header can't spoof the signature or delivery id
        headers: { 'content-type': 'application/json', ...action.headers, ...signed },
        body,
        timeoutMs: 30_000,
      })
      if (res.status >= 400) throw new Error(`webhook action failed: HTTP ${res.status}`)
      await res.body?.cancel()
      return { delivered: true, detail: { status: res.status } }
    }
    case 'index': {
      const source = await loadSource(workspaceId, action.sourceId)
      if (source.type !== 'elasticsearch') throw errors.badRequest('wrong_source_type', 'Action requires an elasticsearch source')
      const secrets = await loadSourceSecrets(source.id)
      const pool = getPool(source.id, source.type, source.config as DriverConfig, secrets)
      if (pool.kind !== 'elasticsearch') throw errors.badRequest('wrong_source_type', 'Action requires an elasticsearch source')
      const output = tpl.output
      const docs = (Array.isArray(output) ? output : [output ?? { rows: tpl.rows.length }]).map((doc) =>
        doc !== null && typeof doc === 'object' && !Array.isArray(doc) ? (doc as Record<string, unknown>) : { value: doc },
      )
      const operations = docs.flatMap((doc) => [
        { index: { _index: action.index } },
        { ...doc, '@timestamp': (doc as Record<string, unknown>)['@timestamp'] ?? new Date().toISOString() },
      ])
      const res = await pool.client.bulk({ operations, refresh: false })
      if (res.errors) {
        const first = res.items.find((i) => i.index?.error)
        throw new Error(`ES bulk index failed: ${first?.index?.error?.reason ?? 'unknown error'}`)
      }
      return { delivered: true, detail: { indexed: docs.length } }
    }
    case 'email': {
      const source = await loadSource(workspaceId, action.sourceId)
      if (!canSend(source.type) || source.category !== 'notification') {
        throw errors.badRequest('wrong_source_type', 'Action requires an email_smtp or resend source')
      }
      const secrets = await loadSourceSecrets(source.id)
      const detail = await sendNotification(source.type, source.config as Record<string, string>, secrets, {
        subject: String(rendered.preview.subject ?? ''),
        text: String(rendered.preview.body ?? ''),
        to: action.to,
      })
      return { delivered: true, detail: { result: detail } }
    }
    case 'node-command': {
      /**
       * The actor is the workflow, not a person, so this path is subject to the
       * kill-switch and cannot satisfy dual control: a policy naming `run-script`
       * or `reboot` fails closed with `approval_required`. That is the intended
       * behaviour — an unattended workflow must not be a second approver (§2.4).
       */
      const { row } = await issueCommand({
        redis: commandRedis(),
        workspaceId,
        nodeId: action.nodeId,
        action: action.action,
        params: rendered.preview.params ?? {},
        actor: { type: 'rule', id: null },
        timeoutMs: action.timeoutMs,
      })
      // "delivered" means signed, persisted, and queued for the agent — the
      // execution result arrives asynchronously on the command row
      return { delivered: true, detail: { commandId: row.id, status: row.status, nodeId: action.nodeId } }
    }
    case 'slack':
      // connectors land in plan 17 — rendering above already validated the template
      throw errors.badRequest('action_not_implemented', `${action.type} action delivery lands with the connector work (plan 17)`)
    case 'support': {
      /**
       * PLAN_10 Phase 5. The actor is the workflow — the executor writes the
       * same timeline entries and SLA stamps the HTTP routes do, attributed to
       * `automation`, so a case never mutates without a visible trail.
       */
      const preview = rendered.preview as {
        op: SupportOpSpec['op']
        caseId: string
        text: string
        assigneeId?: string
        status?: string
        priority?: string
      }
      const detail = await runSupportOp(
        workspaceId,
        {
          op: preview.op,
          caseId: preview.caseId,
          text: preview.text,
          assigneeId: preview.assigneeId,
          status: preview.status,
          priority: preview.priority,
        },
        tpl.workflow.name,
      )
      return { delivered: true, detail }
    }
    case 'report': {
      /**
       * PLAN_12 D6 §20. The digest runs as the workflow's AUTHOR, read off the
       * workflow row at send time — the PLAN_10 `investigate` precedent, and
       * what stops a schedule from outliving the access of the person who set
       * it up. The row policies that apply are theirs, today.
       */
      const [row] = await db
        .select({ createdBy: workflows.createdBy })
        .from(workflows)
        .where(eq(workflows.id, tpl.workflow.id))
        .limit(1)
      if (!row?.createdBy) {
        throw errors.badRequest(
          'no_report_author',
          'a scheduled report runs as the workflow author, and this workflow has none',
        )
      }
      const spec = digestSpecSchema.parse(rendered.preview)
      // Same lazy per-process connection the node-command path uses; the
      // digest needs one only because the analytics result cache lives there.
      const digest = await buildDigest(commandRedis(), workspaceId, spec, row.createdBy)
      const results = await deliverDigest(workspaceId, digest, action.channels)
      const failed = results.filter((r) => !r.delivered)
      if (failed.length === results.length) {
        throw new Error(`report delivered to nobody: ${failed[0]?.detail ?? 'no channels'}`)
      }
      return {
        delivered: true,
        detail: {
          dashboardId: digest.dashboardId,
          panels: digest.values.length,
          link: digest.link,
          channels: results,
        },
      }
    }
    case 'loadtest': {
      const actor = await automationActor(workspaceId, tpl.workflow.id)
      const test = await resolveTest(workspaceId, action.testId)
      if (!action.wait) {
        const run = await startRun({ test, userId: actor, trigger: 'workflow', confirmProduction: action.confirmProduction })
        return { delivered: true, detail: { ...runDigest(run), waited: false } }
      }
      const run = await runAndWait({
        redis: commandRedis(),
        test,
        userId: actor,
        trigger: 'workflow',
        confirmProduction: action.confirmProduction,
      })
      const verdict = gateVerdict(run, {
        failOnRegression: action.failOnRegression,
        baseline: action.failOnRegression ? await baselineSummary(test) : null,
      })
      // a failed verdict fails the TASK: retries, `when:` guards and the run
      // page all read task state, and a green task over a red test would hide it
      if (!verdict.ok) throw new Error(`performance test "${test.name}" run #${run.number} did not pass — ${verdict.reason}`)
      return { delivered: true, detail: { ...runDigest(run), waited: true, reason: verdict.reason } }
    }
    case 'tracker': {
      /**
       * TRACKER_SYNC §6.4. The same engine functions the case card calls —
       * idempotent create, the snapshot the server read, the timeline entry —
       * with the workflow as the recorded actor.
       */
      const detail = await runTrackerOp(commandRedis(), workspaceId, rendered.preview as unknown as TrackerOpSpec, tpl.workflow.name)
      return { delivered: true, detail }
    }
    case 'support_ai': {
      /**
       * The five case analyses, run through the same functions the case page
       * calls. `investigate` is a real assistant turn, so it needs a person:
       * the workflow's author, with the role they hold TODAY. A workflow can
       * therefore never read more than the human who wrote it may read, and it
       * stops working when they lose access — which is the correct failure.
       */
      const preview = rendered.preview as { op: SupportAiOpSpec['op']; caseId: string; modelId?: string }
      const detail = await runSupportAiOp(
        workspaceId,
        { op: preview.op, caseId: preview.caseId, modelId: preview.modelId },
        { id: tpl.workflow.id, name: tpl.workflow.name },
      )
      return { delivered: true, detail }
    }
    case 'k8s': {
      /**
       * PLAN_5 K2. This case threw `action_not_implemented` from plan 06 until the
       * verbs existed; wiring it turns an error path into a working one, so no
       * caller behaviour regresses and the action shape is unchanged.
       *
       * `targetId` is accepted as either a `k8s_clusters` id or the id of an
       * adopted `deploy_targets` row, because workflows written before K0 name the
       * target. The actor is the workflow, not a person: it is recorded as such in
       * `k8s_operations`, and per-user role bindings do not apply — a workflow is
       * workspace-level automation, authored by someone who already had the right.
       */
      const cluster = await resolveWorkflowCluster(workspaceId, action.targetId)
      const input = parseOperation({ ...action.payload, verb: action.operation })
      const { operation, result } = await runOperation(cluster, { type: 'workflow', id: null }, input)
      return { delivered: true, detail: { operationId: operation.id, clusterId: cluster.id, result } }
    }
  }
}
