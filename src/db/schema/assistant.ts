import {
  boolean,
  customType,
  index,
  integer,
  jsonb,
  pgSchema,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

// §4.5 all app tables isolated in the `ibrahim` Postgres schema (shared Supabase DB)
const dbSchema = pgSchema('ibrahim')

// PLAN_9 N1 — assistant sessions, messages and per-workspace settings.
// Tool calls (N3), context documents (N4) and action requests (N6) get their own
// tables in their own phases; nothing here is widened to hold them early.

const id = () => uuid('id').primaryKey().$defaultFn(newId)
const createdAt = () => timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow()
const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true, mode: 'string' })
    .notNull()
    .defaultNow()
    .$onUpdateFn(() => new Date().toISOString())

/**
 * One conversation. `mode` and `scope` are stored as free text / jsonb rather than
 * an enum + columns: PLAN_9 §5 already lists ten modes and N7 adds scope kinds, and
 * a migration per new mode would be pure friction. The route layer validates both.
 */
export const assistantSessions = dbSchema.table(
  'assistant_sessions',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    title: text('title').notNull(),
    mode: text('mode').notNull().default('ops'),
    /** N7 scoped sessions: { kind: 'application' | 'cluster' | 'alert' | ..., id } */
    scope: jsonb('scope'),
    /** the `models` row that answers this session — resolved at create time, never re-pointed silently */
    modelId: uuid('model_id').notNull(),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index('assistant_sessions_ws_updated_idx').on(t.workspaceId, t.updatedAt)],
)

/**
 * Turn history. `workspaceId` is carried on the child too (repo convention) so a
 * tenant filter never needs a join. Token counts come from the provider when it
 * reports them — a local endpoint that does not is stored as null, not zero.
 */
export const assistantMessages = dbSchema.table(
  'assistant_messages',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    sessionId: uuid('session_id').notNull(),
    /** 'user' | 'assistant' | 'system' | 'tool' */
    role: text('role').notNull(),
    content: text('content').notNull().default(''),
    citations: jsonb('citations').notNull().default([]),
    tokensIn: integer('tokens_in'),
    tokensOut: integer('tokens_out'),
    /** which model produced this turn — a session's default can change between turns */
    modelId: uuid('model_id'),
    /** provider stop reason, kept for the "answer was truncated" case */
    finishReason: text('finish_reason'),
    createdAt: createdAt(),
  },
  (t) => [index('assistant_messages_session_created_idx').on(t.sessionId, t.createdAt)],
)

/**
 * PLAN_9 N3 — what the assistant actually looked at. One row per tool call, so an
 * answer's numbers can be traced back to the read that produced them. `messageId`
 * is null while the turn runs and is stamped once the reply row exists.
 */
export const assistantToolCalls = dbSchema.table(
  'assistant_tool_calls',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    sessionId: uuid('session_id').notNull(),
    messageId: uuid('message_id'),
    name: text('name').notNull(),
    input: jsonb('input').notNull().default({}),
    /** clamped + redacted output — the same bytes the model was shown */
    output: jsonb('output'),
    /** 'running' | 'succeeded' | 'failed' | 'skipped' */
    status: text('status').notNull().default('running'),
    /** 'read' | 'draft' | 'write' | 'dangerous' — N3 ships read only */
    risk: text('risk').notNull().default('read'),
    error: text('error'),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true, mode: 'string' }),
  },
  (t) => [
    index('assistant_tool_calls_session_started_idx').on(t.sessionId, t.startedAt),
    index('assistant_tool_calls_message_idx').on(t.messageId),
  ],
)

/**
 * PLAN_9 N4 — pgvector column, deliberately declared WITHOUT a dimension.
 *
 * A `vector(768)` typmod would pin the whole estate to one embedding model, and
 * the model is a per-workspace setting: one tenant on `nomic-embed-text` (768)
 * and one on `mxbai-embed-large` (1024) both have to fit. The cost is that no
 * ivfflat/hnsw index can be built on the column — acceptable here, because every
 * retrieval is already filtered to one workspace's few thousand chunks first, and
 * pgvector's sequential distance scan over that is sub-millisecond. Each row also
 * carries `metadata.dim`, so a mixed-dimension table is queryable rather than
 * merely tolerated.
 */
const vector = customType<{ data: number[]; driverData: string }>({
  dataType: () => 'vector',
  toDriver: (value) => `[${value.join(',')}]`,
  fromDriver: (value) => (typeof value === 'string' ? (JSON.parse(value) as number[]) : value),
})

/**
 * PLAN_9 N4 — one retrievable chunk of documentation.
 *
 * Chunks, not documents: a 4 000-line plan retrieved whole would swamp the prompt
 * and rank badly. `contentHash` is over the chunk text, so a doc edit re-embeds
 * only the chunks that actually moved — the point of an incremental indexer.
 */
export const assistantContextDocuments = dbSchema.table(
  'assistant_context_documents',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    /** 'repo' | 'runbook' | 'incident' | 'schema' | 'api' | 'user_note' (PLAN_9 §11) */
    source: text('source').notNull().default('repo'),
    /** file path for repo docs, `note:<id>` for a hand-written one; null only for legacy rows */
    path: text('path'),
    title: text('title').notNull(),
    /** the chunk itself, as it will be pasted into the prompt */
    content: text('content').notNull(),
    /** 0-based position of this chunk inside its document */
    chunkIndex: integer('chunk_index').notNull().default(0),
    /** null when indexed without an embedding model — the row is still lexically searchable */
    embedding: vector('embedding'),
    /** { dim, embeddingModelId, provider, bytes, headings, … } */
    metadata: jsonb('metadata').notNull().default({}),
    /** sha256 of the chunk text; unchanged hash → no re-embed */
    contentHash: text('content_hash').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('assistant_context_ws_source_idx').on(t.workspaceId, t.source),
    // the indexer's upsert target: re-running an index updates chunks in place
    // instead of accumulating a second copy of every document
    uniqueIndex('assistant_context_ws_path_chunk_idx').on(t.workspaceId, t.path, t.chunkIndex),
  ],
)

/**
 * DB-managed knowledge roots for the assistant indexer.
 *
 * Credentials are deliberately not here. Filesystem roots name paths mounted into
 * the worker, and object-storage roots use provider credentials from deployment
 * config; the row only says which bucket/prefix belongs to this workspace.
 */
export const assistantContextSources = dbSchema.table(
  'assistant_context_sources',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    name: text('name').notNull(),
    kind: text('kind').notNull().default('filesystem'),
    source: text('source').notNull().default('repo'),
    memoryTier: text('memory_tier').notNull().default('semantic'),
    enabled: boolean('enabled').notNull().default(true),
    visibility: text('visibility').notNull().default('internal'),
    pinned: boolean('pinned').notNull().default(false),
    priority: integer('priority').notNull().default(0),
    staleAfterDays: integer('stale_after_days'),
    reindexEveryHours: integer('reindex_every_hours'),
    config: jsonb('config').notNull().default({}),
    lastIndexedAt: timestamp('last_indexed_at', { withTimezone: true, mode: 'string' }),
    lastError: text('last_error'),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('assistant_context_sources_ws_enabled_idx').on(t.workspaceId, t.enabled),
    uniqueIndex('assistant_context_sources_ws_name_idx').on(t.workspaceId, t.name),
  ],
)

/**
 * Governed procedural memory. A skill is a reusable playbook the assistant may
 * retrieve; publishing indexes a rendered copy into assistant_context_documents.
 * It is not executable code and never grants tool authority.
 */
export const assistantSkills = dbSchema.table(
  'assistant_skills',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    trigger: text('trigger').notNull().default(''),
    steps: jsonb('steps').notNull().default([]),
    tools: jsonb('tools').notNull().default([]),
    tags: jsonb('tags').notNull().default([]),
    sourceRefs: jsonb('source_refs').notNull().default([]),
    status: text('status').notNull().default('draft'),
    version: integer('version').notNull().default(1),
    confidence: integer('confidence').notNull().default(50),
    uses: integer('uses').notNull().default(0),
    successes: integer('successes').notNull().default(0),
    failures: integer('failures').notNull().default(0),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true, mode: 'string' }),
    createdFrom: jsonb('created_from'),
    publishedBy: uuid('published_by'),
    publishedAt: timestamp('published_at', { withTimezone: true, mode: 'string' }),
    archivedAt: timestamp('archived_at', { withTimezone: true, mode: 'string' }),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('assistant_skills_ws_status_idx').on(t.workspaceId, t.status),
    index('assistant_skills_ws_updated_idx').on(t.workspaceId, t.updatedAt),
  ],
)

/**
 * PLAN_9 N6 — an intent record, not an authority.
 *
 * The assistant proposing a change writes one of these and stops. Approving it
 * re-runs the owning module's own guards with the *approver's* identity, so this
 * row can never be the thing that makes a write legal — it only records that
 * someone asked, what exactly they asked for, and who decided.
 */
export const assistantActionRequests = dbSchema.table(
  'assistant_action_requests',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    sessionId: uuid('session_id').notNull(),
    /** the tool call that produced the proposal, when the model made it in a turn */
    toolCallId: uuid('tool_call_id'),
    /** the write tool this request would run */
    tool: text('tool').notNull(),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    /** 'write' | 'dangerous' — a read or a draft never becomes a request */
    risk: text('risk').notNull().default('write'),
    /** exactly the validated input the executor will replay; edits are a new request */
    proposedInput: jsonb('proposed_input').notNull().default({}),
    /** 'pending' | 'approved' | 'rejected' | 'failed' | 'expired' */
    status: text('status').notNull().default('pending'),
    /** what the module returned, so an approval links to the row it produced */
    result: jsonb('result'),
    error: text('error'),
    reason: text('reason'),
    createdBy: uuid('created_by'),
    decidedBy: uuid('decided_by'),
    decidedAt: timestamp('decided_at', { withTimezone: true, mode: 'string' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('assistant_action_requests_ws_status_idx').on(t.workspaceId, t.status, t.createdAt),
    index('assistant_action_requests_session_idx').on(t.sessionId),
  ],
)

/** One row per workspace (§14). `enabled` is the N5 kill switch, honoured from N1 on. */
export const assistantSettings = dbSchema.table(
  'assistant_settings',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    defaultModelId: uuid('default_model_id'),
    fallbackModelId: uuid('fallback_model_id'),
    /** N4 retrieval; recorded here so a dimension change is a deliberate act */
    embeddingModelId: uuid('embedding_model_id'),
    /** false → only providers the catalog marks `selfHosted` may answer (PLAN_9 §17) */
    allowCloudModels: boolean('allow_cloud_models').notNull().default(false),
    maxToolCallsPerTurn: integer('max_tool_calls_per_turn').notNull().default(5),
    maxContextChunks: integer('max_context_chunks').notNull().default(8),
    /**
     * How much of a tool's result may reach the prompt. All three are NULLABLE and
     * null is the shipped behaviour: the deployment's own `ASSISTANT_*` env values
     * apply, exactly as they did before these columns existed. A workspace sets one
     * only when its model disagrees with the deployment default — a 128k-context
     * model can afford more than the 8B the operator sized the env for.
     */
    toolStringLimit: integer('tool_string_limit'),
    maxToolResultRows: integer('max_tool_result_rows'),
    maxToolOutputBytes: integer('max_tool_output_bytes'),
    enabled: boolean('enabled').notNull().default(true),
    /**
     * PLAN_9 N5 (§17 "prompt and response logs must support retention controls").
     * 0 = keep forever, which is the default because silently deleting a workspace's
     * conversation history is not a sane thing to opt someone into.
     */
    retentionDays: integer('retention_days').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex('assistant_settings_ws_idx').on(t.workspaceId)],
)
