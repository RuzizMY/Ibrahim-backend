# WORKFLOW_DAG — Orchestration Plan (Airflow/Prefect class, Ibrahim's way)

> **Frontend:** this repo — `app/workflows/*`, `components/workflow/*`
> **Backend:** `../../backend-service/ibrahim-service` — `src/modules/workflows/*`, schema `src/db/schema/workflows.ts`
> **Related:** [PLAN_2_IMPLT.md](./PLAN_2_IMPLT.md) (agent actuation — node executor), [PLAN_5_IMPLT.md](./PLAN_5_IMPLT.md) (k8s — job executor), [PLAN_6_IMPLT.md](./PLAN_6_IMPLT.md) (pipelines — container pattern)
> **Status:** **W0 → W5 shipped.** W0–W2 are the minimum credible product per §5; W3 added the DataRef spill,
> the sandbox data bridge, `sql_transform` and dataset retention; W4 added fan-out, pools and blast radius —
> so "cater large data processing" (W3 + W4) is now true; W5 added the node / k8s Job / docker executors.
> W6 (time semantics, backfill) and W7 (DSL, versions) are parity and comfort, not capability.

The workflow engine today runs a **fixed three-step line**: `source → transform → action`
([`runner.ts:319-421`](../../backend-service/ibrahim-service/src/modules/workflows/runner.ts)). The React Flow builder
already draws arbitrary graphs, but `workflows.graph` is stored as *"React Flow builder layout — opaque to the
engine"* ([`db/schema/workflows.ts:49`](../../backend-service/ibrahim-service/src/db/schema/workflows.ts)) and
[`VisualWorkflowEditor.tsx:28-33`](./components/workflow/VisualWorkflowEditor.tsx) admits it derives the three API
fields lossily from the canvas. **The canvas is a drawing, not a program.**

This plan makes the graph the program, and adds the four things that separate a task scheduler from a data
orchestrator: **per-task state, data by reference, dynamic fan-out, and pluggable compute.**

It is not an Airflow clone. Airflow's hardest parts — workers, connections, monitoring, alerting — are
things Ibrahim *already owns* (Fleet Agents, data sources, Observe, Alerts, Auto-Fix). The bet is that
orchestration is worth more when the compute and the telemetry are in the same box.

---

## 0. Ground rules

| Rule | Meaning |
|---|---|
| **No second engine** | `workflows/runner.ts` becomes the DAG runner. No parallel "v2 engine" module, no fork. The linear path becomes a one-branch DAG. |
| **Every shipped workflow keeps running** | A row with `tasks = null` is *compiled* to a 3-task DAG at load time (`source → transform → action`). No data migration, no user action, no behavior change. |
| **`graph` stays presentation** | React Flow node positions stay in `graph`. Execution reads `tasks` only. The canvas is a *view* over `tasks`, never the source of truth. |
| **Big data never enters Postgres** | Task payloads over the inline threshold become a `DataRef` pointing at S3. `workflow_runs.output` keeps its 256 KB cap forever. |
| **Reuse the actuation paths** | Node execution goes through the signed agent command channel (`infra/protocol.ts`), k8s through `k8s/ops.ts`, containers through the dockerode pattern in `pipelines/runner.ts`. No new remote-exec path, ever. |
| **Secrets stay in the vault** | Tasks receive connection *handles* (`sourceId`), never credentials. `lib/vault.ts` remains the only store. |
| **Idempotency is a first-class contract** | Every task run carries a logical interval and a deterministic key. Re-running a task must be safe by construction, not by convention. |

If a phase cannot be built without breaking one of these, the phase is wrong — split it.

---

## 1. Where we already are

Measured, not assumed.

| Capability | Today | Location |
|---|---|---|
| Trigger types | cron · interval · webhook · alert | `schemas.ts`, `scheduling.ts` |
| Scheduling | BullMQ `workflow-runs` queue + `upsertJobScheduler` — repeatable jobs, survives restart | `scheduling.ts:28` |
| Concurrency | Redis in-flight lock; policies `allow` / `skip` / `queue`, **max 1 queued** | `scheduling.ts:70-105` |
| Execution shape | **Linear, hardcoded** — source, then transform, then action | `runner.ts:319-421` |
| Step record | `workflow_runs.steps` jsonb, names literally `source` \| `transform` \| `action` | `db/schema/workflows.ts:82` |
| Retries | **Whole workflow**, `retries` + `backoffSeconds` columns | `db/schema/workflows.ts:52` |
| Data passing | In-memory JS value → truncated to `WORKFLOW_MAX_OUTPUT_BYTES` (256 KB) | `runner.ts:92` |
| Archive | Full run (steps + logs + output) archived to ES/S3, pointer in `output_ref` | `runner.ts:146` |
| Sandboxes | **Node:** isolated-vm, hard memory + wall-clock limit. **Python:** `python3 -I` subprocess w/ rlimit | `sandbox/node.ts`, `sandbox/python.ts` |
| Actions | slack · email · telegram · webhook · index · k8s — **exactly one per workflow** | `actions.ts` |
| Sources | datasource (es/sql/mongo/http) · saved_search · none | `schemas.ts` |
| Run table | Monthly-partitioned on `created_at`, composite PK | `db/schema/workflows.ts:71` |
| Cancel | Redis flag, checked between steps | `runner.ts:319` |
| Metrics | `GET /workflows/:id/metrics` → runs24h, successRate, errorCount, avgDurationMs | `routes.ts` |

### Reusable, already built, do not rebuild

| Need | Existing asset |
|---|---|
| Object storage for artifacts | `lib/storage.ts` — `putStream`, `signedGetUrl`, `signedPutUrl`, `headObject` |
| Remote exec on a host | `infra/protocol.ts` — signed envelopes, `run-script` action, dual-control list, per-node allowlist |
| Kubernetes Job creation | `k8s/ops.ts:231` — `createNamespacedJob` already used by `trigger-cronjob` |
| Container execution | `pipelines/runner.ts:608` — dockerode `createContainer` + log streaming + cancel-kill |
| Tabular query over a connector | `datasets/service.ts` — `runTabularQuery`, `TABULAR_SOURCE_TYPES` |
| Live push to the browser | `modules/realtime` SSE + `lib/api/realtime.ts` ticket flow |
| Failure → notify → auto-fix | Alerts + `remediation` policies |

### Structural gap

There is no **task**. A run has three named slots, so nothing can be retried alone, nothing can run beside
anything else, and nothing can pass more data than fits in a jsonb column. That is W1, and it blocks the rest.

---

## 2. Module layout

One new schema file, three new backend files, one new frontend route, one rewritten editor.

✔ = shipped in W0/W1.

```
backend  src/modules/workflows/
         ✔ runner.ts         REWRITTEN — topological scheduler over tasks[]
         ✔ compile.ts        legacy {source,transform,action} → tasks[]; validation, levels, descendants
         ✔ when.ts           guard-expression evaluator (no eval; paths + comparisons + && || ! parens)
         ✔ run-observe.ts    W2 — archive/stream log reads, task duration history, manual set_state
           tasks/
         ✔   index.ts        task-kind dispatch table + TaskContext/TaskResult contract
         ✔   script.ts       (moved out of runner) sandbox call
         ✔   query.ts        datasource / saved-search read
         ✔   action.ts       wraps existing actions.ts, passes its input through
             container.ts    W5
             sensor.ts       W6
             subworkflow.ts  W6
           executors/
         ✔   inline.ts       in-process (today's behavior) behind the Executor interface
             node.ts         W5 — via infra command channel
             k8sjob.ts       W5 — via k8s/ops
           dataref.ts        W3 — inline-vs-S3 threshold, DataRef read/write helpers
           pools.ts          W4 — slot admission
           intervals.ts      W6 — logical interval, catchup, backfill expansion

       ✔ src/db/schema/workflows.ts   + workflow_task_runs, workflows.tasks, workflows.max_parallel_tasks
                                      (workflow_pools W4, workflow_datasets W3)
       ✔ drizzle/0020_clammy_franklin_storm.sql

frontend app/workflows/
         ✔ page.tsx          two tabs: Workflows | Runs, real metrics, run strips   (W0)
         ✔ runs/[runId]/     run detail: live DAG · task panel · Gantt · log · output · interventions (W0–W2)
           new/page.tsx      three tiers + template row   (W7)
           builder/          legacy redirect
         components/workflow/
         ✔ DagCanvas.tsx     canvas over tasks[] — replaces the lossy VisualWorkflowEditor mapping
         ✔ TaskInspector.tsx per-task config panel
         ✔ dag-utils.ts      levels / cycle / client-side validation
         ✔ run-format.ts     shared status colours + duration formatting
         ✔ RunDag.tsx        W2 — read-only run graph, live status colours
         ✔ RunGantt.tsx      W2 — one bar per attempt on a shared time axis
         ✔ TaskDetailPanel.tsx  W2 — per-task log/output/history + retry·skip·mark-success
           MappedGrid.tsx    W4 — 187/200 mapped instances
```

---

## 3. Data model

### 3.1 Task spec (stored in `workflows.tasks` jsonb, validated by zod)

```ts
type TaskSpec = {
  id: string                    // stable, referenced by needs[] and by task runs
  name: string
  needs: string[]               // upstream task ids — the DAG edges
  run: TaskRun
  retries?: number              // per-task, overrides workflow default
  retryBackoffSeconds?: number
  timeoutMs?: number
  when?: string                 // expression over upstream outputs; false ⇒ skipped (not failed)
  mapOver?: string              // W4 — JSON path into an upstream output; fans out to N instances
  pool?: string                 // W4 — named concurrency slot group
  executor?: ExecutorRef        // W5 — default { kind: "inline" }
  onFailure?: "fail" | "continue" | "fail-fast"
}

type TaskRun =
  | { kind: "script";      language: "python" | "nodejs"; code: string; memoryMb?: number }
  | { kind: "query";       sourceId: string; query: WorkflowQuery }
  | { kind: "action";      action: WorkflowAction }              // the 6 shipped actions, unchanged
  | { kind: "container";   image: string; command: string[]; env?: Record<string,string> }   // W5
  | { kind: "sensor";      check: SensorSpec; pokeSeconds: number; timeoutSeconds: number }   // W6
  | { kind: "subworkflow"; workflowId: string; input?: unknown }                              // W6

type ExecutorRef =
  | { kind: "inline" }                                          // isolated-vm / python subprocess
  | { kind: "node"; roleTag?: string; nodeId?: string }          // Fleet Agents host
  | { kind: "k8s-job"; targetId: string; namespace: string; resources?: ResourceReq }
  | { kind: "container"; nodeRoleTag?: string }                  // docker on an agent host
```

**Compatibility:** `tasks` nullable. `compile.ts` synthesizes it when null:

```
source ≠ none  →  task "source"    { kind: "query",  ... }              needs: []
transform ≠ null → task "transform"{ kind: "script", ... }              needs: ["source"]
always         →  task "action"    { kind: "action", ... }              needs: [prev]
```

The API keeps returning `source`/`transform`/`action` for compiled workflows so nothing in the frontend breaks
before W1's UI lands.

### 3.2 New tables

```sql
-- one row per task attempt; partitioned monthly like workflow_runs
CREATE TABLE ibrahim.workflow_task_runs (
  id            uuid NOT NULL,
  run_id        uuid NOT NULL,
  workflow_id   uuid NOT NULL,
  workspace_id  uuid NOT NULL,
  task_id       text NOT NULL,          -- TaskSpec.id
  map_index     integer,                -- W4: null unless mapped
  attempt       integer NOT NULL DEFAULT 1,
  status        workflow_task_status NOT NULL DEFAULT 'pending',
                -- pending | scheduled | running | success | error | skipped | upstream_failed | canceled
  executor      jsonb,                  -- resolved ExecutorRef (which node/cluster actually ran it)
  input_refs    jsonb,                  -- DataRef[] consumed
  output        jsonb,                  -- inline payload, ≤ INLINE_MAX_BYTES
  output_ref    jsonb,                  -- DataRef when the payload went to S3
  logs_ref      text,                   -- S3/ES pointer
  error         text,
  started_at    timestamptz,
  finished_at   timestamptz,
  duration_ms   integer,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, created_at)
);
CREATE INDEX ON ibrahim.workflow_task_runs (run_id, task_id, map_index);

-- W4: named concurrency slots, workspace-wide
CREATE TABLE ibrahim.workflow_pools (
  id uuid PRIMARY KEY, workspace_id uuid NOT NULL,
  name text NOT NULL, slots integer NOT NULL DEFAULT 4,
  description text NOT NULL DEFAULT ''
);

-- W3: registry of materialized outputs, so a DataRef outlives its run and can be previewed
CREATE TABLE ibrahim.workflow_datasets (
  id uuid PRIMARY KEY, workspace_id uuid NOT NULL,
  run_id uuid, task_id text,
  uri text NOT NULL, format text NOT NULL,
  rows bigint, bytes bigint, partitions integer,
  schema jsonb, expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
```

### 3.3 Altered columns (additive only)

| Table | Column | Why |
|---|---|---|
| `workflows` | `tasks jsonb` | the DAG; null ⇒ compile from legacy fields |
| `workflows` | `max_active_runs integer DEFAULT 1` | replaces the frozen `concurrency.max: 1` |
| `workflows` | `catchup boolean DEFAULT false` (W6) | backfill semantics |
| `workflow_runs` | `logical_interval_start/end timestamptz` (W6) | idempotent re-runs |
| `workflow_runs` | `parent_run_id uuid`, `parent_task_id text` (W6) | subworkflow lineage |

Nothing is dropped. `steps` jsonb stays and keeps being written as a **rollup** of task runs, so old run
views and the archive format keep working.

### 3.4 DataRef (W3)

```ts
type DataRef = {
  uri: string        // s3://<bucket>/workspaces/{ws}/runs/{runId}/{taskId}/{mapIndex?}/part-*.parquet
  format: "parquet" | "ndjson" | "csv" | "arrow"
  rows?: number
  bytes?: number
  partitions?: number
  schema?: { name: string; type: string }[]
}
```

Rule, enforced in `dataref.ts`:

```
payload ≤ INLINE_MAX_BYTES (default 256 KB)  →  workflow_task_runs.output   (jsonb, Postgres)
payload >  INLINE_MAX_BYTES                  →  S3 write, DataRef in output_ref, row in workflow_datasets
```

Task code never chooses. A `script` task that returns rows gets spilled automatically; a task that wants
streaming asks for a handle (`ctx.write(stream)` / `ctx.read(ref)`) and never materializes the whole set.

---

## 4. Phases

Each phase is independently shippable and independently useful. **Do them in order** — every one after W1
assumes tasks exist.

### W0 — Run visibility on today's engine — **SHIPPED**

The cheapest real improvement, and it de-risks everything after it by building the screens the DAG engine
will fill.

- `app/workflows/page.tsx` → two tabs: **Workflows** | **Runs**.
- **Runs tab** — workspace-wide run table (workflow · trigger · status · duration · started · error), polling
  while anything is in flight. Backed by `GET /workflows/runs`.
- `app/workflows/runs/[runId]/page.tsx` — run detail: graph, task list, live log, output preview, cancel.
  Reached by run id alone via `GET /workflows/runs/:runId`, because the run feed links to runs, not to
  workflow+run pairs.
- **Hardcoded stats deleted.** The literal `142` / `98.5%` are gone; the four header cards read
  `GET /workflows/metrics` (workflows, active, runs24h, success rate, errors, in-flight, avg duration).
- Per-row run strip: last 30 runs as coloured squares from `GET /workflows/run-strips` — one window-function
  query for the whole page, click → run detail.

**Done when:** an operator can answer "what failed, when, and why" without opening the database. ✔

### W1 — DAG engine core — **SHIPPED** *(the phase everything waited on)*

- `workflows.tasks` column + zod schema for `TaskSpec`.
- `compile.ts`: legacy → tasks; cycle detection; unreachable-task detection; `needs` referential check.
- `runner.ts` rewritten as a topological scheduler:
  - ready set = tasks whose `needs` are all `success` (or `skipped` with `onFailure: continue`)
  - run ready tasks **concurrently** (bounded by `maxParallelTasks`, default 4)
  - per-task retry with backoff; failure marks descendants `upstream_failed`, not `error`
  - `when` expressions evaluated against upstream outputs → `skipped`
  - cancel check per task, not per step
- `workflow_task_runs` writes; `steps` rollup preserved.
- **Resume:** `POST /workflows/:id/runs/:runId/retry` with `{ fromTaskId? }` — reuses successful upstream
  outputs, re-runs the failed task and everything downstream. This single feature is most of why people
  choose Airflow over cron.
- `DagCanvas.tsx` replaces the lossy derive-from-nodes mapping: canvas nodes ⇄ `TaskSpec` 1:1, positions to
  `graph`, semantics to `tasks`.

**Done when:** a workflow with a diamond (`A → B,C → D`) runs B and C in parallel, and retrying a failed D
does not re-run A. ✔

**As built — deviations worth knowing:**

| Decision | What shipped | Why |
|---|---|---|
| Task kinds | `script` · `query` · **`saved-search`** · `action` | the plan's `{kind:"query",sourceId,query}` cannot express a saved-search source, and the compiler must be total over every legacy row |
| Retry granularity | per-task (`spec.retries ?? workflow.retries`); the whole-run re-enqueue is gone | retrying an action no longer re-runs the source above it — strictly better, and the old `retries`/`backoffSeconds` columns keep their meaning as the per-workflow default |
| Action output | an action task **passes its input through** | keeps a compiled legacy run's output equal to its transform output, and notifying about data should not destroy it for the next task |
| `when` evaluator | new `when.ts` — tokenizer + recursive descent over paths, literals, comparisons, `&&`/`||`/`!`/parens | answers open question 2: the alert module has no reusable evaluator (its rules are operator+threshold over one scalar). No eval, no calls, no property access beyond the template renderer's dotted lookup |
| Skip propagation | a skipped task skips its descendants (Airflow's `all_success`), except a dry-run action, which only skipped its delivery | a false `when` on a branch should skip the branch, not fail it |
| `workflows.action` | now **nullable**; a DAG workflow stores `null` and carries its actions as tasks | otherwise every DAG would need a decorative legacy action |
| `max_active_runs` | **not** added yet | nothing reads it until W4 wires admission; `max_parallel_tasks` (per workflow, default 4) shipped instead because the scheduler needs a bound today |
| Task partitioning | `workflow_task_runs` mirrors `workflow_runs`: composite PK `(id, created_at)`, no `PARTITION BY` | `workflow_runs` is not actually partitioned in the shipped migrations either; the composite PK keeps turning it on a one-migration change for both |
| Retry data reuse | seeded outputs come from the **persisted** (256 KB-capped) task output, and the run log says so when one was truncated | DataRef is W3; a silent `__truncated` marker downstream would be worse than a loud one |

### W2 — Run observability — **SHIPPED**

- Run detail is the DAG: React Flow canvas coloured live by task status over SSE
  (`workflow-run:<runId>`), edges tinted by the upstream's outcome so a blocked branch reads at a glance.
- **Gantt** — one bar per **attempt** on a shared time axis, so retry backoff and queue waits are visible as
  gaps rather than inferred from durations. The axis keeps growing while a run is live.
- Per-task panel: log slice, output preview (JSON viewer), attempt list, duration-history sparkline
  (median + "slower than 2× median" highlight), and the three interventions.
- Retry-this-task · skip · mark-success (Airflow's `set_state`) — the override is written as a **new
  attempt** attributed to the operator, never an edit of history, and the run rollup + status are recomputed.
  The retry seeder then reuses the override instead of re-running the task, which is what makes
  "mark success → retry" resolve an operational failure without touching the code.
- **Log durability:** `GET …/log-lines` (and the per-task slice) reads the archived run document for a
  finished run and the Redis resume stream for a live one, so an old run's log is complete long after the
  stream is trimmed. The page merges that with the SSE tail, de-duplicated.

**Done when:** debugging a failed run never requires ES/S3 access. ✔

**As built — deviations worth knowing:**

| Decision | What shipped | Why |
|---|---|---|
| Manual state scope | only on a **terminal** run (409 otherwise) | setting the state of a task the scheduler still owns races the runner for the same row |
| `mark-success` output | inherits the last real attempt's stored output | marking success must not silently hand downstream tasks a `null` they never had |
| `skip` semantics | manual `skipped` propagates the skip to descendants on the next retry | same rule the engine already uses for a false `when` — consistent, and Airflow's `all_success` behaviour |
| Run status after an override | recomputed: no `error`/`upstream_failed` left ⇒ the run becomes `success` and its error is cleared | otherwise the run list keeps reporting a failure the operator already resolved |
| Whole-run log | new `GET …/log-lines` (JSON), alongside the existing SSE `…/logs` | the SSE replay alone loses old runs to stream trimming; the archive does not |

### W3 — DataRef + artifacts — **SHIPPED** *(the "large data" unlock)*

- `dataref.ts` + `workflow_datasets`. The rule is enforced in one place and no task opts in:
  `<= WORKFLOW_MAX_OUTPUT_BYTES` stays jsonb, over it spills to object storage and the row keeps a
  `DataRef` in `output_ref`. Downstream tasks receive a `{ __dataref }` envelope instead of the array.
- **Streaming writer**: one part (8 MB) in memory at a time — single PUT below a part, multipart above it.
- Sandbox contract extended with a host-side bridge, so the 256 KB copy limit stops being the ceiling:
  `data.read(ref, {offset, limit})` · `data.chunks(ref, n)` · `data.write(rows)`. Node reaches it through
  `Reference.applySyncPromise` (user code stays plain synchronous JS); python through a line-oriented RPC
  channel on stdin/stdout. A task that calls `data.write` produces a DataRef as its output whatever it returns.
- `sql_transform` task kind: `materialize.type = "table"` runs `CREATE TABLE AS` / `INSERT INTO` inside the
  source database (zero bytes through Ibrahim — the answer for a large join); `"dataset"` cursors the result
  straight into a spilled dataset, one batch of memory whatever the row count. The query is a single
  SELECT/WITH by construction; the write is only ever the destination the operator named.
- **Retry seeding fixed**: a spilled upstream output is re-read in full on resume (or handed down as a ref when
  it is past `WORKFLOW_MAX_MATERIALIZE_BYTES`), so W1's truncation warning is gone for anything that spilled.
- Dataset preview in the run UI: schema chips, row count, first 100 rows paged, NDJSON signed download +
  rendered CSV. `input_refs` records what each attempt consumed.
- Retention: `expires_at` at write time + an hourly `workflow-dataset-sweep` job; deleting a workflow deletes
  its artifacts.

**Done when:** a task can emit 50 M rows and the next task consumes them without a truncation warning. ✔

**As built — deviations worth knowing:**

| Decision | What shipped | Why |
|---|---|---|
| Artifact format | **NDJSON** (CSV on download); `format` carried on every ref and row | parquet needs a writer dependency and a columnar buffer per row group — real work with no payoff until something in Ibrahim reads columns. Adding it later is a writer plus a reader, not a migration |
| Bridge API name | `data.*`, not the plan's `ctx.read/ctx.write` | `ctx` is the run-metadata object user code already reads; hanging I/O off it conflates "what is this run" with "move these bytes" |
| DataRef shape | carries `datasetId` (and `truncated`) | the preview/download routes are addressed by dataset id — without it every UI read needs a lookup by uri first |
| `workflow_datasets` | also carries `workflow_id` + `attempt` | deleting a workflow has to find its artifacts, and a retried task writes a second dataset for the same (run, task) pair |
| Spill failure | degrades to W1's flagged truncation, loudly, in the run log | a storage outage must not fail the task that already produced the data |
| Open question 3 (`sql_transform` permissions) | **answered: a higher role, not a new model.** Authoring a `table` materialization requires admin/owner; reading stays editor | writing back to a source is the same privilege axis the workspace already has, and a second permission system would need its own UI, audit and recovery story |
| In-run data passing | unchanged for values that fit; the ref replaces the value only once it spills | the common case (a few thousand rows) must not pay for the large case |

### W4 — Fan-out, pools, blast radius — **SHIPPED**

- `mapOver`: at dispatch time one `TaskSpec` expands into N instances, each with its own
  `workflow_task_runs` rows (`map_index`), its own retries and its own pool slot. Items come from an upstream
  array **or the rows of an upstream `DataRef`** (W3), so "map over the 40 M rows I just spilled" needs no
  intermediate step. N is capped per task (`mapOver.maxItems`, hard ceiling 1000) and the cap is logged, never
  silent.
- Instance concurrency is the task's own (`mapOver.maxConcurrent`, default the workflow's parallelism), so a
  mapped task is still ONE node in the scheduler's ready set.
- Reduce: the mapped outputs arrive downstream as an array, in index order. An instance that spilled
  contributes its ref, so a reduce over 200 large outputs is 200 refs, not 200 payloads.
- Partial failure policy: `tolerate: { maxFailedPercent }`. Absent, any failed instance fails the task (the W1
  rule). `fail-fast` on a mapped task waits for the batch to settle — `tolerate` may forgive the instance that
  would otherwise have aborted the run.
- `workflow_pools` + `pools.ts` slot admission: a Redis sorted set of leases scored by expiry, so a worker that
  is SIGKILLed returns its slots by itself. A waiting task writes a `scheduled` task-run row and the run log
  says which pool it is waiting on.
- `max_active_runs` per workflow replaces the frozen `concurrency.max: 1`; the single-key active lock became a
  sorted set of run ids, keeping the crash-TTL behaviour while supporting a capacity above one.
- `MappedGrid.tsx`: collapsed shows `187/200 ✓ · 3 ✗ · 10 running`, expands to a square per index, click for
  that instance's status, error and output.

**Done when:** "process yesterday's 200 partitions, 8 at a time, retry the 3 that failed" is one policy. ✔

**As built — deviations worth knowing:**

| Decision | What shipped | Why |
|---|---|---|
| Where `mapOver` lives | on the **TaskSpec**, not inside a run kind | what a task does and how many times it runs are independent; pairing them would multiply the kind union |
| Mapped concurrency | the task's own bound, and the mapped task counts as ONE entry in the scheduler's ready set | otherwise 200 instances would starve every other branch of the graph, and `maxParallelTasks` would mean two different things |
| Partitioned DataRef | items come from the dataset's **rows**, not from partitions | the shipped writer emits one NDJSON object per dataset (W3); partition-per-item lands with a partitioned writer, and the ref already carries `partitions` for it |
| `fail-fast` on a mapped task | deferred until the batch settles | aborting the run on instance 3 of 200 would make `tolerate` unobservable |
| Pool scope (open question 4) | **workspace-wide only** | the thing a pool protects — a connector, an API quota, a GPU box — is shared across workflows; a per-workflow limit cannot say "at most 4 against this warehouse, no matter who asks" |
| Empty batch | `success` with an empty array | zero partitions is an empty batch, not a failure, and descendants should see `[]` rather than an `upstream_failed` cone |
| Unknown pool | rejected at **save** time | a task blocked at 3am on a pool nobody created is a configuration bug wearing a queue's clothes |

### W5 — Executors — **SHIPPED**

- `executors/index.ts` — one table keyed by `ExecutorRef.kind`; the scheduler was not touched, which is what
  extracting `inline` behind the interface in W1 was for.
- `executors/node.ts` — dispatch to a Fleet Agents host through the signed command channel, targeted by
  `nodeId` or by `roleTag` exactly like an Auto-Fix policy. A mapped task spreads its instances round-robin
  across the hosts carrying the tag. Same envelope, same per-node allowlist, same kill-switch (the actor is the
  workflow, so an unattended run IS halted by it), same audit row. **No second exec route.**
- `executors/k8sjob.ts` — create a Job through the shipped cluster registry, poll it, pull its pod logs into
  the run log, delete it (Background propagation) unless `keepJob`. `backoffLimit: 0` because retries belong to
  the DAG, not to a controller that would re-run a task the engine believes failed once.
- `executors/docker.ts` — one ephemeral container per attempt on the worker's docker daemon (the seam
  `pipelines/runner.ts` already uses). `resources` become real cgroup limits.
- `container` task kind: image + argv + env + optional stdin from upstream rows. Printing
  `IBRAHIM_RESULT <json>` sets the task's output; otherwise the output is the exit code and the log tail.
- `executors/remote-script.ts` — the one contract all three remote executors share: code and input travel as
  **base64 inside a POSIX `sh` program**, so no task code can escape the wrapper, and the result comes back on
  a marker line that a task's own prints cannot forge.
- Per-task `resources: { cpu, memoryMb, gpu? }` — honoured as k8s requests/limits and as docker
  `Memory`/`NanoCpus`.
- `GET /workflows/executors` — what this workspace can actually target (online hosts, role tags, clusters,
  whether a docker daemon answers), so the builder offers real targets instead of a text box.

**Done when:** a pandas/duckdb job needing 32 GB runs on a k8s node while the glue tasks stay inline. ✔

**Dual control, as designed rather than bypassed.** `run-script` is in `DUAL_CONTROL_ACTIONS`. Per-run approval
would defeat automation and no approval would make a workflow a way *around* the per-command rule, so the
approval is on the **graph**:

1. An admin who is **not** the last editor of `tasks` (tracked in `workflows.tasks_updated_by`) calls
   `POST /workflows/:id/approve-executors`.
2. The decision is pinned to a sha256 over the node-executor tasks — their id, what they run, and where.
3. Every command the runner issues carries that approver.
4. Editing a script, adding a node task, or repointing one at another role tag changes the hash, which revokes
   the approval; the next run **fails closed** before dispatching anything.

Renaming the workflow, changing its schedule or editing an unrelated inline task do not revoke it.

**As built — deviations worth knowing:**

| Decision | What shipped | Why |
|---|---|---|
| `container` | a task **kind**, executed by the `docker` or `k8sJob` executor | an image + argv is *what* to run; *where* is the executor's job. As a kind it runs on a k8s node and on a docker host with one definition |
| Container on an agent host | **not shipped** — the docker executor is the worker's daemon | the agent protocol has `docker-restart/stop/start` but no `docker-run`; adding one is an agent-protocol change (envelope + `ibrahim-agent.mjs`), not a workflow change. `run-script` on a node can invoke docker today if the node's policy allows it |
| Node executor scope | `script` tasks only | a query or action task on a host would mean shipping connector credentials there; the sandboxed script + `run-script` allowlist is the boundary PLAN_2 already defends |
| Remote input | capped at 256 KB inside the program (`RemoteInputTooLarge`) | a command envelope is signed, audited and stored — it is not a data channel. Past the cap the far side reads a DataRef instead |
| Approver identity | must differ from `tasks_updated_by` | "a second admin" is only meaningful against a first; without recording the editor, the author could approve their own graph |
| k8s log streaming | pulled once when the Job settles, not streamed live | the run log already streams over SSE from the runner; a second live tail would double every line and need a watch per task |

### W6 — Time semantics + event waiting

- **Logical interval**: every run carries `data_interval_start/end`; task context exposes it. Makes re-runs
  deterministic.
- **Catchup / backfill**: `POST /workflows/:id/backfill { from, to, maxParallel }` expands to N runs on the
  existing queue, with a progress view.
- **Sensors**: poke-loop tasks that wait for a file/partition/HTTP condition/upstream workflow, releasing
  their slot between pokes. Timeout → `error`.
- **Subworkflows**: `subworkflow` task kind + `parent_run_id` lineage, so a DAG can call a DAG.
- **Cross-workflow dependency**: trigger on "workflow X's run for interval T succeeded" (Airflow's
  `ExternalTaskSensor`, done as a first-class trigger type).
- **SLA**: `expectedDurationMs` per workflow/task → breach fires through the shipped Alerts module, which
  means Auto-Fix can already respond to it.

**Done when:** re-running last month is a date range, not a script.

### W7 — Code tier + lifecycle

- **DSL**: TypeScript or YAML definition of `tasks[]`, edited in Monaco, with two-way sync to the canvas
  (canvas edits regenerate the DSL; DSL is authoritative on save).
- **Git sync**: workflow definitions read from a repo via the shipped git connections — review workflows in
  PRs like Airflow DAG files, without giving anyone a shell.
- **Versioning**: definition history + diff; a run pins the version it executed.
- **Templates** on `/workflows/new`: ETL to warehouse · partitioned batch (fan-out) · daily report ·
  sensor → process · backfill-safe incremental load. Extend the shipped `templates.ts`.
- Import: Airflow-DAG and Prefect-flow importers (best-effort, common operators only) — the cheapest
  migration wedge if this is ever sold externally.

**Done when:** a data engineer can work entirely in code and a beginner entirely on the canvas, on the
same workflow.

---

### W8 — the `model` task (shipped)

A ninth task kind: **one registry model, asked one question, in any graph**. Not a phase in the W0–W7
arc — it is the general tier under PLAN_10 Phase 4's `support_ai` action, added once that action made it
obvious that "ask a model" had been fused to "act on a support case".

```yaml
- id: classify
  name: Classify the message
  run:
    kind: model
    modelId: null              # null = the workspace assistant model
    system: You classify inbound customer messages.
    prompt: |
      Classify this message. Return JSON with category, urgency, sentiment, summary.
    input:                     # templated, appended as a labelled JSON block
      message: '{{ctx.message}}'
    responseFormat: json       # parsed into a real value; `text` keeps the string
    temperature: 0.2
```

The design is one sentence: **the answer is the task's output.** Nothing else is needed, because the
engine already has everywhere an output can go —

```
tasks.classify.category            a `when` guard on any downstream task
{{tasks.classify.category}}        any action template
ctx.tasks.classify                 inside a script task
mapOver: { from: classify }        fan out over a list the model produced
```

so "classify → branch → notify a channel → note the case" is ordinary graph wiring, and no AI-specific
branching, output-binding or support-specific plumbing exists anywhere. The `outputKey` field is
supported and deliberately discouraged in the UI: the task id is already the key, and a wrapper only
lengthens every downstream path.

Decisions worth keeping:

| Decision | Why |
|---|---|
| Governance is **borrowed, not re-implemented** | The model resolves through the assistant's own `resolveAssistantModel`, so the workspace kill switch, the self-hosted-only policy, the chat-capability check and the vaulted credential all apply. A workflow must never be a cheaper way to call a model than the assistant is |
| Always **inline** | The task holds a provider credential; a node executor would ship the API key to a host. Same boundary that keeps sensors and subworkflows on the platform — enforced in `validateDag`, so the builder says so at save time |
| A model call is a **side effect** | It costs money and answers differently twice, so a dry run renders the prompt, stores it as the preview and spends nothing — exactly like an action (§8.3). The task passes its input through so the branch below still has something to guard on |
| `input` is a **named block, not string interpolation** | Customer text spliced into a sentence reads as instructions; the same text under `message:` in a JSON block reads as data |
| JSON is **prompt-and-parse with one retry** | No driver here has a native JSON mode. First reply not JSON → one corrective ask; a second miss fails the task rather than passing prose to a `when` guard that would silently evaluate false |
| Traffic is **visible where model traffic already is** | Each call writes one `model.workflow_call` document — the same shape as `model.predict` — so `modelStats`, the `model` scrape driver, SLOs and alerts count workflow spend with no new instrumentation (`model.workflow_calls`) |

Two extras rode along: templates gained the `tasks.<id>` channel they were missing (an action could
previously only see the one upstream `output` collapses to), and `classify-and-route` joined the
template gallery as the discoverable version of this pattern.

**Done when:** a graph can ask a model something and branch on the answer, and Support's AI is one
possible consumer of that rather than the only place it exists. ✔

---

## 5. Sequencing

```
W0 ──▶ W1 ──▶ W2 ──▶ W3 ──▶ W4 ──▶ W5 ──▶ W6 ──▶ W7
 ✔      ✔      ✔      ✔      ✔      ✔     next
                      └──────┴─ "large data processing" is true from here on
```

- **W0** is independent — ship it first regardless, it is a day or two and it removes fake numbers from a live page.
- **W1** is the hinge. Nothing after it is meaningful without tasks.
- **W2** should land immediately after W1, not later: a parallel engine with no per-task view is *harder* to
  debug than the linear one it replaced.
- **W3** and **W4** together are what the phrase "cater large data processing" actually means. Either alone
  is half a feature.
- **W5** shipped alongside W4: fan-out without somewhere to put the instances is half the story, and the
  executor seam was already cut in W1.
- **W6** and **W7** are parity/comfort, not capability.

**Minimum credible product: W0 + W1 + W2** — ✔ shipped. Minimum credible *data platform*: through W4 — ✔
shipped, with W5's executors alongside it.

---

## 6. API surface per phase

| Phase | Routes |
|---|---|
| W0 ✔ | `GET /workflows/runs` · `GET /workflows/metrics` · `GET /workflows/run-strips` · `GET /workflows/runs/:runId` |
| W1 ✔ | `tasks` + `maxParallelTasks` in create/update/get (plus `compiledTasks` on read) · `POST /workflows/:id/validate` · `POST /workflows/:id/runs/:runId/retry` · `GET /workflows/:id/runs/:runId/tasks` (pulled forward from W2 — the retry UI needs it) |
| W2 ✔ | `GET …/runs/:runId/log-lines` · `GET …/runs/:runId/tasks/:taskId/logs` · `GET /workflows/:id/tasks/:taskId/history` · `POST …/tasks/:taskId/retry\|skip\|mark-success` · SSE `workflow-run:<runId>` carries `log` (with `taskId`), `task` and `status` frames |
| W3 ✔ | `GET /workflows/datasets` · `GET /workflows/datasets/:id` · `GET …/preview?offset&limit` · `GET …/download` (signed NDJSON url, or `?format=csv` rendered) · `output_ref`/`input_refs` on every task run |
| W4 ✔ | `GET/POST/PATCH/DELETE /workflows/pools` (list carries live `used`) · `GET /workflows/:id/runs/:runId/tasks/:taskId/instances` (rows + summary) · `maxActiveRuns` on create/update |
| W5 ✔ | `GET /workflows/executors` (what this workspace can target) · `POST /workflows/:id/approve-executors` (dual control) · `executor` + `resources` on every task, `executorApproval` on every workflow read |
| W6 | `POST /workflows/:id/backfill` · `GET /workflows/:id/backfills/:id` · `GET /workflows/:id/runs?interval=` |
| W7 | `GET/PUT /workflows/:id/source` (DSL) · `POST /workflows/import` · `GET /workflows/:id/versions` |

---

## 7. Frontend integration points

| Surface | Change | Phase |
|---|---|---|
| [`app/workflows/page.tsx`](./app/workflows/page.tsx) | Workflows/Runs tabs; real metrics; per-row run strip | W0 |
| `app/workflows/runs/[runId]/` | new — run detail; grows DAG + Gantt in W2 | W0/W2 |
| [`app/workflows/new/page.tsx`](./app/workflows/new/page.tsx) | Simple · Pipeline · Code tiers + template row | W1/W7 |
| [`components/workflow/VisualWorkflowEditor.tsx`](./components/workflow/VisualWorkflowEditor.tsx) | ✔ derive-from-nodes mapping dropped; canvas ⇄ `tasks` 1:1, `graph` is `{version:2, positions}` | W1 |
| [`components/workflow/WorkflowDesigner.tsx`](./components/workflow/WorkflowDesigner.tsx) | left alone — it is now only the **state-machine** page's illustrative canvas; `DagCanvas` replaced it for workflows | W1 |
| [`components/workflow/SimpleWorkflowEditor.tsx`](./components/workflow/SimpleWorkflowEditor.tsx) | unchanged — it emits a 3-task DAG through the compiler | — |
| [`hooks/api/useWorkflows.ts`](./hooks/api/useWorkflows.ts) | task-run hooks, run stream, retry mutations; dataset hooks | W1/W2/W3 |
| [`components/workflow/DatasetPreview.tsx`](./components/workflow/DatasetPreview.tsx) | new — schema, paged rows, NDJSON/CSV download for a spilled output | W3 |
| [`components/workflow/TaskInspector.tsx`](./components/workflow/TaskInspector.tsx) | `sql_transform` editor (table vs dataset destination); fan-out, pool, tolerance, placement and resources blocks; `container` editor | W3/W4/W5 |
| [`components/workflow/MappedGrid.tsx`](./components/workflow/MappedGrid.tsx) | new — `187/200 ✓ · 3 ✗`, expandable to a square per index | W4 |
| [`components/workflow/PoolsPanel.tsx`](./components/workflow/PoolsPanel.tsx) | new — Pools tab on `/workflows`: capacity, live occupancy, CRUD | W4 |
| [`components/workflow/VisualWorkflowEditor.tsx`](./components/workflow/VisualWorkflowEditor.tsx) | active-runs capacity + the dual-control approval banner | W4/W5 |
| Sidebar | Workflows stays under Automation; runs are a tab, not a route | — |

---

## 8. Calls made

| Decision | Choice | Why |
|---|---|---|
| DAG or linear-with-branches | **DAG** | Branch-only cannot express join/fan-in, which every ETL needs |
| Store tasks in jsonb or a table | **jsonb on `workflows`** | A DAG is edited as a unit; a task table buys nothing and costs transactional edits |
| Task runs in jsonb or a table | **Table, partitioned** | Fan-out makes N unbounded; jsonb rows would blow past sane sizes |
| Data passing | **Inline ≤ 256 KB, else DataRef** | Keeps Postgres small, makes big data possible, no user-facing choice |
| Artifact format | **Parquet default, NDJSON fallback** | Columnar for scale, line-delimited for streaming and debuggability |
| Scheduler | **Keep BullMQ** | `upsertJobScheduler` already survives restarts; a bespoke scheduler is pure risk |
| Executor default | **inline** | Most tasks are glue; heavy compute is opt-in per task |
| Legacy workflows | **Compile, never migrate** | Zero-downtime, reversible, and the compiler doubles as the Simple-editor path |
| Dual-control vs automation | **Approve at enable time, not per run** | Per-run approval defeats the purpose; per-workflow keeps the audit trail |

---

## 9. Not in this plan

| Excluded | Where it belongs |
|---|---|
| Streaming (Kafka/Flink-style continuous) | Different engine entirely; batch + micro-batch only here |
| Distributed compute engine (Spark) | Ibrahim orchestrates a Spark/duckdb job; it does not become one |
| Data catalog / lineage graph | Real product on its own; W3's `workflow_datasets` is the seed, not the feature |
| Data quality assertions | Natural W8 once tasks exist (`assert` task kind over a DataRef) |
| AI-authored workflows | Parked with the unified assistant in [MULTI_TENANT.md §5](./MULTI_TENANT.md) |
| CI/CD pipelines | Already shipped and separate — `modules/pipelines`, `/pipelines` |

---

## 10. Risks

| Risk | Mitigation |
|---|---|
| Parallel tasks against a shared connector exhaust its pool | ✔ Pools shipped in W4 with live occupancy in the UI. A *default* pool per data source did **not** ship: auto-creating pools nobody asked for would throttle existing workflows silently at upgrade time — the pool is opt-in per task |
| isolated-vm host bridge for streaming weakens the sandbox | ✔ As shipped the bridge exposes exactly two host functions — read rows of a ref, append rows to this task's own dataset. No fs, no net, no arbitrary key: `read` refuses anything that is not a DataRef and `keyOf` refuses a foreign bucket |
| Fan-out floods the queue | ✔ Instances are in-process under the task's own concurrency bound, not queue jobs, so fan-out cannot flood the queue at all. Hard cap of 1000 instances per task, and the cap is logged when it bites |
| S3 artifacts grow unbounded | ✔ `expires_at` (`WORKFLOW_DATASET_TTL_DAYS`, 14d) + hourly `workflow-dataset-sweep`, shipped with W3 — not deferred like PLAN_6's registry GC. Workflow delete removes its datasets too |
| Node executor turns workflows into a remote-shell bypass | ✔ Same allowlist, signed envelope, kill-switch and audit path as Auto-Fix — no second exec route — **plus** graph-level dual control: a second admin approves a hash of the node tasks, and editing a script revokes it |
| Run table growth from per-task rows | Monthly partitioning already in place; extend it to `workflow_task_runs` from day one |

---

## 11. Open questions

1. **Interval semantics for interval/webhook triggers** — Airflow's logical date assumes a schedule. Webhook
   runs need a synthetic interval or an explicit "no interval" mode. Decide in W6.
2. ~~**Expression language for `when`**~~ — **decided in W1.** There was nothing to reuse: alert rules are
   `operator + threshold` over one scalar, not an expression language. `when.ts` is a ~200-line
   tokenizer + recursive-descent parser over dotted paths, literals, comparisons (`== != > >= < <=`,
   `contains startsWith endsWith matches in`), `&& || !` and parentheses. No `eval`, no function calls, no
   bracket access — a guard can read only what `lookupPath` can reach in the task's own scope.
3. ~~**Does `sql_transform` need its own connector permissions model?**~~ — **decided in W3.** No: writing back
   is a higher ROLE on the existing axis, not a new axis. A `materialize.type: "table"` task requires
   admin/owner to author (`assertMaterializePermission`); reading stays editor. A second permission system
   would need its own UI, audit trail and recovery story to buy nothing the role ladder does not already say.
4. ~~**Pool scope**~~ — **decided in W4: workspace-wide only.** What a pool protects is shared across
   workflows (a connector's connection limit, an API quota, the GPU box), so a per-workflow limit cannot
   express the constraint that matters. A workflow that wants its own ceiling already has one:
   `maxParallelTasks` and `mapOver.maxConcurrent`.
