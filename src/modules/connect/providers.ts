import { config } from '../../config.js'

/**
 * docs/CONNECT_APPS.md §4 — every "Connect with X" that is a plain OAuth
 * authorization-code flow is one entry here. The engine (`oauth.ts`) and the
 * routes never name a provider; adding Slack or Notion is a new entry plus the
 * `target` that turns its tokens into the credential the existing connector reads.
 *
 * Nothing here imports a feature module, so the refresh helper can be called
 * from `pipelines/service.ts` without a cycle.
 */

export type ConnectProviderId = 'gitlab' | 'bitbucket' | 'slack' | 'jira' | 'notion' | 'clickup' | 'cloudflare' | 'digitalocean'

/**
 * What a finished connect creates. `git` = a git connection row; `data_source` =
 * a connector row (`dataSources`) of `connectorType`, the one its form creates;
 * `cloud_account` = a `cloud_accounts` row whose provider is this provider's id.
 */
export type ConnectTarget = 'git' | 'data_source' | 'cloud_account'

export interface ConnectProvider {
  id: ConnectProviderId
  label: string
  target: ConnectTarget
  /** `data_source` target: the connector type the row is created as */
  connectorType?: string
  /** the provider's web host when the registration names none */
  defaultHost: () => string
  /** a self-managed instance (GitLab) is named by the registration */
  hostConfigurable: boolean
  authorizeUrl: (host: string) => string
  tokenUrl: (host: string) => string
  /** empty = the provider takes its scopes from the registered app (Bitbucket) */
  scopes: string[]
  /**
   * The registration may carry its own scope list. For a provider that refuses the
   * whole sign-in when one requested scope is not selected on the registered client
   * (Cloudflare), so the list has to be able to follow the client.
   */
  scopesConfigurable?: boolean
  /** always requested, whatever the registration's own list says */
  requiredScopes?: string[]
  /** how `scope` is joined in the authorize URL — Slack wants commas */
  scopeSeparator?: string
  /** fixed extra authorize parameters (Atlassian's `audience` and `prompt`) */
  authorizeParams?: Record<string, string>
  /** token endpoint body: form (default) or JSON (Atlassian) */
  tokenBody?: 'form' | 'json'
  pkce: boolean
  /** how the client authenticates at the token endpoint */
  clientAuth: 'body' | 'basic'
  /**
   * Bitbucket uses the consumer's one callback URL and refuses a `redirect_uri` it
   * was not told about; GitLab requires it on every exchange, refresh included.
   */
  sendRedirectUri: boolean
  /** where an admin registers the application, for the setup card */
  registerUrl: (host: string) => string
  /** what to tick while registering it — shown beside the callback URL */
  registerHint: string
  /** the operator's registration from env, or null */
  env: () => { clientId: string; clientSecret: string; scopes?: string[] } | null
  /** `git` target: the API base the git driver should use for this host; null = the driver's default */
  apiBase?: (host: string) => string | null
  /**
   * Whether credentials it made depend on the registration after the connect —
   * true when they refresh through it. A Slack bot token does not expire, so
   * swapping or removing the registration strands nothing.
   */
  refreshes: boolean
}

const trim = (s: string) => s.replace(/\/+$/, '')

const envPair = (id?: string, secret?: string) => (id && secret ? { clientId: id, clientSecret: secret } : null)

export const CONNECT_PROVIDERS: Record<ConnectProviderId, ConnectProvider> = {
  gitlab: {
    id: 'gitlab',
    label: 'GitLab',
    target: 'git',
    defaultHost: () => trim(config.GITLAB_WEB_BASE),
    hostConfigurable: true,
    authorizeUrl: (host) => `${trim(host)}/oauth/authorize`,
    tokenUrl: (host) => `${trim(host)}/oauth/token`,
    // `api` is what webhooks, PR comments and commit statuses need; read_api cannot
    scopes: ['api'],
    pkce: true,
    clientAuth: 'body',
    sendRedirectUri: true,
    registerUrl: (host) => `${trim(host)}/-/user_settings/applications`,
    registerHint:
      'Create an application (for a whole instance: Admin area → Applications) with the redirect URI below, "Confidential" ticked, and the scope "api".',
    env: () => envPair(config.GITLAB_OAUTH_CLIENT_ID, config.GITLAB_OAUTH_CLIENT_SECRET),
    refreshes: true,
    apiBase: (host) => {
      const api = `${trim(host)}/api/v4`
      return api === trim(config.GITLAB_API_BASE) ? null : api
    },
  },
  bitbucket: {
    id: 'bitbucket',
    label: 'Bitbucket',
    target: 'git',
    defaultHost: () => trim(config.BITBUCKET_WEB_BASE),
    hostConfigurable: false,
    authorizeUrl: (host) => `${trim(host)}/site/oauth2/authorize`,
    tokenUrl: (host) => `${trim(host)}/site/oauth2/access_token`,
    scopes: [],
    pkce: false,
    clientAuth: 'basic',
    sendRedirectUri: false,
    registerUrl: (host) => `${trim(host)}/account/settings/`,
    registerHint:
      'In a Bitbucket workspace: Settings → OAuth consumers → Add consumer. Set the callback URL below, tick "This is a private consumer", and grant Account: Read, Repositories: Read, Pull requests: Write, Webhooks: Read and write.',
    env: () => envPair(config.BITBUCKET_OAUTH_CLIENT_ID, config.BITBUCKET_OAUTH_CLIENT_SECRET),
    apiBase: () => null,
    refreshes: true,
  },
  slack: {
    id: 'slack',
    label: 'Slack',
    target: 'data_source',
    connectorType: 'slack',
    defaultHost: () => trim(config.SLACK_WEB_BASE),
    hostConfigurable: false,
    authorizeUrl: (host) => `${trim(host)}/oauth/v2/authorize`,
    // the token endpoint is on the API host, which tests (and nothing else) override
    tokenUrl: () => `${trim(config.SLACK_API_BASE)}/oauth.v2.access`,
    // incoming-webhook = the installer picks the channel on Slack's own screen;
    // chat:write(.public) = the bot posts and replies in threads without being invited
    scopes: ['incoming-webhook', 'chat:write', 'chat:write.public'],
    scopeSeparator: ',',
    pkce: false,
    clientAuth: 'body',
    sendRedirectUri: true,
    registerUrl: () => 'https://api.slack.com/apps',
    registerHint:
      'Create New App → From scratch. Under OAuth & Permissions add the redirect URL below and the bot token scopes incoming-webhook, chat:write and chat:write.public. Turn on "Manage Distribution" if other Slack workspaces will connect. Copy the Client ID and Client Secret from Basic Information.',
    env: () => envPair(config.SLACK_OAUTH_CLIENT_ID, config.SLACK_OAUTH_CLIENT_SECRET),
    refreshes: false,
  },
  jira: {
    id: 'jira',
    label: 'Jira Cloud',
    target: 'data_source',
    connectorType: 'jira',
    // auth.atlassian.com; one app serves every Jira Cloud site the user can reach,
    // and the site is chosen after sign-in (accessible-resources). Data Center has
    // no OAuth here — its form keeps the personal access token.
    defaultHost: () => trim(config.ATLASSIAN_AUTH_BASE),
    hostConfigurable: false,
    authorizeUrl: (host) => `${trim(host)}/authorize`,
    tokenUrl: (host) => `${trim(host)}/oauth/token`,
    // offline_access = a refresh token; access tokens live one hour
    scopes: ['read:jira-work', 'write:jira-work', 'read:jira-user', 'offline_access'],
    authorizeParams: { audience: 'api.atlassian.com', prompt: 'consent' },
    tokenBody: 'json',
    pkce: false,
    clientAuth: 'body',
    sendRedirectUri: true,
    registerUrl: () => 'https://developer.atlassian.com/console/myapps/',
    registerHint:
      'Create → OAuth 2.0 integration. Under Permissions add Jira API with read:jira-work, write:jira-work and read:jira-user. Under Authorization set the callback URL below. Copy the Client ID and Secret from Settings. To let people outside your Atlassian organization connect, set Distribution to "Sharing".',
    env: () => envPair(config.JIRA_OAUTH_CLIENT_ID, config.JIRA_OAUTH_CLIENT_SECRET),
    refreshes: true,
  },
  notion: {
    id: 'notion',
    label: 'Notion',
    target: 'data_source',
    connectorType: 'notion',
    defaultHost: () => trim(config.NOTION_OAUTH_BASE),
    hostConfigurable: false,
    authorizeUrl: (host) => `${trim(host)}/v1/oauth/authorize`,
    tokenUrl: (host) => `${trim(host)}/v1/oauth/token`,
    // a public integration has no scopes: the person picks the pages it may reach on
    // Notion's consent screen, and capabilities are set on the integration itself
    scopes: [],
    authorizeParams: { owner: 'user' },
    tokenBody: 'json',
    pkce: false,
    clientAuth: 'basic',
    sendRedirectUri: true,
    registerUrl: () => 'https://www.notion.so/profile/integrations',
    registerHint:
      'New integration → type Public. Capabilities: Read content, Update content, Insert content, Read comments, Insert comments, Read user information without email. Add the redirect URI below, then copy the OAuth client ID and secret.',
    env: () => envPair(config.NOTION_OAUTH_CLIENT_ID, config.NOTION_OAUTH_CLIENT_SECRET),
    // Notion may or may not issue a refresh token; the guard counts only credentials that hold one
    refreshes: true,
  },
  clickup: {
    id: 'clickup',
    label: 'ClickUp',
    target: 'data_source',
    connectorType: 'clickup',
    defaultHost: () => trim(config.CLICKUP_WEB_BASE),
    hostConfigurable: false,
    authorizeUrl: (host) => `${trim(host)}/api`,
    tokenUrl: () => `${trim(config.CLICKUP_API_BASE)}/oauth/token`,
    // ClickUp has no scopes: the person ticks the workspaces the app may reach
    scopes: [],
    tokenBody: 'json',
    pkce: false,
    clientAuth: 'body',
    sendRedirectUri: true,
    registerUrl: (host) => `${trim(host)}/settings/apps`,
    registerHint:
      'As a ClickUp workspace owner or admin: Settings → Apps → Create new app. Set the redirect URL below, then copy the Client ID and Client Secret.',
    env: () => envPair(config.CLICKUP_OAUTH_CLIENT_ID, config.CLICKUP_OAUTH_CLIENT_SECRET),
    // tokens do not expire today ("subject to change"); the guard counts only credentials holding a refresh token
    refreshes: true,
  },
  cloudflare: {
    id: 'cloudflare',
    label: 'Cloudflare',
    target: 'cloud_account',
    defaultHost: () => trim(config.CLOUDFLARE_WEB_BASE),
    hostConfigurable: false,
    authorizeUrl: (host) => `${trim(host)}/oauth2/auth`,
    tokenUrl: (host) => `${trim(host)}/oauth2/token`,
    // Requested scopes must be selected on the OAuth client, by the ids Cloudflare's
    // `GET /oauth/scopes` lists. Only ids seen in published integrations are defaults;
    // the rest (cache purge, WAF, SSL, Workers) an owner adds to the registration.
    scopes: ['account-settings.read', 'zone.read', 'dns.read', 'dns.write', 'analytics.read', 'offline_access'],
    scopesConfigurable: true,
    // a refresh token; access tokens live hours
    requiredScopes: ['offline_access'],
    pkce: true,
    clientAuth: 'body',
    sendRedirectUri: true,
    registerUrl: (host) => `${trim(host)}/?to=/:account/oauth-clients`,
    registerHint:
      'As an account administrator: Manage Account → OAuth clients → Create client. Response type Code; grant types Authorization Code and Refresh Token; token authentication method Client Secret POST; add the redirect URL below. Select the scopes Account Settings Read, Zone Read, DNS Read, DNS Write and Analytics Read, plus any others you want Ibrahim to use. A new client works only for members of your own Cloudflare account until you make it public, which Cloudflare does not let you undo.',
    env: () => {
      const pair = envPair(config.CLOUDFLARE_OAUTH_CLIENT_ID, config.CLOUDFLARE_OAUTH_CLIENT_SECRET)
      const scopes = (config.CLOUDFLARE_OAUTH_SCOPES ?? '').split(/[\s,]+/).filter(Boolean)
      return pair && scopes.length > 0 ? { ...pair, scopes } : pair
    },
    refreshes: true,
  },
  digitalocean: {
    id: 'digitalocean',
    label: 'DigitalOcean',
    target: 'cloud_account',
    defaultHost: () => trim(config.DIGITALOCEAN_WEB_BASE),
    hostConfigurable: false,
    authorizeUrl: (host) => `${trim(host)}/v1/oauth/authorize`,
    tokenUrl: (host) => `${trim(host)}/v1/oauth/token`,
    // Inventory, cost and Kubernetes reads need nothing more. `write` lets the grant
    // change things, so it is the owner's choice (registration or env), never the default.
    scopes: ['read'],
    scopesConfigurable: true,
    // one team per grant: the person picks it on DigitalOcean's consent screen
    pkce: true,
    clientAuth: 'body',
    sendRedirectUri: true,
    registerUrl: (host) => `${trim(host)}/account/api/applications`,
    registerHint:
      'API → OAuth Applications → Register OAuth Application. Set the callback URL below, then copy the Client ID and Client Secret. The scope list defaults to read; add write only if connected accounts should be able to change things.',
    env: () => {
      const pair = envPair(config.DIGITALOCEAN_OAUTH_CLIENT_ID, config.DIGITALOCEAN_OAUTH_CLIENT_SECRET)
      const scopes = (config.DIGITALOCEAN_OAUTH_SCOPES ?? '').split(/[\s,]+/).filter(Boolean)
      return pair && scopes.length > 0 ? { ...pair, scopes } : pair
    },
    // access tokens live 30 days; each refresh token works once
    refreshes: true,
  },
}

export function connectProvider(id: string): ConnectProvider | null {
  return (CONNECT_PROVIDERS as Record<string, ConnectProvider>)[id] ?? null
}

export const connectCallbackUrl = (id: ConnectProviderId): string => `${trim(config.PUBLIC_URL)}/api/v1/connect/${id}/callback`
