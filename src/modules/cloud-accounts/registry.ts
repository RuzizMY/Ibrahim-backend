import { z } from 'zod'

/**
 * §14.2 cloud-account provider registry. Each provider declares a strict config
 * schema (non-secret fields only — spec: config values are strings) plus the set
 * of secret keys stored in the vault. Secret material never appears here.
 */

export const PROVIDERS = ['aws', 'gcp', 'azure', 'digitalocean', 'linode', 'hetzner', 'vultr', 'cloudflare'] as const
export type Provider = (typeof PROVIDERS)[number]

export interface ProviderSpec {
  /** strict zod object over non-secret config; output is Record<string,string> */
  config: z.ZodType<Record<string, string>, z.ZodTypeDef, unknown>
  /** every secret key the provider accepts (write keys validated against this) */
  secretKeys: readonly string[]
  /** subset of secretKeys required for the credentials to be usable */
  requiredSecrets: readonly string[]
  /** per-key value validators (e.g. gcp serviceAccountJson must parse as JSON) */
  secretValidators?: Record<string, (value: string) => void>
}

const emptyConfig = z.object({}).strict().transform(() => ({}) as Record<string, string>)

function jsonSecret(value: string): void {
  try {
    const parsed = JSON.parse(value)
    if (parsed === null || typeof parsed !== 'object') throw new Error('not an object')
  } catch {
    throw new Error('must be a valid JSON object')
  }
}

export const REGISTRY: Record<Provider, ProviderSpec> = {
  aws: {
    // Two auth modes: (A) cross-account role — set roleArn (+ optional externalId),
    // the platform's ambient identity assumes it, no static keys needed; or
    // (B) static IAM user keys — accessKeyId + secretAccessKey. Keys + roleArn
    // together = assume the role using those keys as the base.
    config: z
      .object({
        region: z.string().min(1),
        roleArn: z.string().min(1).optional(),
        externalId: z.string().min(1).optional(),
        // set by Connect AWS (connect/aws.ts) only — refused from the form
        awsAccountId: z.string().regex(/^\d{12}$/).optional(),
        connectedVia: z.literal('cloudformation').optional(),
      })
      .strict() as unknown as ProviderSpec['config'],
    secretKeys: ['accessKeyId', 'secretAccessKey', 'sessionToken'],
    // required set is mode-dependent (role vs static) — enforced at credential
    // resolution, not as fixed required keys
    requiredSecrets: [],
  },
  gcp: {
    config: z
      .object({ projectId: z.string().min(1) })
      .strict() as unknown as ProviderSpec['config'],
    secretKeys: ['serviceAccountJson'],
    requiredSecrets: ['serviceAccountJson'],
    secretValidators: { serviceAccountJson: jsonSecret },
  },
  azure: {
    config: z
      .object({ subscriptionId: z.string().min(1) })
      .strict() as unknown as ProviderSpec['config'],
    secretKeys: ['tenantId', 'clientId', 'clientSecret'],
    requiredSecrets: ['tenantId', 'clientId', 'clientSecret'],
  },
  digitalocean: {
    config: z
      .object({
        // set by Connect with DigitalOcean only — the routes refuse connectedVia from a caller
        teamUuid: z.string().optional(),
        teamName: z.string().optional(),
        connectedVia: z.literal('oauth').optional(),
      })
      .strict() as unknown as ProviderSpec['config'],
    secretKeys: ['token'],
    requiredSecrets: ['token'],
  },
  linode: {
    config: emptyConfig,
    secretKeys: ['token'],
    requiredSecrets: ['token'],
  },
  // docs/BARE_HOST.md C2 — token clouds; a provisioning account adds `region` + `provisioning`
  // through /cloud-servers, never through this schema
  hetzner: {
    config: emptyConfig,
    secretKeys: ['token'],
    requiredSecrets: ['token'],
  },
  vultr: {
    config: emptyConfig,
    secretKeys: ['token'],
    requiredSecrets: ['token'],
  },
  cloudflare: {
    config: z
      .object({
        accountId: z.string().min(1),
        // set by the connect flow only — the routes refuse them from a caller
        accountName: z.string().optional(),
        connectedVia: z.literal('oauth').optional(),
      })
      .strict() as unknown as ProviderSpec['config'],
    secretKeys: ['apiToken'],
    requiredSecrets: ['apiToken'],
  },
}

export function providerSpec(provider: string): ProviderSpec | undefined {
  return REGISTRY[provider as Provider]
}

export function isProvider(v: string): v is Provider {
  return (PROVIDERS as readonly string[]).includes(v)
}
