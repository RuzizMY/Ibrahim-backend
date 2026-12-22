import { index, integer, jsonb, pgSchema, text, timestamp, uuid } from 'drizzle-orm/pg-core'
// bare-package import only: drizzle-kit loads schema files via CJS require and
// cannot resolve relative ".js" ESM specifiers — do not import app code here
import { v7 as newId } from 'uuid'

// §4.5 all app tables isolated in the `ibrahim` Postgres schema (shared Supabase DB)
const dbSchema = pgSchema('ibrahim')

// plan 18 — Notion-like pages: nested page tree + per-block rows + snapshots + attachments

const id = () => uuid('id').primaryKey().$defaultFn(newId)
const createdAt = () => timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow()
const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true, mode: 'string' })
    .notNull()
    .defaultNow()
    .$onUpdateFn(() => new Date().toISOString())

export const pageVersionKindEnum = dbSchema.enum('page_version_kind', ['auto', 'manual', 'restore'])
export const pageAttachmentKindEnum = dbSchema.enum('page_attachment_kind', ['image', 'file'])

/**
 * A page in the workspace tree.
 *
 * `doc` is a *denormalized cache* of the BlockNote document materialized from
 * the `blocks` rows — blocks are the source of truth. It is valid iff
 * `docVersion === version`; readers that see a mismatch re-materialize and
 * self-heal, so a bad migration or a manual SQL edit can never serve a stale
 * document. `plainText` is materialized at the same moment and feeds the
 * `search_tsv` generated column (declared in SQL only — see the migration).
 */
export const pages = dbSchema.table(
  'pages',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    /** null = root of the tree */
    parentId: uuid('parent_id'),
    /** fractional index among siblings — see src/lib/fracindex.ts */
    position: text('position').notNull(),
    title: text('title').notNull().default(''),
    /** {kind:'emoji',value:'🚀'} | {kind:'image',attachmentId,url} */
    icon: jsonb('icon'),
    /** {attachmentId,url,offsetY} */
    cover: jsonb('cover'),
    /** unused in M1; databases (M2) land their typed property values here */
    properties: jsonb('properties').notNull().default({}),
    /** bumped by every mutation; the optimistic-concurrency token */
    version: integer('version').notNull().default(1),
    doc: jsonb('doc'),
    docVersion: integer('doc_version').notNull().default(0),
    plainText: text('plain_text').notNull().default(''),
    blockCount: integer('block_count').notNull().default(0),
    /** soft delete (trash); descendants are archived together */
    archivedAt: timestamp('archived_at', { withTimezone: true, mode: 'string' }),
    createdBy: uuid('created_by'),
    lastEditedBy: uuid('last_edited_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('pages_ws_created_idx').on(t.workspaceId, t.createdAt),
    index('pages_ws_parent_pos_idx').on(t.workspaceId, t.parentId, t.position),
    // uniqueness of (parent_id, position) is enforced by two *partial* indexes
    // added in the migration — a plain unique index cannot work because
    // parent_id is nullable and Postgres compares NULLs as distinct
  ],
)

/**
 * One row per block. `id` is BlockNote's own block id (client-supplied `text`,
 * not uuid — BlockNote's id format is not a stable contract across versions,
 * and coupling a PK type to a third-party internal is worse than losing the
 * uuidv7 convention on one table). Validated at the zod layer.
 *
 * INVARIANT: `content` never contains `children`. Children exist only as rows
 * with `parentId` set. The tree is rebuilt from (parentId, position).
 *
 * `type` is free-form text and `props`/`content` are opaque jsonb on purpose:
 * a new custom block type (task, live-SQL, dashboard embed) needs zero backend
 * changes.
 */
export const blocks = dbSchema.table(
  'blocks',
  {
    id: text('id').primaryKey(),
    workspaceId: uuid('workspace_id').notNull(),
    pageId: uuid('page_id').notNull(),
    /** parent *block* id; null = top level of the page */
    parentId: text('parent_id'),
    type: text('type').notNull(),
    props: jsonb('props').notNull().default({}),
    content: jsonb('content').notNull().default([]),
    position: text('position').notNull(),
    /** denormalized plaintext — feeds page plainText now, block-level search in M2 */
    text: text('text').notNull().default(''),
    /** soft delete so restore/undo resurrect the same ids */
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'string' }),
    createdBy: uuid('created_by'),
    updatedBy: uuid('updated_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('blocks_page_parent_pos_idx').on(t.pageId, t.parentId, t.position),
    index('blocks_ws_created_idx').on(t.workspaceId, t.createdAt),
  ],
)

/**
 * Page snapshots. Written coalesced — one per author per
 * PAGE_SNAPSHOT_INTERVAL_MS — not once per autosave.
 *
 * Unlike `model_versions`, `(pageId, version)` is NOT unique: `version` here
 * points at the page revision a snapshot captures, not at a user-supplied
 * identifier, and several snapshots legitimately share one — a manual
 * checkpoint taken right after an auto snapshot captures the same revision, and
 * forcing a page version bump for a checkpoint that changed no content would be
 * a lie. History is ordered by (createdAt, version).
 */
export const pageVersions = dbSchema.table(
  'page_versions',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    pageId: uuid('page_id').notNull(),
    version: integer('version').notNull(),
    kind: pageVersionKindEnum('kind').notNull().default('auto'),
    label: text('label'),
    title: text('title').notNull().default(''),
    icon: jsonb('icon'),
    cover: jsonb('cover'),
    doc: jsonb('doc').notNull(),
    plainText: text('plain_text').notNull().default(''),
    blockCount: integer('block_count').notNull().default(0),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
  },
  (t) => [
    index('page_versions_page_version_idx').on(t.pageId, t.version),
    index('page_versions_page_created_idx').on(t.pageId, t.createdAt),
  ],
)

/**
 * Uploaded images and files. `storageKey` is the S3 object key; browsers reach
 * the bytes through GET /attachments/:id/download?t=<hmac>, which 302s to a
 * short-lived signed URL. Never store a signed URL in a block's props — the
 * document outlives the signature.
 */
export const pageAttachments = dbSchema.table(
  'page_attachments',
  {
    id: id(),
    workspaceId: uuid('workspace_id').notNull(),
    pageId: uuid('page_id').notNull(),
    /** set once the block referencing it is known; nullable so upload can precede insert */
    blockId: text('block_id'),
    filename: text('filename').notNull(),
    contentType: text('content_type').notNull(),
    sizeBytes: integer('size_bytes').notNull().default(0),
    storageKey: text('storage_key').notNull(),
    kind: pageAttachmentKindEnum('kind').notNull().default('file'),
    createdBy: uuid('created_by'),
    createdAt: createdAt(),
  },
  (t) => [
    index('page_attachments_ws_created_idx').on(t.workspaceId, t.createdAt),
    index('page_attachments_page_idx').on(t.pageId),
  ],
)
