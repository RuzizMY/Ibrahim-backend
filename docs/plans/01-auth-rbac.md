# Plan 01 — Auth, Workspaces, RBAC, API Tokens, Audit

> Backend.md: §4, §3.3 (audit hooks), §22.2/9/10
> Depends on: 00
> Phase: 1

## Goal

Email+password and OIDC login, Redis-backed sessions, workspaces + member roles, scoped API tokens, immutable audit log, route-guard RBAC used by all later plans.

## Status: ✅ DONE (2026-07-04)

26/26 tests pass (15 new in `test/auth.test.ts`); migration `drizzle/0000_auth.sql` applied; live boot verified (register → 201 + httpOnly cookie). All acceptance criteria covered by tests. Notes: OIDC google/github implemented via direct OAuth2 flows (no `openid-client` dep), activates only when client id/secret env vars set — callback flow untested live (needs provider credentials). Token management routes are session-only + admin-min (no token scope exists for token management). Schema files under `src/db/schema/` must import bare packages only (drizzle-kit CJS loader can't resolve relative `.js` specifiers); barrel moved to `src/db/schema.ts`.

## DB (drizzle — §4.5)

`users`, `workspaces`, `workspace_members` (role enum owner/admin/editor/viewer, PK(workspace_id,user_id)), `api_tokens` (token_hash, scopes text[], last_used_at, expires_at, revoked_at), `audit_logs` (append-only — no update/delete queries anywhere).

## Endpoints (§4.4)

```
POST /auth/register        argon2id hash; auto-create personal workspace (owner)
POST /auth/login           session cookie (httpOnly, sliding expiry, Redis)
POST /auth/logout
GET  /auth/me              → { user, workspaces: [{id,name,role}] }
POST /auth/oidc/:provider/start | /callback     (google, github)
GET/POST /workspaces
GET/POST /workspaces/:id/members    PATCH/DELETE /workspaces/:id/members/:userId
GET/POST /api-tokens                DELETE /api-tokens/:id     (token plaintext shown once; sha256 at rest)
```

## Tasks

- [x] Password auth: argon2id, login throttling (rate-limit per email+IP).
- [x] Session store in Redis: `sess:<id>` → { userId, expiresAt, ip, ua }; sliding expiry, configurable timeout.
- [x] OIDC via `openid-client`: google + github; link by verified email; create user on first login.
- [x] `authPlugin`: resolves session cookie **or** `Authorization: Bearer <api-token>`; attaches `req.auth = { userId | tokenId, scopes }`.
- [x] `rbacGuard(minRole)` decorator: checks `workspace_members.role` for `req.workspaceId`; role order owner>admin>editor>viewer. 403 `insufficient_role`.
- [x] `scopeGuard(scope)` for token auth (§4.3 scope list); session auth bypasses scopes (role governs).
- [x] Member management rules: only owner changes roles to/from owner; last owner cannot leave/demote; workspace deletion owner-only.
- [x] Audit plugin: `audit(action, resourceType, resourceId, metadata)` helper writing `audit_logs` + `emitEvent`. Wire minimum actions (§4.5): login, member role change, token create/revoke. (Later plans call it for their actions.)
- [x] Per-token rate limiting wired into rate-limit plugin from plan 00.

## Acceptance criteria

- Register → login → `GET /auth/me` returns user + workspace with role owner.
- Viewer gets 403 on member-management routes; editor gets 403 on token reveal-class routes.
- API token: created once with plaintext, later GET shows metadata only; revoked token → 401; expired token → 401; wrong scope → 403.
- Audit rows written for login, role change, token create/revoke; no code path deletes audit rows.
- All queries in module filter by `workspace_id` (grep check + test with two workspaces cross-access → 404).
