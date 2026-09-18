import { z } from 'zod'

/**
 * Connector type registry (§5.1). Config schemas must match frontend
 * `DEFAULT_FORMS` exactly — non-secret fields only; secret fields are declared
 * separately and stored in the vault. All config values normalize to strings
 * (spec: `config: Record<string, string>`).
 */

export type ConnectorCategory = 'data' | 'notification' | 'git' | 'integration'

const str = (dflt = '') => z.string().default(dflt)
/** boolean-ish field normalized to 'true' | 'false' */
const boolStr = (dflt: 'true' | 'false') =>
  z
    .union([z.boolean(), z.enum(['true', 'false'])])
    .default(dflt)
    .transform(String)
const portStr = (dflt: string) =>
  z
    .union([z.string().regex(/^\d+$/, 'port must be numeric'), z.number().int()])
    .default(dflt)
    .transform(String)

export interface ConnectorSpec {
  category: ConnectorCategory
  config: z.ZodType<Record<string, string>, z.ZodTypeDef, unknown>
  secretKeys: readonly string[]
  /** drivers land in later plans for extensible types */
  hasDriver: boolean
}

/** open config for registered-but-driverless types (slack etc. — drivers in later plans) */
const passthroughConfig = z.record(z.string()).default({})

export const CONNECTOR_REGISTRY: Record<string, ConnectorSpec> = {
  elasticsearch: {
    category: 'data',
    config: z
      .object({
        url: z.string().url(),
        username: str(),
        indexPrefix: str(),
        sslVerify: boolStr('true'),
      })
      .strict(),
    secretKeys: ['password', 'apiKey'],
    hasDriver: true,
  },
  postgresql: {
    category: 'data',
    config: z
      .object({
        host: z.string().min(1),
        port: portStr('5432'),
        database: z.string().min(1),
        username: z.string().min(1),
        sslMode: z.enum(['disable', 'allow', 'prefer', 'require', 'verify-full']).default('prefer'),
      })
      .strict(),
    secretKeys: ['password'],
    hasDriver: true,
  },
  mysql: {
    category: 'data',
    config: z
      .object({
        host: z.string().min(1),
        port: portStr('3306'),
        database: z.string().min(1),
        username: z.string().min(1),
        ssl: boolStr('false'),
      })
      .strict(),
    secretKeys: ['password'],
    hasDriver: true,
  },
  mongodb: {
    category: 'data',
    config: z
      .object({
        database: z.string().min(1),
        authSource: str('admin'),
        username: str(),
        ssl: boolStr('false'),
      })
      .strict(),
    secretKeys: ['uri', 'password'],
    hasDriver: true,
  },
  bearer: {
    category: 'data',
    config: z
      .object({
        name: str(),
        baseUrl: z.string().url(),
        headerName: str('Authorization'),
        prefix: str('Bearer'),
      })
      .strict(),
    secretKeys: ['token'],
    hasDriver: true,
  },
  aws_s3: {
    category: 'data',
    config: z
      .object({
        bucket: z.string().min(1),
        region: str('us-east-1'),
        prefix: str(),
        endpoint: str(),
        forcePathStyle: boolStr('false'),
      })
      .strict(),
    secretKeys: ['accessKeyId', 'secretAccessKey', 'sessionToken'],
    hasDriver: false,
  },
  cloudflare_r2: {
    category: 'data',
    config: z
      .object({
        accountId: z.string().min(1),
        bucket: z.string().min(1),
        prefix: str(),
        endpoint: str(),
      })
      .strict(),
    secretKeys: ['accessKeyId', 'secretAccessKey'],
    hasDriver: false,
  },
  minio: {
    category: 'data',
    config: z
      .object({
        endpoint: z.string().url(),
        bucket: z.string().min(1),
        region: str('us-east-1'),
        prefix: str(),
        forcePathStyle: boolStr('true'),
      })
      .strict(),
    secretKeys: ['accessKeyId', 'secretAccessKey'],
    hasDriver: false,
  },
  supabase: {
    category: 'data',
    config: z
      .object({
        projectUrl: z.string().url(),
        storageBucket: str(),
        schema: str('public'),
      })
      .strict(),
    secretKeys: ['anonKey', 'serviceRoleKey', 'databaseUrl', 'password'],
    hasDriver: false,
  },
  /**
   * Google Drive / Sheets as a dataset source. The credential is a
   * service-account key: no OAuth redirect, no refresh token, and a token can
   * be minted on a schedule with nobody there to consent — consent was the file
   * being shared with `clientEmail`, once, by a human. `clientEmail` is config
   * rather than a secret because it is the address a user has to share TO, so
   * hiding it would hide the setup step.
   */
  google_drive: {
    category: 'data',
    config: z
      .object({
        clientEmail: str(),
        projectId: str(),
        /** optional: the folder the file picker starts in */
        folderId: str(),
      })
      .strict(),
    secretKeys: ['serviceAccountJson'],
    hasDriver: true,
  },
  telegram: {
    category: 'notification',
    config: z
      .object({
        chatId: str(),
        parseMode: z.enum(['HTML', 'MarkdownV2', 'none']).default('HTML'),
        webhookUrl: str(),
      })
      .strict(),
    // `webhookSecretToken` is the value passed to Telegram's setWebhook
    // `secret_token`; PLAN_10 Phase 8 verifies the header it echoes back
    secretKeys: ['botToken', 'webhookSecretToken'],
    hasDriver: true,
  },
  email_smtp: {
    category: 'notification',
    config: z
      .object({
        host: z.string().min(1),
        port: portStr('587'),
        username: str(),
        /** implicit TLS (port 465). false = plain + STARTTLS upgrade */
        secure: boolStr('false'),
        rejectUnauthorized: boolStr('true'),
        fromEmail: z.string().email(),
        fromName: str(),
        /** default recipients, comma-separated — overridable per send */
        toEmail: str(),
      })
      .strict(),
    secretKeys: ['password'],
    hasDriver: true,
  },
  resend: {
    category: 'notification',
    config: z
      .object({
        fromEmail: z.string().email(),
        fromName: str(),
        toEmail: str(),
        replyTo: str(),
      })
      .strict(),
    secretKeys: ['apiKey'],
    hasDriver: true,
  },
  // extensible types (§5.1) — accepted by CRUD now, drivers in later plans
  // `signingSecret` authenticates Slack's inbound events (PLAN_10 Phase 8)
  slack: { category: 'notification', config: passthroughConfig, secretKeys: ['webhookUrl', 'botToken', 'signingSecret'], hasDriver: false },
  pagerduty: { category: 'notification', config: passthroughConfig, secretKeys: ['routingKey'], hasDriver: false },
  github: { category: 'git', config: passthroughConfig, secretKeys: ['token'], hasDriver: false },
  gitlab: { category: 'git', config: passthroughConfig, secretKeys: ['token'], hasDriver: false },
  bitbucket: { category: 'git', config: passthroughConfig, secretKeys: ['token', 'appPassword'], hasDriver: false },
  // §18.1 third-party connections (plan 14 task 3) — config-only for now; deep
  // drivers land as channels/features need them
  stripe: { category: 'integration', config: passthroughConfig, secretKeys: ['apiKey', 'webhookSecret'], hasDriver: false },
  apache_fineract: {
    category: 'integration',
    config: z
      .object({
        baseUrl: z.string().url(),
        tenantId: str('default'),
        apiBasePath: str('/fineract-provider/api/v1'),
        authMode: z.enum(['basic', 'oauth2', 'bearer']).default('basic'),
      })
      .strict(),
    secretKeys: ['username', 'password', 'clientId', 'clientSecret', 'accessToken'],
    hasDriver: false,
  },
  twilio: { category: 'notification', config: passthroughConfig, secretKeys: ['accountSid', 'authToken'], hasDriver: false },
  sendgrid: { category: 'notification', config: passthroughConfig, secretKeys: ['apiKey'], hasDriver: false },
  salesforce: { category: 'integration', config: passthroughConfig, secretKeys: ['clientId', 'clientSecret', 'refreshToken'], hasDriver: false },
  // `appSecret` is the Meta app secret behind X-Hub-Signature-256 (PLAN_10 Phase 8)
  whatsapp: { category: 'notification', config: passthroughConfig, secretKeys: ['accessToken', 'phoneNumberId', 'appSecret'], hasDriver: false },
  // PLAN_10 Phase 3 — Microsoft Teams incoming webhook (support channels + notifications)
  // `securityToken` is the outgoing-webhook HMAC key Teams issues (PLAN_10 Phase 8)
  teams: { category: 'notification', config: passthroughConfig, secretKeys: ['webhookUrl', 'securityToken'], hasDriver: false },
}

export type ConnectorType = keyof typeof CONNECTOR_REGISTRY

export const CONNECTOR_TYPES = Object.keys(CONNECTOR_REGISTRY) as ConnectorType[]

export function connectorSpec(type: string): ConnectorSpec | null {
  return CONNECTOR_REGISTRY[type] ?? null
}
