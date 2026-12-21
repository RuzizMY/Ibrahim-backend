import { loadSource, loadSourceSecrets, type DataSourceRow } from '../data-sources/service.js'
import { clickupProvider } from './clickup/provider.js'
import { jiraProvider } from './jira/provider.js'
import { notionProvider } from './notion/provider.js'
import { isTrackerType, TrackerError, type TrackerConn, type TrackerKind, type TrackerProvider } from './provider.js'

/** TRACKER_SYNC.md §9 — the one place a connector type picks its provider. */
const PROVIDERS: Record<TrackerKind, TrackerProvider<any>> = {
  jira: jiraProvider,
  notion: notionProvider,
  clickup: clickupProvider,
}

export function providerFor(kind: TrackerKind): TrackerProvider<unknown> {
  return PROVIDERS[kind]
}

export interface LoadedTracker {
  row: DataSourceRow
  kind: TrackerKind
  provider: TrackerProvider<unknown>
  conn: TrackerConn
}

/**
 * A workspace-scoped tracker connector, or a refusal. Any other connector type is
 * refused by name: an id pointing at a Postgres connection must not get as far as
 * a provider that would read its config as a tracker's.
 */
export async function loadTracker(workspaceId: string, connectorId: string): Promise<LoadedTracker> {
  const row = await loadSource(workspaceId, connectorId)
  if (!isTrackerType(row.type)) {
    throw new TrackerError('not_a_tracker', `Connector "${row.name}" is a ${row.type} connection, not an issue tracker`)
  }
  const secrets = await loadSourceSecrets(row.id)
  return {
    row,
    kind: row.type,
    provider: providerFor(row.type),
    conn: { workspaceId, connectorId: row.id, config: row.config as Record<string, string>, secrets },
  }
}
