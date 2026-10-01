import type { ZodType } from 'zod'
import { AppError } from '../../lib/errors.js'
import type { NeutralDoc } from './neutral-doc.js'

/**
 * TRACKER_SYNC.md §4 — the provider contract.
 *
 * The engine owns every rule (idempotency, links, timeline, who may do what); a
 * provider only translates. It answers "what does this record look like" and "do
 * this to it", and it never decides policy. That split is the reason Jira, Notion
 * and ClickUp can share one set of sync rules instead of three that drift.
 *
 * Step 1 of the build order ships the outbound half (test, discover, create,
 * find, resolve, search, get). Status/priority/comment pushes and the webhook
 * half land with the two-way step.
 */

export type TrackerKind = 'jira'

/** connector `type` values that are trackers — the engine refuses every other connector */
export const TRACKER_CONNECTOR_TYPES: readonly TrackerKind[] = ['jira']

export const isTrackerType = (type: string): type is TrackerKind =>
  (TRACKER_CONNECTOR_TYPES as readonly string[]).includes(type)

export type StatusCategory = 'todo' | 'in_progress' | 'done'

/** Everything a provider call needs. `workspaceId` scopes the egress guard. */
export interface TrackerConn {
  workspaceId: string
  config: Record<string, string>
  secrets: Record<string, string>
}

export interface RemoteRecord {
  /** stable id — Jira issue id. NEVER a display key: keys change when an issue moves */
  remoteId: string
  /** display key ('OPS-12'), or null when the tracker has none */
  key: string | null
  title: string
  url: string
  status: { id: string; name: string; category: StatusCategory } | null
  priority: { id: string; name: string } | null
  /** display name only — people are never mapped across systems */
  assignee: string | null
  /** Jira project */
  container: { id: string; name: string }
  updatedAt: string | null
}

export interface CaseRef {
  caseId: string
  caseNumber: number
  caseUrl: string
}

export interface RecordDraft {
  title: string
  body: NeutralDoc
  priority: 'P1' | 'P2' | 'P3' | 'P4'
  caseRef: CaseRef
  /** provider-specific answers the create dialog collected (Jira: required fields) */
  fields: Record<string, unknown>
}

export interface TrackerProvider<Target = unknown> {
  kind: TrackerKind
  /** a short human name for messages ("Jira") */
  label: string
  /** fills `botActorId` (two-way step) and says what answered */
  test(c: TrackerConn): Promise<{ botActorId: string; summary: string }>
  /** where a record can go (Jira: projects) */
  listTargets(c: TrackerConn, q?: string): Promise<Array<{ id: string; name: string; hint?: string }>>
  /** what a create dialog must ask for a (possibly partial) target — provider-shaped */
  describeTarget(c: TrackerConn, partial: Record<string, string>): Promise<unknown>
  /** zod schema for a complete target */
  targetSchema: ZodType<Target>
  /** the target a connector's defaults name, when it names a complete one */
  defaultTarget(c: TrackerConn): Target | null
  create(c: TrackerConn, target: Target, draft: RecordDraft): Promise<RemoteRecord>
  /** idempotency (§7.5): a record already created for this case, in this target */
  findCreatedFor(c: TrackerConn, target: Target, ref: CaseRef): Promise<RemoteRecord | null>
  /** a key, id or URL a person typed */
  resolve(c: TrackerConn, ref: string): Promise<RemoteRecord>
  search(c: TrackerConn, q: string, opts: { advanced: boolean }): Promise<RemoteRecord[]>
  get(c: TrackerConn, remoteId: string): Promise<RemoteRecord>
}

/**
 * A failure a person can act on — bad credentials, a missing field, a typo'd key.
 * An AppError, so the shared error handler answers it with this code and message
 * instead of a 500: the fix is on their side, and the message says what it is.
 */
export class TrackerError extends AppError {
  constructor(code: string, message: string, status = 400) {
    super(code, message, status)
    this.name = 'TrackerError'
  }
}
