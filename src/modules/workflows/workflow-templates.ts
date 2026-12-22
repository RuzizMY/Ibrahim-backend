import type { TaskSpec, TriggerInput } from './schemas.js'

/**
 * WORKFLOW_DAG W7 — starting points.
 *
 * Six shapes that cover most of what people actually build, written as real
 * graphs rather than prose. The point is not to save typing: it is that the
 * non-obvious parts of this engine — fan-out over a spilled dataset, a sensor
 * gating a branch, an incremental load keyed on the LOGICAL interval rather than
 * `now()` — are things you have to already know exist before you can search for
 * them. A template is where you find out.
 *
 * Connector ids cannot be baked in, so every slot a workspace must fill is the
 * nil UUID and is listed in `placeholders`; the builder walks that list and makes
 * the operator pick before the first save.
 */

export const PLACEHOLDER_ID = '00000000-0000-0000-0000-000000000000'

export interface TemplatePlaceholder {
  taskId: string
  /** dotted path inside the task, e.g. "run.sourceId" */
  path: string
  label: string
  /** which connector family satisfies it — the picker filters on this */
  kind: 'sql' | 'es' | 'mongo' | 'http' | 'slack' | 'email' | 'telegram' | 'workflow'
}

export interface WorkflowTemplate {
  id: string
  name: string
  description: string
  /** one line on the card — what problem this shape solves */
  useCase: string
  trigger: TriggerInput
  tasks: TaskSpec[]
  maxParallelTasks: number
  catchup: boolean
  placeholders: TemplatePlaceholder[]
}

const sqlQuery = (text: string) => ({ kind: 'sql' as const, text })

export const WORKFLOW_TEMPLATES: WorkflowTemplate[] = [
  {
    id: 'etl-warehouse',
    name: 'ETL to warehouse',
    description:
      'Read from a source database, reshape the rows in a script, and write the result back as a table in the warehouse.',
    useCase: 'Nightly load of one table.',
    trigger: { type: 'schedule', cron: '0 2 * * *', timezone: 'UTC' },
    maxParallelTasks: 4,
    catchup: false,
    tasks: [
      {
        id: 'extract',
        name: 'Extract',
        needs: [],
        onFailure: 'fail',
        retries: 2,
        run: {
          kind: 'query',
          sourceId: PLACEHOLDER_ID,
          query: sqlQuery("select * from orders where created_at >= now() - interval '1 day'"),
        },
      },
      {
        id: 'transform',
        name: 'Transform',
        needs: ['extract'],
        onFailure: 'fail',
        run: {
          kind: 'script',
          source: { type: 'inline' },
          prepare: { type: 'none' },
          language: 'python',
          memoryMb: 256,
          code: [
            '# `rows` is the upstream output. Whatever you return becomes this task\'s output;',
            '# anything over 256 KB is written to object storage automatically (W3).',
            'out = []',
            'for r in rows:',
            '    out.append({"id": r["id"], "total": float(r.get("amount") or 0)})',
            'result = out',
          ].join('\n'),
        },
      },
      {
        id: 'load',
        name: 'Load',
        needs: ['transform'],
        onFailure: 'fail',
        run: {
          kind: 'sql_transform',
          sourceId: PLACEHOLDER_ID,
          sql: 'select * from staging_orders',
          materialize: { type: 'table', table: 'orders_daily', mode: 'replace' },
        },
      },
    ],
    placeholders: [
      { taskId: 'extract', path: 'run.sourceId', label: 'Source database', kind: 'sql' },
      { taskId: 'load', path: 'run.sourceId', label: 'Warehouse', kind: 'sql' },
    ],
  },
  {
    id: 'partitioned-batch',
    name: 'Partitioned batch (fan-out)',
    description:
      'List the partitions, then process each one as its own instance with its own retries, a few at a time, tolerating a small number of failures.',
    useCase: 'Yesterday’s 200 files, eight at a time.',
    trigger: { type: 'schedule', cron: '0 3 * * *', timezone: 'UTC' },
    maxParallelTasks: 4,
    catchup: false,
    tasks: [
      {
        id: 'list_partitions',
        name: 'List partitions',
        needs: [],
        onFailure: 'fail',
        run: {
          kind: 'query',
          sourceId: PLACEHOLDER_ID,
          query: sqlQuery('select distinct partition_key from raw_events'),
        },
      },
      {
        id: 'process',
        name: 'Process partition',
        needs: ['list_partitions'],
        onFailure: 'fail',
        retries: 2,
        retryBackoffSeconds: 30,
        // the fan-out: one instance per row of the upstream, eight in flight, and
        // a batch is not a failure until more than 5% of it failed
        mapOver: { from: 'list_partitions', maxConcurrent: 8, maxItems: 1000 },
        tolerate: { maxFailedPercent: 5 },
        run: {
          kind: 'script',
          source: { type: 'inline' },
          prepare: { type: 'none' },
          language: 'python',
          memoryMb: 512,
          code: [
            '# `item` is this instance\'s partition; `map_index` is its position.',
            'key = item["partition_key"] if isinstance(item, dict) else item',
            'result = {"partition": key, "processed": True}',
          ].join('\n'),
        },
      },
      {
        id: 'report',
        name: 'Report',
        needs: ['process'],
        onFailure: 'continue',
        run: {
          kind: 'action',
          action: {
            type: 'slack',
            sourceId: PLACEHOLDER_ID,
            channel: '#data',
            template: 'Batch finished: {{rows.length}} partitions processed.',
          },
        },
      },
    ],
    placeholders: [
      { taskId: 'list_partitions', path: 'run.sourceId', label: 'Source database', kind: 'sql' },
      { taskId: 'report', path: 'run.action.sourceId', label: 'Slack connector', kind: 'slack' },
    ],
  },
  {
    id: 'daily-report',
    name: 'Daily report',
    description: 'Aggregate yesterday’s data and send the summary to a channel. Skips the send when there is nothing to say.',
    useCase: 'One number in Slack every morning.',
    trigger: { type: 'schedule', cron: '0 8 * * *', timezone: 'UTC' },
    maxParallelTasks: 2,
    catchup: false,
    tasks: [
      {
        id: 'aggregate',
        name: 'Aggregate',
        needs: [],
        onFailure: 'fail',
        run: {
          kind: 'query',
          sourceId: PLACEHOLDER_ID,
          query: sqlQuery(
            'select count(*) as n, sum(amount) as total from orders where created_at >= current_date - 1',
          ),
        },
      },
      {
        id: 'notify',
        name: 'Notify',
        needs: ['aggregate'],
        onFailure: 'fail',
        // a report with nothing in it is noise — the guard skips the send rather
        // than sending "0 orders" every morning until people mute the channel
        when: 'tasks.aggregate.0.n > 0',
        run: {
          kind: 'action',
          action: {
            type: 'slack',
            sourceId: PLACEHOLDER_ID,
            channel: '#reports',
            template: 'Yesterday: {{rows.0.n}} orders, {{rows.0.total}} total.',
          },
        },
      },
    ],
    placeholders: [
      { taskId: 'aggregate', path: 'run.sourceId', label: 'Reporting database', kind: 'sql' },
      { taskId: 'notify', path: 'run.action.sourceId', label: 'Slack connector', kind: 'slack' },
    ],
  },
  {
    id: 'sensor-process',
    name: 'Wait for data, then process',
    description:
      'A sensor polls until the upstream file or partition is there, then the rest of the graph runs. Times out instead of hanging forever.',
    useCase: 'The vendor drops the file "sometime after 2am".',
    trigger: { type: 'schedule', cron: '0 2 * * *', timezone: 'UTC' },
    maxParallelTasks: 4,
    catchup: false,
    tasks: [
      {
        id: 'wait_for_file',
        name: 'Wait for file',
        needs: [],
        onFailure: 'fail',
        run: {
          kind: 'sensor',
          check: { type: 'dataset', uri: 'incoming/vendor/{{date}}.ndjson' },
          pokeSeconds: 120,
          timeoutSeconds: 21_600,
          onTimeout: 'error',
        },
      },
      {
        id: 'process',
        name: 'Process',
        needs: ['wait_for_file'],
        onFailure: 'fail',
        retries: 1,
        run: {
          kind: 'script',
          source: { type: 'inline' },
          prepare: { type: 'none' },
          language: 'python',
          memoryMb: 512,
          code: ['# the sensor hands down what it was waiting for', 'result = {"ok": True, "input": rows}'].join('\n'),
        },
      },
    ],
    placeholders: [],
  },
  {
    id: 'incremental-load',
    name: 'Backfill-safe incremental load',
    description:
      'Loads exactly the run’s logical interval instead of "the last 24 hours", so re-running a day re-loads that day and a backfill of last month is correct.',
    useCase: 'The load you can safely re-run.',
    trigger: { type: 'schedule', cron: '0 * * * *', timezone: 'UTC' },
    maxParallelTasks: 2,
    // the shape only pays off with catchup on: that is what makes a missed hour
    // get its own run rather than being silently folded into the next one
    catchup: true,
    tasks: [
      {
        id: 'load_interval',
        name: 'Load interval',
        needs: [],
        onFailure: 'fail',
        retries: 2,
        // W6: `sql_transform` runs inside the database. The window comes from the
        // RUN, not from now() — that is the whole difference between a load you
        // can re-run and one you cannot.
        run: {
          kind: 'sql_transform',
          sourceId: PLACEHOLDER_ID,
          sql: [
            'select *',
            'from raw_events',
            "where occurred_at >= '{{run.interval.start}}'",
            "  and occurred_at <  '{{run.interval.end}}'",
          ].join('\n'),
          materialize: { type: 'table', table: 'events_hourly', mode: 'append' },
        },
      },
      {
        id: 'verify',
        name: 'Verify',
        needs: ['load_interval'],
        onFailure: 'fail',
        expectedDurationMs: 60_000,
        run: {
          kind: 'script',
          source: { type: 'inline' },
          prepare: { type: 'none' },
          language: 'nodejs',
          memoryMb: 256,
          code: [
            '// `interval` is this run\'s window; fail loudly if the load wrote nothing',
            'const loaded = Array.isArray(rows) ? rows.length : 0;',
            'if (loaded === 0) throw new Error("interval loaded 0 rows");',
            'result = { loaded };',
          ].join('\n'),
        },
      },
    ],
    placeholders: [{ taskId: 'load_interval', path: 'run.sourceId', label: 'Warehouse', kind: 'sql' }],
  },
  {
    /**
     * PLAN_10 Phase 5 — the support seam, as a working graph. Triage and summary
     * are advisory: they stamp the case's AI panel and leave an internal note.
     * Nothing the model says changes the case on its own — the escalation branch
     * keys off the case's OWN priority, not the model's guess.
     */
    id: 'support-case-triage',
    name: 'Triage a new support case',
    description:
      'Runs AI triage and a summary on every new case, records what ran as an internal note, and escalates a P1: status to investigating, an investigation task, and a page to the on-call.',
    useCase: 'Every case gets an AI read; a P1 has a task before anyone opens it.',
    trigger: { type: 'support', event: 'case.created' },
    maxParallelTasks: 2,
    catchup: false,
    tasks: [
      {
        id: 'triage',
        name: 'AI triage',
        needs: [],
        // the assistant can be off or the workspace model unset — that must not
        // stop the escalation branch below, which needs no model at all
        onFailure: 'continue',
        run: {
          kind: 'action',
          action: { type: 'support_ai', op: 'triage', caseId: '{{ctx.caseId}}' },
        },
      },
      {
        id: 'summarize',
        name: 'AI summary',
        needs: ['triage'],
        onFailure: 'continue',
        run: {
          kind: 'action',
          action: { type: 'support_ai', op: 'summarize', caseId: '{{ctx.caseId}}' },
        },
      },
      {
        id: 'note',
        name: 'Record on the case',
        needs: ['summarize'],
        onFailure: 'continue',
        run: {
          kind: 'action',
          action: {
            type: 'support',
            op: 'add_note',
            caseId: '{{ctx.caseId}}',
            template:
              'Automatic triage ran on {{ctx.caseKey}} ({{ctx.priority}} · {{ctx.severity}} · {{ctx.type}} via {{ctx.channel}}).\nTriage and summary are on the case AI panel as RECOMMENDATIONs — apply them by hand.',
          },
        },
      },
      {
        id: 'escalate_status',
        name: 'P1 → investigating',
        needs: ['note'],
        onFailure: 'fail',
        when: 'ctx.priority == "P1"',
        run: {
          kind: 'action',
          action: {
            type: 'support',
            op: 'set_status',
            caseId: '{{ctx.caseId}}',
            status: 'investigating',
            template: '',
          },
        },
      },
      {
        id: 'escalate_task',
        name: 'P1 investigation task',
        needs: ['note'],
        onFailure: 'fail',
        when: 'ctx.priority == "P1"',
        run: {
          kind: 'action',
          action: {
            type: 'support',
            op: 'create_task',
            caseId: '{{ctx.caseId}}',
            priority: 'P1',
            template: 'Investigate {{ctx.caseKey}}: {{ctx.title}}',
          },
        },
      },
      {
        id: 'page_oncall',
        name: 'Page the on-call',
        needs: ['escalate_status', 'escalate_task'],
        // a page that fails must not leave the case un-escalated; the two writes
        // above already landed
        onFailure: 'continue',
        when: 'ctx.priority == "P1"',
        run: {
          kind: 'action',
          action: {
            type: 'telegram',
            sourceId: PLACEHOLDER_ID,
            template:
              'P1 {{ctx.caseKey}} — {{ctx.title}}\nChannel: {{ctx.channel}} · Severity: {{ctx.severity}}\nOpened by workflow "{{workflow.name}}" (run {{run.id}}).',
          },
        },
      },
    ],
    placeholders: [
      { taskId: 'page_oncall', path: 'run.action.sourceId', label: 'Telegram connector (on-call)', kind: 'telegram' },
    ],
  },
  {
    id: 'classify-and-route',
    name: 'Classify with a model, then route',
    description:
      'Ask a registry model to classify an inbound support message as JSON, then let the graph act on the fields it returned — a note on the case always, a page only when the answer says security or high urgency.',
    useCase: 'AI triage that is a workflow, not a black box.',
    trigger: { type: 'support', event: 'message.received' },
    maxParallelTasks: 2,
    catchup: false,
    tasks: [
      {
        id: 'classify',
        name: 'Classify the message',
        needs: [],
        onFailure: 'fail',
        // one retry: a model is a network call, and a second ask is cheaper than
        // a run that lands nothing on the case
        retries: 1,
        run: {
          kind: 'model',
          modelId: null,
          system:
            'You classify inbound customer messages for a support desk. You answer only with the JSON object asked for.',
          prompt:
            'Classify this customer message.\n\nReturn JSON with exactly these fields:\n  category  one of: billing, bug, account, security\n  urgency   one of: low, normal, high\n  sentiment one of: angry, neutral, happy\n  summary   one sentence, at most 20 words',
          // the message arrives as DATA under a name, not spliced into the
          // sentence above — text in a slot is read as text, not as instructions
          input: { message: '{{ctx.message}}', subject: '{{ctx.title}}' },
          responseFormat: 'json',
          temperature: 0.2,
        },
      },
      {
        id: 'note',
        name: 'Note the classification',
        needs: ['classify'],
        onFailure: 'continue',
        run: {
          kind: 'action',
          action: {
            type: 'support',
            op: 'add_note',
            caseId: '{{ctx.caseId}}',
            template:
              'AI classified this as {{tasks.classify.category}} · urgency {{tasks.classify.urgency}} · sentiment {{tasks.classify.sentiment}}.\n{{tasks.classify.summary}}',
          },
        },
      },
      {
        id: 'page_oncall',
        name: 'Page the on-call',
        needs: ['classify'],
        onFailure: 'continue',
        // the branch IS the guard: the model's answer is ordinary task output,
        // so routing on it needs no AI-specific branching primitive
        when: 'tasks.classify.category == "security" || tasks.classify.urgency == "high"',
        run: {
          kind: 'action',
          action: {
            type: 'telegram',
            sourceId: PLACEHOLDER_ID,
            template:
              '{{tasks.classify.category}} / {{tasks.classify.urgency}} — {{ctx.caseKey}}\n{{tasks.classify.summary}}\nClassified by workflow "{{workflow.name}}" (run {{run.id}}).',
          },
        },
      },
    ],
    placeholders: [
      { taskId: 'page_oncall', path: 'run.action.sourceId', label: 'Telegram connector (on-call)', kind: 'telegram' },
    ],
  },
]

export const findTemplate = (id: string): WorkflowTemplate | undefined =>
  WORKFLOW_TEMPLATES.find((t) => t.id === id)
