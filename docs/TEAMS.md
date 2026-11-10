# TEAMS.md — Teams, module access and ownership

Status: **TM1–TM4 backend built 2026-11-09** — see §12 for what shipped and where it departs
from the plan below. Migration `0102_teams` applied to the local test DB only, not Supabase.

A workspace today has members, and each member has exactly one role. That is
enough for a five-person team and not for a company: the platform team should
run the Fleet Agents, the support desk should not, finance wants the bill and
nothing else, a contractor needs one module for three weeks, and one engineer
sits in two squads at once.

This document plans **teams** (many members ↔ many teams), **module access**
granted to a team or to one person, and **ownership** of objects by a team. It
says what each of those is, what it is deliberately not, how it is enforced,
and the order to build it in.

---

## 1. Decisions (settled 2026-11-09)

| # | Question | Decision |
|---|---|---|
| D1 | Can a team grant lift someone above their workspace role? | **No.** The role is the ceiling; a grant only narrows. A viewer in a team with `operate` is still a viewer. |
| D2 | Default visibility | **Everything visible.** Restriction is opt-in **per module**. A module nobody restricted behaves exactly as today. |
| D3 | Nested teams (department → squad) | **Flat teams.** No `parent_team_id` in v1. |

Settled elsewhere and not reopened here: tenancy is `workspace_id`. There is no
`organization_id` (PLAN_11_IMPLT §2). A team lives inside one workspace.

---

## 2. What exists today

| Piece | Where | What it does |
|---|---|---|
| Workspace role | `workspace_members.role` → `workspace_role` enum `owner · admin · editor · viewer` (`src/db/schema/auth.ts`) | One role per member. `requireRole(min)` checks it (`src/plugins/auth.ts`). |
| Token scopes | `api_tokens.scopes`, `hasScope` / `requireScope` | `read:infra`, `write:support`, … **Tokens only**: a session always passes, because the role governs. |
| Dashboard grants | `dashboard_grants` (PLAN_12 D4) | Per-object narrowing. No grants means nothing changed; `role ∩ grant`; admins are not locked out; no access answers 404. |
| Dataset policies | `dataset_policies` (PLAN_12 D5) | Row and column restrictions on subjects `role · user · embed`. Restrictions compose by AND. |
| K8s bindings | `k8s_bindings` (PLAN_5 K2) | Per-namespace verbs for a subject. The `team` subject kind is **reserved** in the schema and unused. |
| Free-text `team` | `projects.team`, `monitored_services.team`, `k8s_workload_owners.team` | A string. Nothing joins on it, nothing checks it, and the same team is spelled three ways. |
| Route registry | `src/modules/index.ts` → `apiModules` | One route plugin per feature. This is the natural enforcement seam (§6). |

Teams reuse the shapes above rather than inventing new ones. "No rows means
nothing changed", "a grant narrows, never widens" and "admins administer, so
they are not locked out" are all the D4 dashboard-grant rules, applied to whole
modules.

---

## 3. Three concepts, kept apart

Most team features go wrong by folding these three into one table.

1. **Team.** Who belongs together. A named group of workspace members. A
   member can be in any number of teams. A team grants nothing by itself.
2. **Module access.** What someone may *use*. A grant names a subject (a team
   or one user), a module, and a level. It only matters for a module that has
   been marked **restricted**.
3. **Ownership.** Who is *responsible* for an object. An application, a
   monitored service, a node or a cluster belongs to a team. **Ownership is
   not access.** Owning an app does not hide it from anyone else. It drives
   "My team" filters, alert and incident routing, the calendar's "Mine"
   filter, and cost allocation.

Visibility with clear owners is what most companies want most of the time.
Hard restriction is for the few places where it matters: infrastructure
control, production, security findings, the bill, customer support data.

---

## 4. Data model

All tables live in the `ibrahim` schema and carry `workspace_id`. Use the next
free migration number (see `docs/MIGRATIONS.md`). Every change is additive.

```ts
// teams — a named group inside one workspace
teams: {
  id: uuid pk,
  workspaceId: uuid → workspaces (cascade),
  slug: text,               // unique per workspace, used in URLs and filters
  name: text,
  description: text default '',
  createdBy: uuid → users,
  createdAt, updatedAt,
}  // unique (workspace_id, slug)

// team_members — many members ↔ many teams
teamMembers: {
  teamId: uuid → teams (cascade),
  userId: uuid → users (cascade),
  teamRole: text  'maintainer' | 'member',
  addedBy: uuid → users,
  createdAt,
}  // pk (team_id, user_id)

// module_settings — which modules are restricted at all (D2: absent row = open)
moduleSettings: {
  workspaceId: uuid → workspaces (cascade),
  module: text,             // a key from §5, validated by the app, not an enum
  restricted: boolean default false,
  updatedBy, updatedAt,
}  // pk (workspace_id, module)

// module_grants — who may use a restricted module, and how far
moduleGrants: {
  id: uuid pk,
  workspaceId: uuid → workspaces (cascade),
  subjectKind: text  'team' | 'user',
  subjectId: uuid,          // team id or user id, checked at write time
  module: text,
  level: text  'view' | 'operate' | 'manage',
  expiresAt: timestamptz null,   // temporary access; checked on read, no sweep needed
  createdBy, createdAt,
}  // unique (workspace_id, subject_kind, subject_id, module)

// resource_owners — one generic ownership table
resourceOwners: {
  workspaceId: uuid → workspaces (cascade),
  resourceType: text,       // 'application' | 'monitored_service' | 'infra_node' | 'k8s_cluster' | ...
  resourceId: text,
  teamId: uuid → teams (cascade),
  createdBy, createdAt,
}  // pk (workspace_id, resource_type, resource_id) — one owning team per object
```

Why these shapes:

- **`module` is text, not an enum.** Adding a module is then a code change and
  never a migration (the `platform` viz-type precedent, PLAN_12 D7). The app
  validates the key against §5.
- **One generic `resource_owners` table**, not an `owner_team_id` column on ten
  tables. Ownership lands module by module without ten migrations, and the
  "My team" filter is one join. The cost is no FK to the resource, so a
  module's delete path removes its owner row (the same way the §5.2
  dependents guard is registered).
- **One owning team per object.** Shared ownership is how nobody owns
  something. Several teams can still *use* it through module access.
- **The free-text `team` columns are migrated, then retired.** A one-off
  backfill creates a team per distinct string and writes `resource_owners`.
  The columns stay read-only for one release, then go.
- **No `parent_team_id`** (D3).

---

## 5. Module catalogue

A module is a user-facing area of the product. It maps to one or more route
plugins in `apiModules` and to the token scope domains those routes already
check. Token scopes stay finer than modules, and that is fine (§6.4).

| Module key | Name in the UI | Route plugins | Scope domains |
|---|---|---|---|
| `apps` | Applications, deployments, CI | applications · appStory · previews · deployments · pipelines · ci-insights | `apps` `deployments` `pipelines` |
| `observe` | Observe, logs, traces, SLOs | observe · slos · telemetry | `observe` |
| `alerts` | Alerts and incidents | alerts | `alerts` |
| `remediation` | Auto-Fix | remediation | `infra` |
| `fleet` | Fleet Agents, server cost, load shedding | infra · shedding | `infra` |
| `kubernetes` | Kubernetes | k8s | `infra` |
| `cloud` | Cloud, cloud cost, topology | cloud-accounts · cloud · topology | `infra` |
| `cloudflare` | Cloudflare | cloudflare | `infra` |
| `workflows` | Workflows, state machines | workflows · state-machines | `workflows` `state-machines` |
| `data` | Data sources, SQL, saved searches, datasets, Marketplace installs | data-sources · query-proxy · saved-searches · sql-scripts · datasets · analytics · apps (`/apps/install*`) | `connectors` `query` `searches` `datasets` |
| `dashboards` | Dashboards, visualizations | dashboards · visualizations | `dashboards` `visualizations` |
| `api` | API Builder, API Catalog | api-builder · api-environments · mock-servers · api-catalog | `endpoints` `api-catalog` |
| `models` | Models | models | `models` |
| `assistant` | Assistant, MCP | assistant · mcp | `assistant` |
| `support` | Support, trackers | support · trackers | `support` |
| `pages` | Pages | pages · page-templates · page-databases | `pages` |
| `security` | Security testing | pentest | `security` |
| `testing` | Load testing | loadtests | — |

**Core, never restricted:** auth · workspaces · api-tokens · secrets ·
realtime · overview · calendar · health. These either administer the workspace
itself (role-gated as today) or read across modules (§6.2).

Root routes (`rootModules`: shared and embedded dashboards, static assets,
OIDC) have no member session and are out of scope. Their own capability
(share token, signed embed, public asset) still decides.

### Levels

| Level | Allows | Examples |
|---|---|---|
| `view` | Every read route of the module | Browse nodes, read logs, open a case |
| `operate` | Day-to-day writes | Deploy, acknowledge an alert, run a workflow, reply to a case, run a node command |
| `manage` | Configuring the module itself | Create deploy targets, edit Auto-Fix policies, add connectors, change node policy |

The default mapping is by route: `GET`/`HEAD` → `view`, any other method →
`operate`, and a route that already calls `requireRole('admin')` → `manage`.
A route can override its level explicitly where the method lies (a `POST`
search is a `view`).

---

## 6. The access rule and where it is enforced

### 6.1 Resolution

```ts
function moduleLevel(ws, user, module): Level | 'none' {
  const role = memberRole(ws, user)                  // today's role
  if (!role) return 'none'
  const ceiling = ROLE_CEILING[role]                 // viewer → view, editor → operate, admin/owner → manage
  if (role === 'owner' || role === 'admin') return ceiling   // admins administer the grants (D4 precedent)
  if (!isRestricted(ws, module)) return ceiling      // D2: an open module behaves exactly as today

  const grants = grantsFor(ws, module, { user, teams: teamsOf(ws, user) })
    .filter(g => !g.expiresAt || g.expiresAt > now)
  const best = max(grants.map(g => g.level))         // UNION across the user's teams and direct grants
  return min(best ?? 'none', ceiling)                // D1: the role is the ceiling
}
```

- **Union across grants.** Someone in Platform and in SRE gets both teams'
  modules. Grants never subtract from each other. Restrictions live in the
  `restricted` flag, not in a grant, so adding a grant can only widen within
  the ceiling. Nobody has to fear adding one.
- **Min with the ceiling** (D1). The role keeps its meaning.
- **Admins and owners always pass.** They manage the grants. A rule they
  could lock themselves out of would be a rule they disable.

Effective access is cached per `(workspace, user)` in Redis with a
per-workspace version counter (`access-ver:<ws>`). Any write to teams,
members, settings or grants bumps the counter. A short TTL bounds expiry
drift. This follows the `sess-revoked:<userId>` precedent: no key scans.

### 6.2 HTTP: one hook at the registry

`apiModules` becomes a list of `{ module, plugin }`. Registration adds one
`preHandler` per plugin that resolves the route's level (§5) and calls
`requireModule(module, level)`. **No route file changes** in the first pass.

A refusal is `403 module_restricted` with the module named. The existence of a
module is no secret, and an honest refusal tells somebody whom to ask. (This
is not the 404 rule for *objects*. Per-object restriction, TM3, keeps 404 so
a restricted object cannot be enumerated.)

Routes that read **across** modules use `hasModule(req, module, 'view')` and
**leave out** what the caller cannot see, the way `/calendar` already handles
token scopes. Leaving out is reported (`allowed: false` / a `gaps` entry),
never shown as empty:

- `/overview`, `/calendar`
- `/applications/:id/overview` · `/story` (alerts, security and pipeline items)
- assistant tools and MCP (below)
- realtime ticket topics (`POST /realtime/ticket` refuses a topic of a
  module the caller cannot view)

### 6.3 Paths that are not HTTP

`requireRole` only guards HTTP, which is why `requireMemberRole` exists. Every
non-HTTP path that acts **as a person** re-checks `moduleLevel` against the
database at execution time:

- **Assistant and MCP.** A scope's tool subset is intersected with the
  caller's modules (as it is with their role today). An approved action
  request re-checks the **approver**.
- **Workflows.** An action that reaches another module (`support`,
  `support_ai`, `report`, node commands) runs as the workflow's **author** with
  the access they hold *today*, re-read at run time. This is the PLAN_10
  `investigate` / PLAN_12 `report` precedent. A demoted author's schedule
  cannot read past them.
- **Engines that act as the platform** (alert evaluator, scrapers, deploy
  runner, rollout engine) are not people and are not gated. Restricting
  `data` must not stop an alert rule from evaluating.

### 6.4 Tokens

A token belongs to a user. Its effective access is
`moduleLevel(user) ∩ token scopes`. A token can never do more than its
owner can, and revoking a grant reaches every token the person issued. Scope
strings do not change, so no issued token breaks.

### 6.5 Frontend

- `GET /me/access` → `{ modules: { [key]: level | 'none' }, teams: [...] }`.
- The sidebar, the topbar app launcher and the command bar hide `none`
  modules. A deep link into one shows a "you don't have access, ask
  <maintainers>" page instead of a broken screen.
- Hiding is convenience only. The server enforces.

---

## 7. Team management

| Action | Who |
|---|---|
| Create, rename or delete a team | admin |
| Add or remove members | admin, or a **maintainer** of that team |
| Restrict a module or write grants | admin only |
| Assign an owner team to an object | anyone with `manage` on its module, or a maintainer of the receiving team |

A maintainer adding somebody widens that person's access to whatever the
team holds. This is deliberate delegation (it is how GitHub team maintainers
work), and it is bounded twice: by the person's own role ceiling, and by an
audit row on every membership change. A maintainer cannot change what the
team is granted.

Lifecycle:

- **Removing a member from the workspace** deletes their `team_members` rows
  for that workspace's teams in the same transaction. FK cascade cannot do it,
  because a user row is shared across workspaces.
- **Deleting a team** cascades its grants. The objects it owned become
  **unowned**, never deleted. An "Unowned" filter makes them findable.
- **Every write** (team, member, setting, grant, owner) goes to `auditLogs`.

---

## 8. Ownership in use

Ownership earns its place through what reads it:

- **"My team" filter** on `/apps`, `/observe`, `/infrastructure`,
  `/kubernetes`, `/alerts`, `/support/cases`, and the calendar's "Mine".
- **Alert routing.** A rule on an owned service defaults its channels to the
  owning team's, and an incident opened from it is assigned to that team.
- **Cost allocation.** `/cost` and `/cloud` group by owning team where the
  object is known.
- **Kubernetes.** `k8s_workload_owners` resolves to a team id instead of a
  string. Labels stay the fallback, and the UI says when it fell back.
- **Assistant.** "Who owns this?" is answered from the row, not guessed from
  a label.

---

## 9. Does it fit a real company?

| Group | Setup | Covered by |
|---|---|---|
| Platform team | `fleet` `kubernetes` `cloud` = manage. Those modules restricted, so other teams get view or nothing. | TM2 |
| Product squad | `apps` operate, owns its applications, `observe` view | TM1 (ownership) + TM2 |
| SRE / on-call | `alerts` `observe` `remediation` operate, across everything | TM2 |
| Support desk | `support` operate. Infra modules restricted, no grant. | TM2 |
| Finance | `cloud` view, workspace role viewer | TM2 |
| Security | `security` manage, view elsewhere (unrestricted modules) | TM2 |
| Contractor | User grant on one module, `expiresAt` set | TM2 |
| Manager in several squads | Many teams, viewer role. Sees the union. | TM1 + TM2 |
| Engineer in two squads | Member of both, union of both | TM2 |
| Squad restricted to *its own* apps only | Needs per-object access | **TM3** |
| Staging for the squad, production for release managers only | Needs environment-scoped grants | **TM3** |
| Department → squad hierarchy | Model each level as a flat team, add people to both (D3) | v1 workaround |
| Teams kept in sync from Okta / Azure AD | Identity-provider group → team | **TM4** |

Module-level access by team covers most org charts. The two gaps that matter
(a squad restricted to its own objects, production deploys) are per-object and
per-environment. That is TM3, and the tables above leave room for it without a
rewrite.

---

## 10. Phases

Phase prefix is **TM** to avoid colliding with PLAN_7's T0–T6.

### TM1 — Teams and ownership (no access change)

- Migration: `teams`, `team_members`, `resource_owners`.
- `src/modules/teams/`: CRUD for teams and members, maintainer rules (§7),
  audit.
- Ownership: `PUT/DELETE /owners/:resourceType/:resourceId`, an owner chip on
  application, service, node and cluster detail.
- Backfill the free-text `team` columns into teams and owner rows.
- "My team" and "Unowned" filters (§8), and alert-routing defaults.
- Frontend: `/settings` → Teams (list, members, maintainers).
- **Risk: none to access.** Nothing is refused that was allowed before.

### TM2 — Module access

- Migration: `module_settings`, `module_grants`.
- The §5 catalogue in code (`src/lib/modules.ts`), `moduleLevel` with the
  Redis cache, `requireModule` / `hasModule`.
- Registry hook (§6.2), cross-module reads, realtime topics, non-HTTP
  re-checks (§6.3), token intersection (§6.4).
- `GET /me/access`. Sidebar, launcher and command bar driven by it.
- `/settings` → Teams → Access: a module × team grid, a restrict toggle per
  module, grants with expiry.
- **"Check access as…"**: `GET /access/simulate?userId=` answers what a
  member would get and through which grant, without logging in as them (the
  D5 policy-simulate precedent).
- Tests: open module unchanged for every role. Restricted module with union
  across two teams. Ceiling holds for a viewer. Admin never locked out. Expired
  grant ignored. Token never exceeds its owner. Workflow author demoted →
  action refused. Assistant tool subset narrowed.

### TM3 — Per-object and per-environment access

- Grants on an object: an application, a cluster, a node group, an
  environment (`production`). The same `subjectKind/subjectId/level` shape
  plus `resourceType/resourceId`.
- Restricted objects answer **404** (§6.2).
- K8s bindings switch on their reserved `team` subject.
- Production deploy policy: deploying to an environment marked protected
  needs a grant on it, on top of the existing approval rules.

### TM4 — Enterprise

- SSO/SCIM group → team sync (a synced team's membership is read-only in
  the UI).
- Team-owned API tokens (service accounts that survive a person leaving).
- Per-team on-call schedules feeding alert escalation.

---

## 11. Out of scope, on purpose

- **Nested teams** (D3). Flat teams cover v1. Inheritance rules are where
  permission systems get hard to reason about.
- **Elevation through a team** (D1). The workspace role stays the ceiling.
- **Deny grants.** A grant only ever widens within the ceiling, and the only
  narrowing control is `restricted`. A deny rule would make "add a grant"
  risky, the same reason dataset policies compose by AND only.
- **Per-team roles that replace the workspace role.** One role per member,
  teams narrow it.
- **An organization above workspaces.** Tenancy is the workspace.
- **Hiding a module without enforcing it.** If the sidebar hides it, the
  server refuses it.

---

## 12. Built (2026-11-09)

Backend in `ibrahim-service`, one migration (`0102_teams`: `teams` · `team_members` ·
`module_settings` · `module_grants` · `resource_owners` · `resource_grants` ·
`team_oncall_schedules` · `users.service_team_id`). `test/teams.test.ts` (21 tests) covers every
phase end to end.

| Piece | Where |
|---|---|
| Module catalogue + level rules (pure) | `src/lib/modules.ts` |
| Effective access, Redis hash cache, invalidation | `src/modules/teams/access.ts` |
| Registry gate, `hasModule` / `canRead` / `assertObjectAccess` | `src/modules/teams/gate.ts`, wired in `src/app.ts` from `pluginModules` in `src/modules/index.ts` |
| Teams, members, ownership, module + object grants, simulate, team tokens | `src/modules/teams/routes.ts` |
| Ownership helpers, `?team=` filter, legacy label import | `src/modules/teams/ownership.ts`, `list-scope.ts` |
| Team delete / member leave cleanup | `src/modules/teams/lifecycle.ts` |
| Service accounts | `src/modules/teams/service-accounts.ts` |
| On-call | `src/modules/teams/oncall.ts` |
| SCIM 2.0 | `src/modules/teams/scim.ts` |
| Assistant tool → module map | `src/modules/assistant/tool-modules.ts` |

### Routes

- Teams: `GET/POST /teams` · `GET/PATCH/DELETE /teams/:teamId` · `POST /teams/import-legacy` ·
  `POST /teams/:teamId/members` · `PATCH/DELETE /teams/:teamId/members/:userId`
- Ownership: `GET /owners[?resourceType&teamId|ids]` · `PUT/DELETE /owners/:resourceType/:resourceId`
  — ownable: application · monitored_service · infra_node · k8s_cluster · workflow · dashboard ·
  cloud_account · data_source. `?team=mine|<slug>|unowned` on `/applications`, `/services`,
  `/infra/nodes`, `/k8s/clusters`.
- Module access: `GET /me/access` · `GET /access/modules` · `PUT /access/modules/:module` ·
  `POST /access/grants` (upsert) · `DELETE /access/grants/:id` · `GET /access/simulate?userId=`
- Objects (TM3): `GET /access/objects/:type/:id` · `POST /access/objects/:type/:id/grants` ·
  `DELETE /access/objects/grants/:id` — types application · environment · k8s_cluster · infra_node.
- Team tokens (TM4): `GET/POST /teams/:teamId/tokens` · `DELETE /teams/:teamId/tokens/:tokenId`
- On-call (TM4): `GET/PUT/DELETE /teams/:teamId/oncall` · `GET /oncall/now`
- SCIM (TM4): `/api/v1/scim/v2/{ServiceProviderConfig,ResourceTypes,Users,Groups}` with an API
  token holding the new `write:scim` scope.

### Where the build departs from the plan above

- **The editor ceiling is `manage`, not `operate`.** With admins exempt, an `operate` ceiling would
  have made `manage` unreachable by anyone it applies to. Editors configure modules today; the
  ceiling keeps that, and `admin`-only routes stay admin-only through their own role guard.
- **A per-object grant is `view` or `operate`.** Configuring is the module's business, so an object
  has no `manage` tier. Reading an object needs `view` on it; any write needs `operate`.
- **A restricted object stays restricted after its grants expire.** Every `resource_grants` row
  counts towards "restricted", expired or not. A grant running out must never REOPEN something.
- **Object checks run from the route template** (`/applications/:id`, `…/environments/:envId`,
  `/k8s/clusters/:id`, `/infra/nodes/:id`), reading the param the handler reads. A deploy also checks
  the environment it RESOLVED, so the default environment cannot be used to get round a
  protected one. Lists exclude hidden ids in SQL.
- **Workflow actions** (index · k8s · node-command · support · support_ai · tracker · report ·
  loadtest) re-check the author's module access at send time. A workflow whose author has
  **left** the workspace keeps its pre-teams behaviour. Membership was never a condition for those
  actions, and teams must not quietly stop someone's automation. `report` still refuses on its own,
  as it did.
- **Service accounts are user rows.** Every auth path assumes a token has a user (actor ids,
  membership, role), so a team token's owner is a user: no password, an `svc-<teamId>@service.ibrahim.invalid`
  address (RFC 2606, no identity provider issues it), workspace role `editor` and pinned there
  (promotion to admin/owner refused), member of its team. Its access is therefore exactly the
  team's grants, with no second rule for machines. Deleting the team deletes the user, and with it
  every token.
- **On-call is computed, not stored per shift.** An incident opened by an alert on a service a team
  OWNS is assigned to whoever is on call for that team right then, with a timeline entry saying why.
  No owner or no schedule means unassigned, as before.
- **SCIM**: a provisioned member starts as `viewer` (SCIM has no workspace role). Deactivating
  removes the member from THIS workspace only, because an account spans workspaces. Name and
  email edits are accepted and not applied, for the same reason. An owner is never removed. Groups
  become `source = 'scim'` teams whose membership the UI refuses to edit (`409 team_synced`). Filters:
  `eq` on userName / emails.value / displayName / externalId, anything else refused (`invalidFilter`).
  The token owner must still be a workspace admin, re-checked on every call.
- **Not gated:** `rootModules` (share, embed, static assets, OIDC), webhooks (no auth), and the
  platform's own engines. Cross-module readers that now honour modules: `/calendar`, `/overview`
  (recent alerts, ES clusters), the app overview/story, CI ship verdict, realtime tickets, assistant
  tool offer + run + approval, MCP tool list.

### Not done

- Frontend gaps (the UI itself is built in `website/ibrahim`: Settings → Teams and Access, owner
  chips, object access panels, `?team=` filters on `/apps`, `/observe` and `/infrastructure`, and
  hiding modules in the sidebar and launcher). No Team filter on the Kubernetes cluster list yet. An
  owner change does not refresh the filtered lists until they refetch. A page that renders a raw
  error without `QueryState` shows the raw `module_restricted` text for another module's call.
  Nothing has been opened in a browser.
- `forgetOwner` is not yet called from each module's delete path. A deleted object leaves an
  orphan `resource_owners` row, which is harmless because every reader joins through the object
  list, and the ownership list shows it until removed.
- The free-text `team` columns are imported on demand (`POST /teams/import-legacy`), not dropped.
- Nothing tried against a real identity provider (Okta, Entra) or a live paging setup.
