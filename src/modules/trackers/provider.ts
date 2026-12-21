import type { ZodType } from 'zod'
import { AppError } from '../../lib/errors.js'
import type { VerifyOutcome } from '../support/webhook-verify.js'
import type { NeutralDoc } from './neutral-doc.js'

/**
 * TRACKER_SYNC.md §4 — the provider contract.
 *
 * The engine owns every rule (idempotency, links, timeline, who may do what); a
 * provider only translates. It answers "what does this record look like" and "do
 * this to it", and it never decides policy. That split is the reason Jira, Notion
 * and ClickUp can share one set of sync rules instead of three that drift.
 *
 * Steps 1–3 shipped the outbound half (test, discover, create, find, resolve,
 * search, get). Step 4 adds the two-way half: status/priority/comment pushes,
 * what changed since, and the webhook (verify · parse · handshake · register).
 */

export type TrackerKind = 'jira' | 'notion' | 'clickup'

/** connector `type` values that are trackers — the engine refuses every other connector */
export const TRACKER_CONNECTOR_TYPES: readonly TrackerKind[] = ['jira', 'notion', 'clickup']

export const isTrackerType = (type: string): type is TrackerKind =>
  (TRACKER_CONNECTOR_TYPES as readonly string[]).includes(type)

export type StatusCategory = 'todo' | 'in_progress' | 'done'

/** Everything a provider call needs. `workspaceId` scopes the egress guard. */
export interface TrackerConn {
  workspaceId: string
  /**
   * The stored connector this is, when there is one. A credential that refreshes
   * (Jira via OAuth) is read through it at call time; a form test has none.
   */
  connectorId?: string
  config: Record<string, string>
  secrets: Record<string, string>
}

export interface RemoteRecord {
  /** stable id — Jira issue id, Notion page id, ClickUp task id. NEVER a display key: keys change when an issue moves */
  remoteId: string
  /** display key ('OPS-12'), or null when the tracker has none */
  key: string | null
  title: string
  url: string
  status: { id: string; name: string; category: StatusCategory } | null
  priority: { id: string; name: string } | null
  /** display name only — people are never mapped across systems */
  assignee: string | null
  /** Jira project / Notion data source / ClickUp list */
  container: { id: string; name: string }
  updatedAt: string | null
}

export interface RemoteComment {
  id: string
  authorId: string
  authorName: string
  /** plain text / markdown — never HTML */
  body: string
  createdAt: string
  updatedAt: string
}

/** `reason` is human-readable and lands on the case timeline. `skipped` = nothing is mapped, nothing was sent. */
export type PushResult = { ok: true; skipped?: boolean } | { ok: false; reason: string }

/**
 * A THIN event: ids and kinds only. The engine re-reads the record or comment
 * through the API before writing anything (§8.3), so even a signed forgery can
 * only claim what the tracker itself confirms.
 */
export type TrackerEvent =
  | { kind: 'record.changed'; remoteId: string; actorId: string | null; eventId: string }
  | { kind: 'record.deleted'; remoteId: string; actorId: string | null; eventId: string }
  | { kind: 'comment.changed'; remoteId: string; commentId: string; actorId: string | null; eventId: string }

export type WebhookHeaders = Record<string, string | string[] | undefined>
export const headerOf = (h: WebhookHeaders, name: string): string | undefined => {
  const v = h[name]
  return typeof v === 'string' ? v : Array.isArray(v) ? v[0] : undefined
}

export interface TrackerWebhook {
  /** over the RAW bytes; no secret configured = `unverifiable`, never assumed valid */
  verify(c: TrackerConn, headers: WebhookHeaders, raw: Buffer): VerifyOutcome
  parse(c: TrackerConn, headers: WebhookHeaders, raw: Buffer): TrackerEvent[]
  /**
   * A one-time setup body the tracker posts before it signs anything (Notion's
   * verification token). Answers the secrets to store, or null for an ordinary delivery.
   */
  handshake?(c: TrackerConn, raw: Buffer): { secrets: Record<string, string>; show?: string } | null
  /** create the subscription through the tracker's API (ClickUp) → secrets + config keys to store */
  register?(c: TrackerConn, url: string): Promise<{ secrets: Record<string, string>; config: Record<string, string> }>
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
  /** the case's own severity and opening time — for trackers that have a column for them */
  severity: string
  openedAt: string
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

  // ── two-way (step 4) ──────────────────────────────────────────────────────
  /** the id our own writes carry as their author — the actor half of the echo guard (§7.4) */
  whoami(c: TrackerConn): Promise<string>
  /** of these records, the ones changed since `since` (ISO). `containerId` is the snapshot's container */
  changedSince(c: TrackerConn, records: Array<{ remoteId: string; containerId: string }>, since: string): Promise<RemoteRecord[]>
  /** does a new comment move the record's own updated time? If not, reconcile sweeps comments separately */
  commentsTouchRecord: boolean
  /** `ref` is a status id or name; the provider does what reaching it takes, or says why it cannot */
  setStatus(c: TrackerConn, remoteId: string, ref: string): Promise<PushResult>
  /** the case priority; the provider maps it through the connector's own config */
  setPriority(c: TrackerConn, remoteId: string, priority: RecordDraft['priority']): Promise<PushResult>
  addComment(c: TrackerConn, remoteId: string, doc: NeutralDoc): Promise<{ commentId: string }>
  commentsSince(c: TrackerConn, remoteId: string, since: string): Promise<RemoteComment[]>
  /** one comment, re-read; null = it no longer exists */
  comment(c: TrackerConn, remoteId: string, commentId: string): Promise<RemoteComment | null>
  /** the statuses a mapping editor offers for a target */
  statuses(c: TrackerConn, target: Target): Promise<Array<{ id: string; name: string; category: StatusCategory }>>
  webhook: TrackerWebhook

  /**
   * Make a target usable by changing the REMOTE's own schema (Notion: add the
   * "Ibrahim case" URL property). Only ever run because a person pressed the
   * button that says so; answers what `describeTarget` would.
   */
  prepareTarget?(c: TrackerConn, partial: Record<string, string>): Promise<unknown>
  /**
   * Per-target settings a person chose (Notion: which property plays which role),
   * validated against the remote — answers the connector config keys to write.
   */
  targetSettings?(c: TrackerConn, body: unknown): Promise<Record<string, string>>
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
