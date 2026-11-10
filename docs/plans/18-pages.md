# Plan 18 — Pages (Notion-like block editor)

Milestone 1 of `PLAN_3.md` (frontend repo). Delivers the block substrate the
"executable page" idea rests on: docs that will eventually embed live SQL/ES
queries, dashboards and alerts next to prose.

**In scope (M1):** nested page tree, per-block rows, rich text via BlockNote,
image + file attachments, autosave, full-text search, version history,
icon/cover/title, presence.

**Out of scope, but not blocked by the schema:** databases with typed
properties, kanban/calendar/timeline views, comments, mentions, CRDT
collaboration, AI actions.

---

## 1. Data model (`src/db/schema/pages.ts`, migration `drizzle/0008_*.sql`)

| Table | Purpose |
|---|---|
| `pages` | Tree node: `parentId` + fractional `position`, title/icon/cover, `version`, the `doc` cache, `plainText`, soft-delete `archivedAt` |
| `blocks` | One row per block: `pageId`, `parentId`, `type`, `props`, `content`, fractional `position`, `text`, soft-delete `deletedAt` |
| `page_versions` | Snapshots: `version`, `kind` (`auto`/`manual`/`restore`), whole `doc` |
| `page_attachments` | Uploaded images/files: `storageKey`, `contentType`, `sizeBytes`, `kind` |

### Decisions worth knowing

**`blocks.id` is `text`, not `uuid`.** It is BlockNote's own block id, and that
format is not a contract across editor versions. Coupling a primary-key type to
a third-party internal costs more than losing the uuidv7 convention on one
table. Validated at the zod layer as `[A-Za-z0-9_-]{1,64}`.

**`blocks.content` never contains `children`.** Children exist only as rows with
`parentId` set; the tree is rebuilt from `(parentId, position)`. This invariant
is asserted in `test/pages.test.ts` — the frontend's `lib/blocknote/mapping.ts`
and `service.ts#buildTree` must produce byte-identical JSON, or the client sees
a phantom diff on every save.

**`type`/`props`/`content` are free-form.** A new custom block (task, live-SQL,
dashboard embed) needs **zero backend changes**. The only function that inspects
block internals is `extractText`, which walks for text nodes and ignores what it
does not recognise.

**`pages.doc` is a cache, not the source of truth.** Valid iff
`docVersion === version`. `GET /pages/:id` re-materializes and self-heals on a
mismatch, so a bad migration or a manual SQL edit can never serve a stale
document.

**`search_tsv` is a generated column declared in SQL only.** Drizzle's
`select()` enumerates declared columns, so leaving it undeclared keeps it
invisible to the ORM (reached only via `sql``` fragments) and keeps drizzle-kit
out of generated-column DDL.

**Page positions are uniquely indexed; block positions are not.** Two partial
unique indexes cover pages (a nullable `parent_id` defeats a plain unique index
— Postgres compares NULLs as distinct). Blocks deliberately get *non-unique*
indexes: one batch rewrites many sibling positions with sequential statements,
Postgres checks unique indexes per statement, and partial indexes cannot be
`DEFERRABLE` — so a plain two-block swap would raise `23505` and **fail the
user's autosave**. Duplicates are instead detected by `needsRebalance()` inside
the same transaction and re-keyed, with `byPosition()` breaking ties on id
meanwhile.

**`(pageId, version)` on `page_versions` is NOT unique** (it is on
`model_versions`). There, `version` is a user-supplied identifier; here it points
at the page revision a snapshot captures, and several snapshots legitimately
share one — a manual checkpoint taken right after an auto snapshot captures the
same revision, and bumping the page version for a checkpoint that changed no
content would be a lie.

---

## 2. The block batch (`src/modules/pages/blocks.ts`)

`PATCH /pages/:id/blocks` with `{ baseVersion, force, clientId, ops }`.

```
BEGIN
  SELECT … FROM pages WHERE id=$1 AND workspace_id=$2 FOR UPDATE
  stale baseVersion (and not force)      -> 409 stale_page_version {currentVersion}
  upsert names a block owned elsewhere   -> 409 block_owned_by_other_page
  deletes  : recursive CTE over parent_id -> deleted_at = now()
  upserts  : INSERT … ON CONFLICT (id) DO UPDATE …, deleted_at = NULL   (LWW, resurrects)
  moves    : UPDATE parent_id, position
  rebalance touched sibling groups
  blockCount > PAGE_MAX_BLOCKS           -> 409 page_too_large (rolls back)
  materialize doc + plainText; version += 1; docVersion = version
  maybeSnapshot()
COMMIT
publish page.blocks on page:<id>
```

`SELECT … FOR UPDATE` on the page row is the concurrency primitive: two
simultaneous batches serialize, and the loser gets a clean 409 rather than a
half-applied merge.

### Concurrency model — LWW, no CRDT

Per block, last write wins unconditionally. Per page, a monotonic `version`
counter. A client answering a 409 refetches the rows, **re-diffs its editor
state against them**, and sends once more. That is what makes LWW behave
sensibly: the local user's text wins for blocks they touched; the other user's
edits survive for blocks they did not; blocks both touched go to the second
writer. Merging live remote deltas into an *active* editor is the CRDT problem
and is explicitly deferred — the frontend instead bumps `baseVersion` from the
SSE frame (which prevents a 409 loop) and shows a reload banner.

### Rebalancing

Clients mint block positions (only the client knows the full sibling ordering);
the server validates and owns rebalancing. Base-52 bisection buys ~5.7 inserts
per extra character, so the 40-char cap is ~229 adversarial inserts deep
(pinned in `test/fracindex.test.ts`). When a group trips the cap or holds a
duplicate, the whole group is re-keyed and returned in `rebalanced` —
**clients must apply those positions to their local snapshot**, or the next key
they compute will be based on one the server has already rewritten.

---

## 3. Version history

Coalescing policy: snapshot on the first save, on every author switch, or once
`PAGE_SNAPSHOT_INTERVAL_MS` (10 min) has elapsed. The author-switch rule is what
makes history usable for blame — otherwise one long editing session swallows
everyone else's edits.

Manual snapshots always insert. Restore writes a `kind:'restore'` snapshot of
the pre-restore state *first*, then re-inserts blocks with their **original ids**
and fresh positions, so a restore-then-undo round trip does not churn ids and
any future block-anchored comment survives.

Retention: all `manual`/`restore` kept; newest `PAGE_VERSION_KEEP` (50) `auto`
per page. Pruned in the same transaction — no BullMQ worker.

### Deliberate deviation: block batches are not individually audited

Repo convention is "every mutating route calls audit". An entry per 800 ms
autosave would drown `audit_logs` and the `ibrahim-events` datastream, so block
batches are **coalesced into one `page.edit` audit written exactly when a
snapshot is**. Everything else (`page.create/update/delete/move/restore`,
`page.version.*`, `page.attachment.*`) audits normally.

---

## 4. Search — Postgres tsvector, not Elasticsearch

`esClient` exists but `src/events/index.ts` only bootstraps **data streams**
(`data_stream: {}`, `op_type: 'create'`), which structurally cannot
update-in-place by `pageId`. It would need a parallel bootstrap plus a
reindex/backfill story. More decisively, ES is best-effort everywhere in this
codebase (`emitEvent` swallows errors, suites self-skip) — page search is a core
feature, and returning nothing when ES is down, including in dev and CI, is the
wrong trade. Indexing lag also reads as a bug in an editor.

Postgres wins because the text is already there in the right shape as a
byproduct of the `doc` materialization: transactional, no lag, no backfill, and
the same manual `eq(pages.workspaceId, …)` isolation as every other query.

A single bare token becomes a prefix match (`roa:*`) so the quick switcher hits
"Quarterly Roadmap" after three characters; anything else goes through
`websearch_to_tsquery`. Config is `'simple'` — **no stemming**, which keeps
mixed-language content and the prefix path predictable. Trade-off: "running"
will not match "run".

`snippet` contains `<mark>` delimiters and nothing else (`plain_text` comes from
`extractText`, which emits text nodes only). Clients must still render it by
splitting on the markers, never with `innerHTML`.

ES still receives page activity for free: `writeAudit` already mirrors to
`ibrahim-events`.

---

## 5. Attachments

`src/lib/storage.ts` was extracted from the near-duplicate
`modules/models/storage.ts` and `modules/pipelines/artifacts.ts`; both remain as
thin façades (`closeModelStore` / `closeArtifactStore` are still exported —
tests import them).

**Multipart through the API, not presigned PUT.** It matches the only existing
upload precedent (`POST /models/uploads`), the frontend client already handles
`FormData`, and BlockNote's `uploadFile: (file) => Promise<string>` maps 1:1.
The real blocker for presigned PUT is **MinIO bucket CORS, which nothing in this
repo configures today** — `signedPutUrl` ships in the shared lib as the M2 seam.

**Attachment URLs self-authenticate.** The session cookie is `sameSite: 'lax'`,
so a cross-origin `<img src>` from the frontend origin never carries it. The
upload response returns `…/attachments/:id/download?t=<hmac>` (same HMAC
construction as `RealtimeHub.createTicket`, 30-day TTL), and that route 302s to
a fresh 15-minute signed S3 URL.

> Never store a raw signed S3 URL in `block.props.url` — BlockNote persists
> props into the document, and the page would show broken images an hour later.

SVG is served `Content-Disposition: attachment`: an inline SVG from the API
origin executes script in that origin (stored XSS).

---

## 6. Realtime

Channels (authorizers registered inside `pageRoutes`; unknown prefixes are
denied by the hub):

- `page:<pageId>` — resolves the page's workspace, then membership.
- `page-tree:<workspaceId>` — plain membership.

Events: `page.blocks`, `page.meta`, `page.restored`, `page.presence`, and
`tree.changed` on the tree channel. Every publish is best-effort: a dropped
frame costs a viewer one refetch and must never fail a save that already
committed.

Presence needs no table — a Redis hash per page (`pres:page:<id>`) with a 300 s
TTL, heartbeat every 20 s, entries older than 45 s dropped (and `HDEL`'d) on
read. Avoids a `SCAN` per request.

---

## 7. Config

| Key | Default | Purpose |
|---|---|---|
| `PAGE_UPLOAD_MAX_BYTES` | 25 MB | attachments are images/small docs, not datasets |
| `PAGE_SNAPSHOT_INTERVAL_MS` | 10 min | snapshot coalescing window |
| `PAGE_VERSION_KEEP` | 50 | auto snapshots retained per page |
| `PAGE_MAX_BLOCKS` | 5000 | bounds per-save materialization cost |
| `PAGE_ATTACHMENT_TOKEN_TTL_SECONDS` | 30 d | the URL is persisted in block props |

---

## 8. Acceptance tests

`test/pages.test.ts` (18) + `test/fracindex.test.ts` (8). Postgres + Redis
required; attachment assertions self-skip when minio is down.

Covered: empty-document creation · nested materialization with `docVersion` in
step · stale-version 409 · idempotent replay leaves `version` untouched ·
subtree delete cascade · 200 adversarial inserts trip the rebalance and preserve
ordering · cross-page block theft rejected · 3-level tree ordering · move-cycle
409 · archive/restore of descendants · snapshot coalescing (same author → one,
author switch → two, manual always) · restore round trip preserving block ids ·
search on title/body/prefix **and never across workspaces** · attachment upload
+ cookie-less redirect + tampered token 401 · viewer/non-member/permanent-delete
RBAC · SSE fan-out with ticket scoping · presence expiry.

---

## 9. Known gaps / follow-ups

1. **Cross-page paste** — if BlockNote's UniqueID extension does not regenerate
   ids on paste between pages, an upsert would try to steal the original block.
   The batch rejects it with `block_owned_by_other_page` and the client is
   expected to remap and retry. Verify empirically in the frontend before ship.
2. **Idempotency key volume** — every autosave writes a Redis key with a 24 h
   TTL. The 800 ms debounce bounds it; a per-route TTL override does not exist
   today.
3. **`pg_trgm`** may need elevated privileges on a managed instance. If
   `CREATE EXTENSION` fails, drop `pages_title_trgm_idx` — the `:*` tsquery path
   still covers the quick switcher.
4. **Snapshot storage growth** — ~200 KB per 500-block page × 50 autos × N
   pages. jsonb TOASTs well and retention caps it, but this is the vector to
   watch. M2 answer if needed: block-level deltas.
5. **`GET /pages/search` returns `nextCursor: null` always** — documented
   deviation: rank ordering cannot be expressed by the `(createdAt, id)` keyset
   cursor in `src/lib/pagination.ts`, and a quick switcher never paginates.
