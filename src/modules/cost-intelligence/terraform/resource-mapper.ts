import { rdsVariantFor } from '../../cloud/catalog.js'
import { regionKey } from '../regions.js'
import type { CloudProvider, InfrastructureResource, PricingCategory, UnpricedResource } from '../types.js'
import {
  HclParseError,
  isExpr,
  parseHcl,
  resolve,
  type HclBlock,
  type HclBody,
  type HclObject,
  type HclValue,
  type RefContext,
} from './parser.js'
import { STATIC_RATES, type StaticRateKey } from './static-prices.js'

/**
 * docs/CCC.md §6 — Terraform/OpenTofu source → normalized resources, and for
 * each one the CHARGES it implies: a catalogue lookup (an instance type), a
 * fixed fee (a load balancer) or a per-GB rate (a volume). What the source
 * does not let us read — an instance type behind a function call, a module —
 * becomes an `unpriced` entry with the reason, never a guess.
 */

export interface SourceFile {
  name: string
  content: string
}

export type Charge =
  | {
      kind: 'catalog'
      category: PricingCategory
      sku: string
      variant?: string
    }
  | { kind: 'static'; rate: StaticRateKey; gb?: number }

export interface Chargeable {
  resource: InfrastructureResource
  component: string
  charge: Charge
  /** multiplies the resource's quantity (node count of a pool) */
  units: number
  caveats: string[]
}

export interface ProjectModel {
  resources: InfrastructureResource[]
  chargeables: Chargeable[]
  unpriced: UnpricedResource[]
  freeResources: number
  warnings: string[]
}

export interface ExtractOptions {
  /** region to assume when the source states none */
  defaultRegion?: string
  /** override variables, as `-var` would */
  variables?: Record<string, string | number | boolean>
}

// --- what costs nothing, what is billed by use --------------------------------

const FREE = [
  /^aws_vpc($|_(?!endpoint$|peering_connection$))/,
  /^aws_subnet$/,
  /^aws_(default_)?security_group/,
  /^aws_vpc_security_group_/,
  /^aws_iam_/,
  /^aws_route($|_table)/,
  /^aws_internet_gateway/,
  /^aws_egress_only_internet_gateway/,
  /^aws_key_pair$/,
  /^aws_(db|elasticache)_(subnet|parameter)_group$/,
  /^aws_rds_cluster_parameter_group$/,
  /^aws_lb_(target_group|listener|listener_rule|target_group_attachment)$/,
  /^aws_alb_(target_group|listener|listener_rule|target_group_attachment)$/,
  /^aws_launch_(template|configuration)$/,
  /^aws_eks_(addon|access_entry|access_policy_association|identity_provider_config|pod_identity_association)$/,
  /^aws_network_acl/,
  /^aws_main_route_table_association$/,
  /^aws_route53_record$/,
  /^aws_acm_certificate/,
  /^aws_s3_bucket_(?!$)/,
  /^aws_cloudwatch_log_(resource_policy|subscription_filter)$/,
  /^aws_ecs_(cluster|task_definition)$/,
  /^aws_ssm_parameter$/,
  /^azurerm_(resource_group|virtual_network|subnet|network_security_group|network_security_rule|network_interface|subnet_network_security_group_association|role_assignment|user_assigned_identity)$/,
  /^google_(project_service|project_iam_|service_account|compute_network|compute_subnetwork|compute_firewall|compute_router$)/,
  /^digitalocean_(vpc|firewall|ssh_key|project|project_resources|domain|record|tag)$/,
  /^(random|null|tls|local|time|terraform|kubernetes|helm|tfe|archive|external|http|cloudinit)_/,
  /^terraform_data$/,
]

const USAGE: Record<string, string> = {
  aws_s3_bucket: 'S3 storage and requests are billed by use',
  aws_lambda_function: 'Lambda is billed per request and GB-second',
  aws_dynamodb_table: 'DynamoDB on-demand is billed per request; provisioned capacity is not estimated yet',
  aws_cloudfront_distribution: 'CloudFront is billed per GB served and per request',
  aws_sqs_queue: 'SQS is billed per request',
  aws_sns_topic: 'SNS is billed per request and delivery',
  aws_cloudwatch_log_group: 'CloudWatch Logs are billed per GB ingested and stored',
  aws_cloudwatch_metric_alarm: 'Alarms are billed per alarm-month (small) — not estimated',
  aws_ecr_repository: 'ECR is billed per GB stored',
  aws_api_gateway_rest_api: 'API Gateway is billed per request',
  aws_apigatewayv2_api: 'API Gateway is billed per request',
  aws_ecs_service: 'Fargate tasks are billed per vCPU-hour and GB-hour — not estimated yet',
  aws_efs_file_system: 'EFS is billed per GB stored',
  aws_sfn_state_machine: 'Step Functions are billed per transition',
  google_storage_bucket: 'Cloud Storage is billed per GB and per operation',
  google_cloud_run_service: 'Cloud Run is billed by use',
  google_cloud_run_v2_service: 'Cloud Run is billed by use',
  google_cloudfunctions_function: 'Cloud Functions are billed by use',
  google_cloudfunctions2_function: 'Cloud Functions are billed by use',
  azurerm_storage_account: 'Storage is billed per GB and per operation',
  azurerm_function_app: 'Functions are billed by use',
  azurerm_linux_function_app: 'Functions are billed by use',
}

// --- helpers -------------------------------------------------------------------

type Attrs = Record<string, HclValue>

const str = (v: HclValue | undefined): string | null => (typeof v === 'string' && !v.includes('${') ? v : null)
const num = (v: HclValue | undefined): number | null =>
  typeof v === 'number' ? v : typeof v === 'string' && /^\d+(\.\d+)?$/.test(v) ? Number(v) : null
const bool = (v: HclValue | undefined): boolean | null =>
  typeof v === 'boolean' ? v : v === 'true' ? true : v === 'false' ? false : null

function firstBlock(body: HclBody, type: string): HclBody | null {
  return body.blocks.find((b) => b.type === type)?.body ?? null
}

/** A nested block's attributes, whether written as a block or as an object attribute. */
function nested(body: HclBody, attrs: Attrs, type: string, ctx: RefContext): Attrs | null {
  const block = firstBlock(body, type)
  if (block) return resolveAll(block.attributes, ctx)
  const obj = attrs[type]
  if (obj && typeof obj === 'object' && !Array.isArray(obj) && !isExpr(obj)) return obj as HclObject
  if (Array.isArray(obj) && obj[0] && typeof obj[0] === 'object' && !isExpr(obj[0])) return obj[0] as HclObject
  return null
}

function resolveAll(attrs: Attrs, ctx: RefContext): Attrs {
  return Object.fromEntries(Object.entries(attrs).map(([k, v]) => [k, resolve(v, ctx)]))
}

const describe = (v: HclValue | undefined): string =>
  v === undefined
    ? 'not set'
    : isExpr(v)
      ? `\`${v.$expr.slice(0, 80)}\``
      : typeof v === 'string'
        ? `"${v.slice(0, 80)}"`
        : (JSON.stringify(v)?.slice(0, 80) ?? String(v))

// --- the project ----------------------------------------------------------------

interface ResourceBlock {
  type: string
  name: string
  file: string
  block: HclBlock
}

export function extractProject(files: SourceFile[], opts: ExtractOptions = {}): ProjectModel {
  const warnings: string[] = []
  const tf: { file: string; body: HclBody }[] = []
  const tfvars: { file: string; body: HclBody }[] = []

  for (const f of files) {
    const name = f.name.split('/').pop() ?? f.name
    if (name.endsWith('.tf.json') || name.endsWith('.tfvars.json')) {
      warnings.push(`${f.name}: JSON-syntax Terraform is not read yet — skipped`)
      continue
    }
    try {
      const body = parseHcl(f.content)
      if (name.endsWith('.tfvars')) tfvars.push({ file: f.name, body })
      else if (name.endsWith('.tf') || name.endsWith('.hcl') || !name.includes('.')) tf.push({ file: f.name, body })
      else warnings.push(`${f.name}: not a .tf or .tfvars file — skipped`)
    } catch (err) {
      if (err instanceof HclParseError)
        warnings.push(`${f.name}: could not be read (${err.message}) — its resources are not in the estimate`)
      else throw err
    }
  }

  // variables: default → tfvars (terraform.tfvars, then *.auto.tfvars, then others in the order given) → overrides
  const ctx: RefContext = { vars: {}, locals: {} }
  for (const { body } of tf) {
    for (const b of body.blocks) {
      if (b.type === 'variable' && b.labels[0] && 'default' in b.body.attributes)
        ctx.vars[b.labels[0]] = b.body.attributes.default!
      if (b.type === 'locals') Object.assign(ctx.locals, b.body.attributes)
    }
  }
  const order = (n: string) => (n.endsWith('terraform.tfvars') ? 0 : n.endsWith('.auto.tfvars') ? 1 : 2)
  for (const { body } of [...tfvars].sort((a, b) => order(a.file) - order(b.file))) Object.assign(ctx.vars, body.attributes)
  for (const [k, v] of Object.entries(opts.variables ?? {})) ctx.vars[k] = v

  // provider-level regions (the un-aliased block wins)
  const providerRegion: Partial<Record<string, string>> = {}
  for (const { body } of tf) {
    for (const b of body.blocks) {
      if (b.type !== 'provider' || !b.labels[0]) continue
      const attrs = resolveAll(b.body.attributes, ctx)
      if (attrs.alias !== undefined && providerRegion[b.labels[0]]) continue
      const region = str(attrs.region) ?? (b.labels[0] === 'google' ? zoneRegion(str(attrs.zone)) : null)
      if (region) providerRegion[b.labels[0]] = region
    }
  }

  const blocks: ResourceBlock[] = []
  const modules: UnpricedResource[] = []
  for (const { file, body } of tf) {
    for (const b of body.blocks) {
      if (b.type === 'resource' && b.labels.length >= 2) blocks.push({ type: b.labels[0]!, name: b.labels[1]!, file, block: b })
      if (b.type === 'module' && b.labels[0]) {
        const source = str(resolve(b.body.attributes.source ?? null, ctx))
        modules.push({
          address: `module.${b.labels[0]}`,
          resourceType: 'module',
          reason: 'module',
          detail: `Module${source ? ` from ${source}` : ''} is not expanded — upload its source to include what it creates`,
        })
      }
    }
  }
  const byAddress = new Map(blocks.map((r) => [`${r.type}.${r.name}`, r]))

  const out: ProjectModel = {
    resources: [],
    chargeables: [],
    unpriced: [...modules],
    freeResources: 0,
    warnings,
  }
  for (const r of blocks) mapResource(r, ctx, byAddress, providerRegion, opts, out)
  return out
}

function zoneRegion(zone: string | null): string | null {
  return zone ? regionKey(zone) : null
}

function quantityOf(attrs: Attrs, caveats: string[]): number {
  if ('count' in attrs) {
    const n = num(attrs.count)
    if (n !== null) return Math.max(0, Math.floor(n))
    caveats.push(`count is ${describe(attrs.count)} — could not be resolved, assumed 1`)
    return 1
  }
  if ('for_each' in attrs) {
    const v = attrs.for_each
    if (Array.isArray(v)) return v.length
    if (v && typeof v === 'object' && !isExpr(v)) return Object.keys(v).length
    caveats.push(`for_each is ${describe(v)} — could not be resolved, assumed 1`)
    return 1
  }
  return 1
}

/** `aws_launch_template.web.id` → that resource's block. */
function referenced(v: HclValue | undefined, byAddress: Map<string, ResourceBlock>): ResourceBlock | null {
  if (!isExpr(v) && typeof v !== 'string') return null
  const text = isExpr(v) ? v.$expr : v
  const m = /^(?:\$\{)?([a-z0-9_]+)\.([A-Za-z0-9_-]+)\.[a-z_]+\}?$/.exec(text.trim())
  return m ? (byAddress.get(`${m[1]}.${m[2]}`) ?? null) : null
}

function mapResource(
  r: ResourceBlock,
  ctx: RefContext,
  byAddress: Map<string, ResourceBlock>,
  providerRegion: Partial<Record<string, string>>,
  opts: ExtractOptions,
  out: ProjectModel,
): void {
  const address = `${r.type}.${r.name}`
  const body = r.block.body
  const attrs = resolveAll(body.attributes, ctx)
  const caveats: string[] = []
  const quantity = quantityOf(attrs, caveats)
  if (quantity === 0) return // count = 0: not created

  const prefix = r.type.split('_')[0]!
  const provider: CloudProvider | 'other' =
    prefix === 'aws'
      ? 'aws'
      : prefix === 'azurerm'
        ? 'azure'
        : prefix === 'google'
          ? 'gcp'
          : prefix === 'digitalocean'
            ? 'digitalocean'
            : 'other'

  if (FREE.some((re) => re.test(r.type))) {
    out.freeResources += quantity
    return
  }
  if (USAGE[r.type]) {
    out.unpriced.push({
      address,
      resourceType: r.type,
      reason: 'usage_based',
      detail: USAGE[r.type]!,
    })
    return
  }

  const region = (() => {
    if (provider === 'aws') {
      const az = str(attrs.availability_zone)
      return (az ? regionKey(az) : null) ?? providerRegion.aws ?? opts.defaultRegion ?? null
    }
    if (provider === 'azure') return str(attrs.location)?.toLowerCase().replace(/\s+/g, '') ?? opts.defaultRegion ?? null
    if (provider === 'gcp')
      return (
        zoneRegion(str(attrs.zone)) ??
        str(attrs.region) ??
        zoneRegion(str(attrs.location)) ??
        providerRegion.google ??
        opts.defaultRegion ??
        null
      )
    if (provider === 'digitalocean') return str(attrs.region) ?? opts.defaultRegion ?? null
    return null
  })()

  const resource = (
    category: InfrastructureResource['category'],
    extra: Partial<InfrastructureResource> = {},
  ): InfrastructureResource => {
    const res: InfrastructureResource = {
      address,
      provider,
      category,
      resourceType: r.type,
      region: region ?? undefined,
      quantity,
      attributes: {},
      caveats: [...caveats],
      ...extra,
    }
    // a value we had to assume lowers the price's confidence; a note about something unpriced does not
    if (caveats.length) res.attributes.assumed = true
    if (!region && provider !== 'other') res.caveats.push('No region stated in the source — pick one to price it')
    out.resources.push(res)
    return res
  }
  const assume = (res: InfrastructureResource, msg: string): void => {
    res.caveats.push(msg)
    res.attributes.assumed = true
  }
  const charge = (res: InfrastructureResource, component: string, c: Charge, units = 1, extraCaveats: string[] = []): void => {
    out.chargeables.push({
      resource: res,
      component,
      charge: c,
      units,
      caveats: extraCaveats,
    })
  }
  const unresolved = (field: string, v: HclValue | undefined): void => {
    out.unpriced.push({
      address,
      resourceType: r.type,
      reason: 'unresolved',
      detail: `${field} is ${describe(v)} — could not be resolved from the source and variables`,
    })
  }

  switch (r.type) {
    // ---------------------------------------------------------------- AWS compute
    case 'aws_instance': {
      const type = str(attrs.instance_type)
      if (!type) return unresolved('instance_type', attrs.instance_type)
      const res = resource('compute', { sku: type })
      charge(res, 'instance', { kind: 'catalog', category: 'compute', sku: type, variant: 'linux' }, 1, [
        'Linux on-demand rate — a Windows or licensed AMI costs more',
      ])
      const root = nested(body, attrs, 'root_block_device', ctx)
      const size = num(root?.volume_size)
      if (size)
        charge(res, 'root volume', {
          kind: 'static',
          rate: ebsRate(str(root?.volume_type) ?? 'gp3'),
          gb: size,
        })
      else res.caveats.push('Root volume size comes from the AMI — not included')
      for (const ebs of body.blocks.filter((b) => b.type === 'ebs_block_device')) {
        const a = resolveAll(ebs.body.attributes, ctx)
        const gb = num(a.volume_size)
        if (gb)
          charge(res, 'attached volume', {
            kind: 'static',
            rate: ebsRate(str(a.volume_type) ?? 'gp3'),
            gb,
          })
      }
      if (bool(attrs.associate_public_ip_address)) charge(res, 'public IPv4', { kind: 'static', rate: 'aws:ipv4' })
      return
    }
    case 'aws_autoscaling_group': {
      const desired = num(attrs.desired_capacity) ?? num(attrs.min_size)
      const lt = nested(body, attrs, 'launch_template', ctx)
      const tpl = referenced(lt?.id ?? lt?.name, byAddress)
      const type = tpl ? str(resolve(tpl.block.body.attributes.instance_type ?? null, ctx)) : null
      if (!type) return unresolved('launch_template instance_type', tpl ? tpl.block.body.attributes.instance_type : lt?.id)
      if (desired === null) return unresolved('desired_capacity', attrs.desired_capacity)
      const res = resource('compute', { sku: type })
      if (num(attrs.max_size) && num(attrs.max_size)! > desired)
        assume(res, `Priced at ${desired} instances; it may scale to ${num(attrs.max_size)}`)
      charge(res, 'instances', { kind: 'catalog', category: 'compute', sku: type, variant: 'linux' }, desired)
      return
    }
    case 'aws_eks_cluster': {
      const res = resource('kubernetes')
      charge(res, 'control plane', { kind: 'static', rate: 'aws:eks' })
      return
    }
    case 'aws_eks_node_group': {
      const types = attrs.instance_types
      const type = Array.isArray(types) ? str(types[0]) : types === undefined ? 't3.medium' : null
      if (!type) return unresolved('instance_types', types)
      const scaling = nested(body, attrs, 'scaling_config', ctx)
      const nodes = num(scaling?.desired_size) ?? num(scaling?.min_size)
      if (nodes === null) return unresolved('scaling_config.desired_size', scaling?.desired_size)
      const res = resource('kubernetes', { sku: type })
      if (types === undefined) assume(res, 'instance_types not set — EKS defaults to t3.medium')
      if (str(attrs.capacity_type) === 'SPOT')
        res.caveats.push('Spot capacity — priced at on-demand, the real rate is lower and variable')
      charge(res, 'nodes', { kind: 'catalog', category: 'compute', sku: type, variant: 'linux' }, nodes)
      const disk = num(attrs.disk_size) ?? 20
      charge(res, 'node volumes', { kind: 'static', rate: 'aws:ebs:gp3', gb: disk }, nodes)
      return
    }
    // ---------------------------------------------------------------- AWS data
    case 'aws_db_instance': {
      const cls = str(attrs.instance_class)
      if (!cls) return unresolved('instance_class', attrs.instance_class)
      const multiAz = bool(attrs.multi_az) === true
      const engine = str(attrs.engine) ?? 'postgres'
      const variant = rdsVariantFor(engine, multiAz)
      if (!variant) {
        out.unpriced.push({
          address,
          resourceType: r.type,
          reason: 'not_in_catalog',
          detail: `Engine "${engine}" is not in the reference catalogue`,
        })
        return
      }
      const res = resource('database', { sku: cls, variant })
      if (!attrs.engine) assume(res, 'engine not set — priced as PostgreSQL')
      charge(res, multiAz ? 'instance (Multi-AZ)' : 'instance', {
        kind: 'catalog',
        category: 'database',
        sku: cls,
        variant,
      })
      const gb = num(attrs.allocated_storage)
      if (gb) {
        const io = /^io/.test(str(attrs.storage_type) ?? '')
        charge(
          res,
          'storage',
          {
            kind: 'static',
            rate: io ? 'aws:rds_storage:io1' : 'aws:rds_storage:gp',
            gb,
          },
          multiAz ? 2 : 1,
        )
      }
      return
    }
    case 'aws_rds_cluster_instance': {
      const cls = str(attrs.instance_class)
      if (!cls) return unresolved('instance_class', attrs.instance_class)
      let engine = str(attrs.engine)
      if (!engine) {
        const cluster = referenced(attrs.cluster_identifier, byAddress)
        engine = cluster ? str(resolve(cluster.block.body.attributes.engine ?? null, ctx)) : null
      }
      const variant = rdsVariantFor(engine ?? 'aurora-postgresql')
      const res = resource('database', {
        sku: cls,
        variant: variant ?? undefined,
      })
      if (!engine) assume(res, 'engine could not be read — priced as Aurora PostgreSQL')
      res.caveats.push('Aurora storage and I/O are billed by use — not included')
      charge(res, 'instance', {
        kind: 'catalog',
        category: 'database',
        sku: cls,
        variant: variant ?? 'Aurora PostgreSQL',
      })
      return
    }
    case 'aws_rds_cluster': {
      // the instances carry the cost; a serverless v2 cluster is billed by ACU
      if (str(attrs.engine_mode) === 'serverless' || nested(body, attrs, 'serverlessv2_scaling_configuration', ctx)) {
        out.unpriced.push({
          address,
          resourceType: r.type,
          reason: 'usage_based',
          detail: 'Aurora Serverless is billed per ACU-hour',
        })
      } else out.freeResources += quantity
      return
    }
    case 'aws_elasticache_cluster':
    case 'aws_elasticache_replication_group': {
      const node = str(attrs.node_type)
      if (!node) return unresolved('node_type', attrs.node_type)
      const nodes =
        r.type === 'aws_elasticache_cluster'
          ? (num(attrs.num_cache_nodes) ?? 1)
          : (num(attrs.num_cache_clusters) ??
            (num(attrs.num_node_groups) !== null
              ? num(attrs.num_node_groups)! * ((num(attrs.replicas_per_node_group) ?? 0) + 1)
              : 1))
      const res = resource('cache', { sku: node })
      charge(
        res,
        'nodes',
        {
          kind: 'catalog',
          category: 'cache',
          sku: node,
          variant: str(attrs.engine) ?? 'redis',
        },
        nodes,
      )
      return
    }
    case 'aws_ebs_volume': {
      const gb = num(attrs.size)
      if (!gb) return unresolved('size', attrs.size)
      const res = resource('storage')
      charge(res, 'volume', {
        kind: 'static',
        rate: ebsRate(str(attrs.type) ?? 'gp3'),
        gb,
      })
      return
    }
    // ---------------------------------------------------------------- AWS network
    case 'aws_lb':
    case 'aws_alb': {
      const t = str(attrs.load_balancer_type) ?? 'application'
      const res = resource('network')
      charge(res, `${t} load balancer`, {
        kind: 'static',
        rate: t === 'network' ? 'aws:nlb' : t === 'gateway' ? 'aws:gwlb' : 'aws:alb',
      })
      return
    }
    case 'aws_elb': {
      const res = resource('network')
      charge(res, 'classic load balancer', { kind: 'static', rate: 'aws:alb' }, 1, [
        'Classic Load Balancer priced at the ALB hourly rate',
      ])
      return
    }
    case 'aws_nat_gateway': {
      const res = resource('network')
      charge(res, 'NAT gateway', { kind: 'static', rate: 'aws:nat' })
      if (str(attrs.connectivity_type) !== 'private') charge(res, 'public IPv4', { kind: 'static', rate: 'aws:ipv4' })
      return
    }
    case 'aws_eip': {
      const res = resource('network')
      charge(res, 'public IPv4', { kind: 'static', rate: 'aws:ipv4' })
      return
    }
    case 'aws_route53_zone': {
      const res = resource('network')
      charge(res, 'hosted zone', { kind: 'static', rate: 'aws:route53_zone' })
      return
    }
    case 'aws_kms_key': {
      const res = resource('usage')
      charge(res, 'key', { kind: 'static', rate: 'aws:kms_key' })
      return
    }
    case 'aws_secretsmanager_secret': {
      const res = resource('usage')
      charge(res, 'secret', { kind: 'static', rate: 'aws:secret' })
      return
    }
    // ---------------------------------------------------------------- Azure
    case 'azurerm_linux_virtual_machine':
    case 'azurerm_windows_virtual_machine':
    case 'azurerm_virtual_machine': {
      const size = str(attrs.size) ?? str(attrs.vm_size)
      if (!size) return unresolved('size', attrs.size ?? attrs.vm_size)
      const res = resource('compute', { sku: size })
      const os = r.type === 'azurerm_windows_virtual_machine' ? 'windows' : 'linux'
      charge(res, 'virtual machine', { kind: 'catalog', category: 'compute', sku: size, variant: os }, 1, [
        'Managed OS disk is not included',
      ])
      return
    }
    case 'azurerm_linux_virtual_machine_scale_set':
    case 'azurerm_windows_virtual_machine_scale_set': {
      const size = str(attrs.sku)
      const n = num(attrs.instances)
      if (!size) return unresolved('sku', attrs.sku)
      if (n === null) return unresolved('instances', attrs.instances)
      const res = resource('compute', { sku: size })
      charge(
        res,
        'instances',
        {
          kind: 'catalog',
          category: 'compute',
          sku: size,
          variant: r.type.includes('windows') ? 'windows' : 'linux',
        },
        n,
      )
      return
    }
    case 'azurerm_kubernetes_cluster': {
      const pool = nested(body, attrs, 'default_node_pool', ctx)
      const size = str(pool?.vm_size)
      const n = num(pool?.node_count) ?? num(pool?.min_count)
      if (!size) return unresolved('default_node_pool.vm_size', pool?.vm_size)
      if (n === null) return unresolved('default_node_pool.node_count', pool?.node_count)
      const res = resource('kubernetes', { sku: size })
      if (str(attrs.sku_tier) === 'Standard' || str(attrs.sku_tier) === 'Premium')
        res.caveats.push(`AKS ${str(attrs.sku_tier)} tier control-plane fee is not included`)
      charge(res, 'default node pool', { kind: 'catalog', category: 'compute', sku: size, variant: 'linux' }, n)
      return
    }
    case 'azurerm_kubernetes_cluster_node_pool': {
      const size = str(attrs.vm_size)
      const n = num(attrs.node_count) ?? num(attrs.min_count)
      if (!size) return unresolved('vm_size', attrs.vm_size)
      if (n === null) return unresolved('node_count', attrs.node_count)
      const res = resource('kubernetes', { sku: size })
      if (!res.region) res.caveats.push('Node pool region comes from its cluster — set a default region to price it')
      charge(
        res,
        'nodes',
        {
          kind: 'catalog',
          category: 'compute',
          sku: size,
          variant: str(attrs.os_type) === 'Windows' ? 'windows' : 'linux',
        },
        n,
      )
      return
    }
    // ---------------------------------------------------------------- GCP
    case 'google_compute_instance': {
      const type = str(attrs.machine_type)
      if (!type) return unresolved('machine_type', attrs.machine_type)
      const res = resource('compute', { sku: type })
      charge(res, 'instance', { kind: 'catalog', category: 'compute', sku: type, variant: 'linux' }, 1, [
        'Boot disk is not included',
      ])
      return
    }
    case 'google_container_cluster': {
      const res = resource('kubernetes')
      charge(res, 'cluster fee', { kind: 'static', rate: 'gcp:gke' })
      if (bool(attrs.enable_autopilot)) res.caveats.push('Autopilot pods are billed per vCPU/GB requested — not included')
      else if (attrs.initial_node_count !== undefined && bool(attrs.remove_default_node_pool) !== true) {
        res.caveats.push('The default node pool is not priced — declare a google_container_node_pool to include nodes')
      }
      return
    }
    case 'google_container_node_pool': {
      const cfg = nested(body, attrs, 'node_config', ctx)
      const type = cfg ? (str(cfg.machine_type) ?? 'e2-medium') : 'e2-medium'
      const auto = nested(body, attrs, 'autoscaling', ctx)
      const n = num(attrs.node_count) ?? num(attrs.initial_node_count) ?? num(auto?.min_node_count)
      if (n === null) return unresolved('node_count', attrs.node_count)
      const res = resource('kubernetes', { sku: type })
      if (!cfg || cfg.machine_type === undefined) assume(res, 'machine_type not set — GKE defaults to e2-medium')
      res.caveats.push('In a regional cluster node_count is per zone — multiply by the zone count')
      charge(res, 'nodes', { kind: 'catalog', category: 'compute', sku: type, variant: 'linux' }, n)
      return
    }
    // ---------------------------------------------------------------- DigitalOcean
    case 'digitalocean_droplet': {
      const size = str(attrs.size)
      if (!size) return unresolved('size', attrs.size)
      const res = resource('compute', { sku: size })
      charge(res, 'droplet', {
        kind: 'catalog',
        category: 'compute',
        sku: size,
      })
      return
    }
    case 'digitalocean_kubernetes_cluster': {
      const pool = nested(body, attrs, 'node_pool', ctx)
      const size = str(pool?.size)
      const n = num(pool?.node_count) ?? num(pool?.min_nodes)
      if (!size) return unresolved('node_pool.size', pool?.size)
      if (n === null) return unresolved('node_pool.node_count', pool?.node_count)
      const res = resource('kubernetes', { sku: size })
      if (bool(attrs.ha)) res.caveats.push('HA control plane fee is not included')
      charge(res, 'node pool', { kind: 'catalog', category: 'compute', sku: size }, n)
      return
    }
    case 'digitalocean_kubernetes_node_pool': {
      const size = str(attrs.size)
      const n = num(attrs.node_count) ?? num(attrs.min_nodes)
      if (!size) return unresolved('size', attrs.size)
      if (n === null) return unresolved('node_count', attrs.node_count)
      const res = resource('kubernetes', { sku: size })
      charge(res, 'nodes', { kind: 'catalog', category: 'compute', sku: size }, n)
      return
    }
    case 'digitalocean_loadbalancer': {
      const res = resource('network')
      const units = num(attrs.size_unit) ?? 1
      charge(res, 'load balancer', { kind: 'static', rate: 'digitalocean:lb' }, units)
      return
    }
    case 'digitalocean_volume': {
      const gb = num(attrs.size)
      if (!gb) return unresolved('size', attrs.size)
      const res = resource('storage')
      charge(res, 'volume', {
        kind: 'static',
        rate: 'digitalocean:volume',
        gb,
      })
      return
    }
    case 'digitalocean_spaces_bucket': {
      const res = resource('storage')
      charge(res, 'Spaces subscription', { kind: 'static', rate: 'digitalocean:spaces' }, 1, [
        'One Spaces subscription covers every bucket in the account',
      ])
      return
    }
    case 'digitalocean_database_cluster': {
      const size = str(attrs.size)
      if (!size) return unresolved('size', attrs.size)
      const res = resource('database', {
        sku: size,
        variant: str(attrs.engine) ?? undefined,
      })
      charge(
        res,
        'nodes',
        {
          kind: 'catalog',
          category: 'database',
          sku: size,
          variant: str(attrs.engine) ?? undefined,
        },
        num(attrs.node_count) ?? 1,
      )
      return
    }
  }

  out.unpriced.push({
    address,
    resourceType: r.type,
    reason: 'unrecognized',
    detail: provider === 'other' ? `Provider of ${r.type} is not priced` : `${r.type} is not mapped to a price yet`,
  })
}

function ebsRate(type: string): StaticRateKey {
  const key = `aws:ebs:${type}` as StaticRateKey
  return key in STATIC_RATES ? key : 'aws:ebs:gp3'
}
