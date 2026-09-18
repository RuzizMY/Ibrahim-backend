import { errors } from '../../lib/errors.js'
import { generateNKeysBetween } from '../../lib/fracindex.js'
import { newId } from '../../lib/ids.js'
import {
  type InferredProperty,
  inferSchema,
  isLegacyView,
  legacyCells,
  legacyViewKeys,
  legacyViewToDbView,
} from '../page-databases/legacy.js'
import { type BlockRow, type DocBlock, buildTree, docPlainText, extractText } from './service.js'

/**
 * NOTION_STYLE.md milestone 1 — built-in page templates.
 *
 * Templates are TypeScript fixtures, versioned with the code. `renderTemplate`
 * turns one into a creation plan (fresh page ids, fresh block ids, positions,
 * materialized docs) without touching the database, so the whole expansion is
 * unit-testable; template-service.ts only writes the plan.
 *
 * Custom block types (`kanbanView`, `tableView`, `linkedPage`, …) are opaque to
 * the backend. A frontend bundle without a renderer downgrades them to
 * paragraphs, which is why view blocks carry a short caption as content.
 *
 * Cross-page references: any block prop named `<x>PageKey` is rewritten to
 * `<x>PageId` holding the real page id of the template page with that key.
 *
 * Milestone 3 adds real databases (`TemplatePage.database`) and
 * workspace-authored templates, which share this exact shape — see
 * page-databases/template-capture.ts for the page → template direction.
 */

export interface TemplateVariable {
  key: string
  label: string
  defaultValue?: string
  required?: boolean
}

export interface TemplateBlock {
  type: string
  props?: Record<string, unknown>
  content?: unknown
  children?: TemplateBlock[]
}

export interface TemplatePage {
  key: string
  title: string
  icon?: unknown
  properties?: Record<string, unknown>
  blocks?: TemplateBlock[]
  children?: TemplatePage[]
  /** milestone 3: this page hosts a database; every child is one of its rows */
  database?: TemplateDatabase
  /** row pages only: property key → cell value (relation values are page keys) */
  cells?: Record<string, unknown>
}

/**
 * A database inside a template. Everything is addressed by template keys, so
 * the definition is portable: property `key`s are unique across the whole
 * template, view configs name properties by key, and property configs use
 * `databasePageKey` / `relationPropertyKey` / `targetPropertyKey` for
 * references a real database stores as ids.
 */
export interface TemplateDatabase {
  inline?: boolean
  properties: Array<{ key: string; name: string; type: string; config?: Record<string, unknown> }>
  /** `key` lets a `database` block pin a view via `viewKey` */
  views: Array<{ key?: string; name: string; type: string; config?: Record<string, unknown> }>
}

export interface PageTemplate {
  id: string
  /** bumped whenever the fixture changes shape — recorded in the audit entry */
  version: number
  name: string
  category: string
  description: string
  icon?: unknown
  tags: string[]
  variables?: TemplateVariable[]
  /** exactly one root; the tree hangs off it */
  root: TemplatePage
  /** absent on built-ins; workspace templates are loaded from page_templates */
  source?: 'builtin' | 'workspace'
  createdBy?: string | null
  updatedAt?: string
}

// ── block builders ──────────────────────────────────────────────────────────

const text = (value: string): unknown => [{ type: 'text', text: value, styles: {} }]
const emoji = (value: string) => ({ kind: 'emoji', value })

const h1 = (value: string): TemplateBlock => ({ type: 'heading', props: { level: 1 }, content: text(value) })
const h2 = (value: string): TemplateBlock => ({ type: 'heading', props: { level: 2 }, content: text(value) })
const h3 = (value: string): TemplateBlock => ({ type: 'heading', props: { level: 3 }, content: text(value) })
const p = (value: string): TemplateBlock => ({ type: 'paragraph', content: text(value) })
const bullet = (value: string, children?: TemplateBlock[]): TemplateBlock => ({
  type: 'bulletListItem',
  content: text(value),
  ...(children ? { children } : {}),
})
const numbered = (value: string): TemplateBlock => ({ type: 'numberedListItem', content: text(value) })
const todo = (value: string, checked = false): TemplateBlock => ({
  type: 'checkListItem',
  props: { checked },
  content: text(value),
})
const callout = (value: string, icon = '💡'): TemplateBlock => ({
  type: 'callout',
  props: { icon },
  content: text(value),
})
const linkedPage = (pageKey: string, label: string): TemplateBlock => ({
  type: 'linkedPage',
  props: { pageKey },
  content: text(label),
})

type ViewType = 'tableView' | 'kanbanView' | 'calendarView' | 'timelineView'

interface ViewOptions {
  /** rows come from this template page's children; defaults to the page holding the block */
  sourceKey?: string
  groupBy?: string
  sortBy?: string
  sortDirection?: 'asc' | 'desc'
  dateProperty?: string
  endDateProperty?: string
  filters?: Array<{ property: string; operator: string; value: unknown }>
  properties?: string[]
}

function view(type: ViewType, caption: string, opts: ViewOptions = {}): TemplateBlock {
  const { sourceKey, ...rest } = opts
  return {
    type,
    props: {
      title: caption,
      source: 'children',
      ...(sourceKey ? { sourcePageKey: sourceKey } : {}),
      filters: [],
      ...rest,
    },
    content: text(caption),
  }
}

const table = (caption: string, opts?: ViewOptions) => view('tableView', caption, opts)
const kanban = (caption: string, opts?: ViewOptions) => view('kanbanView', caption, opts)
const timeline = (caption: string, opts?: ViewOptions) => view('timelineView', caption, opts)
const calendar = (caption: string, opts?: ViewOptions) => view('calendarView', caption, opts)

/** A child page used as a database row: properties drive the views, blocks are the body. */
function row(key: string, title: string, properties: Record<string, unknown>, blocks: TemplateBlock[] = []): TemplatePage {
  return { key, title, properties, blocks }
}

// ── fixtures ────────────────────────────────────────────────────────────────

const startupOs: PageTemplate = {
  id: 'startup-os',
  version: 1,
  name: 'Startup OS',
  category: 'startup',
  description: 'Company home, OKRs, roadmap, hiring, fundraising, and investor updates.',
  icon: emoji('🚀'),
  tags: ['startup', 'ops', 'company', 'okrs', 'fundraising'],
  variables: [{ key: 'companyName', label: 'Company name', defaultValue: 'Our Company' }],
  root: {
    key: 'home',
    title: '{{companyName}} OS',
    icon: emoji('🚀'),
    blocks: [
      h1('{{companyName}} Company Home'),
      callout('Start here. Everything the team needs to run {{companyName}} lives below.', '🏠'),
      h2('Operating pages'),
      linkedPage('vision', 'Vision and Mission'),
      linkedPage('okrs', 'OKRs'),
      linkedPage('roadmap', 'Product Roadmap'),
      linkedPage('leadership', 'Weekly Leadership Meeting'),
      linkedPage('metrics', 'Metrics Dashboard'),
      h2('Capital and people'),
      linkedPage('investor-updates', 'Investor Updates'),
      linkedPage('fundraising', 'Fundraising CRM'),
      linkedPage('hiring', 'Hiring Pipeline'),
      linkedPage('wiki', 'Company Wiki'),
    ],
    children: [
      {
        key: 'vision',
        title: 'Vision and Mission',
        icon: emoji('🧭'),
        blocks: [
          h2('Vision'),
          p('What does the world look like when {{companyName}} succeeds?'),
          h2('Mission'),
          p('What do we do every day to get there?'),
          h2('Values'),
          bullet('Customer obsession'),
          bullet('Bias for action'),
          bullet('Write it down'),
        ],
      },
      {
        key: 'okrs',
        title: 'OKRs',
        icon: emoji('🎯'),
        blocks: [
          p('One page per objective. Key results live inside each objective.'),
          table('OKRs by quarter', { groupBy: 'quarter', properties: ['owner', 'status', 'quarter', 'confidence'] }),
        ],
        children: [
          row('okr-1', 'Reach product-market fit', { owner: '', status: 'On track', quarter: 'Q1', confidence: 0.7 }, [
            h3('Key results'),
            todo('40% of users say they would be very disappointed without us'),
            todo('Weekly retention above 30% for 8 weeks'),
          ]),
          row('okr-2', 'Build a repeatable sales motion', { owner: '', status: 'At risk', quarter: 'Q1', confidence: 0.4 }, [
            h3('Key results'),
            todo('10 paying customers from outbound'),
            todo('Sales cycle under 30 days'),
          ]),
        ],
      },
      {
        key: 'roadmap',
        title: 'Product Roadmap',
        icon: emoji('🗺️'),
        blocks: [
          kanban('Roadmap by status', { groupBy: 'status', sortBy: 'priority' }),
          timeline('Roadmap timeline', { dateProperty: 'startDate', endDateProperty: 'dueDate' }),
        ],
        children: [
          row('rm-1', 'Onboarding revamp', { status: 'In progress', priority: 'High', function: 'Product', owner: '', startDate: null, dueDate: null }),
          row('rm-2', 'Usage-based billing', { status: 'Planned', priority: 'Medium', function: 'Engineering', owner: '', startDate: null, dueDate: null }),
          row('rm-3', 'Mobile app beta', { status: 'Idea', priority: 'Low', function: 'Product', owner: '', startDate: null, dueDate: null }),
        ],
      },
      {
        key: 'leadership',
        title: 'Weekly Leadership Meeting',
        icon: emoji('📅'),
        blocks: [
          h2('Agenda'),
          numbered('Metrics review (10 min)'),
          numbered('OKR check-in (10 min)'),
          numbered('Issues and decisions (30 min)'),
          numbered('Action items (10 min)'),
          h2('Action items'),
          todo('Owner — action — due date'),
        ],
      },
      {
        key: 'investor-updates',
        title: 'Investor Updates',
        icon: emoji('✉️'),
        blocks: [
          p('Monthly update to investors. Duplicate the template below each month.'),
          h2('Template'),
          h3('Highlights'),
          bullet(''),
          h3('Lowlights'),
          bullet(''),
          h3('Key metrics'),
          bullet('MRR:'),
          bullet('Burn:'),
          bullet('Runway:'),
          h3('Asks'),
          bullet(''),
        ],
      },
      {
        key: 'fundraising',
        title: 'Fundraising CRM',
        icon: emoji('💰'),
        blocks: [
          kanban('Investors by stage', { groupBy: 'stage', properties: ['firm', 'checkSize', 'owner', 'nextStep'] }),
        ],
        children: [
          row('inv-1', 'Example Ventures', { stage: 'Intro', firm: 'Example Ventures', checkSize: '', owner: '', nextStep: 'Send deck' }),
          row('inv-2', 'Sample Capital', { stage: 'Pitched', firm: 'Sample Capital', checkSize: '', owner: '', nextStep: 'Follow up' }),
        ],
      },
      {
        key: 'hiring',
        title: 'Hiring Pipeline',
        icon: emoji('🧑‍💼'),
        blocks: [kanban('Candidates by stage', { groupBy: 'stage', properties: ['role', 'owner', 'source'] })],
        children: [
          row('cand-1', 'Candidate — Founding Engineer', { stage: 'Screen', role: 'Founding Engineer', owner: '', source: 'Referral' }),
          row('cand-2', 'Candidate — Product Designer', { stage: 'Onsite', role: 'Product Designer', owner: '', source: 'Inbound' }),
        ],
      },
      {
        key: 'wiki',
        title: 'Company Wiki',
        icon: emoji('📚'),
        blocks: [
          p('How we work at {{companyName}}.'),
          bullet('Onboarding'),
          bullet('Tools and access'),
          bullet('Benefits and policies'),
        ],
      },
      {
        key: 'metrics',
        title: 'Metrics Dashboard',
        icon: emoji('📈'),
        blocks: [
          callout('Embed a dashboard here, or track weekly numbers in the table below.', '📊'),
          { type: 'metric', props: { label: 'MRR', value: null, unit: 'USD' }, content: text('MRR') },
          { type: 'metric', props: { label: 'Active users', value: null }, content: text('Active users') },
          { type: 'metric', props: { label: 'Runway', value: null, unit: 'months' }, content: text('Runway') },
        ],
      },
    ],
  },
}

const taskTracker: PageTemplate = {
  id: 'task-tracker',
  version: 1,
  name: 'Task Tracker',
  category: 'tasks',
  description: 'Simple team task management with a kanban board, backlog, sprint, and completed views.',
  icon: emoji('✅'),
  tags: ['tasks', 'kanban', 'sprint', 'team'],
  variables: [{ key: 'teamName', label: 'Team name', defaultValue: 'Team' }],
  root: {
    key: 'home',
    title: '{{teamName}} Tasks',
    icon: emoji('✅'),
    blocks: [
      callout('All tasks live under All Tasks. The other pages are filtered views of it.', '📌'),
      linkedPage('all', 'All Tasks'),
      linkedPage('mine', 'My Tasks'),
      linkedPage('backlog', 'Backlog'),
      linkedPage('sprint', 'Current Sprint'),
      linkedPage('done', 'Completed'),
    ],
    children: [
      {
        key: 'all',
        title: 'All Tasks',
        icon: emoji('🗂️'),
        properties: {
          schema: {
            status: { type: 'status', options: ['Backlog', 'Todo', 'Doing', 'Review', 'Done'] },
            priority: { type: 'select', options: ['Low', 'Medium', 'High', 'Urgent'] },
            assignee: { type: 'person' },
            dueDate: { type: 'date' },
            project: { type: 'text' },
            sprint: { type: 'text' },
          },
        },
        blocks: [
          kanban('Tasks by status', { groupBy: 'status', sortBy: 'priority', properties: ['assignee', 'dueDate', 'priority'] }),
          table('All tasks', { sortBy: 'dueDate', sortDirection: 'asc', properties: ['status', 'priority', 'assignee', 'dueDate', 'project', 'sprint'] }),
        ],
        children: [
          row('t-1', 'Set up the team workspace', { status: 'Done', priority: 'Medium', assignee: null, dueDate: null, project: '', sprint: 'Sprint 1' }),
          row('t-2', 'Write the onboarding checklist', { status: 'Doing', priority: 'High', assignee: null, dueDate: null, project: '', sprint: 'Sprint 1' }, [
            todo('Accounts and access'),
            todo('First-week goals'),
          ]),
          row('t-3', 'Review open bugs', { status: 'Todo', priority: 'Urgent', assignee: null, dueDate: null, project: '', sprint: 'Sprint 1' }),
          row('t-4', 'Plan next sprint', { status: 'Backlog', priority: 'Low', assignee: null, dueDate: null, project: '', sprint: '' }),
        ],
      },
      {
        key: 'mine',
        title: 'My Tasks',
        icon: emoji('🙋'),
        blocks: [
          table('My open tasks', {
            sourceKey: 'all',
            sortBy: 'dueDate',
            filters: [
              { property: 'assignee', operator: 'equals', value: '@me' },
              { property: 'status', operator: 'notEquals', value: 'Done' },
            ],
          }),
        ],
      },
      {
        key: 'backlog',
        title: 'Backlog',
        icon: emoji('📥'),
        blocks: [
          table('Backlog', { sourceKey: 'all', sortBy: 'priority', filters: [{ property: 'status', operator: 'equals', value: 'Backlog' }] }),
        ],
      },
      {
        key: 'sprint',
        title: 'Current Sprint',
        icon: emoji('🏃'),
        blocks: [
          kanban('Sprint board', { sourceKey: 'all', groupBy: 'status', filters: [{ property: 'sprint', operator: 'equals', value: 'Sprint 1' }] }),
        ],
      },
      {
        key: 'done',
        title: 'Completed',
        icon: emoji('🏁'),
        blocks: [
          table('Completed this week', {
            sourceKey: 'all',
            sortBy: 'updatedAt',
            sortDirection: 'desc',
            filters: [
              { property: 'status', operator: 'equals', value: 'Done' },
              { property: 'updatedAt', operator: 'withinDays', value: 7 },
            ],
          }),
        ],
      },
    ],
  },
}

const projectManagement: PageTemplate = {
  id: 'project-management',
  version: 1,
  name: 'Project Management',
  category: 'projects',
  description: 'Run a project from kickoff to delivery: brief, milestones, tasks, risks, decisions, and updates.',
  icon: emoji('📋'),
  tags: ['project', 'milestones', 'risks', 'timeline'],
  variables: [{ key: 'projectName', label: 'Project name', defaultValue: 'New Project', required: false }],
  root: {
    key: 'home',
    title: '{{projectName}}',
    icon: emoji('📋'),
    properties: { status: 'Planning', owner: null, stakeholders: [], startDate: null, dueDate: null },
    blocks: [
      h1('{{projectName}}'),
      callout('Status: Planning. Update the Status Updates page every week.', '🚦'),
      h2('Project pages'),
      linkedPage('brief', 'Project Brief'),
      linkedPage('milestones', 'Milestones'),
      linkedPage('tasks', 'Tasks'),
      linkedPage('timeline', 'Timeline'),
      linkedPage('risks', 'Risks'),
      linkedPage('decisions', 'Decisions'),
      linkedPage('meetings', 'Meeting Notes'),
      linkedPage('updates', 'Status Updates'),
      linkedPage('retro', 'Retrospective'),
    ],
    children: [
      {
        key: 'brief',
        title: 'Project Brief',
        icon: emoji('📝'),
        blocks: [
          h2('Problem'),
          p('What problem does {{projectName}} solve, and for whom?'),
          h2('Goals'),
          bullet(''),
          h2('Non-goals'),
          bullet(''),
          h2('Scope'),
          p(''),
          h2('Success metrics'),
          bullet(''),
        ],
      },
      {
        key: 'milestones',
        title: 'Milestones',
        icon: emoji('🏔️'),
        blocks: [table('Milestones', { sortBy: 'dueDate', properties: ['status', 'owner', 'dueDate'] })],
        children: [
          row('m-1', 'Kickoff', { status: 'Done', owner: null, dueDate: null }),
          row('m-2', 'Design complete', { status: 'Not started', owner: null, dueDate: null }),
          row('m-3', 'Launch', { status: 'Not started', owner: null, dueDate: null }),
        ],
      },
      {
        key: 'tasks',
        title: 'Tasks',
        icon: emoji('✅'),
        blocks: [
          kanban('Tasks by status', { groupBy: 'status' }),
          table('Tasks by owner', { groupBy: 'owner', properties: ['status', 'owner', 'dueDate', 'milestone'] }),
        ],
        children: [
          row('pt-1', 'Draft project brief', { status: 'Doing', owner: null, dueDate: null, milestone: 'Kickoff' }),
          row('pt-2', 'Confirm stakeholders', { status: 'Todo', owner: null, dueDate: null, milestone: 'Kickoff' }),
        ],
      },
      {
        key: 'timeline',
        title: 'Timeline',
        icon: emoji('📆'),
        blocks: [
          timeline('Timeline by milestone', { sourceKey: 'milestones', dateProperty: 'startDate', endDateProperty: 'dueDate' }),
          calendar('Task calendar', { sourceKey: 'tasks', dateProperty: 'dueDate' }),
        ],
      },
      {
        key: 'risks',
        title: 'Risks',
        icon: emoji('⚠️'),
        blocks: [table('Risks by severity', { sortBy: 'severity', sortDirection: 'desc', properties: ['severity', 'likelihood', 'owner', 'mitigation'] })],
        children: [
          row('r-1', 'Key dependency slips', { severity: 'High', likelihood: 'Medium', owner: null, mitigation: 'Weekly sync with the dependency owner', dependency: '' }),
        ],
      },
      {
        key: 'decisions',
        title: 'Decisions',
        icon: emoji('⚖️'),
        blocks: [table('Decisions by date', { sortBy: 'date', sortDirection: 'desc', properties: ['date', 'owner', 'status'] })],
        children: [
          row('d-1', 'Decision: example', { date: null, owner: null, status: 'Proposed' }, [
            { type: 'decision', props: { status: 'proposed' }, content: text('What was decided, and why.') },
            h3('Options considered'),
            bullet(''),
          ]),
        ],
      },
      {
        key: 'meetings',
        title: 'Meeting Notes',
        icon: emoji('🗒️'),
        blocks: [
          table('Meetings by date', { sortBy: 'date', sortDirection: 'desc', properties: ['date', 'participants'] }),
          h2('Meeting template'),
          h3('Attendees'),
          bullet(''),
          h3('Notes'),
          bullet(''),
          h3('Action items'),
          todo(''),
        ],
      },
      {
        key: 'updates',
        title: 'Status Updates',
        icon: emoji('📣'),
        blocks: [
          h2('Week of …'),
          p('Overall status: On track / At risk / Off track'),
          h3('Progress'),
          bullet(''),
          h3('Next week'),
          bullet(''),
          h3('Blockers'),
          bullet(''),
        ],
      },
      {
        key: 'retro',
        title: 'Retrospective',
        icon: emoji('🔁'),
        blocks: [h2('What went well'), bullet(''), h2('What did not go well'), bullet(''), h2('What we will change'), todo('')],
      },
    ],
  },
}

const productLifecycle: PageTemplate = {
  id: 'product-lifecycle',
  version: 1,
  name: 'Product Management Lifecycle',
  category: 'product',
  description: 'Discovery, planning, delivery, launch, and feedback in one product workspace.',
  icon: emoji('🧪'),
  tags: ['product', 'prd', 'roadmap', 'launch', 'research'],
  variables: [{ key: 'productName', label: 'Product name', defaultValue: 'Product' }],
  root: {
    key: 'home',
    title: '{{productName}} Home',
    icon: emoji('🧪'),
    blocks: [
      callout('Stages: Discovery → Definition → Build → Launch → Measure', '🔄'),
      linkedPage('discovery', 'Discovery'),
      linkedPage('research', 'User Research'),
      linkedPage('feedback', 'Feedback Inbox'),
      linkedPage('prds', 'PRDs'),
      linkedPage('roadmap', 'Roadmap'),
      linkedPage('release', 'Release Plan'),
      linkedPage('launch', 'Launch Checklist'),
      linkedPage('metrics', 'Metrics Review'),
      linkedPage('retro', 'Retrospective'),
    ],
    children: [
      {
        key: 'discovery',
        title: 'Discovery',
        icon: emoji('🔍'),
        blocks: [h2('Opportunities'), bullet(''), h2('Assumptions to test'), bullet('')],
      },
      {
        key: 'research',
        title: 'User Research',
        icon: emoji('🎙️'),
        blocks: [table('Interviews', { sortBy: 'date', sortDirection: 'desc', properties: ['date', 'segment', 'productArea'] })],
      },
      {
        key: 'feedback',
        title: 'Feedback Inbox',
        icon: emoji('📬'),
        blocks: [kanban('Feedback by product area', { groupBy: 'productArea', properties: ['source', 'impact'] })],
        children: [row('fb-1', 'Example: export to CSV', { productArea: 'Reporting', source: 'Support', impact: 'Medium' })],
      },
      {
        key: 'prds',
        title: 'PRDs',
        icon: emoji('📄'),
        blocks: [kanban('PRDs by stage', { groupBy: 'stage', properties: ['pmOwner', 'engineeringOwner', 'releaseTarget'] })],
        children: [
          row(
            'prd-1',
            'PRD: example feature',
            { stage: 'Definition', productArea: '', pmOwner: null, engineeringOwner: null, confidence: 'Medium', impact: 'High', effort: 'Medium', releaseTarget: null },
            [h2('Problem'), p(''), h2('Requirements'), bullet(''), h2('Out of scope'), bullet(''), h2('Open questions'), bullet('')],
          ),
        ],
      },
      {
        key: 'roadmap',
        title: 'Roadmap',
        icon: emoji('🗺️'),
        blocks: [timeline('Roadmap timeline', { sourceKey: 'prds', dateProperty: 'releaseTarget' })],
      },
      {
        key: 'release',
        title: 'Release Plan',
        icon: emoji('📦'),
        blocks: [h2('Release scope'), bullet(''), h2('Rollout'), numbered('Internal'), numbered('Beta'), numbered('General availability')],
      },
      {
        key: 'launch',
        title: 'Launch Checklist',
        icon: emoji('🚀'),
        blocks: [
          todo('Docs updated'),
          todo('Support team briefed'),
          todo('Release notes published'),
          todo('Metrics dashboard ready'),
          todo('Announcement sent'),
        ],
      },
      {
        key: 'metrics',
        title: 'Metrics Review',
        icon: emoji('📈'),
        blocks: [h2('Adoption'), p(''), h2('Retention'), p(''), h2('Learnings'), bullet('')],
      },
      {
        key: 'retro',
        title: 'Retrospective',
        icon: emoji('🔁'),
        blocks: [h2('What went well'), bullet(''), h2('What did not go well'), bullet(''), h2('What we will change'), todo('')],
      },
    ],
  },
}

const knowledgeBase: PageTemplate = {
  id: 'knowledge-base',
  version: 1,
  name: 'Knowledge Base',
  category: 'docs',
  description: 'Internal documentation organized by team, with review dates and runbooks.',
  icon: emoji('📚'),
  tags: ['docs', 'wiki', 'runbooks', 'policies'],
  variables: [{ key: 'companyName', label: 'Company name', defaultValue: 'Our Company' }],
  root: {
    key: 'home',
    title: '{{companyName}} Knowledge Base',
    icon: emoji('📚'),
    blocks: [
      callout('Every doc has an owner and a review date. Stale docs show up in the review table.', '🧹'),
      table('Docs needing review', {
        sortBy: 'reviewDate',
        filters: [{ property: 'verified', operator: 'equals', value: false }],
        properties: ['owner', 'team', 'reviewDate', 'verified'],
      }),
    ],
    children: ['Engineering', 'Product', 'Operations', 'Sales', 'Support', 'Policies', 'Runbooks'].map((team) => ({
      key: team.toLowerCase(),
      title: team,
      properties: { owner: null, team, reviewDate: null, verified: false, topic: '' },
      blocks: [p(`${team} documentation for {{companyName}}.`), table(`${team} docs`, { properties: ['owner', 'reviewDate', 'verified'] })],
    })),
  },
}

const meetingNotes: PageTemplate = {
  id: 'meeting-notes',
  version: 1,
  name: 'Meeting Notes',
  category: 'meetings',
  description: 'Recurring and one-off meeting notes, action items, and a decision log.',
  icon: emoji('🗒️'),
  tags: ['meetings', 'notes', 'decisions', '1:1'],
  root: {
    key: 'home',
    title: 'Meeting Notes',
    icon: emoji('🗒️'),
    blocks: [
      linkedPage('team', 'Team Meetings'),
      linkedPage('one-on-ones', 'One-on-Ones'),
      linkedPage('customers', 'Customer Calls'),
      linkedPage('decisions', 'Decision Log'),
    ],
    children: [
      {
        key: 'team',
        title: 'Team Meetings',
        icon: emoji('👥'),
        blocks: [calendar('Meetings by date', { dateProperty: 'meetingDate' })],
        children: [
          row('mt-1', 'Weekly team sync', { meetingDate: null, participants: [], team: '' }, [
            h3('Agenda'),
            bullet(''),
            h3('Notes'),
            bullet(''),
            h3('Action items'),
            todo(''),
            h3('Decisions'),
            bullet(''),
          ]),
        ],
      },
      {
        key: 'one-on-ones',
        title: 'One-on-Ones',
        icon: emoji('🤝'),
        blocks: [h3('Talking points'), bullet(''), h3('Feedback'), bullet(''), h3('Follow-ups'), todo('')],
      },
      {
        key: 'customers',
        title: 'Customer Calls',
        icon: emoji('📞'),
        blocks: [table('Calls by date', { sortBy: 'meetingDate', sortDirection: 'desc', properties: ['meetingDate', 'participants'] })],
      },
      {
        key: 'decisions',
        title: 'Decision Log',
        icon: emoji('⚖️'),
        blocks: [table('Decisions by project', { groupBy: 'project', properties: ['date', 'owner', 'project'] })],
      },
    ],
  },
}

// A real (milestone 3) database template: typed properties, a relation from
// tasks to projects, and a rollup back — the showcase for database blocks.
const statusOptions = [
  { id: 'not-started', name: 'Not started', color: 'gray', group: 'todo' },
  { id: 'in-progress', name: 'In progress', color: 'blue', group: 'inProgress' },
  { id: 'review', name: 'Review', color: 'purple', group: 'inProgress' },
  { id: 'done', name: 'Done', color: 'green', group: 'complete' },
]
const priorityOptions = [
  { id: 'low', name: 'Low', color: 'gray' },
  { id: 'medium', name: 'Medium', color: 'yellow' },
  { id: 'high', name: 'High', color: 'orange' },
  { id: 'urgent', name: 'Urgent', color: 'red' },
]

const projectsAndTasks: PageTemplate = {
  id: 'projects-tasks',
  version: 1,
  name: 'Projects & Tasks',
  category: 'projects',
  description: 'Linked Projects and Tasks databases with board, table, calendar, and timeline views.',
  icon: emoji('🗃️'),
  tags: ['database', 'projects', 'tasks', 'kanban', 'timeline', 'calendar'],
  variables: [{ key: 'teamName', label: 'Team name', defaultValue: 'Team' }],
  root: {
    key: 'home',
    title: '{{teamName}} Projects & Tasks',
    icon: emoji('🗃️'),
    blocks: [
      callout('Projects roll up their tasks. Open a task to write its spec; change status on the board.', '📌'),
      { type: 'database', props: { databasePageKey: 'projects' }, content: [] },
      { type: 'database', props: { databasePageKey: 'tasks' }, content: [] },
    ],
    children: [
      {
        key: 'projects',
        title: 'Projects',
        icon: emoji('📁'),
        database: {
          inline: true,
          properties: [
            { key: 'p-status', name: 'Status', type: 'status', config: { options: statusOptions } },
            { key: 'p-owner', name: 'Owner', type: 'person' },
            { key: 'p-dates', name: 'Dates', type: 'date' },
            { key: 'p-tasks', name: 'Tasks', type: 'relation', config: { databasePageKey: 'tasks' } },
            {
              key: 'p-open',
              name: 'Task count',
              type: 'rollup',
              config: { relationPropertyKey: 'p-tasks', targetPropertyKey: 't-status', function: 'count' },
            },
            {
              key: 'p-estimate',
              name: 'Total estimate',
              type: 'rollup',
              config: { relationPropertyKey: 'p-tasks', targetPropertyKey: 't-estimate', function: 'sum' },
            },
          ],
          views: [
            { name: 'All projects', type: 'table', config: { sorts: [{ property: 'p-status', direction: 'asc' }] } },
            { name: 'Timeline', type: 'timeline', config: { datePropertyId: 'p-dates' } },
          ],
        },
        children: [
          { key: 'proj-1', title: 'Website relaunch', cells: { 'p-status': 'in-progress', 'p-tasks': ['task-1', 'task-2'] } },
          { key: 'proj-2', title: 'Customer onboarding', cells: { 'p-status': 'not-started', 'p-tasks': ['task-3'] } },
        ],
      },
      {
        key: 'tasks',
        title: 'Tasks',
        icon: emoji('✅'),
        database: {
          inline: true,
          properties: [
            { key: 't-status', name: 'Status', type: 'status', config: { options: statusOptions } },
            { key: 't-priority', name: 'Priority', type: 'select', config: { options: priorityOptions } },
            { key: 't-assignee', name: 'Assignee', type: 'person' },
            { key: 't-due', name: 'Due', type: 'date' },
            { key: 't-estimate', name: 'Estimate (h)', type: 'number', config: { format: 'number' } },
            { key: 't-done', name: 'Reviewed', type: 'checkbox' },
          ],
          views: [
            {
              name: 'Board',
              type: 'board',
              config: { groupByPropertyId: 't-status', sorts: [{ property: 't-priority', direction: 'desc' }] },
            },
            { name: 'All tasks', type: 'table', config: { sorts: [{ property: 't-due', direction: 'asc' }] } },
            {
              name: 'My open tasks',
              type: 'table',
              config: {
                filter: {
                  and: [
                    { property: 't-assignee', operator: 'contains', value: '@me' },
                    { property: 't-status', operator: 'notEquals', value: 'done' },
                  ],
                },
              },
            },
            { name: 'Calendar', type: 'calendar', config: { datePropertyId: 't-due' } },
          ],
        },
        children: [
          {
            key: 'task-1',
            title: 'Draft new homepage copy',
            cells: { 't-status': 'in-progress', 't-priority': 'high', 't-estimate': 6 },
            blocks: [h3('Acceptance criteria'), todo('Reviewed by marketing'), todo('Translated')],
          },
          { key: 'task-2', title: 'Migrate blog posts', cells: { 't-status': 'not-started', 't-priority': 'medium', 't-estimate': 10 } },
          { key: 'task-3', title: 'Write welcome email sequence', cells: { 't-status': 'review', 't-priority': 'urgent', 't-estimate': 4 } },
        ],
      },
    ],
  },
}


// ── legacy view upgrade ─────────────────────────────────────────────────────

/**
 * The M1 fixtures above are written with lightweight view blocks over child
 * pages' free-form properties. Built-ins now ship as real databases: every
 * page those views read from becomes a database host (schema inferred from its
 * rows, see page-databases/legacy.ts), its children become rows with typed
 * cells, and each view block becomes a database view — on the host itself, or
 * a `database` block pinned to that view when it lives on another page.
 */
export function upgradeLegacyTemplate(t: PageTemplate): PageTemplate {
  const all: TemplatePage[] = []
  const collect = (p: TemplatePage) => {
    all.push(p)
    p.children?.forEach(collect)
  }
  collect(t.root)
  const byKey = new Map(all.map((p) => [p.key, p]))

  // which pages host, and every legacy view block that reads each host
  const reads = new Map<string, Array<{ page: TemplatePage; index: number; block: TemplateBlock }>>()
  for (const page of all) {
    for (const [index, block] of (page.blocks ?? []).entries()) {
      if (!isLegacyView(block.type)) continue
      const source = (block.props?.sourcePageKey as string | undefined) ?? page.key
      if (!byKey.has(source)) continue
      const list = reads.get(source) ?? []
      list.push({ page, index, block })
      reads.set(source, list)
    }
  }
  if (reads.size === 0) return t

  const clone = structuredClone(t)
  const cloned = new Map<string, TemplatePage>()
  const collectClone = (p: TemplatePage) => {
    cloned.set(p.key, p)
    p.children?.forEach(collectClone)
  }
  collectClone(clone.root)
  // blocks to replace or drop, per page: index → replacement (null = drop)
  const edits = new Map<string, Map<number, TemplateBlock | null>>()

  for (const [hostKey, readers] of reads) {
    const host = cloned.get(hostKey)!
    const rows = host.children ?? []
    const hint = (host.properties?.schema ?? {}) as Record<string, { type?: string; options?: string[] }>
    const schema: InferredProperty[] = inferSchema(
      rows.map((r) => r.properties ?? {}),
      hint,
      readers.flatMap((r) => legacyViewKeys(r.block.props ?? {})),
    )
    const ref = (legacy: string) => `${hostKey}.${legacy}`

    const views = readers.map((r, i) => {
      const v = legacyViewToDbView(r.block.type, r.block.props ?? {}, schema, ref)
      const key = `${hostKey}#view-${i + 1}`
      const pageEdits = edits.get(r.page.key) ?? new Map<number, TemplateBlock | null>()
      pageEdits.set(
        r.index,
        r.page.key === hostKey ? null : { type: 'database', props: { databasePageKey: hostKey, viewKey: key }, content: [] },
      )
      edits.set(r.page.key, pageEdits)
      return { key, ...v }
    })

    host.database = {
      inline: false,
      properties: schema.map((p) => ({
        key: ref(p.legacy),
        name: p.name,
        type: p.type,
        ...(p.options ? { config: { options: p.options } } : {}),
      })),
      views,
    }
    if (host.properties?.schema) {
      const { schema: _drop, ...rest } = host.properties
      host.properties = Object.keys(rest).length ? rest : undefined
    }
    for (const row of rows) {
      const cells = legacyCells(row.properties ?? {}, schema, ref)
      if (Object.keys(cells).length) row.cells = cells
      // the typed cells are now the source of truth
      delete row.properties
    }
  }

  for (const [pageKey, pageEdits] of edits) {
    const page = cloned.get(pageKey)!
    page.blocks = (page.blocks ?? []).flatMap((b, i) => {
      if (!pageEdits.has(i)) return [b]
      const replacement = pageEdits.get(i)
      return replacement ? [replacement] : []
    })
  }
  return { ...clone, version: t.version + 1 }
}

export const PAGE_TEMPLATES: readonly PageTemplate[] = [
  startupOs,
  taskTracker,
  projectManagement,
  productLifecycle,
  knowledgeBase,
  meetingNotes,
  projectsAndTasks,
].map(upgradeLegacyTemplate)

export function getTemplate(id: string): PageTemplate {
  const t = PAGE_TEMPLATES.find((x) => x.id === id)
  if (!t) throw errors.notFound('page template', id)
  return t
}

// ── catalog views ───────────────────────────────────────────────────────────

export function templateSummary(t: PageTemplate) {
  return {
    id: t.id,
    source: t.source ?? 'builtin',
    version: t.version,
    name: t.name,
    category: t.category,
    description: t.description,
    icon: t.icon ?? null,
    tags: t.tags,
    rootTitle: t.root.title,
    variables: t.variables ?? [],
    pageCount: countPages(t.root),
    ...(t.source === 'workspace' ? { createdBy: t.createdBy ?? null, updatedAt: t.updatedAt } : {}),
  }
}

interface PreviewNode {
  key: string
  title: string
  icon: unknown
  blockCount: number
  blockTypes: string[]
  isDatabase: boolean
  children: PreviewNode[]
}

/** Template detail for a preview screen: the page tree and a block summary per page. */
export function templatePreview(t: PageTemplate) {
  const walk = (page: TemplatePage): PreviewNode => {
    const flat = flattenBlocks(page.blocks ?? [])
    return {
      key: page.key,
      title: page.title,
      icon: page.icon ?? null,
      blockCount: flat.length,
      blockTypes: [...new Set(flat.map((b) => b.type))],
      isDatabase: page.database !== undefined,
      children: (page.children ?? []).map(walk),
    }
  }
  const tree = walk(t.root)
  let blockCount = 0
  const sum = (n: PreviewNode): void => {
    blockCount += n.blockCount
    n.children.forEach(sum)
  }
  sum(tree)
  return { ...templateSummary(t), blockCount, tree }
}

export function matchesQuery(t: PageTemplate, q: string): boolean {
  const needle = q.trim().toLowerCase()
  if (!needle) return true
  return [t.id, t.name, t.category, t.description, ...t.tags].some((s) => s.toLowerCase().includes(needle))
}

export function countPages(page: TemplatePage): number {
  return 1 + (page.children ?? []).reduce((n, c) => n + countPages(c), 0)
}

export function countBlocks(page: TemplatePage): number {
  return flattenBlocks(page.blocks ?? []).length + (page.children ?? []).reduce((n, c) => n + countBlocks(c), 0)
}

function flattenBlocks(list: TemplateBlock[]): TemplateBlock[] {
  return list.flatMap((b) => [b, ...flattenBlocks(b.children ?? [])])
}

/** Depth of the page tree, the root counting as 1. */
export function templateDepth(page: TemplatePage): number {
  return 1 + Math.max(0, ...(page.children ?? []).map(templateDepth))
}

// ── variables ───────────────────────────────────────────────────────────────

/**
 * Resolve the caller's variables against the template's declarations. Unknown
 * keys are ignored; a required variable with no value and no default is a 400.
 */
export function resolveVariables(t: PageTemplate, input: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  const missing: string[] = []
  for (const v of t.variables ?? []) {
    const given = input[v.key]?.trim()
    const value = given || v.defaultValue || ''
    if (!value && v.required) missing.push(v.key)
    out[v.key] = value
  }
  if (missing.length) {
    throw errors.badRequest('template_variables_missing', `Missing required template variables: ${missing.join(', ')}`, {
      missing,
    })
  }
  return out
}

const VAR_RE = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g

export function substitute(value: string, vars: Record<string, string>): string {
  // an undeclared placeholder renders empty rather than leaking `{{x}}` into the page
  return value.replace(VAR_RE, (_, key: string) => vars[key] ?? '')
}

/** Deep-substitute every string inside a JSON value (block content and props). */
function substituteDeep(value: unknown, vars: Record<string, string>): unknown {
  if (typeof value === 'string') return substitute(value, vars)
  if (Array.isArray(value)) return value.map((v) => substituteDeep(v, vars))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substituteDeep(v, vars)]))
  }
  return value
}

// ── database reference rewriting (shared with template capture) ─────────────

const VIEW_REF_FIELDS = ['groupByPropertyId', 'datePropertyId', 'endDatePropertyId'] as const

/**
 * Rewrite every property reference inside a view config. Used in both
 * directions: ids → keys when capturing a page as a template, keys → ids when
 * instantiating. `map` returns the reference unchanged when it has no mapping
 * (pseudo-properties like `title`, or references outside the template).
 */
export function remapViewConfig(config: Record<string, unknown>, map: (ref: string) => string): Record<string, unknown> {
  const out: Record<string, unknown> = { ...config }
  const walk = (node: unknown): unknown => {
    if (!node || typeof node !== 'object') return node
    const n = node as Record<string, unknown>
    if (Array.isArray(n.and)) return { and: n.and.map(walk) }
    if (Array.isArray(n.or)) return { or: n.or.map(walk) }
    return typeof n.property === 'string' ? { ...n, property: map(n.property) } : n
  }
  if (config.filter) out.filter = walk(config.filter)
  if (Array.isArray(config.sorts)) {
    out.sorts = (config.sorts as Array<Record<string, unknown>>).map((s) =>
      typeof s.property === 'string' ? { ...s, property: map(s.property) } : s,
    )
  }
  for (const f of VIEW_REF_FIELDS) if (typeof config[f] === 'string') out[f] = map(config[f] as string)
  if (Array.isArray(config.visiblePropertyIds)) {
    out.visiblePropertyIds = (config.visiblePropertyIds as string[]).map(map)
  }
  if (config.propertyWidths && typeof config.propertyWidths === 'object') {
    out.propertyWidths = Object.fromEntries(
      Object.entries(config.propertyWidths as Record<string, number>).map(([k, v]) => [map(k), v]),
    )
  }
  return out
}

// ── render: template → creation plan ────────────────────────────────────────

export interface PlannedBlock {
  id: string
  parentId: string | null
  type: string
  props: Record<string, unknown>
  content: unknown
  position: string
  text: string
}

export interface PlannedPage {
  id: string
  key: string
  /** null for the template root — the caller supplies its real parent */
  parentId: string | null
  /** null for the root — the caller positions it among its real siblings */
  position: string | null
  depth: number
  title: string
  icon: unknown
  properties: Record<string, unknown>
  blocks: PlannedBlock[]
  doc: DocBlock[]
  plainText: string
  database?: PlannedDatabase
  /** set on rows: the database this page belongs to, and its cells by property id */
  rowOf?: string
  cells?: Record<string, unknown>
}

export interface PlannedDatabase {
  id: string
  inline: boolean
  properties: Array<{ id: string; name: string; type: string; config: Record<string, unknown>; position: string }>
  views: Array<{ id: string; name: string; type: string; config: Record<string, unknown>; position: string }>
}

export interface RenderOptions {
  variables?: Record<string, string>
  /** overrides the root page title (after substitution) */
  title?: string
  /** injectable for tests */
  pageId?: () => string
  blockId?: () => string
}

/** Block ids match the BlockNote-compatible shape duplicatePage mints. */
const freshBlockId = (): string => newId().replace(/-/g, '')

/**
 * Expand a template into pages in parent-first order. Every page, block,
 * database, property and view id is freshly minted — fixture content never
 * carries ids, so nothing can be shared across workspaces or instantiations.
 *
 * Reference resolution, all against keys declared in this template:
 *  - block props `pageKey` / `<x>PageKey` → `pageId` / `<x>PageId`
 *  - block prop `databasePageKey` → `databaseId` of the database that page hosts
 *  - property config `databasePageKey` / `relationPropertyKey` / `targetPropertyKey` → ids
 *  - view configs name properties by key → ids
 *  - relation cells hold page keys → page ids
 * An unresolvable key is a fixture bug and throws; a value that is not a key
 * (an id captured from a page outside the template's subtree) passes through.
 */
export function renderTemplate(t: PageTemplate, opts: RenderOptions = {}): PlannedPage[] {
  const vars = opts.variables ?? {}
  const mintPage = opts.pageId ?? newId
  const mintBlock = opts.blockId ?? freshBlockId

  // pass 1: ids for every page key, database and property key, so anything can
  // reference anything declared later
  const keyToId = new Map<string, string>()
  const dbIdByPageKey = new Map<string, string>()
  const propIdByKey = new Map<string, string>()
  const viewIdByKey = new Map<string, string>()
  const assign = (page: TemplatePage): void => {
    if (keyToId.has(page.key)) throw errors.internal(`template ${t.id}: duplicate page key "${page.key}"`)
    keyToId.set(page.key, mintPage())
    if (page.database) {
      dbIdByPageKey.set(page.key, newId())
      for (const prop of page.database.properties) {
        if (propIdByKey.has(prop.key)) throw errors.internal(`template ${t.id}: duplicate property key "${prop.key}"`)
        propIdByKey.set(prop.key, newId())
      }
      for (const view of page.database.views) if (view.key) viewIdByKey.set(view.key, newId())
    }
    page.children?.forEach(assign)
  }
  assign(t.root)

  const need = (map: Map<string, string>, key: string, what: string): string => {
    const id = map.get(key)
    if (!id) throw errors.internal(`template ${t.id}: unknown ${what} "${key}"`)
    return id
  }

  const resolveRefs = (props: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(props)) {
      if (k === 'databasePageKey' && typeof v === 'string') {
        out.databaseId = need(dbIdByPageKey, v, 'database page key')
      } else if (k === 'viewKey' && typeof v === 'string') {
        out.viewId = need(viewIdByKey, v, 'view key')
      } else if (k === 'pageKey' && typeof v === 'string') {
        out.pageId = need(keyToId, v, 'page key')
      } else if (k.endsWith('PageKey') && typeof v === 'string') {
        out[`${k.slice(0, -'PageKey'.length)}PageId`] = need(keyToId, v, `page key in ${k}`)
      } else {
        out[k] = v
      }
    }
    return out
  }

  const propRef = (ref: string): string => propIdByKey.get(ref) ?? ref

  const planBlocks = (list: TemplateBlock[]): PlannedBlock[] => {
    const out: PlannedBlock[] = []
    const walk = (nodes: TemplateBlock[], parentId: string | null): void => {
      if (nodes.length === 0) return
      const keys = generateNKeysBetween(null, null, nodes.length)
      for (const [i, node] of nodes.entries()) {
        const id = mintBlock()
        const content = substituteDeep(node.content ?? [], vars)
        out.push({
          id,
          parentId,
          type: node.type,
          props: resolveRefs(substituteDeep(node.props ?? {}, vars) as Record<string, unknown>),
          content,
          position: keys[i]!,
          text: extractText(content),
        })
        if (node.children?.length) walk(node.children, id)
      }
    }
    walk(list, null)
    return out
  }

  const planDatabase = (page: TemplatePage): PlannedDatabase => {
    const def = page.database!
    const propKeys = generateNKeysBetween(null, null, def.properties.length)
    const viewKeys = generateNKeysBetween(null, null, Math.max(def.views.length, 1))
    const properties = def.properties.map((prop, i) => {
      const { databasePageKey, relationPropertyKey, targetPropertyKey, ...config } = (prop.config ?? {}) as Record<
        string,
        unknown
      >
      if (typeof databasePageKey === 'string') config.databaseId = need(dbIdByPageKey, databasePageKey, 'database page key')
      if (typeof relationPropertyKey === 'string') config.relationPropertyId = need(propIdByKey, relationPropertyKey, 'property key')
      if (typeof targetPropertyKey === 'string') config.targetPropertyId = need(propIdByKey, targetPropertyKey, 'property key')
      return { id: propIdByKey.get(prop.key)!, name: prop.name, type: prop.type, config, position: propKeys[i]! }
    })
    const viewDefs = def.views.length ? def.views : [{ name: 'Table', type: 'table', config: {} }]
    const views = viewDefs.map((v, i) => ({
      id: ('key' in v && v.key ? viewIdByKey.get(v.key) : undefined) ?? newId(),
      name: v.name,
      type: v.type,
      config: remapViewConfig(v.config ?? {}, propRef),
      position: viewKeys[i]!,
    }))
    return { id: dbIdByPageKey.get(page.key)!, inline: def.inline ?? false, properties, views }
  }

  const planCells = (row: TemplatePage, db: TemplatePage): Record<string, unknown> => {
    const byKey = new Map(db.database!.properties.map((p) => [p.key, p]))
    const out: Record<string, unknown> = {}
    for (const [key, raw] of Object.entries(row.cells ?? {})) {
      const prop = byKey.get(key)
      const id = propIdByKey.get(key)
      // a cell for a property this database does not declare is a fixture bug
      if (!prop || !id) throw errors.internal(`template ${t.id}: row "${row.key}" has a cell for unknown property "${key}"`)
      out[id] =
        prop.type === 'relation' && Array.isArray(raw)
          ? raw.map((v) => (typeof v === 'string' ? (keyToId.get(v) ?? v) : v))
          : substituteDeep(raw, vars)
    }
    return out
  }

  const planned: PlannedPage[] = []
  const walk = (
    page: TemplatePage,
    parentId: string | null,
    position: string | null,
    depth: number,
    host: { page: TemplatePage; dbId: string } | null,
  ): void => {
    const id = keyToId.get(page.key)!
    const title = depth === 1 && opts.title?.trim() ? opts.title.trim() : substitute(page.title, vars)
    const blocksPlan = planBlocks(page.blocks ?? [])
    // same materialization the block batch uses, so doc/plain_text are identical
    // to what an edit of this page would produce
    const doc = buildTree(blocksPlan.map(asBlockRow))
    planned.push({
      id,
      key: page.key,
      parentId,
      position,
      depth,
      title,
      icon: page.icon ?? null,
      properties: substituteDeep(page.properties ?? {}, vars) as Record<string, unknown>,
      blocks: blocksPlan,
      doc,
      plainText: docPlainText(doc),
      ...(page.database ? { database: planDatabase(page) } : {}),
      ...(host ? { rowOf: host.dbId, cells: planCells(page, host.page) } : {}),
    })
    const children = page.children ?? []
    const keys = generateNKeysBetween(null, null, children.length)
    const childHost = page.database ? { page, dbId: dbIdByPageKey.get(page.key)! } : null
    for (const [i, child] of children.entries()) walk(child, id, keys[i]!, depth + 1, childHost)
  }
  walk(t.root, null, null, 1, null)
  return planned
}

/** buildTree only reads id/parentId/type/props/content/position. */
function asBlockRow(b: PlannedBlock): BlockRow {
  return {
    id: b.id,
    parentId: b.parentId,
    type: b.type,
    props: b.props,
    content: b.content,
    position: b.position,
  } as BlockRow
}
