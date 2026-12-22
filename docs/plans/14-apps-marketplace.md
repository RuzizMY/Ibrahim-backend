# Plan 14 — Applications Marketplace (Installable Schemas)

> Backend.md: §18, §22.5 (DDL only via installer)
> Depends on: 03
> Phase: 4

## Goal

Server-owned versioned app catalog (6 apps: core-banking, crm, inventory, hr-payroll, ecommerce, helpdesk), DDL generation per dialect, async install jobs into target SQL sources, uninstall/upgrade.

## DB (§18)

`app_installs` (status installing|installed|failed|removed, app_version, error).

## Tasks

### 1. Catalog
- [ ] Port `lib/applications.ts` catalog to server as versioned data (single source of truth — frontend copy becomes a fetch; Open Decision #6: unify on richer `TableDef`/`ColumnDef` shape).
- [ ] `GET /apps/catalog` → apps + table defs; `GET /apps/catalog/:appId/ddl?dialect=postgresql|mysql` → generated SQL preview.
- [ ] DDL generator from TableDef/ColumnDef: types per dialect, PK/FK/unique/index/default; **dependency-ordered** (topological sort on FK graph).

### 2. Installer (BullMQ `app-installs` job)
- [ ] `POST /apps/install {appId, dataSourceId, schemaName}` → `{installId, jobId}`; validate schemaName (identifier-safe), source type postgresql|mysql, no existing conflicting install.
- [ ] Job: create schema → run DDL in dependency order → verify (introspect tables vs catalog) → status installed; failure → status failed + error, partial cleanup where transactional (pg: single transaction; mysql: best-effort drop of created objects — DDL non-transactional, document).
- [ ] DDL executes through query-proxy internal path with **DDL allowed only for this flow** (dedicated privileged method, not exposed on `/query/sql` routes — §22.5).
- [ ] `GET /apps/installs` per §18 shape; register install as dependent of data source (plan-02 registry) + topology graph edge (plan 08).
- [ ] `DELETE /apps/installs/:id {dropSchema}` — Admin+, audit-logged; dropSchema true → `DROP SCHEMA CASCADE`.
- [ ] `POST /apps/installs/:id/upgrade` — diff catalog versions → additive migrations (new tables/columns); destructive changes rejected with error listing.

### 3. Third-party connections (§18.1)
- [ ] Extend plan-02 connector type registry with slack|stripe|github|telegram|twilio|sendgrid|salesforce|whatsapp (config schemas + ping where cheap; deep drivers only as needed by channels).

## Acceptance criteria

- Install crm into dockerized postgres: schema + all tables created FK-order correct, verify pass, status `installed`.
- DDL preview matches what installer executes; mysql dialect generates valid SQL (syntax-checked against mysql fixture).
- Install failure mid-way (revoke perms fixture) → status `failed` with error; pg path leaves no partial schema.
- Uninstall with dropSchema → schema gone, audit row; without → rows marked removed, schema intact.
- `/query/sql/:id/mutate` still rejects DDL (installer path is the only DDL door).
- Upgrade to catalog v2 fixture adds new column; destructive v3 fixture rejected.
