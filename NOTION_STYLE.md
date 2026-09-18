# Notion-Style Pages Recommendation

## Purpose

Build a Notion-style workspace experience on top of the existing `pages` module.
The goal is not to clone every Notion feature at once, but to make pages useful
as structured operating spaces for startup work, task tracking, product
management, project management, knowledge bases, and similar workflows.

The current backend already has the right foundation:

- Nested pages through `pages.parent_id`.
- Ordered page trees through fractional `position` keys.
- Block-based documents through `blocks`.
- Opaque block `type`, `props`, and `content`, which allows custom block types.
- Page metadata through `pages.properties`.
- Attachments, search, version history, restore, duplication, realtime updates,
  and presence.

The next layer should add:

- A template gallery.
- Template instantiation APIs.
- Structured database-like blocks.
- Opinionated starter packs for common team workflows.

## Product Direction

Pages should become a flexible workspace surface where a user can start from a
blank page or choose a ready-made template. Templates should create a page tree,
pre-filled blocks, and structured properties that let the frontend render tables,
kanban boards, timelines, calendars, and dashboards.

The initial experience should feel like:

1. User opens Pages.
2. User clicks New from template.
3. User chooses a template such as Startup OS, Task Tracker, Product Lifecycle,
   or Project Management.
4. Backend creates the full page structure.
5. Frontend opens the root page with child pages and starter data already in
   place.

## Recommended Implementation Path

Start with a fast, low-risk template layer that uses the existing `pages` and
`blocks` tables. Do not introduce a full Notion database engine in the first
step.

Use TypeScript template fixtures in the backend, then materialize them into real
workspace pages and block rows.

After the template system is useful, add stronger database primitives if needed:

- `page_templates`
- `page_template_versions`
- `page_databases`
- `page_database_views`
- `page_database_rows`

This phased approach gives us useful templates quickly while preserving a path
to richer database behavior later.

## Current Backend Capabilities

The existing schema already supports most of the document model:

- `pages.title`, `icon`, `cover`, and `properties` hold page metadata.
- `pages.parent_id` and `position` support a nested sidebar tree.
- `pages.doc` and `doc_version` cache the materialized document.
- `blocks.type`, `props`, and `content` are intentionally flexible.
- `page_versions` store snapshots for history and restore.
- `page_attachments` support uploaded files and images.

The existing routes already support:

- `GET /api/v1/pages`
- `GET /api/v1/pages/tree`
- `GET /api/v1/pages/search`
- `POST /api/v1/pages`
- `GET /api/v1/pages/:id`
- `PATCH /api/v1/pages/:id`
- `POST /api/v1/pages/:id/move`
- `POST /api/v1/pages/:id/duplicate`
- `DELETE /api/v1/pages/:id`
- `POST /api/v1/pages/:id/restore`
- `GET /api/v1/pages/:id/blocks`
- `PATCH /api/v1/pages/:id/blocks`
- Page versions, attachments, and presence endpoints.

## Missing Layer

The missing layer is not basic page editing. It is product structure:

- A template catalog.
- Template metadata such as category, preview, description, and recommended use.
- Template page trees.
- Starter block content.
- Structured properties for tasks, projects, roadmap items, CRM records, etc.
- Database-like views over page collections.

## Template API Requirements

Add endpoints similar to:

```http
GET /api/v1/page-templates
GET /api/v1/page-templates/:templateId
POST /api/v1/page-templates/:templateId/create
```

### `GET /api/v1/page-templates`

Returns available templates.

Response shape:

```json
{
  "items": [
    {
      "id": "startup-os",
      "name": "Startup OS",
      "category": "startup",
      "description": "Company home, OKRs, roadmap, hiring, fundraising, and investor updates.",
      "icon": { "kind": "emoji", "value": "🚀" },
      "tags": ["startup", "ops", "company"],
      "rootTitle": "Startup OS"
    }
  ]
}
```

### `GET /api/v1/page-templates/:templateId`

Returns one template, including its page tree and block summary.

This is useful for a preview screen before creation.

### `POST /api/v1/page-templates/:templateId/create`

Creates real pages and blocks in the current workspace.

Request shape:

```json
{
  "parentId": null,
  "title": "Acme Startup OS",
  "variables": {
    "companyName": "Acme",
    "projectName": "Mobile Launch"
  }
}
```

Response shape:

```json
{
  "rootPage": {
    "id": "uuid",
    "title": "Acme Startup OS"
  },
  "createdPages": [
    { "id": "uuid", "title": "Acme Startup OS" },
    { "id": "uuid", "title": "OKRs" },
    { "id": "uuid", "title": "Roadmap" }
  ]
}
```

## Template Creation Logic

Template creation should run inside a database transaction.

Required behavior:

1. Validate template id.
2. Validate `parentId` belongs to the current workspace if provided.
3. Check max page depth before creating nested pages.
4. Create pages in parent-first order.
5. Generate new page ids.
6. Generate new block ids.
7. Preserve page hierarchy from the template.
8. Preserve block hierarchy from the template.
9. Replace variables such as `{{companyName}}` in titles and text content.
10. Materialize each page document into `pages.doc`.
11. Set `pages.doc_version`, `plain_text`, and `block_count`.
12. Write audit events.
13. Publish page tree realtime events.

The API should be idempotency-key aware if template creation can be retried by
the frontend.

## Template Fixture Shape

Suggested internal TypeScript shape:

```ts
interface PageTemplate {
  id: string
  name: string
  category: string
  description: string
  icon?: unknown
  tags: string[]
  variables?: Array<{
    key: string
    label: string
    defaultValue?: string
    required?: boolean
  }>
  pages: TemplatePage[]
}

interface TemplatePage {
  key: string
  title: string
  icon?: unknown
  properties?: Record<string, unknown>
  blocks?: TemplateBlock[]
  children?: TemplatePage[]
}

interface TemplateBlock {
  type: string
  props?: Record<string, unknown>
  content?: unknown
  children?: TemplateBlock[]
}
```

Page `key` values let blocks reference other pages inside the same template
before real ids exist.

## Custom Block Types

The current `blocks` table supports arbitrary block types. We can add frontend
renderers and backend validation gradually for these block types:

- `database`
- `tableView`
- `kanbanView`
- `calendarView`
- `timelineView`
- `status`
- `relation`
- `rollup`
- `linkedPage`
- `dashboardEmbed`
- `queryEmbed`
- `task`
- `callout`
- `decision`
- `metric`

Initial backend behavior can treat these as opaque blocks. Later we can add
schema validation for specific block types where needed.

## Database-Like Views

For the first version, database views can be represented as blocks with props.

Example:

```json
{
  "type": "kanbanView",
  "props": {
    "source": "children",
    "groupBy": "status",
    "sortBy": "priority",
    "filters": [
      { "property": "archived", "operator": "equals", "value": false }
    ]
  },
  "content": []
}
```

The frontend can interpret this as:

- Source rows from child pages.
- Read each child page's `properties`.
- Group by `status`.
- Render cards using page title, icon, assignee, due date, and priority.

This avoids a heavy backend database abstraction at first.

## Stronger Database Model

If page databases become a core product feature, add dedicated tables later:

```text
page_databases
page_database_properties
page_database_views
page_database_rows
page_database_cells
```

This would support:

- Efficient filtering and sorting.
- Typed properties.
- Relations between databases.
- Rollups.
- Permissions around database rows.
- API access to structured records.

Do this only after the template/block version proves the UX.

## Built-In Templates

### Startup OS

Purpose: central operating system for a startup.

Pages:

- Company Home
- Vision and Mission
- OKRs
- Product Roadmap
- Weekly Leadership Meeting
- Investor Updates
- Fundraising CRM
- Hiring Pipeline
- Company Wiki
- Metrics Dashboard

Useful properties:

- Owner
- Status
- Quarter
- Priority
- Function
- Due date

Useful views:

- OKRs by quarter.
- Roadmap by status.
- Hiring by stage.
- Fundraising CRM by investor stage.

### Task Tracker

Purpose: simple team task management.

Pages:

- Task Tracker Home
- All Tasks
- My Tasks
- Backlog
- Current Sprint
- Completed

Useful properties:

- Status: Backlog, Todo, Doing, Review, Done
- Priority: Low, Medium, High, Urgent
- Assignee
- Due date
- Project
- Sprint

Useful views:

- Kanban by status.
- Table sorted by due date.
- My open tasks.
- Completed this week.

### Product Management Lifecycle

Purpose: manage discovery, planning, delivery, launch, and feedback.

Pages:

- Product Home
- Discovery
- User Research
- Feedback Inbox
- PRDs
- Roadmap
- Release Plan
- Launch Checklist
- Metrics Review
- Retrospective

Useful properties:

- Product area
- Stage: Discovery, Definition, Build, Launch, Measure
- PM owner
- Engineering owner
- Confidence
- Impact
- Effort
- Release target

Useful views:

- Roadmap timeline.
- PRDs by stage.
- Feedback by product area.
- Launch checklist by owner.

### Project Management

Purpose: manage projects from kickoff through delivery.

Pages:

- Project Home
- Project Brief
- Milestones
- Tasks
- Timeline
- Risks
- Decisions
- Meeting Notes
- Status Updates
- Retrospective

Useful properties:

- Project status
- Owner
- Stakeholders
- Start date
- Due date
- Risk level
- Dependency

Useful views:

- Timeline by milestone.
- Risks by severity.
- Tasks by owner.
- Decisions by date.

### Knowledge Base

Purpose: internal documentation.

Pages:

- Knowledge Base Home
- Engineering
- Product
- Operations
- Sales
- Support
- Policies
- Runbooks

Useful properties:

- Owner
- Team
- Review date
- Verified
- Topic

Useful views:

- Docs by team.
- Docs needing review.
- Recently updated docs.

### Meeting Notes

Purpose: recurring and one-off meeting documentation.

Pages:

- Meeting Notes Home
- Team Meetings
- One-on-Ones
- Customer Calls
- Decision Log

Useful properties:

- Meeting date
- Participants
- Team
- Action items
- Decisions

Useful views:

- Meetings by date.
- Open action items.
- Decisions by project.

## Frontend Requirements

The frontend should provide:

- Template gallery modal or full page.
- Template category filters.
- Template preview.
- Create from template action.
- Optional variable form before creation.
- Sidebar update after creation.
- Direct navigation to the created root page.
- Renderers for custom blocks.
- Table, kanban, calendar, and timeline views over child pages.

The first screen after creating a template should be the usable workspace, not a
marketing or explanation page.

## Backend Requirements

Backend implementation should:

- Keep templates workspace-safe.
- Never reuse block ids from fixtures directly.
- Never let one workspace reference pages or attachments from another.
- Create pages and blocks in a transaction.
- Enforce page depth limits.
- Enforce page block limits.
- Materialize `doc`, `plainText`, and `blockCount`.
- Write audit events.
- Publish realtime tree updates.
- Support idempotency keys for create-from-template.
- Keep template fixtures versioned in code initially.

## Search Requirements

Template-created content should be searchable immediately.

This means:

- `plain_text` must be generated during creation.
- Text inside blocks must be extracted consistently with the existing block
  materialization logic.
- Template metadata should be searchable in the gallery.

## Permissions

Use existing page permissions:

- `read:pages` for listing and previewing templates.
- `write:pages` for creating templates into a workspace.
- Viewer can browse templates.
- Editor can instantiate templates.
- Admin is not required unless future templates create privileged resources.

## Audit Events

Recommended audit actions:

- `page_template.create`
- `page_template.instantiate`
- `page.create`
- `page.edit`

At minimum, template creation should record:

- Template id.
- Root page id.
- Number of pages created.
- Number of blocks created.
- Actor id.
- Workspace id.

## Realtime Events

After template creation:

- Publish page tree creation event for the root page.
- Optionally publish one batched event containing all created page ids.
- Avoid sending one noisy event per block unless the frontend needs live
  collaboration during creation.

## Suggested First Milestone

Milestone 1 should deliver:

- Built-in TypeScript template fixtures.
- `GET /api/v1/page-templates`.
- `GET /api/v1/page-templates/:templateId`.
- `POST /api/v1/page-templates/:templateId/create`.
- Startup OS template.
- Task Tracker template.
- Project Management template.
- Basic template variable replacement.
- Transactional page/block creation.
- Tests for successful creation, invalid template id, invalid parent id, and
  workspace isolation.

## Suggested Second Milestone

Milestone 2 should deliver:

- Product Management Lifecycle template.
- Knowledge Base template.
- Meeting Notes template.
- Frontend template gallery.
- Custom block renderers for table, kanban, status, and linked page.
- Child-page property views.

## Suggested Third Milestone

Milestone 3 should deliver:

- Dedicated database tables if needed.
- Typed properties.
- Advanced filters.
- Relations and rollups.
- Calendar and timeline views.
- Template versioning.
- User-created templates.

## Non-Goals For First Version

Avoid these in the first version:

- Full CRDT document editing.
- Full Notion database parity.
- Formula language.
- Cross-workspace template sharing.
- Marketplace templates.
- Per-block permissions.
- Public template publishing.

These are all possible later, but they should not block useful templates.

## Open Questions

- Should templates be global fixtures only, or can workspaces save their own
  pages as templates?
- Should database-like blocks read from child pages only, or from arbitrary page
  queries?
- Should templates be localized?
- Should template creation support dry-run preview with estimated page/block
  counts?
- Should template-created pages include a `templateId` in `pages.properties`?

## Recommendation

Proceed with the fixture-based template system first.

It fits the current architecture, avoids a large schema expansion, and gives the
product an immediate Notion-style feel. The backend already has the primitives;
the highest-value work is packaging them into opinionated workflows that users
can create in one click.
