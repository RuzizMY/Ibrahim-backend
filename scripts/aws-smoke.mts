/**
 * Live AWS smoke test for the cloud-accounts driver — read-only.
 *
 * Reads creds from an env file (default /tmp/aws-smoke.env, override with
 * AWS_SMOKE_ENV=/path). Exercises the SAME driver code the API uses:
 *   ping → listResources (all services) → getCost + budgets → sample metrics.
 * Secrets are NEVER printed. No writes, no persistence.
 *
 * Run: npx tsx scripts/aws-smoke.mts
 *
 * Env file keys:
 *   AWS_SMOKE_REGION=ap-southeast-1
 *   # mode B (static keys):
 *   AWS_SMOKE_ACCESS_KEY_ID=AKIA...
 *   AWS_SMOKE_SECRET_ACCESS_KEY=...
 *   AWS_SMOKE_SESSION_TOKEN=            # optional
 *   # mode A (cross-account role): set roleArn (+ optional externalId); keys
 *   # optional (omit to use the machine's ambient AWS identity as the base):
 *   AWS_SMOKE_ROLE_ARN=arn:aws:iam::123456789012:role/IbrahimReadOnly
 *   AWS_SMOKE_EXTERNAL_ID=...
 *   # optional metrics probe:
 *   AWS_SMOKE_METRIC_INSTANCE_ID=i-0123...
 */
import { readFileSync } from 'node:fs'
import { driverFor, type CloudResource } from '../src/modules/cloud-accounts/drivers.ts'
import { getAwsMetrics } from '../src/modules/cloud-accounts/aws-deep.ts'

const envPath = process.env.AWS_SMOKE_ENV ?? '/tmp/aws-smoke.env'
const fileEnv: Record<string, string> = {}
try {
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)
    if (m && !line.trimStart().startsWith('#')) fileEnv[m[1]!] = m[2]!.trim().replace(/^["']|["']$/g, '')
  }
  console.log(`loaded ${envPath}`)
} catch {
  console.log(`no env file at ${envPath} — falling back to process.env`)
}
const val = (k: string): string | undefined => fileEnv[k] || process.env[k]

const region = val('AWS_SMOKE_REGION') ?? 'us-east-1'
const roleArn = val('AWS_SMOKE_ROLE_ARN')
const externalId = val('AWS_SMOKE_EXTERNAL_ID')
const accessKeyId = val('AWS_SMOKE_ACCESS_KEY_ID')
const secretAccessKey = val('AWS_SMOKE_SECRET_ACCESS_KEY')
const sessionToken = val('AWS_SMOKE_SESSION_TOKEN')

const cfg: Record<string, string> = { region }
if (roleArn) cfg.roleArn = roleArn
if (externalId) cfg.externalId = externalId
const secrets: Record<string, string> = {}
if (accessKeyId) secrets.accessKeyId = accessKeyId
if (secretAccessKey) secrets.secretAccessKey = secretAccessKey
if (sessionToken) secrets.sessionToken = sessionToken

const mode = roleArn ? (accessKeyId ? 'role-assume (keys as base)' : 'role-assume (ambient base)') : 'static keys'
const last4 = accessKeyId ? `…${accessKeyId.slice(-4)}` : '(none)'
console.log(`region=${region}  mode=${mode}  accessKeyId=${last4}  externalId=${externalId ? 'set' : 'none'}\n`)

const aws = driverFor('aws')

async function main(): Promise<void> {
  // 1. ping
  const ping = await aws.ping(cfg, secrets)
  console.log(`PING  ok=${ping.ok}  ${ping.latencyMs}ms  ${ping.message}`)
  if (!ping.ok) {
    console.log('\nping failed — stopping (fix creds/permissions first).')
    return
  }

  // 2. resources
  try {
    const res = await aws.listResources(cfg, secrets, {})
    const byType: Record<string, number> = {}
    const byService: Record<string, number> = {}
    for (const r of res as CloudResource[]) {
      byType[r.type] = (byType[r.type] ?? 0) + 1
      const svc = String((r.metadata as { service?: string })?.service ?? '?')
      byService[svc] = (byService[svc] ?? 0) + 1
    }
    console.log(`\nRESOURCES  total=${res.length}`)
    console.log('  by type:    ', JSON.stringify(byType))
    console.log('  by service: ', JSON.stringify(byService))
    // show one sample per service (redacted — no secrets in resource metadata)
    const seen = new Set<string>()
    for (const r of res as CloudResource[]) {
      const svc = String((r.metadata as { service?: string })?.service ?? '?')
      if (seen.has(svc)) continue
      seen.add(svc)
      console.log(`  e.g. [${svc}] ${r.type} "${r.name}" (${r.region}) status=${r.status}`)
    }
  } catch (err) {
    console.log(`\nRESOURCES  FAILED: ${(err as Error).message}`)
  }

  // 3. cost + budgets
  try {
    const from = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString().slice(0, 10)
    const to = new Date().toISOString().slice(0, 10)
    const cost = await aws.getCost(cfg, secrets, { from, to })
    console.log(`\nCOST  ${from}..${to}  total=${cost.total.toFixed(2)} ${cost.currency}  items=${cost.items.length}  budgets=${cost.budgets?.length ?? 0}`)
    for (const i of cost.items.slice(0, 8)) console.log(`  ${i.service}: ${i.cost.toFixed(2)} ${i.currency}`)
    for (const b of cost.budgets ?? []) console.log(`  budget "${b.name}" ${b.actual}/${b.limit} ${b.currency} (forecast ${b.forecast ?? '—'})`)
  } catch (err) {
    console.log(`\nCOST  FAILED: ${(err as Error).message}`)
  }

  // 4. metrics (optional — needs an instance id)
  const instanceId = val('AWS_SMOKE_METRIC_INSTANCE_ID')
  if (instanceId) {
    try {
      const end = new Date()
      const points = await getAwsMetrics(cfg, secrets, region, {
        namespace: 'AWS/EC2',
        metric: 'CPUUtilization',
        stat: 'Average',
        dimensions: [{ Name: 'InstanceId', Value: instanceId }],
        startTime: new Date(end.getTime() - 3600 * 1000),
        endTime: end,
        period: 300,
      })
      console.log(`\nMETRICS  AWS/EC2 CPUUtilization ${instanceId}  points=${points.length}`)
      for (const p of points.slice(-3)) console.log(`  ${p.t}  ${p.value.toFixed(2)}%`)
    } catch (err) {
      console.log(`\nMETRICS  FAILED: ${(err as Error).message}`)
    }
  } else {
    console.log('\nMETRICS  skipped (set AWS_SMOKE_METRIC_INSTANCE_ID to probe one)')
  }

  console.log('\ndone.')
}

main().catch((err) => {
  console.error('smoke error:', err)
  process.exit(1)
})
