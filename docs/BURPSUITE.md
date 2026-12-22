# AI-Native Pentest Platform

## Purpose

Build a Burp Suite-inspired security testing workspace inside Ibrahim, focused on authorized, defensive application and API testing. The feature should help teams move from API inventory to scoped testing, evidence-backed findings, replayable requests, and remediation guidance.

This is not a general network attack tool. The product must be target-scoped, workspace-aware, rate-limited, auditable, and safe by default.

## Product Positioning

Burp Suite is strongest as a hands-on web security workbench: proxy, repeater, scanner, intruder, comparer, decoder, findings, and manual tester workflow.

Ibrahim should not copy the UI one-for-one. The opportunity is to make the workflow AI-native:

- Generate a pentest plan from API catalog, OpenAPI specs, observed traffic, telemetry, auth schemes, and prior incidents.
- Explain why each check matters before running it.
- Keep all actions scoped to approved targets.
- Convert evidence into developer-readable findings.
- Suggest fixes, tests, and remediation workflows.
- Let a human approve higher-impact active testing.

## Safety And Authorization Model

Security testing features must obey these constraints from day one:

- Only test workspace-owned or explicitly approved targets.
- Reuse existing SSRF and egress allow-list logic for all outbound requests.
- Never scan arbitrary IP ranges.
- Never perform credential theft, persistence, destructive exploitation, malware behavior, or stealth.
- Default to passive analysis and low-impact checks.
- Require explicit confirmation for active probing.
- Log every run, target, generated plan, request, finding, and actor.
- Redact secrets from stored evidence.
- Enforce role and token scopes.
- Provide rate limits and concurrency limits per workspace.

Recommended permission split:

- `read:security` for targets, runs, and findings.
- `write:security` for target setup and finding triage.
- `run:security` for executing pentest runs.
- `admin` role for target approval and high-impact testing settings.

## MVP Scope

The MVP should create the security testing backbone without trying to build every Burp feature immediately.

### MVP Capabilities

1. Security target profiles
2. AI/static pentest plan generation from API catalog metadata
3. Passive and safe active run records
4. Normalized findings
5. Evidence snapshots
6. Human-readable remediation guidance
7. Frontend workspace for reviewing plans, runs, and findings

### MVP Non-Goals

- Full intercepting proxy
- Arbitrary fuzzing
- Browser extension
- Intruder-style attack payloads
- Unauthenticated internet-wide scanning
- Exploit chaining
- Shell access or post-exploitation
- Automated destructive tests

## Core Concepts

### Target

A target is an approved application or API that can be tested.

Supported MVP target sources:

- API catalog API
- API catalog spec version
- Manual base URL
- Application environment URL

Target metadata:

- Name
- Base URL
- Environment: `development`, `staging`, `production`, `custom`
- Ownership note
- Approval status
- Auth profile reference
- Rate limits
- Allowed methods
- Allowed paths
- Blocked paths
- Tags

### Auth Profile

An auth profile describes how test requests authenticate.

MVP options:

- None
- Bearer token
- Basic auth
- API key in header
- API key in query

Secrets should be stored through the existing vault mechanism, not directly in table JSON.

Future options:

- OAuth2 client credentials
- OAuth2 authorization code helper
- Cookie/session import
- Recorded browser login flow
- Per-endpoint auth overrides

### Pentest Plan

A pentest plan is a structured list of checks generated from target metadata, API catalog data, observed traffic, and optional user intent.

The plan should contain:

- Check ID
- Title
- Category
- Severity estimate
- Confidence estimate
- Target endpoint or path pattern
- Preconditions
- Safety level
- Whether active probing is required
- Explanation
- Expected evidence
- Recommended remediation if confirmed

MVP plan categories:

- Missing auth declaration
- Risky unauthenticated endpoint
- IDOR candidate
- Input validation candidate
- Sensitive data exposure candidate
- Deprecated endpoint still exposed
- Unsafe method exposure
- Missing security headers
- CORS review
- Error disclosure review

### Run

A run is a concrete execution or analysis of a plan against a target.

Run modes:

- `passive`: analyze catalog/spec/telemetry/observed traffic without sending test requests.
- `safe_active`: send low-impact requests only after explicit approval.
- `agentic`: future mode where the AI agent iterates within strict policies.

MVP should implement `passive` fully and define `safe_active` structurally.

Run statuses:

- `queued`
- `planning`
- `awaiting_approval`
- `running`
- `completed`
- `failed`
- `cancelled`

### Finding

A finding is a normalized security issue with evidence and remediation.

Finding fields:

- Title
- Severity: `info`, `low`, `medium`, `high`, `critical`
- Confidence: `low`, `medium`, `high`
- Status: `open`, `accepted`, `false_positive`, `fixed`, `risk_accepted`
- Category
- OWASP mapping, where applicable
- Affected target
- Endpoint/method/path
- Evidence
- Impact
- Recommendation
- Replay hint
- First seen / last seen
- Created by run ID

## Backend Requirements

### New Module

Add a backend module:

```text
src/modules/pentest/
  routes.ts
  schemas.ts
  service.ts
  planner.ts
  runner.ts
  serialize.ts
```

Route registration:

- Import `pentestRoutes` in `src/modules/index.ts`.
- Add it to `apiModules`.
- Mount under `/api/v1/security`.

### Database Schema

Add:

```text
src/db/schema/pentest.ts
```

Export it from:

```text
src/db/schema.ts
```

Add migration:

```text
drizzle/0077_ai_native_pentest.sql
```

Recommended tables:

#### `pentest_targets`

Purpose: approved target profiles.

Columns:

- `id`
- `workspace_id`
- `name`
- `description`
- `source_kind`: `manual`, `catalog_api`, `catalog_spec_version`, `application_environment`
- `source_ref`
- `base_url`
- `environment`
- `approval_status`: `draft`, `approved`, `archived`
- `scope`
- `auth_profile`
- `rate_limits`
- `tags`
- `created_by`
- `updated_by`
- `created_at`
- `updated_at`

Indexes:

- `(workspace_id, created_at)`
- `(workspace_id, name)`
- `(workspace_id, approval_status)`

#### `pentest_runs`

Purpose: one planning or execution run.

Columns:

- `id`
- `workspace_id`
- `target_id`
- `mode`
- `status`
- `trigger`
- `plan`
- `target_snapshot`
- `summary`
- `error`
- `started_at`
- `finished_at`
- `created_by`
- `created_at`

Indexes:

- `(workspace_id, created_at)`
- `(workspace_id, status)`
- `(target_id, created_at)`

#### `pentest_findings`

Purpose: normalized security findings.

Columns:

- `id`
- `workspace_id`
- `target_id`
- `run_id`
- `title`
- `category`
- `severity`
- `confidence`
- `status`
- `method`
- `path`
- `endpoint_ref`
- `owasp`
- `evidence`
- `impact`
- `recommendation`
- `replay`
- `fingerprint`
- `first_seen_at`
- `last_seen_at`
- `created_at`
- `updated_at`

Indexes:

- `(workspace_id, severity)`
- `(workspace_id, status)`
- `(target_id, status)`
- unique `(workspace_id, fingerprint)` for deduplication

### API Routes

#### Targets

```http
GET /api/v1/security/targets
POST /api/v1/security/targets
GET /api/v1/security/targets/:id
PATCH /api/v1/security/targets/:id
POST /api/v1/security/targets/:id/approve
DELETE /api/v1/security/targets/:id
```

Notes:

- Creating a target starts as `draft`.
- Approval requires admin role.
- Runs require `approval_status = approved`.
- Manual base URLs must pass URL validation and SSRF checks.

#### Plans

```http
POST /api/v1/security/targets/:id/plan
```

Response:

```json
{
  "target": {},
  "checks": [],
  "riskSummary": {},
  "requiresApproval": false
}
```

The planner should work before a run is created, so users can inspect what will be tested.

#### Runs

```http
GET /api/v1/security/runs
POST /api/v1/security/runs
GET /api/v1/security/runs/:id
POST /api/v1/security/runs/:id/cancel
```

MVP behavior:

- `passive` run generates plan and findings from metadata only.
- `safe_active` run can be accepted in the schema but may return `not_implemented` until active checks are implemented.

#### Findings

```http
GET /api/v1/security/findings
GET /api/v1/security/findings/:id
PATCH /api/v1/security/findings/:id
```

Finding filters:

- Target
- Run
- Severity
- Status
- Category
- Confidence

Patchable fields:

- Status
- Severity override
- Confidence override
- Assignee if workspace users support it later
- Notes if notes are introduced later

### Planner Logic

The MVP planner should be deterministic first, then AI-assisted later.

Inputs:

- Target profile
- Catalog API
- Current spec version
- Catalog endpoints
- Security schemes
- Parameters
- Request bodies
- Responses
- Tags
- Deprecated flags

Rules:

- Endpoint has empty `security` while API has global auth: generate missing auth check.
- Path has `{id}`, `{userId}`, `{accountId}`, `{tenantId}`, `{orgId}`: generate IDOR candidate.
- Mutating method without auth metadata: generate risky unauthenticated mutation check.
- Request body exists: generate input validation check.
- Deprecated endpoint exists: generate deprecated exposure check.
- Response schema or path suggests sensitive fields: generate sensitive data exposure review.
- Public CORS/security headers check can be target-level, not endpoint-level.

AI enhancement later:

- Summarize check rationale.
- Prioritize likely business risk.
- Generate remediation text by framework/language.
- Cluster duplicate checks.

### Runner Logic

MVP runner:

- Creates a run.
- Snapshots target.
- Generates plan.
- Converts high-confidence passive issues into findings.
- Stores summary.
- Emits audit event.

Future active runner:

- Executes safe probes through guarded fetch.
- Enforces method/path allow-lists.
- Enforces per-target rate limits.
- Redacts request and response evidence.
- Stops on error budgets.
- Streams progress through realtime channels.

### Audit Events

Add audit actions:

- `pentest.target.create`
- `pentest.target.update`
- `pentest.target.approve`
- `pentest.target.delete`
- `pentest.plan.generate`
- `pentest.run.create`
- `pentest.run.cancel`
- `pentest.finding.update`

### Assistant Integration

Future assistant tools:

- `security_list_targets`
- `security_generate_plan`
- `security_start_run`
- `security_list_findings`
- `security_explain_finding`
- `security_suggest_fix`

Any tool that starts a run must require explicit user approval when active requests are involved.

## Frontend Requirements

The frontend should feel like a security workbench, not a marketing page.

### Navigation

Add a top-level area:

```text
Security
  Targets
  Plans
  Runs
  Findings
```

Future navigation:

```text
Security
  Targets
  Proxy
  Repeater
  Scanner
  Findings
  Reports
```

### Targets View

Purpose: manage approved testing scope.

Features:

- List targets with approval status, environment, last run, open findings.
- Create target from:
  - API catalog
  - application environment
  - manual URL
- Show target scope:
  - base URL
  - allowed paths
  - blocked paths
  - methods
  - rate limits
- Admin approval action.
- Warning banner for production targets.

### Plan Builder View

Purpose: let users inspect what the AI/security planner wants to test.

Features:

- Select target.
- Generate plan.
- Group checks by category and severity.
- Show rationale and safety level.
- Toggle checks on/off before run.
- Highlight checks that require active probing.
- Require confirmation for active mode.

### Runs View

Purpose: track pentest execution.

Features:

- List runs by status, target, mode, date.
- Run detail page with:
  - status timeline
  - target snapshot
  - generated plan
  - findings created
  - logs or progress
  - error details
- Cancel active run.

### Findings View

Purpose: triage security issues.

Features:

- Severity/status filters.
- Group by target and category.
- Finding detail drawer/page:
  - evidence
  - affected endpoint
  - impact
  - recommendation
  - replay hint
  - related API catalog endpoint
  - status update
- Bulk status updates.
- Export report later.

### Design Notes

- Use dense, scan-friendly tables.
- Avoid oversized hero content.
- Use severity colors sparingly:
  - critical: red
  - high: orange/red
  - medium: amber
  - low: blue
  - info: gray
- Findings need clear hierarchy: severity, affected asset, evidence, recommendation.
- Active testing controls must be explicit and hard to trigger accidentally.

## AI-Native Behavior

AI should act as a security analyst, not as an unrestricted attacker.

Good AI tasks:

- Turn OpenAPI specs into a test plan.
- Explain why a check is relevant.
- Rank checks by likely business impact.
- Summarize evidence.
- Generate remediation guidance.
- Draft developer tickets.
- Compare findings between runs.
- Suggest regression tests.

Restricted AI tasks:

- Do not generate malware.
- Do not generate stealth or evasion.
- Do not provide credential theft flows.
- Do not propose destructive exploitation.
- Do not run active checks without approval.
- Do not expand scope beyond approved targets.

## Future Extensions

### Intercepting Proxy

Burp-like proxy for capturing browser/app traffic.

Backend:

- Proxy listener or agent.
- Request/response capture store.
- TLS certificate management.
- Secret redaction.
- Scope filtering.

Frontend:

- Traffic table.
- Request/response inspector.
- Scope toggle.
- Send to Repeater.
- Create finding from request.

### Repeater

Manual request editor for replaying and comparing HTTP requests.

Backend:

- Saved request table.
- Replay endpoint using guarded fetch.
- Response history.
- Diff support.

Frontend:

- Request builder.
- Headers/body/query editor.
- Response viewer.
- History timeline.
- Send response to finding evidence.

### Scanner

Automated active checks.

Backend:

- Check registry.
- Active runner.
- Rate/concurrency controls.
- Result normalizer.
- Safety classification.

Frontend:

- Scanner policy editor.
- Check selection.
- Live progress.
- Finding review queue.

### Intruder-Like Parameter Testing

Controlled fuzzing for parameters and request bodies.

Backend:

- Payload sets.
- Strict rate limits.
- Per-parameter test policies.
- Abort thresholds.

Frontend:

- Parameter selector.
- Payload strategy picker.
- Results matrix.

### Auth And Session Analyzer

Detect weak auth/session patterns.

Checks:

- Missing auth on sensitive endpoints.
- Inconsistent role enforcement.
- Weak cookie flags.
- Token leakage in URLs.
- Session fixation candidates.
- Excessive token lifetime hints.

### API Catalog Security Diff

Security review when API specs change.

Examples:

- New unauthenticated endpoint added.
- Mutating endpoint lost security declaration.
- Deprecated endpoint restored.
- Sensitive response field introduced.
- New public route appears in production.

### Telemetry-Driven Prioritization

Use observed traffic and errors to prioritize findings.

Signals:

- High-traffic endpoints.
- Recent 5xx spikes.
- Auth failures.
- Sensitive service tags.
- Public internet exposure.
- Incidents linked to endpoint.

### Remediation Automation

Integrate with existing remediation/workflow modules.

Actions:

- Open tracker ticket.
- Generate fix guidance.
- Generate regression test.
- Attach API catalog context.
- Trigger validation run after fix.

### Reports

Generate executive and developer reports.

Report types:

- Pentest summary
- Findings by severity
- Findings by service/team
- OWASP API Top 10 mapping
- Remediation SLA
- Before/after comparison

## Suggested Phases

### Phase 0: Documentation And Architecture

Deliverables:

- This document.
- Data model proposal.
- API route proposal.
- Frontend workflow map.
- Safety and authorization model.

Exit criteria:

- Team agrees on scope and non-goals.
- MVP does not include arbitrary scanning or full proxy behavior.

### Phase 1: Backend Foundation

Deliverables:

- `pentest_targets`
- `pentest_runs`
- `pentest_findings`
- `/api/v1/security/targets`
- `/api/v1/security/runs`
- `/api/v1/security/findings`
- Audit events
- Unit tests for schema validation and planner logic

Exit criteria:

- Users can define approved targets.
- Passive runs can create findings.
- Findings can be triaged.

### Phase 2: Planner MVP

Deliverables:

- Catalog-based deterministic planner.
- Plan preview endpoint.
- Passive findings from metadata.
- OWASP API mapping.
- Remediation text templates.

Exit criteria:

- A catalog API can produce a meaningful security plan without sending traffic.

### Phase 3: Frontend MVP

Deliverables:

- Security navigation.
- Targets list/detail/create.
- Plan preview.
- Run list/detail.
- Findings list/detail/triage.

Exit criteria:

- A user can go from target to plan to run to finding without leaving the UI.

### Phase 4: Safe Active Checks

Deliverables:

- Guarded active request runner.
- Target approval enforcement.
- Rate limits.
- Low-impact checks:
  - security headers
  - CORS
  - auth-required smoke checks
  - error disclosure
  - method exposure
- Evidence redaction.

Exit criteria:

- Active checks can run safely against approved staging targets.

### Phase 5: AI Analyst Layer

Deliverables:

- AI-generated plan rationale.
- Finding explanation.
- Remediation suggestions.
- Duplicate clustering.
- Risk prioritization.
- Assistant tools with approval gates.

Exit criteria:

- AI improves analyst productivity without expanding scope automatically.

### Phase 6: Proxy And Repeater

Deliverables:

- Scoped traffic capture.
- Request/response history.
- Manual replay.
- Diff response history.
- Create finding from captured request.

Exit criteria:

- Manual tester workflow becomes practical inside the platform.

### Phase 7: Advanced Scanner And CI Gates

Deliverables:

- Active scanner registry.
- API spec security diff.
- CI/CD security gate.
- Regression validation.
- Scheduled scans.

Exit criteria:

- Teams can continuously detect API security regressions.

## MVP Implementation Checklist

Backend:

- [ ] Add `src/db/schema/pentest.ts`.
- [ ] Export schema from `src/db/schema.ts`.
- [ ] Add migration `drizzle/0077_ai_native_pentest.sql`.
- [ ] Add `src/modules/pentest/schemas.ts`.
- [ ] Add `src/modules/pentest/planner.ts`.
- [ ] Add `src/modules/pentest/service.ts`.
- [ ] Add `src/modules/pentest/routes.ts`.
- [ ] Register routes in `src/modules/index.ts`.
- [ ] Add audit events.
- [ ] Add tests for planner rules.
- [ ] Add route tests for target/run/finding lifecycle.

Frontend:

- [ ] Add Security navigation.
- [ ] Add Targets page.
- [ ] Add Target create/edit/approve flow.
- [ ] Add Plan preview page.
- [ ] Add Run detail page.
- [ ] Add Findings page.
- [ ] Add Finding detail and status update.
- [ ] Add production warning and active-test confirmation.

Security:

- [ ] Enforce workspace scoping.
- [ ] Enforce role and token scopes.
- [ ] Enforce target approval before runs.
- [ ] Reuse SSRF guard for URLs.
- [ ] Redact secrets from evidence.
- [ ] Rate-limit run creation and active checks.
- [ ] Record audit logs.

## Open Questions

- Should this feature be called `Security`, `Pentest`, `AppSec`, or `Attack Surface` in the UI?
- Should active testing be allowed in production at all, or require an admin-level workspace setting?
- Should targets reuse load-test approved targets, or maintain a separate security target registry?
- Should findings sync into the existing support/tracker modules in MVP or later?
- Should auth profiles be shared with API Builder and Load Tests?
- Should the first active checks use the existing load-test runner infrastructure, direct backend fetch, or a new isolated security worker?

## Recommended First Build

Start with Phase 1 and Phase 2:

- Target registry
- Passive planner
- Run records
- Findings
- Basic frontend for target, plan, run, and finding review

This gives the platform a real AI-native pentest foundation quickly. The Burp-style proxy, repeater, scanner, and fuzzing features can then be added as extensions on top of the same target, run, and finding model.
