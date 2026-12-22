import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from 'fastify'
import { writeAudit } from '../../lib/audit.js'
import { createAccessRule, deleteAccessRule, listAccessRules } from './access-rules.js'
import { getWorkersAnalytics, getZoneAnalytics } from './analytics.js'
import { purgeCache } from './cache.js'
import { listRulePhases, patchRule, replacePhase } from './firewall.js'
import { createDnsRecord, deleteDnsRecord, listDnsRecords, updateDnsRecord } from './dns.js'
import { getZoneSettings, updateZoneSettings } from './settings.js'
import {
  accessRuleParamsSchema,
  accountParamsSchema,
  analyticsQuerySchema,
  createAccessRuleSchema,
  createDnsSchema,
  dnsRecordParamsSchema,
  listAccessRulesQuerySchema,
  listDnsQuerySchema,
  listZonesQuerySchema,
  patchDnsSchema,
  patchRuleSchema,
  patchSettingsSchema,
  phaseParamsSchema,
  purgeSchema,
  replacePhaseSchema,
  rulePathSchema,
  threatsQuerySchema,
  verifyQuerySchema,
  workersAnalyticsQuerySchema,
  zoneParamsSchema,
  zoneQuerySchema,
} from './schemas.js'
import { getZoneSsl } from './ssl.js'
import { getZoneThreats } from './threats.js'
import {
  getZone,
  listCloudflareAccounts,
  listZones,
  persistAccountHealth,
  pingToken,
  probeCapabilities,
  resolveCloudflareAccount,
} from './service.js'

/**
 * CLOUDFLARE C0–C2 — connect, prove the token, then manage zones.
 *
 * Every route is scoped to a `cloud_accounts` row with provider='cloudflare'; the
 * Cloudflare account id and the API token are resolved server-side and never
 * appear in a request or a response.
 *
 * C0 was read-only. C1 adds the first writes — DNS records — which are audited,
 * flush the account's read cache, and refuse the two edits that would silently
 * break a shipped app domain (see dns.ts).
 */

/** Every Cloudflare mutation is audited with the zone and what changed (§1). */
async function audit(
  req: FastifyRequest,
  action: string,
  resourceId: string,
  metadata: Record<string, unknown>,
  resourceType = 'cloudflare_dns_record',
): Promise<void> {
  await writeAudit({
    workspaceId: req.workspaceId!,
    actorId: req.auth?.userId ?? null,
    action,
    resourceType,
    resourceId,
    metadata,
    ip: req.ip,
  })
}

export async function cloudflareRoutes(app: FastifyInstance): Promise<void> {
  const read: preHandlerHookHandler[] = [app.requireRole('viewer'), app.requireScope('read:infra')]
  const write: preHandlerHookHandler[] = [app.requireRole('editor'), app.requireScope('write:infra')]

  /**
   * The connected Cloudflare accounts, thin. Deliberately not `serializeAccount`:
   * this list drives a nav gate and a picker, so it stays cheap (no vault lookup
   * per row) and carries only what those two need.
   */
  app.get('/cloudflare/accounts', { preHandler: read }, async (req) => {
    const rows = await listCloudflareAccounts(req.workspaceId!)
    return {
      items: rows.map((row) => ({
        id: row.id,
        name: row.name,
        cfAccountId: (row.config as Record<string, string>).accountId ?? null,
        status: row.status,
        statusMessage: row.statusMessage,
        lastCheckedAt: row.lastCheckedAt,
        createdAt: row.createdAt,
      })),
    }
  })

  /**
   * What this token can actually do. Cloudflare cannot be asked what a scoped
   * token is allowed to do, so each capability is measured with one cheap read
   * (see service.ts). Pass `zoneId` to include the zone-level probes; pass
   * `refresh=1` to re-measure instead of reading the cached result.
   *
   * Side effect by design: the account's shipped health fields are refreshed, so
   * a dead token shows as `error` on /cloud and /settings without a second model.
   */
  app.get('/cloudflare/accounts/:accountId/verify', { preHandler: read }, async (req) => {
    const { accountId } = accountParamsSchema.parse(req.params)
    const query = verifyQuerySchema.parse(req.query)
    const ref = await resolveCloudflareAccount(req.workspaceId!, accountId)

    const ping = await pingToken(ref)
    await persistAccountHealth(accountId, ping.ok, ping.message)

    return probeCapabilities(ref, { zoneId: query.zoneId, refresh: query.refresh })
  })

  /** Zones on the account. Cloudflare's own page/per_page paging is passed through. */
  app.get('/cloudflare/accounts/:accountId/zones', { preHandler: read }, async (req) => {
    const { accountId } = accountParamsSchema.parse(req.params)
    const query = listZonesQuerySchema.parse(req.query)
    const ref = await resolveCloudflareAccount(req.workspaceId!, accountId)
    return listZones(ref, query)
  })

  app.get('/cloudflare/accounts/:accountId/zones/:zoneId', { preHandler: read }, async (req) => {
    const { accountId, zoneId } = zoneParamsSchema.parse(req.params)
    const query = zoneQuerySchema.parse(req.query)
    const ref = await resolveCloudflareAccount(req.workspaceId!, accountId)
    return getZone(ref, zoneId, query.refresh)
  })

  // ---- C1: DNS ------------------------------------------------------------

  app.get('/cloudflare/accounts/:accountId/zones/:zoneId/dns', { preHandler: read }, async (req) => {
    const { accountId, zoneId } = zoneParamsSchema.parse(req.params)
    const query = listDnsQuerySchema.parse(req.query)
    const ref = await resolveCloudflareAccount(req.workspaceId!, accountId)
    return listDnsRecords(ref, zoneId, query)
  })

  app.post('/cloudflare/accounts/:accountId/zones/:zoneId/dns', { preHandler: write }, async (req, reply) => {
    const { accountId, zoneId } = zoneParamsSchema.parse(req.params)
    const body = createDnsSchema.parse(req.body)
    const ref = await resolveCloudflareAccount(req.workspaceId!, accountId)
    const record = await createDnsRecord(ref, zoneId, body)
    await audit(req, 'cloudflare.dns.create', record.id, {
      accountId,
      zoneId,
      type: record.type,
      name: record.name,
      proxied: record.proxied,
    })
    return reply.status(201).send(record)
  })

  app.patch(
    '/cloudflare/accounts/:accountId/zones/:zoneId/dns/:recordId',
    { preHandler: write },
    async (req) => {
      const { accountId, zoneId, recordId } = dnsRecordParamsSchema.parse(req.params)
      const body = patchDnsSchema.parse(req.body)
      const ref = await resolveCloudflareAccount(req.workspaceId!, accountId)
      const record = await updateDnsRecord(ref, zoneId, recordId, body)
      await audit(req, 'cloudflare.dns.update', recordId, {
        accountId,
        zoneId,
        name: record.name,
        // the diff, not the whole record — an audit row should say what changed
        fields: Object.keys(body).filter((k) => k !== 'acknowledgeProxyBreaksAcme'),
        acknowledgedAcmeBreak: body.acknowledgeProxyBreaksAcme === true,
      })
      return record
    },
  )

  app.delete(
    '/cloudflare/accounts/:accountId/zones/:zoneId/dns/:recordId',
    { preHandler: write },
    async (req, reply) => {
      const { accountId, zoneId, recordId } = dnsRecordParamsSchema.parse(req.params)
      const ref = await resolveCloudflareAccount(req.workspaceId!, accountId)
      await deleteDnsRecord(ref, zoneId, recordId)
      await audit(req, 'cloudflare.dns.delete', recordId, { accountId, zoneId })
      return reply.status(204).send()
    },
  )

  // ---- C1: SSL ------------------------------------------------------------

  app.get('/cloudflare/accounts/:accountId/zones/:zoneId/ssl', { preHandler: read }, async (req) => {
    const { accountId, zoneId } = zoneParamsSchema.parse(req.params)
    const query = zoneQuerySchema.parse(req.query)
    const ref = await resolveCloudflareAccount(req.workspaceId!, accountId)
    return getZoneSsl(ref, zoneId, query.refresh)
  })

  // ---- C2: zone settings --------------------------------------------------

  /** The curated allow-list only — see settings.ts for what is excluded and why. */
  app.get('/cloudflare/accounts/:accountId/zones/:zoneId/settings', { preHandler: read }, async (req) => {
    const { accountId, zoneId } = zoneParamsSchema.parse(req.params)
    const query = zoneQuerySchema.parse(req.query)
    const ref = await resolveCloudflareAccount(req.workspaceId!, accountId)
    return getZoneSettings(ref, zoneId, query.refresh)
  })

  /**
   * Partial success is a real outcome here: settings are written one at a time,
   * and a plan-gated one failing must not hide the ones that landed. The response
   * carries both lists; the status stays 200 because the request was valid.
   */
  app.patch('/cloudflare/accounts/:accountId/zones/:zoneId/settings', { preHandler: write }, async (req) => {
    const { accountId, zoneId } = zoneParamsSchema.parse(req.params)
    const body = patchSettingsSchema.parse(req.body)
    const ref = await resolveCloudflareAccount(req.workspaceId!, accountId)
    const result = await updateZoneSettings(ref, zoneId, body.items, {
      acknowledgeInsecure: body.acknowledgeInsecure,
    })
    await audit(req, 'cloudflare.settings.update', zoneId, {
      accountId,
      zoneId,
      applied: result.applied,
      failed: result.failed.map((f) => f.id),
      acknowledgedInsecure: body.acknowledgeInsecure === true,
    }, 'cloudflare_zone')
    return result
  })

  // ---- C3: analytics + threats --------------------------------------------

  /**
   * One dataset sliced by `dimension`, plus the window summary, from one GraphQL
   * document. The response carries what the query was actually run against —
   * clamped range, granularity, whether Cloudflare sampled — because a number
   * whose window the user did not choose is a number they will misread.
   */
  app.get('/cloudflare/accounts/:accountId/zones/:zoneId/analytics', { preHandler: read }, async (req) => {
    const { accountId, zoneId } = zoneParamsSchema.parse(req.params)
    const query = analyticsQuerySchema.parse(req.query)
    const ref = await resolveCloudflareAccount(req.workspaceId!, accountId)
    return getZoneAnalytics(ref, zoneId, query)
  })

  /** Firewall events: facets always, individual events only when asked (`mode=raw`). */
  app.get('/cloudflare/accounts/:accountId/zones/:zoneId/threats', { preHandler: read }, async (req) => {
    const { accountId, zoneId } = zoneParamsSchema.parse(req.params)
    const { range, mode, limit, refresh, ...filters } = threatsQuerySchema.parse(req.query)
    const ref = await resolveCloudflareAccount(req.workspaceId!, accountId)
    return getZoneThreats(ref, zoneId, { range, mode, limit, refresh, filters })
  })

  /** Account-wide, not zone-scoped — a Worker can serve several zones or none. */
  app.get('/cloudflare/accounts/:accountId/workers/analytics', { preHandler: read }, async (req) => {
    const { accountId } = accountParamsSchema.parse(req.params)
    const query = workersAnalyticsQuerySchema.parse(req.query)
    const ref = await resolveCloudflareAccount(req.workspaceId!, accountId)
    return getWorkersAnalytics(ref, query)
  })

  // ---- C4: firewall (ruleset engine) --------------------------------------

  /** All three phases, read independently — a denied phase does not blank the rest. */
  app.get('/cloudflare/accounts/:accountId/zones/:zoneId/rules', { preHandler: read }, async (req) => {
    const { accountId, zoneId } = zoneParamsSchema.parse(req.params)
    const query = zoneQuerySchema.parse(req.query)
    const ref = await resolveCloudflareAccount(req.workspaceId!, accountId)
    return listRulePhases(ref, zoneId, { refresh: query.refresh })
  })

  /**
   * Replace one phase's rules. Cloudflare has no per-rule PUT, so this is the only
   * way to add, remove or reorder — which is exactly why it demands the version it
   * was read at and answers 409 rather than merging. The response carries the diff
   * that was applied; so does the audit row.
   */
  app.put(
    '/cloudflare/accounts/:accountId/zones/:zoneId/rules/:phase',
    { preHandler: write },
    async (req) => {
      const { accountId, zoneId, phase } = phaseParamsSchema.parse(req.params)
      const body = replacePhaseSchema.parse(req.body)
      const ref = await resolveCloudflareAccount(req.workspaceId!, accountId)
      const result = await replacePhase(ref, zoneId, phase, body)
      await audit(
        req,
        'cloudflare.firewall.replace_phase',
        zoneId,
        {
          accountId,
          zoneId,
          phase,
          expectedVersion: body.expectedVersion ?? null,
          newVersion: result.phase.version,
          // the diff, not the rules — an audit row must answer "what changed"
          added: result.diff.added,
          removed: result.diff.removed,
          changed: result.diff.changed,
          reordered: result.diff.reordered,
          acknowledgedBlocksEverything: body.acknowledgeBlocksEverything === true,
        },
        'cloudflare_firewall',
      )
      return result
    },
  )

  /** One rule in place: enable/disable a custom rule, or override a managed one. */
  app.patch(
    '/cloudflare/accounts/:accountId/zones/:zoneId/rules/:phase/:ruleId',
    { preHandler: write },
    async (req) => {
      const { accountId, zoneId, phase, ruleId } = rulePathSchema.parse(req.params)
      const body = patchRuleSchema.parse(req.body)
      const ref = await resolveCloudflareAccount(req.workspaceId!, accountId)
      const result = await patchRule(ref, zoneId, phase, ruleId, body)
      await audit(
        req,
        'cloudflare.firewall.patch_rule',
        ruleId,
        {
          accountId,
          zoneId,
          phase,
          fields: Object.keys(body).filter((k) => k !== 'acknowledgeBlocksEverything'),
          enabled: body.enabled,
          action: body.action,
          acknowledgedBlocksEverything: body.acknowledgeBlocksEverything === true,
        },
        'cloudflare_firewall',
      )
      return result
    },
  )

  // ---- C4: IP access rules ------------------------------------------------

  app.get('/cloudflare/accounts/:accountId/zones/:zoneId/access-rules', { preHandler: read }, async (req) => {
    const { accountId, zoneId } = zoneParamsSchema.parse(req.params)
    const query = listAccessRulesQuerySchema.parse(req.query)
    const ref = await resolveCloudflareAccount(req.workspaceId!, accountId)
    return listAccessRules(ref, zoneId, query)
  })

  /** `req.ip` is passed through so a rule that would lock this caller out is refused. */
  app.post(
    '/cloudflare/accounts/:accountId/zones/:zoneId/access-rules',
    { preHandler: write },
    async (req, reply) => {
      const { accountId, zoneId } = zoneParamsSchema.parse(req.params)
      const body = createAccessRuleSchema.parse(req.body)
      const ref = await resolveCloudflareAccount(req.workspaceId!, accountId)
      const rule = await createAccessRule(ref, zoneId, body, req.ip)
      await audit(
        req,
        'cloudflare.access_rule.create',
        rule.id,
        {
          accountId,
          zoneId,
          mode: rule.mode,
          target: rule.target,
          value: rule.value,
          acknowledgedSelfBlock: body.acknowledgeSelfBlock === true,
        },
        'cloudflare_access_rule',
      )
      return reply.status(201).send(rule)
    },
  )

  app.delete(
    '/cloudflare/accounts/:accountId/zones/:zoneId/access-rules/:ruleId',
    { preHandler: write },
    async (req, reply) => {
      const { accountId, zoneId, ruleId } = accessRuleParamsSchema.parse(req.params)
      const ref = await resolveCloudflareAccount(req.workspaceId!, accountId)
      await deleteAccessRule(ref, zoneId, ruleId)
      await audit(req, 'cloudflare.access_rule.delete', ruleId, { accountId, zoneId }, 'cloudflare_access_rule')
      return reply.status(204).send()
    },
  )

  // ---- C2: cache purge ----------------------------------------------------

  app.post('/cloudflare/accounts/:accountId/zones/:zoneId/purge', { preHandler: write }, async (req) => {
    const { accountId, zoneId } = zoneParamsSchema.parse(req.params)
    const body = purgeSchema.parse(req.body)
    const ref = await resolveCloudflareAccount(req.workspaceId!, accountId)
    const result = await purgeCache(ref, zoneId, { scope: body.scope, values: body.values })
    await audit(req, 'cloudflare.cache.purge', zoneId, {
      accountId,
      zoneId,
      scope: result.scope,
      count: result.count,
      // the values themselves, capped — a purge audit that does not say what was
      // purged cannot answer "why did the origin spike at 14:02"
      values: (body.values ?? []).slice(0, 30),
    }, 'cloudflare_zone')
    return result
  })
}
