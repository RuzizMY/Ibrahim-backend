import { telemetryWriter } from '../telemetry-store/index.js'

// the store's boot + health hooks, kept at their historical address for server/worker/readyz
export { bootstrapEventStore, pingEventStore } from '../telemetry-store/index.js'

export interface PlatformEvent {
  workspaceId: string
  kind: string
  resourceType: string
  resourceId: string
  actor?: string
  payload?: Record<string, unknown>
}

/**
 * §21: every engine writes structured events to the event store.
 * Fire-and-forget: event-store failure must never crash a caller (NFR 7.3).
 */
export function emitEvent(event: PlatformEvent): void {
  telemetryWriter.emit('events', { '@timestamp': new Date().toISOString(), ...event })
}
