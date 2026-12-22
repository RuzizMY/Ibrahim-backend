/**
 * docs/ANALYTICS.md R3 — joining what real users ran to what Ibrahim deployed.
 *
 * RUM's `app.version` is whatever the page's snippet said (`data-version`); a deployment's
 * `version` is the release's version string (the 12-char sha unless a tag named one). They
 * meet when the customer stamps the snippet with the release they deployed — the install
 * page says how. Pure, so every rule is unit tested without a database or Elasticsearch.
 *
 * A match is never a guess: equal strings, or two commit shas where one is a prefix of the
 * other (≥ 7 hex characters — git's own short-sha floor). Anything else stays unmatched and
 * is shown as "seen by real users, not deployed through Ibrahim".
 */

export type DeploySlot = 'dev' | 'staging' | 'production'

/**
 * RUM's environment is free text; a deployment's is a slot. Map the common spellings and
 * refuse to guess the rest — an unmapped environment filters deployments by nothing.
 */
export function rumEnvToSlot(env: string | undefined | null): DeploySlot | null {
  if (!env) return null
  const e = env.trim().toLowerCase()
  if (['production', 'prod', 'live', 'prd'].includes(e)) return 'production'
  if (['staging', 'stage', 'stg', 'preprod', 'pre-production', 'uat'].includes(e)) return 'staging'
  if (['dev', 'development', 'develop'].includes(e)) return 'dev'
  return null
}

const SHA = /^[0-9a-f]{7,40}$/i

export function versionMatches(rumVersion: string, dep: { version: string; commitSha: string }): boolean {
  const v = rumVersion.trim()
  if (!v) return false
  if (v === dep.version) return true
  const lv = v.toLowerCase()
  for (const candidate of [dep.commitSha, dep.version]) {
    const c = candidate.trim().toLowerCase()
    if (SHA.test(lv) && SHA.test(c) && (c.startsWith(lv) || lv.startsWith(c))) return true
  }
  return false
}

export interface DeployRowLite {
  id: string
  version: string
  commitSha: string
  environment: string
  status: string
  releaseId: string | null
  /** when it went live: finishedAt ?? startedAt ?? createdAt */
  at: string
}

export interface RumVersionSeen {
  version: string
  firstSeen: string
  sessions: number
}

export interface CorrelatedVersion extends RumVersionSeen {
  deploymentId: string | null
  deployedAt: string | null
  environment: string | null
  releaseId: string | null
  /** first seen by a real user minus deployed — negative means seen BEFORE the deploy finished */
  lagMs: number | null
}

/** A version seen up to this long before its deployment "finished" still belongs to it. */
const EARLY_GRACE_MS = 10 * 60_000

/**
 * For each version real users ran, the deployment that put it there: among the matching
 * deployments, the latest one live by the time the version was first seen (with a grace for
 * a rollout still finishing), else the earliest one after it. Failed and rolled-back
 * deployments still count — "it reached users and then failed" is exactly what this is for.
 */
export function correlateVersions(versions: RumVersionSeen[], deploys: DeployRowLite[]): CorrelatedVersion[] {
  return versions.map((v) => {
    const seen = Date.parse(v.firstSeen)
    const matching = deploys.filter((d) => versionMatches(v.version, d)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    const before = matching.filter((d) => Date.parse(d.at) <= seen + EARLY_GRACE_MS)
    const dep = before.length ? before[before.length - 1]! : (matching[0] ?? null)
    return {
      ...v,
      deploymentId: dep?.id ?? null,
      deployedAt: dep?.at ?? null,
      environment: dep?.environment ?? null,
      releaseId: dep?.releaseId ?? null,
      lagMs: dep && Number.isFinite(seen) ? seen - Date.parse(dep.at) : null,
    }
  })
}

export interface DeployMarker extends DeployRowLite {
  /** the RUM version this deployment matched, when real users ran it in the window */
  rumVersion: string | null
}

/** Deployments inside [fromMs, toMs], newest last, each saying whether users ran it. */
export function deployMarkers(deploys: DeployRowLite[], versions: RumVersionSeen[], fromMs: number, toMs: number): DeployMarker[] {
  return deploys
    .filter((d) => {
      const t = Date.parse(d.at)
      return t >= fromMs && t <= toMs
    })
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    .map((d) => ({ ...d, rumVersion: versions.find((v) => versionMatches(v.version, d))?.version ?? null }))
}
