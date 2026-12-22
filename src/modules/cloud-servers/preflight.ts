/**
 * docs/PLAN.md §7A N2 — quota preflight. Before anything is created, every fact a create
 * depends on is read, and a create that would fail is refused HERE with the limit named
 * and how to raise it — never discovered halfway through, with a security group made and
 * an instance refused.
 *
 * Pure: `aws-ec2.ts` reads the facts, this judges them, so the rules are testable
 * without an AWS account. A fact that could not be read is a refusal too: "we could not
 * see your quota" must never read as "you have room".
 */

export interface PreflightFacts {
  region: string
  instanceType: string
  /** vCPUs the requested type has */
  requestedVcpu: number | null
  /** the account's "Running On-Demand Standard instances" quota, in vCPUs; null = unread */
  quotaVcpu: number | null
  quotaError: string | null
  /** vCPUs of standard-family instances already pending or running; null = unread */
  usedVcpu: number | null
  usageError: string | null
  /** availability zones of the region that offer the type; null = unread */
  offeredZones: string[] | null
  /** default VPC id; null = none, undefined = unread */
  defaultVpcId: string | null | undefined
  /** default subnets in zones offering the type */
  subnetIds: string[]
  /** resolved Ubuntu image; null = unread */
  imageId: string | null
  imageError: string | null
}

export interface PreflightCheck {
  id: 'quota' | 'offering' | 'network' | 'image' | 'account'
  ok: boolean
  label: string
  detail: string
  /** how to fix a refusal — a console step or a CLI line */
  fix?: string
}

export interface PreflightResult {
  ok: boolean
  checks: PreflightCheck[]
  /**
   * chosen for the create when every check passed — per cloud: AWS `{ subnetId, imageId,
   * vpcId }`, DigitalOcean `{ region, size, image }`
   */
  plan: Record<string, string> | null
  checkedAt: string
}

/** The EC2 quota every T/C/M instance counts against. */
export const STANDARD_VCPU_QUOTA_CODE = 'L-1216C47A'

/** Families billed against the "Standard (A, C, D, H, I, M, R, T, Z)" vCPU quota. */
export const isStandardFamily = (type: string): boolean => /^[acdhimrtz]/i.test(type)

export function judgePreflight(f: PreflightFacts, now = new Date()): PreflightResult {
  const checks: PreflightCheck[] = []
  const quotaLink = `https://${f.region}.console.aws.amazon.com/servicequotas/home/services/ec2/quotas/${STANDARD_VCPU_QUOTA_CODE}`

  if (f.quotaVcpu === null || f.usedVcpu === null || f.requestedVcpu === null) {
    checks.push({
      id: 'quota',
      ok: false,
      label: 'vCPU quota',
      detail: `Could not read the vCPU quota or what is using it (${f.quotaError ?? f.usageError ?? 'the instance type reported no vCPU count'}). Nothing is created without it.`,
      fix: 'Run Test on the AWS account — it names the permission that is missing.',
    })
  } else {
    const after = f.usedVcpu + f.requestedVcpu
    const ok = after <= f.quotaVcpu
    checks.push({
      id: 'quota',
      ok,
      label: 'vCPU quota',
      detail: ok
        ? `${after} of ${f.quotaVcpu} vCPUs after this server ("Running On-Demand Standard instances", ${f.region}).`
        : `This server needs ${f.requestedVcpu} vCPUs; ${f.usedVcpu} of the ${f.quotaVcpu} allowed are in use in ${f.region} ("Running On-Demand Standard instances").`,
      ...(ok ? {} : { fix: `Request a higher quota at ${quotaLink} — new accounts often start at 5 vCPUs, and increases are usually approved within a day.` }),
    })
  }

  if (f.offeredZones === null) {
    checks.push({ id: 'offering', ok: false, label: 'Instance type', detail: `Could not read where ${f.instanceType} is offered in ${f.region}.` })
  } else {
    const ok = f.offeredZones.length > 0
    checks.push({
      id: 'offering',
      ok,
      label: 'Instance type',
      detail: ok ? `${f.instanceType} is offered in ${f.offeredZones.join(', ')}.` : `${f.instanceType} is not offered in ${f.region}.`,
      ...(ok ? {} : { fix: 'Pick another size from the report, or connect an account in another region.' }),
    })
  }

  if (f.defaultVpcId === undefined) {
    checks.push({ id: 'network', ok: false, label: 'Network', detail: 'Could not read the default VPC.' })
  } else if (f.defaultVpcId === null) {
    checks.push({
      id: 'network',
      ok: false,
      label: 'Network',
      detail: `${f.region} has no default VPC, and Ibrahim does not create networks.`,
      fix: `aws ec2 create-default-vpc --region ${f.region}`,
    })
  } else if (f.subnetIds.length === 0) {
    checks.push({
      id: 'network',
      ok: false,
      label: 'Network',
      detail: `The default VPC has no default subnet in a zone that offers ${f.instanceType}.`,
      fix: `aws ec2 create-default-subnet --region ${f.region} --availability-zone <zone>`,
    })
  } else {
    checks.push({ id: 'network', ok: true, label: 'Network', detail: `Default VPC ${f.defaultVpcId}, a public subnet in a zone offering the type.` })
  }

  checks.push(
    f.imageId
      ? { id: 'image', ok: true, label: 'Operating system', detail: `Ubuntu 24.04 LTS (${f.imageId}).` }
      : { id: 'image', ok: false, label: 'Operating system', detail: `Could not resolve the Ubuntu 24.04 image (${f.imageError ?? 'no answer'}).` },
  )

  const ok = checks.every((c) => c.ok)
  return {
    ok,
    checks,
    plan: ok && f.imageId && f.defaultVpcId ? { subnetId: f.subnetIds[0]!, imageId: f.imageId, vpcId: f.defaultVpcId } : null,
    checkedAt: now.toISOString(),
  }
}

// ---- docs/PLAN.md §7A N4 — DigitalOcean -------------------------------------------------

export interface DoPreflightFacts {
  region: string
  size: string
  /** null = unread */
  account: { status: string; emailVerified: boolean; dropletLimit: number; statusMessage: string } | null
  accountError: string | null
  /** Droplets in the team today; null = unread */
  dropletCount: number | null
  countError: string | null
  /** the size as DigitalOcean lists it; null = unread, undefined = DigitalOcean does not list it */
  sizeInfo: { available: boolean; regions: string[]; vcpus: number } | null | undefined
  sizeError: string | null
  /** the Ubuntu image; null = unread */
  image: { slug: string; status: string; regions: string[] } | null
  imageError: string | null
}

/**
 * The same refusal rules as AWS, over what a DigitalOcean team limits: the Droplet LIMIT
 * (a count, not vCPUs — new teams often start at a handful, support raises it), whether
 * the size is sold in the region today, and whether the image is there.
 */
export function judgeDoPreflight(f: DoPreflightFacts, now = new Date()): PreflightResult {
  const checks: PreflightCheck[] = []

  if (!f.account) {
    checks.push({ id: 'account', ok: false, label: 'Account', detail: `Could not read the DigitalOcean account (${f.accountError ?? 'no answer'}).`, fix: 'Run Test on the DigitalOcean account — it names the scope that is missing.' })
  } else {
    const ok = f.account.status === 'active' && f.account.emailVerified
    checks.push({
      id: 'account',
      ok,
      label: 'Account',
      detail: ok
        ? 'Active, email verified.'
        : `The account is ${f.account.status}${f.account.emailVerified ? '' : ' and its email is not verified'}${f.account.statusMessage ? ` — ${f.account.statusMessage}` : ''}. DigitalOcean refuses new Droplets until that is fixed.`,
      ...(ok ? {} : { fix: 'Verify the email and add a payment method at https://cloud.digitalocean.com/account/billing' }),
    })
  }

  if (!f.account || f.dropletCount === null) {
    checks.push({ id: 'quota', ok: false, label: 'Droplet limit', detail: `Could not read the Droplet limit or how many Droplets exist (${f.accountError ?? f.countError ?? 'no answer'}). Nothing is created without it.` })
  } else {
    const after = f.dropletCount + 1
    const ok = after <= f.account.dropletLimit
    checks.push({
      id: 'quota',
      ok,
      label: 'Droplet limit',
      detail: ok
        ? `${after} of ${f.account.dropletLimit} Droplets after this server.`
        : `The team already runs ${f.dropletCount} of the ${f.account.dropletLimit} Droplets it may have.`,
      ...(ok ? {} : { fix: 'Ask DigitalOcean support to raise the Droplet limit (https://cloud.digitalocean.com/support/tickets), or delete a Droplet nobody uses.' }),
    })
  }

  if (f.sizeInfo === null) {
    checks.push({ id: 'offering', ok: false, label: 'Size', detail: `Could not read DigitalOcean's sizes (${f.sizeError ?? 'no answer'}).` })
  } else if (f.sizeInfo === undefined) {
    checks.push({ id: 'offering', ok: false, label: 'Size', detail: `DigitalOcean does not list ${f.size}.`, fix: 'Pick another size from the report.' })
  } else {
    const ok = f.sizeInfo.available && f.sizeInfo.regions.includes(f.region)
    checks.push({
      id: 'offering',
      ok,
      label: 'Size',
      detail: ok ? `${f.size} is sold in ${f.region}.` : `${f.size} is not sold in ${f.region} today.`,
      ...(ok ? {} : { fix: `Pick another size, or connect the account with a region where it is sold${f.sizeInfo.regions.length ? ` (${f.sizeInfo.regions.slice(0, 6).join(', ')})` : ''}.` }),
    })
  }

  if (!f.image) {
    checks.push({ id: 'image', ok: false, label: 'Operating system', detail: `Could not read the Ubuntu 24.04 image (${f.imageError ?? 'no answer'}).` })
  } else {
    const ok = f.image.status === 'available' && f.image.regions.includes(f.region)
    checks.push({
      id: 'image',
      ok,
      label: 'Operating system',
      detail: ok ? `Ubuntu 24.04 LTS (${f.image.slug}).` : `Ubuntu 24.04 is not offered in ${f.region}.`,
    })
  }

  const ok = checks.every((c) => c.ok)
  return { ok, checks, plan: ok && f.image ? { region: f.region, size: f.size, image: f.image.slug } : null, checkedAt: now.toISOString() }
}
