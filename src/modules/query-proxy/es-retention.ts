import type { Client, estypes } from '@elastic/elasticsearch'
import { errors } from '../../lib/errors.js'
import type { Config, Secrets } from '../data-sources/drivers.js'
import { getPool } from '../data-sources/pools.js'
import {
  durationMs,
  ILM_MANAGED_BY,
  ilmDeleteAfter,
  ilmPolicyNameFor,
  ilmRetentionPolicy,
  lifecycleFor,
  MIN_LIFECYCLE_VERSION,
  supportsLifecycle,
} from '../../events/retention.js'

/**
 * §6.1 — retention for one DATA STREAM on a customer cluster.
 *
 * The index settings editor writes per-index settings, and on a `.ds-` backing index those
 * die at the next rollover. Retention belongs to the stream, so it is set where the stream
 * keeps it:
 *
 * - ≥ 8.14, stream not on ILM: data stream lifecycle (`PUT _data_stream/<ds>/_lifecycle`),
 *   a stream property that every future generation inherits.
 * - below 8.14, or a stream already on ILM: an ILM policy of ours (`<ds>-retention`, or the
 *   one we wrote earlier), named in the stream's matching INDEX TEMPLATE so the next backing
 *   index gets it, and written onto the stream's current backing indices so they do too.
 *
 * Somebody else's ILM policy is never edited — it may be shared by fifty streams — we write
 * our own and point this stream at it.
 */

interface Source {
  id: string
  type: string
  config: Config
}

function esClient(source: Source, secrets: Secrets): Client {
  const pool = getPool(source.id, source.type, source.config, secrets)
  if (pool.kind !== 'elasticsearch') throw errors.badRequest('wrong_source_type', 'Endpoint requires an elasticsearch source')
  return pool.client
}

export type RetentionMechanism = 'dsl' | 'ilm' | 'none'

export interface EsDataStreamRetention {
  dataStream: string
  /** the composable index template the stream was created from */
  template: string | null
  /** Elastic ships and re-installs this template; an edit to it can be undone by an upgrade */
  templateManaged: boolean
  system: boolean
  backingIndices: number
  esVersion: string | null
  dslSupported: boolean
  minDslVersion: string
  /** what enforces retention on this stream today */
  mechanism: RetentionMechanism
  /** what a write here would use */
  writeMechanism: 'dsl' | 'ilm'
  /** null = kept forever */
  retention: string | null
  ilmPolicy: string | null
  /** the ILM policy is one we wrote, so a write overwrites it rather than adding another */
  ilmPolicyOwned: boolean
}

/** A `.ds-` backing index names its stream; ask the cluster rather than parse the name. */
async function resolveStream(client: Client, name: string): Promise<string> {
  const trimmed = name.trim()
  if (!trimmed || /[*,\s]/.test(trimmed)) {
    throw errors.badRequest('invalid_data_stream', 'Name one data stream or one of its backing indices')
  }
  if (!trimmed.startsWith('.ds-')) return trimmed
  const res = (await client.indices.get({ index: trimmed }, { ignore: [404] })) as Record<
    string,
    { data_stream?: string } | undefined
  >
  const stream = res[trimmed]?.data_stream
  if (!stream) throw errors.notFound(`Data stream for ${trimmed}`)
  return stream
}

async function readStream(client: Client, name: string): Promise<estypes.IndicesDataStream> {
  const res = (await client.indices.getDataStream({ name }, { ignore: [404] })) as estypes.IndicesGetDataStreamResponse
  const ds = res.data_streams?.find((d) => d.name === name)
  if (!ds) throw errors.notFound(`Data stream ${name}`)
  return ds
}

async function readTemplate(client: Client, name: string | undefined | null) {
  if (!name) return null
  const res = (await client.indices.getIndexTemplate({ name }, { ignore: [404] })) as estypes.IndicesGetIndexTemplateResponse
  return res.index_templates?.find((t) => t.name === name)?.index_template ?? null
}

async function readPolicy(client: Client, name: string | null) {
  if (!name) return null
  const res = (await client.ilm.getLifecycle({ name }, { ignore: [404] })) as estypes.IlmGetLifecycleResponse
  return res[name]?.policy ?? null
}

async function describe(client: Client, stream: string): Promise<EsDataStreamRetention> {
  const info = await client.info()
  const dslSupported = supportsLifecycle(info.version?.number, info.version?.build_flavor)
  const ds = await readStream(client, stream)
  const template = await readTemplate(client, ds.template)
  const ilmPolicy = ds.ilm_policy ?? null
  const policy = await readPolicy(client, ilmPolicy)
  const dsl = (ds as { lifecycle?: estypes.IndicesDataStreamLifecycle }).lifecycle
  const preferIlm = (ds as { prefer_ilm?: boolean }).prefer_ilm !== false

  // which one actually decides: ILM wins while a policy is set and preferred, which is
  // also the only option on a cluster that predates DSL
  let mechanism: RetentionMechanism = 'none'
  let retention: string | null = null
  if (ilmPolicy && policy && (preferIlm || !dsl || dsl.enabled === false)) {
    mechanism = 'ilm'
    retention = ilmDeleteAfter(policy)
  } else if (dslSupported && dsl && dsl.enabled !== false) {
    mechanism = 'dsl'
    retention = dsl.data_retention != null ? String(dsl.data_retention) : null
  }

  return {
    dataStream: ds.name,
    template: ds.template ?? null,
    templateManaged: (template?._meta as { managed?: unknown } | undefined)?.managed === true,
    system: ds.system === true,
    backingIndices: ds.indices?.length ?? 0,
    esVersion: info.version?.number ?? null,
    dslSupported,
    minDslVersion: MIN_LIFECYCLE_VERSION,
    mechanism,
    writeMechanism: dslSupported && mechanism !== 'ilm' ? 'dsl' : 'ilm',
    retention,
    ilmPolicy,
    ilmPolicyOwned: (policy?._meta as { managed_by?: unknown } | undefined)?.managed_by === ILM_MANAGED_BY,
  }
}

export async function dataStreamRetentionEs(
  source: Source,
  secrets: Secrets,
  name: string,
): Promise<EsDataStreamRetention> {
  const client = esClient(source, secrets)
  return describe(client, await resolveStream(client, name))
}

/** A retention we accept: a positive ES duration, or null for keep-forever. */
export function validateRetention(retention: string | null): string {
  if (retention === null) return ''
  const ms = durationMs(retention)
  if (ms === null || ms < 60_000) {
    throw errors.badRequest('invalid_retention', 'Retention must be an ES duration of at least a minute, like "30d" or "12h"')
  }
  return retention.trim()
}

/**
 * `index.lifecycle.name` on a template's settings, which ES returns nested and accepts either
 * way. The flat spelling is removed so the two cannot disagree.
 */
export function withLifecycleName(settings: Record<string, unknown> | undefined, policy: string): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(settings ?? {}) }
  delete out['index.lifecycle.name']
  const index = { ...((out.index as Record<string, unknown> | undefined) ?? {}) }
  delete index['lifecycle.name']
  index.lifecycle = { ...((index.lifecycle as Record<string, unknown> | undefined) ?? {}), name: policy }
  out.index = index
  return out
}

export interface EsDataStreamRetentionResult extends EsDataStreamRetention {
  /** what was written, for the audit row */
  applied: { mechanism: 'dsl' | 'ilm'; policy?: string; template?: string }
  warnings: string[]
}

export async function updateDataStreamRetentionEs(
  source: Source,
  secrets: Secrets,
  name: string,
  retentionInput: string | null,
): Promise<EsDataStreamRetentionResult> {
  const client = esClient(source, secrets)
  const retention = validateRetention(retentionInput)
  const stream = await resolveStream(client, name)
  const before = await describe(client, stream)
  if (before.system) {
    throw errors.badRequest('system_data_stream', `${stream} is a system data stream; Elasticsearch manages its retention`)
  }

  const warnings: string[] = []
  let applied: EsDataStreamRetentionResult['applied']

  if (before.writeMechanism === 'dsl') {
    await client.indices.putDataLifecycle({ name: stream, ...lifecycleFor(retention) })
    applied = { mechanism: 'dsl' }
  } else {
    const template = before.template ? await readTemplate(client, before.template) : null
    if (!before.template || !template) {
      throw errors.badRequest(
        'no_index_template',
        `${stream} has no index template to carry a lifecycle policy, so a retention set here would be lost at the next rollover`,
      )
    }
    // ours → overwrite in place; anybody else's → leave it alone, write ours beside it
    const policy = before.ilmPolicy && before.ilmPolicyOwned ? before.ilmPolicy : ilmPolicyNameFor(stream)
    await client.ilm.putLifecycle({ name: policy, policy: ilmRetentionPolicy(retention, { data_stream: stream }) })

    const t = template.template ?? {}
    await client.indices.putIndexTemplate({
      name: before.template,
      index_patterns: template.index_patterns,
      composed_of: template.composed_of,
      ...(template.priority !== undefined ? { priority: template.priority } : {}),
      ...(template.version !== undefined ? { version: template.version } : {}),
      ...(template._meta !== undefined ? { _meta: template._meta } : {}),
      ...(template.data_stream !== undefined ? { data_stream: template.data_stream } : {}),
      ...(template.allow_auto_create !== undefined ? { allow_auto_create: template.allow_auto_create } : {}),
      ...((template as { ignore_missing_component_templates?: string[] }).ignore_missing_component_templates
        ? {
            ignore_missing_component_templates: (template as { ignore_missing_component_templates?: string[] })
              .ignore_missing_component_templates,
          }
        : {}),
      template: {
        ...t,
        settings: withLifecycleName(t.settings as Record<string, unknown> | undefined, policy) as never,
      },
    } as estypes.IndicesPutIndexTemplateRequest)

    // the template reaches the next generation; the current ones need the setting themselves
    await client.indices.putSettings({ index: stream, settings: { 'index.lifecycle.name': policy } as never })
    applied = { mechanism: 'ilm', policy, template: before.template }

    if (before.templateManaged) {
      warnings.push(
        `${before.template} is an Elastic-managed template; a stack upgrade can reinstall it and drop this policy. Re-apply the retention after upgrading.`,
      )
    }
    if (before.ilmPolicy && !before.ilmPolicyOwned && before.ilmPolicy !== policy) {
      warnings.push(`${stream} moved from ILM policy ${before.ilmPolicy} to ${policy}; ${before.ilmPolicy} itself is unchanged.`)
    }
  }

  return { ...(await describe(client, stream)), applied, warnings }
}
