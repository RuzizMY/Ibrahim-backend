import type { DatabaseEngine } from '../infra/protocol.js'
import { serviceHost, workloadName } from '../k8s/database-manifests.js'

/** Whether an application can reach a database, and at which address. Pure. */

export interface AttachRow {
  name: string
  port: number
  access: string
  nodeId: string | null
  clusterId: string | null
  namespace: string | null
}

/** The variable a framework reads without being told, per engine. */
export const DEFAULT_ENV_KEY: Record<DatabaseEngine, string> = {
  postgres: 'DATABASE_URL',
  mysql: 'DATABASE_URL',
  mariadb: 'DATABASE_URL',
  mongodb: 'MONGODB_URI',
  redis: 'REDIS_URL',
  elasticsearch: 'ELASTICSEARCH_URL',
  clickhouse: 'CLICKHOUSE_URL',
}

export interface AttachPlan {
  reachable: boolean
  /** why not, in a sentence — or null */
  reason: string | null
  /** the host the app will be given; never the password */
  host: string | null
  port: number | null
  /** true when the ports are the engine's own (inside a cluster or a Docker network) */
  internal: boolean
  /** something true the reader should know before pressing the button */
  note: string | null
}

export interface AppPlacement {
  targetType: string | null
  targetId: string | null
  /** the Fleet Agent node an `agent` target deploys onto */
  nodeId: string | null
  /** clusters registered from this deploy target */
  clusterIds: string[]
  namespace: string | null
  runtime: string
}

const refuse = (reason: string): AttachPlan => ({ reachable: false, reason, host: null, port: null, internal: false, note: null })

/**
 * Can this application's environment reach this database, and at what address? Pure —
 * every row it needs is passed in. A refusal names the place the database is reachable
 * from, because "cannot connect" after a deploy is the failure this exists to prevent.
 */
export function planAttach(
  row: AttachRow,
  place: { nodeName?: string | null; publicAddress?: string | null; clusterName?: string | null },
  app: AppPlacement,
): AttachPlan {
  if (!app.targetType) return refuse('This environment has no server chosen yet. Pick where it runs first (Settings → Environments).')

  if (row.clusterId) {
    const cluster = place.clusterName ?? 'its cluster'
    if (app.targetType !== 'kubernetes') return refuse(`This database is reachable only from inside ${cluster}. This environment runs somewhere else.`)
    const known = app.clusterIds.length > 0
    if (known && !app.clusterIds.includes(row.clusterId)) return refuse(`This database is reachable only from inside ${cluster}. This environment deploys to a different cluster.`)
    const sameNamespace = Boolean(app.namespace) && app.namespace === row.namespace
    return {
      reachable: true,
      reason: null,
      host: sameNamespace ? workloadName(row.name) : serviceHost(row.name, row.namespace!),
      port: null,
      internal: true,
      note: known ? null : `Ibrahim cannot tell which cluster this environment deploys to. The address works only if it is ${cluster}.`,
    }
  }

  const server = place.nodeName ?? 'its server'
  const outside: AttachPlan | null =
    row.access === 'public' && place.publicAddress
      ? { reachable: true, reason: null, host: place.publicAddress, port: row.port, internal: false, note: 'This goes over the network without encryption.' }
      : null
  const sameServer = app.targetType === 'agent' && Boolean(app.nodeId) && app.nodeId === row.nodeId
  if (!sameServer) {
    return (
      outside ??
      refuse(
        row.access === 'public'
          ? `${server} has no public address on record, so there is no address to give an app that runs elsewhere.`
          : `This database is reachable only from ${server}. This environment runs somewhere else.`,
      )
    )
  }
  if (app.runtime === 'container') {
    // a container has its own loopback: the host's 127.0.0.1 is not reachable from inside it
    return (
      outside ??
      refuse(
        `This environment runs as a container on ${server}, and a container cannot reach the server's own 127.0.0.1. ` +
          'Start the app container on the Docker network "ibrahim" and use the database name as the host, or create the database reachable from every network.',
      )
    )
  }
  return { reachable: true, reason: null, host: '127.0.0.1', port: row.port, internal: false, note: null }
}

