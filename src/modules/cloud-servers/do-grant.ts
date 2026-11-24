import { serverPrices } from '../capacity/prices.js'

/**
 * docs/PLAN.md §7A N4 — the grant a customer gives us to create Droplets in their
 * DigitalOcean team, and how far it reaches.
 *
 * DigitalOcean scopes a token per RESOURCE TYPE, never per resource: a token that may
 * create a Droplet may delete every Droplet in the team. That cannot be narrowed on
 * their side (NORTH_STAR "Provider access matrix"), so it is narrowed on ours and said
 * out loud on the connect screen:
 *
 *   - connecting asks the customer to acknowledge the token's reach, and recommends a
 *     DigitalOcean team that holds only what Ibrahim runs;
 *   - everything Ibrahim creates carries `ibrahim:managed` and `ibrahim:workspace:<id>`
 *     tags, and nothing is deleted unless a fresh read shows BOTH tags on it;
 *   - every create and delete is still an approval with an audit row (N2).
 *
 * DigitalOcean tags are names, not key/value pairs, so a value rides in the name
 * (`ibrahim:app:<uuid>`). A tag may hold letters, digits, `_`, `-` and `:`.
 */

export const DO_MANAGED_TAG = 'ibrahim:managed'
export const doWorkspaceTag = (workspaceId: string) => `ibrahim:workspace:${workspaceId}`
export const doServerTag = (serverId: string) => `ibrahim:server:${serverId}`
export const doAppTag = (appId: string) => `ibrahim:app:${appId}`
export const doEnvTag = (envId: string) => `ibrahim:env:${envId}`

/** Ubuntu 24.04 LTS — DigitalOcean's public image slug, resolved per region at preflight. */
export const DO_UBUNTU_IMAGE = 'ubuntu-24-04-x64'

/** Regions offered on the connect screen (the catalog prices Droplets the same in all). */
export const DO_REGIONS = ['nyc1', 'nyc3', 'sfo2', 'sfo3', 'tor1', 'atl1', 'lon1', 'ams3', 'fra1', 'blr1', 'sgp1', 'syd1'] as const

/**
 * The custom scopes the token needs. Reads back the preflight and the Test; the three
 * writes are proven only by the first approved create — DigitalOcean has no dry run.
 */
export const DO_TOKEN_SCOPES = {
  read: ['account:read', 'droplet:read', 'firewall:read', 'tag:read', 'sizes:read', 'image:read', 'regions:read'],
  write: ['droplet:create', 'droplet:delete', 'firewall:create', 'firewall:delete', 'tag:create'],
} as const

/** Droplet sizes the catalog prices — the only sizes a request may name. */
export const dropletSizeAllowed = (slug: string): boolean =>
  serverPrices().some((p) => p.provider === 'digitalocean' && p.name === slug && p.hourlyUsd !== null)

/** A Droplet id is a positive integer. */
export const DROPLET_ID = /^[1-9][0-9]{0,18}$/

/**
 * Tags → the record the shared code reads (`ibrahim:app` → uuid). A tag that carries no
 * value (`ibrahim:managed`) maps to `'true'`, the AWS spelling of the same fact.
 */
export function tagsToRecord(tags: string[], name: string): Record<string, string> {
  const out: Record<string, string> = { Name: name }
  for (const t of tags) {
    if (t === DO_MANAGED_TAG) out[DO_MANAGED_TAG] = 'true'
    const m = /^(ibrahim:(?:workspace|server|app|env)):(.+)$/.exec(t)
    if (m) out[m[1]!] = m[2]!
  }
  return out
}

/** Only a Droplet carrying both tags is ours to change — read fresh before every delete. */
export const isOursOnDo = (tags: string[], workspaceId: string): boolean =>
  tags.includes(DO_MANAGED_TAG) && tags.includes(doWorkspaceTag(workspaceId))
