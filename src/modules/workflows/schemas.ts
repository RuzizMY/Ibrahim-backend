import { z } from 'zod'
import { COMMAND_ACTIONS, type CommandAction } from '../infra/protocol.js'
import { CASE_PRIORITIES, CASE_STATUSES, SUPPORT_TRIGGER_EVENTS } from '../support/schemas.js'

/** `logs` streams and never posts a result, so a workflow could not observe it. */
const NODE_COMMAND_ACTIONS = COMMAND_ACTIONS.filter((a) => a !== 'logs') as [
  Exclude<CommandAction, 'logs'>,
  ...Exclude<CommandAction, 'logs'>[],
]

/**
 * §8.1 entity shapes — zod unions matching the frontend builder exactly.
 * The webhook trigger token is server-generated: the input schema takes no
 * token, the stored shape carries it (routes inject on create/update).
 */

export const triggerInputSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('schedule'), cron: z.string().min(1).max(100), timezone: z.string().min(1).max(64).default('UTC') }),
  z.object({ type: z.literal('interval'), everySeconds: z.number().int().min(5).max(86_400) }),
  z.object({ type: z.literal('webhook') }),
  z.object({ type: z.literal('alert'), alertRuleId: z.string().uuid(), on: z.enum(['fired', 'resolved']) }),
  /**
   * WORKFLOW_DAG W6 — cross-workflow dependency, Airflow's `ExternalTaskSensor`
   * turned inside out. A sensor makes the DOWNSTREAM workflow burn wall-clock
   * waiting and guess at the poll interval; a trigger fires the moment the
   * upstream run settles and hands over its logical interval, so "run the report
   * once the ETL for that interval succeeded" needs no polling at all.
   */
  z.object({
    type: z.literal('workflow'),
    workflowId: z.string().uuid(),
    on: z.enum(['success', 'failure', 'any']).default('success'),
  }),
  /**
   * PLAN_10 Phase 5 — a support domain event fired the workflow. The optional
   * filters narrow the subscription server-side; anything finer belongs in a
   * task's `when` guard over `ctx.*` (the event payload is the run ctx).
   */
  z.object({
    type: z.literal('support'),
    event: z.enum(SUPPORT_TRIGGER_EVENTS),
    /** only fire for cases at this priority (any when absent) */
    priority: z.enum(CASE_PRIORITIES).optional(),
    /** only fire for cases that arrived through this channel (any when absent) */
    channel: z.string().max(60).optional(),
  }),
])

export type TriggerInput = z.infer<typeof triggerInputSchema>
export type StoredTrigger = TriggerInput | { type: 'webhook'; token: string }

export const sourceQuerySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('es'), index: z.string().min(1).max(512), dsl: z.record(z.unknown()).default({ match_all: {} }) }),
  z.object({ kind: z.literal('sql'), text: z.string().min(1).max(20_000) }),
  z.object({ kind: z.literal('mongo'), collection: z.string().min(1).max(255), filter: z.record(z.unknown()).default({}) }),
  z.object({ kind: z.literal('http'), method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).default('GET'), path: z.string().max(2048).default('/') }),
])

export const sourceSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('datasource'), sourceId: z.string().uuid(), query: sourceQuerySchema }),
  z.object({ type: z.literal('saved_search'), savedSearchId: z.string().uuid() }),
  z.object({ type: z.literal('none') }),
])

export type WorkflowSource = z.infer<typeof sourceSchema>

export const transformSchema = z.object({
  language: z.enum(['python', 'nodejs']),
  code: z.string().min(1).max(100_000),
  timeoutMs: z.number().int().min(100).max(300_000).default(30_000),
  memoryMb: z.number().int().min(16).max(1024).default(256),
})

export type WorkflowTransform = z.infer<typeof transformSchema>

const templateField = z.string().max(20_000)

export const actionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('slack'), sourceId: z.string().uuid(), channel: z.string().min(1).max(255), template: templateField }),
  z.object({ type: z.literal('email'), sourceId: z.string().uuid(), to: z.array(z.string().email()).min(1).max(50), subject: z.string().min(1).max(500), template: templateField }),
  z.object({ type: z.literal('telegram'), sourceId: z.string().uuid(), template: templateField }),
  z.object({ type: z.literal('webhook'), url: z.string().url().max(2048), method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).default('POST'), headers: z.record(z.string().max(4096)).default({}), bodyTemplate: templateField.default(''), /** bearer source whose `signingSecret` signs the delivery */ signingSourceId: z.string().uuid().optional() }),
  z.object({ type: z.literal('index'), sourceId: z.string().uuid(), index: z.string().min(1).max(512) }),
  z.object({ type: z.literal('k8s'), targetId: z.string().uuid(), operation: z.string().min(1).max(120), payload: z.record(z.unknown()).default({}) }),
  /**
   * PLAN_2 P4 — actuate an infrastructure node. `params` is validated against the
   * action's own protocol schema at render time, and the per-node allowlist plus
   * the workspace kill-switch are enforced at issue time. Delivery is "queued and
   * signed", not "ran": the agent's result lands on the command row, which the
   * dispatch detail links to.
   */
  z.object({
    type: z.literal('node-command'),
    nodeId: z.string().uuid(),
    action: z.enum(NODE_COMMAND_ACTIONS),
    params: z.record(z.unknown()).default({}),
    timeoutMs: z.number().int().min(1000).max(600_000).optional(),
  }),
  /**
   * PLAN_10 Phase 5 — act on a support case. `caseId` is a template so the
   * support-triggered case flows in as `{{ctx.caseId}}` (a rendered `SUP-n` key
   * is accepted too). Which other fields are required depends on `op` —
   * validated at render time, so a dry run surfaces a hole without touching the
   * case. `ai_triage`/`ai_summarize` run the Phase 4 one-shot analysis;
   * `reply` delivers through the case's original channel conversation.
   */
  z.object({
    type: z.literal('support'),
    /**
     * `ai_triage` / `ai_summarize` are kept so workflows authored before the
     * `support_ai` action still parse and run — they delegate to the same core.
     * New graphs use `support_ai`, which reaches all five analyses and can name
     * its own model.
     */
    op: z.enum(['assign', 'set_status', 'set_priority', 'add_note', 'create_task', 'reply', 'ai_triage', 'ai_summarize']),
    caseId: templateField.default('{{ctx.caseId}}'),
    assigneeId: z.string().uuid().optional(),
    status: z.enum(CASE_STATUSES).optional(),
    priority: z.enum(CASE_PRIORITIES).optional(),
    /** note body / reply body / task title — templated */
    template: templateField.default(''),
  }),
  /**
   * Ask the case AI a question. Split from the `support` action because these
   * five spend a model call and the others do not: they need their own model
   * selection, they are the ones a rate limit and a token budget care about, and
   * every one of them writes ANALYSIS onto `metadata.ai` rather than mutating
   * the case. Applying a suggestion stays a separate, human, step.
   *
   * `modelId` absent → `support_settings.supportModelId` → the assistant
   * default. A per-workflow override exists because one graph (a nightly
   * knowledge sweep, say) may deserve a bigger model than every inbound case.
   */
  z.object({
    type: z.literal('support_ai'),
    op: z.enum(['triage', 'summarize', 'correlate', 'investigate', 'propose_knowledge']),
    caseId: templateField.default('{{ctx.caseId}}'),
    modelId: z.string().uuid().optional(),
  }),
  /**
   * TRACKER_SYNC.md §6.4 — act on the tracker records of a support case. With a
   * `support` trigger this is how "every P1 incident → Jira + Notion" is said:
   * there is no second auto-create setting anywhere.
   *
   * `sourceId` is the tracker connector — named like every other action's
   * connector so the delete guard sees it. `create`, `link` and
   * `publish_postmortem` need one; `comment` and `set_status` without one act on
   * every record linked to the case. `template` is the comment body, the record
   * title (`create`), or the key / id / link to attach (`link`); `status` is the
   * REMOTE status, by id or name.
   */
  z.object({
    type: z.literal('tracker'),
    op: z.enum(['create', 'comment', 'set_status', 'link', 'publish_postmortem']),
    caseId: templateField.default('{{ctx.caseId}}'),
    /** '' (the builder's "every linked record") reads as absent */
    sourceId: z
      .union([z.literal(''), z.string().uuid()])
      .optional()
      .transform((v) => v || undefined),
    /** `create` only; absent = the connector's default target */
    target: z.record(z.unknown()).optional(),
    status: z.string().max(200).optional(),
    template: templateField.default(''),
  }),
  /**
   * PLAN_12 D6 §20 — the scheduled report, delivered as a DIGEST.
   *
   * PLAN_12_IMPLT §2.1 removed server-side export, so there is no PDF and no
   * spreadsheet to attach. What this sends instead is the numbers themselves:
   * the dashboard's summary panels are run server-side on the cron, their
   * values are rendered inline in the message, and a link goes back to the
   * dashboard for anything a paragraph cannot hold. Smaller than the promise
   * PLAN_12 made, and honest about what the platform can actually produce.
   *
   * The panels run as the workflow's AUTHOR, with the row policies they hold
   * today — the precedent PLAN_10's `investigate` set. A digest can therefore
   * never show a recipient rows the person who scheduled it could not see.
   */
  z.object({
    type: z.literal('report'),
    dashboardId: z.string().uuid(),
    /** limit the digest to these panel ids; empty ⇒ every panel that yields a number */
    panelIds: z.array(z.string().max(64)).max(20).default([]),
    /** notification connectors, exactly the shape an alert's channels take */
    channels: z
      .array(z.object({ sourceId: z.string().uuid(), to: z.array(z.string().email()).max(50).default([]) }))
      .min(1)
      .max(10),
    subject: templateField.default('{{workflow.name}}'),
    /** prepended to the rendered values; the numbers follow */
    template: templateField.default(''),
    /** absolute base for the link back — falls back to APP_ORIGIN */
    dashboardUrl: z.string().url().max(2048).optional(),
  }),
  /**
   * K6_TESTING L3 — run a saved performance test. With a cron trigger this is a
   * scheduled test; after a deployment trigger it is "test what just shipped".
   * There is no schedule field on a test for that reason: the workflow engine
   * already owns schedules, catchup and run history.
   *
   * It runs as the workflow's AUTHOR with the role they hold today, through the
   * same door the Run button uses — so the caps, the approved-target rule and
   * the production confirmation all apply, and a workflow written by somebody
   * since demoted stops generating traffic.
   *
   * `wait: true` (the default) holds the task until the run ends and fails it
   * on a crossed threshold, so a `when:` on the next task can read the verdict.
   * `wait: false` starts the run and moves on.
   */
  z.object({
    type: z.literal('loadtest'),
    testId: z.string().uuid(),
    wait: z.boolean().default(true),
    /** wait only: also fail when the run is slower than the test's baseline */
    failOnRegression: z.boolean().default(false),
    /** must be true for a production test — stated in the graph, where it is reviewed */
    confirmProduction: z.boolean().default(false),
  }),
])

export type WorkflowAction = z.infer<typeof actionSchema>

/**
 * WORKFLOW_DAG §3.1 — the task spec. `tasks` makes the graph the program; the
 * legacy `source`/`transform`/`action` trio compiles into the same shape
 * (`compile.ts`), so both live in one engine.
 *
 * Deviation from the plan sketch: the plan's `{ kind: "query", sourceId, query }`
 * cannot express a saved-search source, so the saved search is its own kind —
 * that keeps the compiler total over every legacy row.
 *
 * `mapOver` / `pool` / `tolerate` (W4) and `executor` / `resources` (W5) hang off
 * the TaskSpec below, not off a kind: WHAT a task does and WHERE/HOW MANY TIMES
 * it runs are independent, and pairing them would multiply the union.
 */
/**
 * WORKFLOW_DAG W6 — what a sensor waits FOR. Every variant collapses to a
 * boolean "is it there yet", which is what keeps the poke loop one function
 * instead of one per source.
 */
export const sensorCheckSchema = z.discriminatedUnion('type', [
  /** an HTTP endpoint answers with the expected status (and optionally the expected value at a path) */
  z.object({
    type: z.literal('http'),
    url: z.string().url().max(2048),
    method: z.enum(['GET', 'HEAD', 'POST']).default('GET'),
    headers: z.record(z.string().max(4096)).default({}),
    expectStatus: z.number().int().min(100).max(599).default(200),
    /** dotted path into the JSON body; absent means the status alone decides */
    jsonPath: z.string().max(256).optional(),
    /** the value that path must hold; absent means "any truthy value" */
    equals: z.union([z.string().max(1000), z.number(), z.boolean()]).optional(),
  }),
  /** a query against a connector returns at least `minRows` — "is the partition loaded yet" */
  z.object({
    type: z.literal('query'),
    sourceId: z.string().uuid(),
    query: sourceQuerySchema,
    minRows: z.number().int().min(1).max(1_000_000).default(1),
  }),
  /** an object exists in storage — the file/partition sensor */
  z.object({
    type: z.literal('dataset'),
    /** s3://bucket/key, or a bare key inside the configured bucket */
    uri: z.string().min(1).max(2048),
  }),
  /**
   * Another workflow's run for this run's logical interval has settled. This is
   * the poll-shaped half of the cross-workflow dependency: use it when the wait
   * belongs INSIDE a graph (one branch waits, the others carry on); use the
   * `workflow` trigger when the whole workflow waits.
   */
  z.object({
    type: z.literal('workflow'),
    workflowId: z.string().uuid(),
    status: z.enum(['success', 'settled']).default('success'),
    /** `interval` matches this run's own logical interval; `latest` takes the newest run */
    match: z.enum(['interval', 'latest']).default('interval'),
    /** with `latest`, how recent that run must be */
    withinMinutes: z.number().int().min(1).max(10_080).default(1440),
  }),
])

/**
 * Where a `script` task's program comes from.
 *
 * `inline` is the original: code typed in the builder, shipped to wherever the
 * task runs. `file` runs a script that is ALREADY on the target — the checkout
 * on a Fleet Agents host, or a path baked into an image — which is what a team
 * with an existing `jobs/` directory has. A file script is not sandboxable
 * (there is no code to sandbox), so `validateDag` requires a non-inline
 * executor for it.
 *
 * `args` is argv appended after the path, never a shell string: each element is
 * quoted individually, so an argument cannot terminate the command.
 */
export const scriptSourceSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('inline') }),
  z.object({
    type: z.literal('file'),
    /** absolute, or relative to the executor's cwd */
    path: z.string().min(1).max(1024),
    args: z.array(z.string().max(1024)).max(64).default([]),
  }),
])
export type ScriptSource = z.infer<typeof scriptSourceSchema>

/**
 * Optional shell prologue, run before the interpreter in the same shell.
 *
 * `venv` is the case that made this exist — a host script whose dependencies
 * live in a virtualenv is unrunnable without sourcing it first, and asking an
 * operator to type the activate line is asking them to get the quoting right.
 * `command` is the escape hatch for every other ecosystem (nvm, conda, asdf,
 * sourcing an env file) and is deliberately raw shell: it runs under the same
 * `run-script` allowlist entry the task already needed.
 */
export const scriptPrepareSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('none') }),
  z.object({ type: z.literal('venv'), path: z.string().min(1).max(1024) }),
  z.object({ type: z.literal('command'), run: z.string().min(1).max(2000) }),
])
export type ScriptPrepare = z.infer<typeof scriptPrepareSchema>

const sparkOutputFormatSchema = z.enum(['ndjson', 'csv', 'parquet', 'arrow', 'iceberg'])
const sparkInputFormatSchema = z.enum(['ndjson', 'csv', 'parquet', 'arrow', 'iceberg', 'json'])
const sparkStagingFormatSchema = z.enum(['parquet', 'ndjson', 'csv'])

export const sparkInputSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('dataset'), datasetId: z.string().uuid(), versionId: z.string().uuid().optional() }),
  z.object({ type: z.literal('object_uri'), uri: z.string().min(1).max(2048), format: sparkInputFormatSchema.default('parquet') }),
  z.object({ type: z.literal('upstream_ref'), taskId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/) }),
  z.object({
    type: z.literal('sql_query'),
    sourceId: z.string().uuid(),
    query: z.string().min(1).max(20_000),
    stagingFormat: sparkStagingFormatSchema.default('parquet'),
  }),
  z.object({
    type: z.literal('api_export'),
    sourceId: z.string().uuid(),
    path: z.string().min(1).max(2048),
    method: z.enum(['GET', 'POST']).default('GET'),
    stagingFormat: sparkStagingFormatSchema.default('ndjson'),
  }),
])
export type SparkInput = z.infer<typeof sparkInputSchema>

export const sparkOutputSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('dataset_version'),
    datasetId: z.string().uuid().optional(),
    label: z.string().min(1).max(120).optional(),
    format: sparkOutputFormatSchema.default('parquet'),
    uri: z.string().max(2048).optional(),
  }),
  z.object({ type: z.literal('object_uri'), uri: z.string().min(1).max(2048), format: sparkOutputFormatSchema.default('parquet') }),
  z.object({
    type: z.literal('sql_table'),
    sourceId: z.string().uuid(),
    schema: z.string().max(63).optional(),
    table: z.string().min(1).max(63),
    mode: z.enum(['replace', 'append']).default('replace'),
  }),
  z.object({
    type: z.literal('model_feature_set'),
    name: z.string().min(1).max(120),
    datasetId: z.string().uuid().optional(),
    format: sparkOutputFormatSchema.default('parquet'),
  }),
  z.object({
    type: z.literal('batch_prediction'),
    modelId: z.string().uuid(),
    uri: z.string().max(2048).optional(),
    format: sparkOutputFormatSchema.default('parquet'),
  }),
])
export type SparkOutput = z.infer<typeof sparkOutputSchema>

export const taskRunSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('script'),
    language: z.enum(['python', 'nodejs']),
    /** empty when `source` is a file — validateDag enforces the pairing */
    code: z.string().max(100_000).default(''),
    memoryMb: z.number().int().min(16).max(1024).default(256),
    source: scriptSourceSchema.default({ type: 'inline' }),
    prepare: scriptPrepareSchema.default({ type: 'none' }),
  }),
  z.object({ kind: z.literal('query'), sourceId: z.string().uuid(), query: sourceQuerySchema }),
  z.object({ kind: z.literal('saved-search'), savedSearchId: z.string().uuid() }),
  z.object({ kind: z.literal('action'), action: actionSchema }),
  /**
   * WORKFLOW_DAG W5 — run an image. `command` is argv, never a shell string: the
   * task is a process, not a shell, so nothing here can be quote-injected.
   * Where it runs is the executor's business (docker host or k8s Job).
   */
  z.object({
    kind: z.literal('container'),
    image: z.string().min(1).max(512),
    command: z.array(z.string().max(4096)).max(64).default([]),
    args: z.array(z.string().max(4096)).max(64).default([]),
    env: z.record(z.string().max(8192)).default({}),
    workdir: z.string().max(1024).optional(),
    /** stdin handed to the process — templated from upstream rows when `input` is set */
    input: z.enum(['none', 'rows-json', 'rows-ndjson']).default('none'),
  }),
  /**
   * WORKFLOW_DAG W3 — run SQL *inside* the source database. `table` keeps the
   * result there (zero bytes move through Ibrahim: the answer for a large join);
   * `dataset` cursors it out to object storage as a DataRef.
   *
   * Open question 3 answered: writing back is not a new permission model, it is
   * a higher role. Authoring a `table` materialization needs admin (see
   * `assertMaterializePermission` in routes.ts); reading stays editor.
   */
  z.object({
    kind: z.literal('sql_transform'),
    sourceId: z.string().uuid(),
    sql: z.string().min(1).max(20_000),
    materialize: z
      .discriminatedUnion('type', [
        z.object({
          type: z.literal('table'),
          schema: z.string().max(63).optional(),
          table: z.string().min(1).max(63),
          mode: z.enum(['replace', 'append']).default('replace'),
        }),
        z.object({
          type: z.literal('dataset'),
          batchRows: z.number().int().min(100).max(50_000).default(5000),
          maxRows: z.number().int().min(1).max(50_000_000).default(50_000_000),
        }),
      ])
      .default({ type: 'dataset', batchRows: 5000, maxRows: 50_000_000 }),
  }),
  /**
   * The write `sql_transform` refuses: one INSERT / UPDATE / DELETE, with every
   * `{{path}}` bound as a parameter (`sql-exec.ts`). Authoring one needs admin,
   * the same rule as a `table` materialization.
   */
  z.object({
    kind: z.literal('sql_exec'),
    sourceId: z.string().uuid(),
    sql: z.string().min(1).max(20_000),
  }),
  z.object({
    /**
     * PLAN_8 / WORKFLOW_DAG_2 — distributed processing. Ibrahim submits and
     * observes the Spark job; Spark does the heavy data computation.
     */
    kind: z.literal('spark'),
    provider: z.enum(['livy', 'spark-submit', 'kubernetes', 'emr', 'dataproc']).default('livy'),
    application: z.enum(['python', 'jar', 'sql']).default('python'),
    mainFile: z.string().max(2048).optional(),
    mainClass: z.string().max(512).optional(),
    code: z.string().max(100_000).optional(),
    args: z.array(z.string().max(4096)).max(128).default([]),
    input: sparkInputSchema,
    output: sparkOutputSchema,
    conf: z.record(z.string().max(8192)).default({}),
    env: z.record(z.string().max(8192)).default({}),
  }),
  /**
   * A registry model, asked one question, inside any graph.
   *
   * Deliberately NOT `support_ai`: that action analyses a support case and
   * writes onto it, and its five ops are case-shaped. This is the general tier —
   * a task whose whole product is the model's answer, which becomes an ordinary
   * task output (`tasks.<id>` to every downstream `when` guard and template).
   * A support graph reaches the same thing by putting a `support` action after
   * one of these, rather than by growing a sixth case-specific op.
   *
   * `modelId` names a row in the model registry; null falls back to the
   * workspace assistant default. Either way the model is resolved through the
   * assistant's own resolver, so the workspace kill switch, the self-hosted-only
   * policy, the chat-capability check and the vaulted credential all apply to a
   * workflow exactly as they do to a chat turn — there is no second way to call
   * a model with less governance than the assistant has.
   */
  z.object({
    kind: z.literal('model'),
    /** registry model id; null = the workspace assistant default */
    modelId: z.string().uuid().nullable().default(null),
    /** persona / rules — rendered like every other template */
    system: templateField.default(''),
    prompt: templateField,
    /**
     * Named values appended to the prompt as a labelled JSON block. Templated,
     * so `{{ctx.message}}` and `{{tasks.fetch.0.body}}` arrive as DATA under a
     * name instead of being spliced into a sentence the model may misread.
     */
    input: z.record(templateField).default({}),
    /**
     * `json` parses the reply into a real value, with one corrective retry —
     * the same prompt-and-parse contract `runOneShotJson` uses, because no
     * provider driver here has a native JSON mode. `text` keeps the string.
     */
    responseFormat: z.enum(['text', 'json']).default('text'),
    temperature: z.number().min(0).max(2).optional(),
    maxTokens: z.number().int().min(1).max(32_000).optional(),
    /**
     * Wrap the answer under this key. Usually leave it empty: the TASK ID is
     * already the output key (`tasks.classify.category`), and a wrapper only
     * adds a level to every downstream path.
     */
    outputKey: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'outputKey must be a plain identifier')
      .max(64)
      .optional(),
  }),
  /**
   * WORKFLOW_DAG W6 — wait for something outside the graph. A sensor pokes on a
   * cadence and releases its pool slot between pokes, so "wait up to six hours
   * for the partition" costs one scheduler entry and zero shared capacity rather
   * than a held connection.
   */
  z.object({
    kind: z.literal('sensor'),
    check: sensorCheckSchema,
    pokeSeconds: z.number().int().min(5).max(3600).default(60),
    timeoutSeconds: z.number().int().min(10).max(604_800).default(3600),
    /** timeout behaviour: fail the task, or pass it on as a skip (Airflow's soft_fail) */
    onTimeout: z.enum(['error', 'skip']).default('error'),
  }),
  /**
   * WORKFLOW_DAG W6 — a DAG calling a DAG. The child is a real run with its own
   * page, its own retries and its own task rows; `parent_run_id` is what makes
   * the two navigable as one tree instead of two unrelated runs that happen to
   * be adjacent in time.
   */
  z.object({
    kind: z.literal('subworkflow'),
    workflowId: z.string().uuid(),
    /** `passthrough` hands this task's input to the child as its trigger payload */
    input: z.enum(['none', 'passthrough']).default('passthrough'),
    /** the child inherits this run's logical interval — that is what makes a backfill recurse */
    inheritInterval: z.boolean().default(true),
    /** how long to wait for the child before giving up on it */
    timeoutSeconds: z.number().int().min(10).max(604_800).default(3600),
    /** cancel the child run when the wait times out, instead of orphaning it */
    cancelOnTimeout: z.boolean().default(true),
  }),
])

export type TaskRunSpec = z.infer<typeof taskRunSchema>

export type SensorCheck = z.infer<typeof sensorCheckSchema>

export const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

/**
 * WORKFLOW_DAG W5 — where a task runs. Absent means `inline`, which is what every
 * task did before this phase; the scheduler never learned about any of these.
 *
 * `node` targets a Fleet Agents host — by id, or by role tag exactly like an
 * Auto-Fix policy, so "run this on the batch boxes" is one string and not a list
 * of machine ids that rots.
 */
const executorRefBase = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('inline') }),
  z.object({
    kind: z.literal('node'),
    nodeId: z.string().uuid().optional(),
    roleTag: z.string().min(1).max(64).optional(),
    /** working directory for the script on the host */
    cwd: z.string().max(1024).optional(),
  }),
  z.object({
    kind: z.literal('k8sJob'),
    clusterId: z.string().uuid(),
    namespace: z.string().min(1).max(63).default('default'),
    /** image for a `script` task; a `container` task brings its own */
    image: z.string().max(512).optional(),
    serviceAccount: z.string().max(253).optional(),
    nodeSelector: z.record(z.string().max(253)).default({}),
    /** the Job is deleted when the task settles unless this is set */
    keepJob: z.boolean().default(false),
  }),
  /** local docker daemon of the worker — the same seam pipelines already use */
  z.object({ kind: z.literal('docker'), image: z.string().max(512).optional() }),
])

/**
 * The "exactly one of nodeId / roleTag" rule lives out here rather than on the
 * node member: zod's discriminated union only accepts plain objects, and a
 * refined member collapses the inferred type to `never`.
 */
export const executorRefSchema = executorRefBase.superRefine((value, ctx) => {
  if (value.kind !== 'node') return
  if (Boolean(value.nodeId) === Boolean(value.roleTag)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'a node executor needs exactly one of nodeId or roleTag',
      path: ['nodeId'],
    })
  }
})
export type ExecutorRef = z.infer<typeof executorRefBase>

/** W5 — what the task asks for where the executor can honour a request. */
export const taskResourcesSchema = z.object({
  cpu: z.number().min(0.1).max(64).optional(),
  memoryMb: z.number().int().min(64).max(512_000).optional(),
  gpu: z.number().int().min(0).max(16).optional(),
})
export type TaskResources = z.infer<typeof taskResourcesSchema>

/** W4 — hard ceiling on instances per mapped task, whatever the workflow asks for. */
export const MAX_MAPPED_INSTANCES = 1000

/**
 * WORKFLOW_DAG W4 — fan-out. One TaskSpec becomes N task runs at schedule time,
 * one per item of an upstream output (an array, or the rows of a DataRef).
 */
export const mapOverSchema = z.object({
  /** upstream task id whose output holds the items; defaults to the single upstream */
  from: z.string().max(64).optional(),
  /** dotted path inside that output, e.g. "results.items" */
  path: z.string().max(256).optional(),
  /** instances of THIS task running at once; defaults to the workflow's parallelism */
  maxConcurrent: z.number().int().min(1).max(64).optional(),
  maxItems: z.number().int().min(1).max(MAX_MAPPED_INSTANCES).default(MAX_MAPPED_INSTANCES),
})
export type MapOver = z.infer<typeof mapOverSchema>

/** W4 — blast radius: how many mapped instances may fail before the task has failed. */
export const toleranceSchema = z.object({
  maxFailedPercent: z.number().min(0).max(100).default(0),
})

export const taskSpecSchema = z.object({
  id: z.string().regex(TASK_ID_RE, 'task id must be 1-64 chars of [A-Za-z0-9_-] starting alphanumeric'),
  name: z.string().min(1).max(120),
  /** upstream task ids — these are the DAG edges */
  needs: z.array(z.string().regex(TASK_ID_RE)).max(50).default([]),
  run: taskRunSchema,
  /** per-task override of the workflow-level retry policy */
  retries: z.number().int().min(0).max(5).optional(),
  retryBackoffSeconds: z.number().int().min(0).max(3600).optional(),
  timeoutMs: z.number().int().min(100).max(600_000).optional(),
  /** guard expression over upstream outputs; false ⇒ skipped, never error */
  when: z.string().max(2000).optional(),
  /** how a failure here propagates: block descendants, let them run, or abort the run */
  onFailure: z.enum(['fail', 'continue', 'fail-fast']).default('fail'),
  /** W4 — fan out over an upstream's items */
  mapOver: mapOverSchema.optional(),
  /** W4 — partial-failure policy for a mapped task; absent means "any failure fails it" */
  tolerate: toleranceSchema.optional(),
  /** W4 — named concurrency pool; the task waits `scheduled` until a slot frees */
  pool: z.string().min(1).max(64).optional(),
  /** W5 — where it runs; absent = inline */
  executor: executorRefSchema.optional(),
  /** W5 — what it asks for, honoured by the executors that can */
  resources: taskResourcesSchema.optional(),
  /**
   * W6 SLA — how long this task is expected to take. Distinct from `timeoutMs`
   * on purpose: a timeout KILLS the task, an SLA only says it was late. A slow
   * task that still produces the right answer must not be aborted to be noticed.
   */
  expectedDurationMs: z.number().int().min(100).max(86_400_000).optional(),
})

export type TaskSpec = z.infer<typeof taskSpecSchema>

export const MAX_TASKS_PER_WORKFLOW = 200

export const tasksSchema = z.array(taskSpecSchema).min(1).max(MAX_TASKS_PER_WORKFLOW)

/**
 * W4 lifted `max` off the frozen literal: capacity now lives in
 * `workflows.max_active_runs`, and `concurrency.max` is kept only so rows written
 * before W4 still parse. `policy` is unchanged — it says what to do when the
 * capacity is full, not how big the capacity is.
 */
export const concurrencySchema = z.object({
  policy: z.enum(['allow', 'skip', 'queue']).default('allow'),
  max: z.literal(1).default(1),
})

export type WorkflowConcurrency = z.infer<typeof concurrencySchema>

/**
 * WORKFLOW_DAG W7 — git-backed definitions. The pointer only; the definition
 * itself is pulled and written into `tasks` like any other save, so the engine
 * never learns that a repo exists and a git outage cannot stop a run.
 */
export const gitSourceSchema = z.object({
  connectionId: z.string().uuid(),
  /** owner/name as the git drivers address it */
  repo: z.string().min(1).max(255),
  ref: z.string().min(1).max(255).default('main'),
  path: z.string().min(1).max(1024),
  /** last commit successfully applied — display + "already up to date" */
  syncedSha: z.string().max(64).nullable().default(null),
  syncedAt: z.string().max(40).nullable().default(null),
})
export type GitSource = z.infer<typeof gitSourceSchema>

const workflowFieldsSchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(2000).default(''),
  trigger: triggerInputSchema,
  source: sourceSchema.default({ type: 'none' }),
  transform: transformSchema.nullable().default(null),
  /** required only for the legacy 3-step shape — a `tasks` workflow carries its actions as tasks */
  action: actionSchema.nullable().default(null),
  /** W1 DAG. null ⇒ the engine compiles source/transform/action instead. */
  tasks: tasksSchema.nullable().default(null),
  maxParallelTasks: z.number().int().min(1).max(32).default(4),
  /** W4 — runs of THIS workflow allowed in flight at once (replaces the frozen concurrency.max) */
  maxActiveRuns: z.number().int().min(1).max(32).default(1),
  /** React Flow layout — opaque to the engine (§8.1) */
  graph: z.record(z.unknown()).nullable().default(null),
  concurrency: concurrencySchema.default({ policy: 'allow', max: 1 }),
  retries: z.number().int().min(0).max(5).default(0),
  backoffSeconds: z.number().int().min(0).max(3600).default(60),
  dryRunDefault: z.boolean().default(false),
  /** W6 — run the intervals a paused/late schedule missed, instead of forgetting them */
  catchup: z.boolean().default(false),
  /** W6 SLA — a run past this is flagged; the `workflow` alert condition counts flags */
  expectedDurationMs: z.number().int().min(1000).max(86_400_000).nullable().default(null),
  /** W7 — where the definition is reviewed, when it lives in a repo */
  gitSource: gitSourceSchema.nullable().default(null),
})

/** A workflow is either the legacy trio (needs `action`) or a DAG (needs `tasks`). */
export const createWorkflowSchema = workflowFieldsSchema.superRefine((body, ctx) => {
  if (!body.action && (!body.tasks || body.tasks.length === 0)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['action'],
      message: 'a workflow needs either an action (legacy shape) or a non-empty tasks array (DAG)',
    })
  }
})

// PATCH is partial by definition, so the either/or invariant is re-checked in the
// route against the merged row rather than here.
export const patchWorkflowSchema = workflowFieldsSchema.partial()

export type CreateWorkflowInput = z.infer<typeof workflowFieldsSchema>

// ---- W4 pools ---------------------------------------------------------------

/**
 * Named concurrency slots, workspace-wide (§11 open question 4: start
 * workspace-wide). A pool is the throttle in front of a shared thing — a
 * connector's connection limit, a rate-limited API, a box with four GPUs — so it
 * is deliberately NOT per workflow: two workflows hammering one database must
 * contend with each other, which is the whole point.
 */
export const poolSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, 'pool name must be alphanumeric with - or _'),
  slots: z.number().int().min(1).max(256).default(4),
  description: z.string().max(500).default(''),
})
export type PoolInput = z.infer<typeof poolSchema>

export const poolPatchSchema = poolSchema.partial()

// ---- W6 backfill -------------------------------------------------------------

/** Hard ceiling on the runs one backfill may expand to. */
export const MAX_BACKFILL_RUNS = 1000

/**
 * "Re-run last month" as a date range. `maxParallel` is the backfill's OWN
 * throttle: a workflow that allows one active run would otherwise serialize a
 * 300-interval repair behind live traffic, and one that allows thirty would
 * stampede the warehouse.
 */
export const backfillSchema = z
  .object({
    from: z.string().datetime({ offset: true }),
    to: z.string().datetime({ offset: true }),
    maxParallel: z.number().int().min(1).max(32).default(1),
    /** repair the most recent intervals first — usually what an operator wants */
    newestFirst: z.boolean().default(false),
    /** skip intervals that already have a successful run (the default: re-runs are expensive) */
    skipExisting: z.boolean().default(true),
    dryRun: z.boolean().default(false),
  })
  .superRefine((body, ctx) => {
    if (new Date(body.from).getTime() >= new Date(body.to).getTime()) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['to'], message: '`to` must be after `from`' })
    }
  })
export type BackfillInput = z.infer<typeof backfillSchema>

// ---- W7 code tier ------------------------------------------------------------

/** The half of a workflow the DSL owns — everything the graph needs to run. */
export const definitionSchema = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(2000).default(''),
  trigger: triggerInputSchema,
  tasks: tasksSchema,
  maxParallelTasks: z.number().int().min(1).max(32).default(4),
  maxActiveRuns: z.number().int().min(1).max(32).default(1),
  retries: z.number().int().min(0).max(5).default(0),
  backoffSeconds: z.number().int().min(0).max(3600).default(60),
  concurrency: concurrencySchema.default({ policy: 'allow', max: 1 }),
  catchup: z.boolean().default(false),
  expectedDurationMs: z.number().int().min(1000).max(86_400_000).nullable().default(null),
  dryRunDefault: z.boolean().default(false),
})
export type WorkflowDefinition = z.infer<typeof definitionSchema>

export const putSourceSchema = z.object({
  source: z.string().min(1).max(400_000),
  note: z.string().max(200).default(''),
})

export const IMPORT_FORMATS = ['yaml', 'airflow', 'prefect'] as const

/**
 * W7 import. `create: false` (the default) parses and returns the graph WITHOUT
 * writing it: a best-effort Airflow translation has to be reviewed on the canvas
 * before it becomes a workflow, and a silent create would hide the warnings.
 */
export const importSchema = z.object({
  format: z.enum(IMPORT_FORMATS),
  source: z.string().min(1).max(400_000),
  name: z.string().min(1).max(120).optional(),
  create: z.boolean().default(false),
})

/**
 * W9 Level 1 — a sentence in, a draft out. `create: false` (the default) returns
 * the draft without writing, like import: the point is that a human reads it.
 */
export const generateSchema = z.object({
  request: z.string().trim().min(10).max(4_000),
  /** revise this definition instead of starting from nothing */
  baseYaml: z.string().max(400_000).optional(),
  modelId: z.string().uuid().nullable().optional(),
  name: z.string().min(1).max(120).optional(),
  /** save it PAUSED; never active */
  create: z.boolean().default(false),
})

/** W9 — propose a fix for a failed run; applying it is `PUT /workflows/:id/source`. */
export const repairSchema = z
  .object({
    modelId: z.string().uuid().nullable().optional(),
  })
  .default({})

export const gitSyncSchema = z.object({
  /** override the stored pointer for this pull (also how the pointer is first set) */
  connectionId: z.string().uuid().optional(),
  repo: z.string().min(1).max(255).optional(),
  ref: z.string().min(1).max(255).optional(),
  path: z.string().min(1).max(1024).optional(),
  /** parse and report without writing — the "preview the PR" path */
  dryRun: z.boolean().default(false),
})
