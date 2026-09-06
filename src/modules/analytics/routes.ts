import type { FastifyInstance, preHandlerHookHandler } from 'fastify'
import { and, eq } from 'drizzle-orm'
import { db } from '../../db/index.js'
import { datasetJoins, datasetPolicies, semanticFields } from '../../db/schema/dashboards.js'
import { writeAudit } from '../../lib/audit.js'
import { errors } from '../../lib/errors.js'
import { datasetSourceOf, loadDataset, runDatasetSource, type DatasetRow } from '../datasets/service.js'
import type { DatasetField } from '../datasets/schemas.js'
import {
  generateDashboard,
  generateDashboardSchema,
  generateInsights,
  insightsSchema,
  suggestDatasets,
} from './ai.js'
import { runAnalyticsQuery } from './execute.js'
import { validateExpression } from './expr.js'
import {
  listJoins,
  listSemanticFields,
  maskedKeys,
  mergeFields,
  type DatasetJoinRow,
  type SemanticFieldRow,
} from './plan.js'
import {
  createPolicySchema,
  listPolicies,
  loadPolicyEffect,
  patchPolicySchema,
  resolvePolicies,
  serializePolicy,
  simulatePolicySchema,
  type PolicyFilter,
  type SecurityContext,
} from './policy.js'
import {
  createJoinSchema,
  createSemanticFieldSchema,
  deriveFieldsSchema,
  patchSemanticFieldSchema,
  previewBodySchema,
  queryBodySchema,
  PREVIEW_ROW_LIMIT,
  type SemanticType,
} from './schemas.js'

/**
 * PLAN_12 D0 — the analytics API (§7, §33).
 *
 * Reads are Viewer+ and writes Editor+, on the shipped `read:datasets` /
 * `write:datasets` scopes: the semantic layer describes a dataset, so it is
 * governed as one rather than inventing a scope nothing else knows about.
 */

const serializeField = (row: SemanticFieldRow) => ({
  id: row.id,
  datasetId: row.datasetId,
  key: row.key,
  label: row.label,
  description: row.description,
  kind: row.kind,
  expression: row.expression,
  agg: row.agg,
  percentile: row.percentile === null ? null : Number(row.percentile),
  semanticType: row.semanticType,
  format: row.format,
  sensitive: row.sensitive,
  hidden: row.hidden,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
  derived: false as const,
})

const serializeJoin = (row: DatasetJoinRow) => ({
  id: row.id,
  datasetId: row.datasetId,
  targetDatasetId: row.targetDatasetId,
  alias: row.alias,
  kind: row.kind,
  on: row.on,
  createdAt: row.createdAt,
})

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}([T ]|$)/

/** Best-effort semantic type for a derived column, from the value we actually saw. */
function sniffSemanticType(field: DatasetField, sample: unknown): SemanticType {
  if (field.kind === 'metric') return 'number'
  if (sample instanceof Date) return 'datetime'
  if (typeof sample === 'boolean') return 'boolean'
  if (typeof sample === 'string' && ISO_DATE_RE.test(sample)) {
    return sample.length > 10 ? 'datetime' : 'date'
  }
  return 'text'
}

/**
 * PLAN_12 D5 — who is asking, assembled from the request and nothing else.
 * `memberRole` is read by the role gate from the database on every request, so
 * a caller cannot hand us the role they would like to have.
 */
const securityOf = (req: {
  auth: { userId: string } | null
  memberRole?: string | null
}): SecurityContext => ({
  userId: req.auth?.userId ?? null,
  role: (req.memberRole as SecurityContext['role']) ?? null,
})

export async function analyticsRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:datasets')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:datasets')]
  /** Policies govern who sees what, so editing one is an admin act (§26). */
  const govern: preHandlerHookHandler[] = [app.requireRole('admin'), app.requireScope('write:datasets')]

  /**
   * PLAN_12 D5 — a query is the expensive route in this module, and a dashboard
   * of twenty panels is twenty of them. The bucket is per token/IP like every
   * other limited route; the workspace bound is the pool the queries share.
   */
  const queryLimit = { config: { rateLimit: { max: 600, timeWindow: '1 minute' } } }

  const audit = (
    req: { workspaceId?: string | null; auth: { userId: string } | null; ip: string },
    action: string,
    id: string,
    metadata?: Record<string, unknown>,
  ) =>
    writeAudit({
      workspaceId: req.workspaceId!,
      actorId: req.auth!.userId,
      action,
      resourceType: 'dataset',
      resourceId: id,
      metadata,
      ip: req.ip,
    })

  /** Every route below is scoped to a dataset the caller can already reach. */
  const requireDataset = (workspaceId: string, id: string): Promise<DatasetRow> => loadDataset(workspaceId, id)

  /**
   * A policy naming a field the dataset does not have would fail at query time,
   * as a 500 on somebody else's dashboard. Checked at write time instead —
   * against the FULL catalog, masking included, because a policy legitimately
   * restricts by columns nobody is allowed to select.
   */
  async function assertPolicyFields(
    workspaceId: string,
    datasetId: string,
    rowFilter: Array<{ field: string }>,
    maskedFields: string[],
  ): Promise<void> {
    const dataset = await loadDataset(workspaceId, datasetId)
    const rows = await listSemanticFields(workspaceId, datasetId)
    const known = mergeFields(rows, (dataset.fields as DatasetField[]) ?? [])
    const unknown = [...rowFilter.map((f) => f.field), ...maskedFields].filter((key) => !known.has(key))
    if (unknown.length > 0) {
      throw errors.badRequest('unknown_field', `this dataset has no field ${unknown.map((k) => `"${k}"`).join(', ')}`, {
        available: [...known.keys()].slice(0, 50),
      })
    }
    for (const filter of rowFilter) {
      const field = known.get(filter.field)!
      if (field.kind === 'metric') {
        throw errors.badRequest(
          'metric_filter_unsupported',
          `"${filter.field}" is a metric; a row policy restricts rows, not aggregates`,
        )
      }
    }
  }

  // ── the query model ───────────────────────────────────────────────────────

  app.post('/analytics/query', { preHandler: read, ...queryLimit }, async (req) => {
    const body = queryBodySchema.parse(req.body)
    return runAnalyticsQuery(app.redis, req.workspaceId!, body.query, {
      userId: req.auth!.userId,
      dashboardId: body.dashboardId,
      panelId: body.panelId,
      security: securityOf(req),
    })
  })

  /** Unsaved model, hard row cap, and the compiled statement echoed back so the
   *  editor can show what it is about to run. */
  app.post('/analytics/query/preview', { preHandler: read, ...queryLimit }, async (req) => {
    const body = previewBodySchema.parse(req.body)
    return runAnalyticsQuery(app.redis, req.workspaceId!, body.query, {
      userId: req.auth!.userId,
      maxRows: PREVIEW_ROW_LIMIT,
      explain: true,
      security: securityOf(req),
    })
  })

  // ── semantic fields ───────────────────────────────────────────────────────

  /**
   * The dataset's addressable fields: curated rows first, then every derived
   * column the curated set does not cover. One list, because a chart builder
   * needs to know what it may ask for, not where the metadata came from.
   */
  app.get('/datasets/:id/fields', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const dataset = await requireDataset(req.workspaceId!, id)
    const rows = await listSemanticFields(req.workspaceId!, id)
    const merged = mergeFields(rows, (dataset.fields as DatasetField[]) ?? [])
    // PLAN_12 D5 — a field this caller may not read is not offered as one they
    // could build a chart from. Stripped from the listing AND refused by the
    // planner: hiding it in the picker alone would only be a suggestion.
    const effect = await loadPolicyEffect(req.workspaceId!, id, securityOf(req))
    const masked = maskedKeys(merged, effect)
    const curated = new Map(rows.map((row) => [row.key, row]))
    return {
      items: [...merged.values()]
        .filter((field) => !masked.has(field.key))
        .map((field) => {
        const row = curated.get(field.key)
        return row
          ? serializeField(row)
          : {
              id: null,
              datasetId: id,
              key: field.key,
              label: field.label,
              description: '',
              kind: field.kind,
              expression: field.expression,
              agg: field.agg,
              percentile: null,
              semanticType: field.semanticType,
              format: null,
              sensitive: false,
              hidden: false,
              createdAt: null,
              updatedAt: null,
              derived: true as const,
            }
      }),
    }
  })

  app.post('/datasets/:id/fields', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await requireDataset(req.workspaceId!, id)
    const body = createSemanticFieldSchema.parse(req.body)
    const joins = await listJoins(req.workspaceId!, id)
    validateExpression(body.expression, { allowedAliases: joins.map((j) => j.alias) })

    const [existing] = await db
      .select({ id: semanticFields.id })
      .from(semanticFields)
      .where(and(eq(semanticFields.datasetId, id), eq(semanticFields.key, body.key)))
      .limit(1)
    if (existing) throw errors.conflict('field_exists', `This dataset already defines "${body.key}"`)

    const [row] = await db
      .insert(semanticFields)
      .values({
        workspaceId: req.workspaceId!,
        datasetId: id,
        key: body.key,
        label: body.label,
        description: body.description,
        kind: body.kind,
        expression: body.expression,
        agg: body.agg ?? null,
        percentile: body.percentile === undefined ? null : String(body.percentile),
        semanticType: body.semanticType,
        format: body.format,
        sensitive: body.sensitive,
        hidden: body.hidden,
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('semantic field insert failed')
    await audit(req, 'dataset.field.create', id, { key: row.key, kind: row.kind })
    return reply.status(201).send(serializeField(row))
  })

  app.patch('/datasets/:id/fields/:fieldId', { preHandler: write }, async (req) => {
    const { id, fieldId } = req.params as { id: string; fieldId: string }
    await requireDataset(req.workspaceId!, id)
    const body = patchSemanticFieldSchema.parse(req.body)

    const [existing] = await db
      .select()
      .from(semanticFields)
      .where(and(eq(semanticFields.id, fieldId), eq(semanticFields.workspaceId, req.workspaceId!)))
      .limit(1)
    if (!existing || existing.datasetId !== id) throw errors.notFound('field', fieldId)

    if (body.expression !== undefined) {
      const joins = await listJoins(req.workspaceId!, id)
      validateExpression(body.expression, { allowedAliases: joins.map((j) => j.alias) })
    }

    const kind = body.kind ?? existing.kind
    const agg = body.agg === undefined ? existing.agg : body.agg
    if (kind === 'metric' && !agg) {
      throw errors.badRequest('missing_aggregation', 'a metric must declare an aggregation')
    }

    const [row] = await db
      .update(semanticFields)
      .set({
        ...(body.key !== undefined ? { key: body.key } : {}),
        ...(body.label !== undefined ? { label: body.label } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.kind !== undefined ? { kind: body.kind } : {}),
        ...(body.expression !== undefined ? { expression: body.expression } : {}),
        ...(body.agg !== undefined ? { agg: body.agg } : {}),
        ...(body.percentile !== undefined
          ? { percentile: body.percentile === null ? null : String(body.percentile) }
          : {}),
        ...(body.semanticType !== undefined ? { semanticType: body.semanticType } : {}),
        ...(body.format !== undefined ? { format: body.format } : {}),
        ...(body.sensitive !== undefined ? { sensitive: body.sensitive } : {}),
        ...(body.hidden !== undefined ? { hidden: body.hidden } : {}),
      })
      .where(eq(semanticFields.id, fieldId))
      .returning()
    await audit(req, 'dataset.field.update', id, { key: existing.key, fields: Object.keys(body) })
    return serializeField(row ?? existing)
  })

  app.delete('/datasets/:id/fields/:fieldId', { preHandler: write }, async (req, reply) => {
    const { id, fieldId } = req.params as { id: string; fieldId: string }
    await requireDataset(req.workspaceId!, id)
    const [existing] = await db
      .select({ key: semanticFields.key, datasetId: semanticFields.datasetId })
      .from(semanticFields)
      .where(and(eq(semanticFields.id, fieldId), eq(semanticFields.workspaceId, req.workspaceId!)))
      .limit(1)
    if (!existing || existing.datasetId !== id) throw errors.notFound('field', fieldId)
    await db.delete(semanticFields).where(eq(semanticFields.id, fieldId))
    await audit(req, 'dataset.field.delete', id, { key: existing.key })
    return reply.status(204).send()
  })

  /**
   * Seed the semantic layer from a real result: run the dataset once, take the
   * columns it actually returned and write them as curated rows. Existing rows
   * are left alone unless `overwrite` is set — introspection must never clobber
   * a label or an aggregation somebody chose.
   */
  app.post('/datasets/:id/fields/derive', { preHandler: write }, async (req) => {
    const { id } = req.params as { id: string }
    const dataset = await requireDataset(req.workspaceId!, id)
    const body = deriveFieldsSchema.parse(req.body ?? {})

    const result = await runDatasetSource(req.workspaceId!, datasetSourceOf(dataset), body.variables, {
      maxRows: 20,
    })
    const existing = await listSemanticFields(req.workspaceId!, id)
    const byKey = new Map(existing.map((row) => [row.key, row]))
    const sample = result.rows[0] ?? {}

    const created: string[] = []
    const updated: string[] = []
    for (const field of result.fields) {
      const semanticType = sniffSemanticType(field, sample[field.key])
      const values = {
        label: field.label,
        kind: field.kind,
        expression: field.key,
        agg: field.kind === 'metric' ? ('sum' as const) : null,
        semanticType,
      }
      const row = byKey.get(field.key)
      if (!row) {
        await db.insert(semanticFields).values({
          workspaceId: req.workspaceId!,
          datasetId: id,
          key: field.key,
          description: '',
          createdBy: req.auth!.userId,
          ...values,
        })
        created.push(field.key)
      } else if (body.overwrite) {
        await db.update(semanticFields).set(values).where(eq(semanticFields.id, row.id))
        updated.push(field.key)
      }
    }

    await audit(req, 'dataset.field.derive', id, { created: created.length, updated: updated.length })
    const rows = await listSemanticFields(req.workspaceId!, id)
    return { created, updated, items: rows.map(serializeField) }
  })

  // ── AI (D6 §22, §23) ──────────────────────────────────────────────────────

  /**
   * §22 — a dashboard from a sentence.
   *
   * The model gets the caller's readable fields and returns a shape; nothing is
   * stored. Every reference in it is re-resolved against that same catalog by
   * `enforceDashboardInvariants` — the PLAN_11 R5 precedent, where the safety
   * is the validator and not the prompt — and whatever did not survive comes
   * back as a warning so the reviewer sees what the model got wrong.
   *
   * Creating it stays a separate `POST /dashboards`, which is what keeps the
   * assistant's approval path in the picture when the assistant is the caller.
   */
  app.post('/analytics/ai/generate-dashboard', { preHandler: write, ...queryLimit }, async (req) => {
    const body = generateDashboardSchema.parse(req.body)
    const proposal = await generateDashboard(req.workspaceId!, body, securityOf(req))
    await audit(req, 'dataset.ai.generate_dashboard', body.datasetId, {
      panels: proposal.dashboard.panels.length,
      warnings: proposal.warnings.length,
      model: proposal.model?.id ?? null,
    })
    return proposal
  })

  /** Which datasets a generation could be pointed at. */
  app.get('/analytics/ai/datasets', { preHandler: read }, async (req) => ({
    items: await suggestDatasets(req.workspaceId!),
  }))

  /**
   * §23 — describe results the SERVER just ran. The query goes through the
   * ordinary planner and the caller's own D5 policy; the model then sees rows
   * and nothing else, and labels every line observed / calculated /
   * interpretation.
   */
  app.post('/analytics/ai/insights', { preHandler: read, ...queryLimit }, async (req) => {
    const body = insightsSchema.parse(req.body)
    return generateInsights(app.redis, req.workspaceId!, body, securityOf(req))
  })

  // ── policies (D5 §27) ─────────────────────────────────────────────────────

  /**
   * Who sees what. Admin-only, and audited on every change: a policy is the
   * thing standing between one customer's rows and another's, so "who relaxed
   * it and when" has to be answerable afterwards.
   */
  app.get('/datasets/:id/policies', { preHandler: govern }, async (req) => {
    const { id } = req.params as { id: string }
    await requireDataset(req.workspaceId!, id)
    const rows = await listPolicies(req.workspaceId!, id)
    return { items: rows.map(serializePolicy) }
  })

  /**
   * What THIS caller's policies come to on this dataset — the honest answer to
   * "why does my chart show fewer rows than my colleague's". Viewer+, because
   * it only ever describes the restriction already being applied to them.
   */
  app.get('/datasets/:id/policies/effective', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    const dataset = await requireDataset(req.workspaceId!, id)
    const rows = await listSemanticFields(req.workspaceId!, id)
    const merged = mergeFields(rows, (dataset.fields as DatasetField[]) ?? [])
    const effect = await loadPolicyEffect(req.workspaceId!, id, securityOf(req))
    return {
      restricted: effect.applied.length > 0,
      policyCount: effect.applied.length,
      rowFilterCount: effect.filters.length,
      maskedFields: [...maskedKeys(merged, effect)].sort(),
    }
  })

  app.post('/datasets/:id/policies', { preHandler: govern }, async (req, reply) => {
    const { id } = req.params as { id: string }
    await requireDataset(req.workspaceId!, id)
    const body = createPolicySchema.parse(req.body)
    await assertPolicyFields(req.workspaceId!, id, body.rowFilter, body.maskedFields)

    const existing = await listPolicies(req.workspaceId!, id)
    if (existing.some((p) => p.subjectType === body.subjectType && p.subjectId === body.subjectId)) {
      throw errors.conflict('policy_exists', `This dataset already has a policy for that ${body.subjectType}`)
    }

    const [row] = await db
      .insert(datasetPolicies)
      .values({
        workspaceId: req.workspaceId!,
        datasetId: id,
        name: body.name,
        subjectType: body.subjectType,
        subjectId: body.subjectId,
        rowFilter: body.rowFilter,
        maskedFields: body.maskedFields,
        maskSensitive: body.maskSensitive,
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('policy insert failed')
    await audit(req, 'dataset.policy.create', id, {
      policyId: row.id,
      subjectType: row.subjectType,
      subjectId: row.subjectId,
      rowFilters: body.rowFilter.length,
      maskedFields: body.maskedFields,
      maskSensitive: body.maskSensitive,
    })
    return reply.status(201).send(serializePolicy(row))
  })

  app.patch('/datasets/:id/policies/:policyId', { preHandler: govern }, async (req) => {
    const { id, policyId } = req.params as { id: string; policyId: string }
    await requireDataset(req.workspaceId!, id)
    const body = patchPolicySchema.parse(req.body)

    const [existing] = await db
      .select()
      .from(datasetPolicies)
      .where(and(eq(datasetPolicies.id, policyId), eq(datasetPolicies.workspaceId, req.workspaceId!)))
      .limit(1)
    if (!existing || existing.datasetId !== id) throw errors.notFound('policy', policyId)

    const merged = {
      rowFilter: body.rowFilter ?? ((existing.rowFilter as PolicyFilter[]) ?? []),
      maskedFields: body.maskedFields ?? existing.maskedFields ?? [],
      maskSensitive: body.maskSensitive ?? existing.maskSensitive,
    }
    // Checked on the MERGED shape, not the patch: emptying a policy one field
    // at a time would otherwise leave a row that governs nothing while still
    // appearing in the list as protection.
    if (merged.rowFilter.length === 0 && merged.maskedFields.length === 0 && !merged.maskSensitive) {
      throw errors.badRequest('empty_policy', 'a policy must restrict something — delete it instead')
    }
    await assertPolicyFields(req.workspaceId!, id, merged.rowFilter, merged.maskedFields)

    const [row] = await db
      .update(datasetPolicies)
      .set({
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.subjectType !== undefined ? { subjectType: body.subjectType } : {}),
        ...(body.subjectId !== undefined ? { subjectId: body.subjectId } : {}),
        ...(body.rowFilter !== undefined ? { rowFilter: body.rowFilter } : {}),
        ...(body.maskedFields !== undefined ? { maskedFields: body.maskedFields } : {}),
        ...(body.maskSensitive !== undefined ? { maskSensitive: body.maskSensitive } : {}),
      })
      .where(eq(datasetPolicies.id, policyId))
      .returning()
    await audit(req, 'dataset.policy.update', id, { policyId, fields: Object.keys(body) })
    return serializePolicy(row ?? existing)
  })

  app.delete('/datasets/:id/policies/:policyId', { preHandler: govern }, async (req, reply) => {
    const { id, policyId } = req.params as { id: string; policyId: string }
    await requireDataset(req.workspaceId!, id)
    const [existing] = await db
      .select()
      .from(datasetPolicies)
      .where(and(eq(datasetPolicies.id, policyId), eq(datasetPolicies.workspaceId, req.workspaceId!)))
      .limit(1)
    if (!existing || existing.datasetId !== id) throw errors.notFound('policy', policyId)
    await db.delete(datasetPolicies).where(eq(datasetPolicies.id, policyId))
    await audit(req, 'dataset.policy.delete', id, {
      policyId,
      subjectType: existing.subjectType,
      subjectId: existing.subjectId,
    })
    return reply.status(204).send()
  })

  /**
   * What one subject would see. An admin writing a policy against somebody
   * else's role should not have to log in as them to find out whether it does
   * what they meant — and a claim they forgot to mint shows up here as the
   * refusal it will be in production.
   */
  app.post('/datasets/:id/policies/simulate', { preHandler: govern }, async (req) => {
    const { id } = req.params as { id: string }
    const dataset = await requireDataset(req.workspaceId!, id)
    const body = simulatePolicySchema.parse(req.body ?? {})
    const policies = await listPolicies(req.workspaceId!, id)
    const rows = await listSemanticFields(req.workspaceId!, id)
    const merged = mergeFields(rows, (dataset.fields as DatasetField[]) ?? [])
    const effect = resolvePolicies(policies, {
      userId: body.userId ?? null,
      role: body.role ?? null,
      embedId: body.embedId ?? null,
      claims: body.claims,
    })
    return {
      restricted: effect.applied.length > 0,
      policies: effect.applied,
      rowFilter: effect.filters,
      maskedFields: [...maskedKeys(merged, effect)].sort(),
    }
  })

  // ── joins ─────────────────────────────────────────────────────────────────

  app.get('/datasets/:id/joins', { preHandler: read }, async (req) => {
    const { id } = req.params as { id: string }
    await requireDataset(req.workspaceId!, id)
    const rows = await listJoins(req.workspaceId!, id)
    return { items: rows.map(serializeJoin) }
  })

  app.post('/datasets/:id/joins', { preHandler: write }, async (req, reply) => {
    const { id } = req.params as { id: string }
    const dataset = await requireDataset(req.workspaceId!, id)
    const body = createJoinSchema.parse(req.body)
    if (body.targetDatasetId === id) {
      throw errors.badRequest('self_join', 'a dataset cannot join itself')
    }
    const target = await loadDataset(req.workspaceId!, body.targetDatasetId)
    if (!dataset.sourceId || !target.sourceId || target.sourceId !== dataset.sourceId) {
      throw errors.badRequest(
        'cross_source_join',
        'both datasets must live on the same data source — one statement cannot span two connections',
      )
    }
    const existing = await listJoins(req.workspaceId!, id)
    if (existing.some((join) => join.alias === body.alias)) {
      throw errors.conflict('alias_taken', `This dataset already declares ${body.alias}`)
    }
    const [row] = await db
      .insert(datasetJoins)
      .values({
        workspaceId: req.workspaceId!,
        datasetId: id,
        targetDatasetId: body.targetDatasetId,
        alias: body.alias,
        kind: body.kind,
        on: body.on,
        createdBy: req.auth!.userId,
      })
      .returning()
    if (!row) throw errors.internal('join insert failed')
    await audit(req, 'dataset.join.create', id, { alias: row.alias, targetDatasetId: row.targetDatasetId })
    return reply.status(201).send(serializeJoin(row))
  })

  app.delete('/datasets/:id/joins/:joinId', { preHandler: write }, async (req, reply) => {
    const { id, joinId } = req.params as { id: string; joinId: string }
    await requireDataset(req.workspaceId!, id)
    const [existing] = await db
      .select()
      .from(datasetJoins)
      .where(and(eq(datasetJoins.id, joinId), eq(datasetJoins.workspaceId, req.workspaceId!)))
      .limit(1)
    if (!existing || existing.datasetId !== id) throw errors.notFound('join', joinId)

    // A field written against this alias would stop compiling the moment the
    // join goes; say so instead of leaving a dataset that 500s on every query.
    const fields = await listSemanticFields(req.workspaceId!, id)
    const dependents = fields.filter((field) => new RegExp(`\\b${existing.alias}\\s*\\.`).test(field.expression))
    if (dependents.length > 0) {
      throw errors.conflict('join_in_use', `${existing.alias} is referenced by a calculated field`, {
        dependents: dependents.map((f) => ({ type: 'field', id: f.id, name: f.key })),
      })
    }

    await db.delete(datasetJoins).where(eq(datasetJoins.id, joinId))
    await audit(req, 'dataset.join.delete', id, { alias: existing.alias })
    return reply.status(204).send()
  })
}
