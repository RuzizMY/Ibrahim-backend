import type { DatabaseEngine } from './protocol.js'

/**
 * What each database engine IS, for both places one can run (a Fleet Agent host and a
 * Kubernetes cluster). Pure — no database, no vault — so the drivers, the attach rule and
 * the tests all read one table.
 */

export interface EngineMeta {
  label: string
  blurb: string
  port: number
  secondaryPort?: number
  /** the account the generated password belongs to */
  username: (name: string) => string
  /** engines with no database to name (Redis, Elasticsearch) say so */
  hasDatabase: boolean
  minMemoryMb?: number
  defaultMemoryMb?: number
}

export const ENGINE_META: Record<DatabaseEngine, EngineMeta> = {
  postgres: { label: 'PostgreSQL', blurb: 'Relational database. The usual choice for an application.', port: 5432, username: () => 'postgres', hasDatabase: true },
  mysql: { label: 'MySQL', blurb: 'Relational database, common with PHP and WordPress.', port: 3306, username: () => 'app', hasDatabase: true },
  mariadb: { label: 'MariaDB', blurb: 'MySQL-compatible relational database.', port: 3306, username: () => 'app', hasDatabase: true },
  mongodb: { label: 'MongoDB', blurb: 'Document database.', port: 27017, username: () => 'root', hasDatabase: false },
  redis: { label: 'Redis', blurb: 'In-memory key-value store for caches, queues and sessions.', port: 6379, username: () => 'default', hasDatabase: false },
  elasticsearch: {
    label: 'Elasticsearch',
    blurb: 'Search and log analytics. One node, password on. Needs at least 1 GB of memory.',
    port: 9200,
    username: () => 'elastic',
    hasDatabase: false,
    minMemoryMb: 1024,
    defaultMemoryMb: 2048,
  },
  clickhouse: {
    label: 'ClickHouse',
    blurb: 'Column store for analytics over large tables. HTTP and native ports.',
    port: 8123,
    secondaryPort: 9000,
    username: () => 'app',
    hasDatabase: true,
  },
}

export const databaseName = (name: string): string => name.replace(/-/g, '_')

export interface ConnectionRow {
  engine: string
  name: string
  port: number
  secondaryPort: number | null
  username: string
  database: string
}

/** Connection strings, per engine. `host` is where the caller says the client runs. */
export function connectionUrls(row: ConnectionRow, password: string, host: string, internal: boolean) {
  const meta = ENGINE_META[row.engine as DatabaseEngine]
  const u = encodeURIComponent(row.username)
  const p = encodeURIComponent(password)
  const port = internal ? meta.port : row.port
  const second = internal ? meta.secondaryPort : row.secondaryPort
  switch (row.engine as DatabaseEngine) {
    case 'postgres':
      return [{ label: 'PostgreSQL', url: `postgresql://${u}:${p}@${host}:${port}/${row.database}` }]
    case 'mysql':
    case 'mariadb':
      return [{ label: meta.label, url: `mysql://${u}:${p}@${host}:${port}/${row.database}` }]
    case 'mongodb':
      return [{ label: 'MongoDB', url: `mongodb://${u}:${p}@${host}:${port}/?authSource=admin` }]
    case 'redis':
      return [{ label: 'Redis', url: `redis://${u}:${p}@${host}:${port}/0` }]
    case 'elasticsearch':
      return [{ label: 'Elasticsearch (HTTP)', url: `http://${u}:${p}@${host}:${port}` }]
    case 'clickhouse':
      return [
        { label: 'ClickHouse (HTTP)', url: `http://${u}:${p}@${host}:${port}/?database=${row.database}` },
        { label: 'ClickHouse (native)', url: `clickhouse://${u}:${p}@${host}:${second}/${row.database}` },
      ]
  }
}

