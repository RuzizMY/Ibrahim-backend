# ibrahim-ingest-go

The telemetry pipeline's two processes, ported to Go:

| Binary | Replaces | What it does |
| --- | --- | --- |
| `bin/ibrahim-ingest` (`cmd/ingest`) | `src/ingest.ts`, pm2 app `ibrahim-ingest` | receives logs / traces / metrics over HTTP and gRPC, normalizes, enqueues |
| `bin/ibrahim-telemetry-worker` (`cmd/worker`) | the `telemetry` role of `src/worker.ts` | consumes `telemetry-ingest`, enriches, bulk-writes to Elasticsearch, live tail, service discovery |

Both are drop-ins: same ports, routes, credentials, Redis keys and BullMQ queue. Either
can be used without the other — Go ingest with the Node worker, Node ingest with the Go
worker, or both. Every other worker role and `ibrahim-api` stay in Node.

The TypeScript code stays in the repo and stays the reference.

## Build and run

```sh
cd ibrahim-ingest-go
go build -o bin/ ./cmd/...                          # this machine: bin/ingest, bin/worker
# for the server, under the names pm2 expects:
GOOS=linux GOARCH=amd64 go build -o bin/ibrahim-ingest ./cmd/ingest
GOOS=linux GOARCH=amd64 go build -o bin/ibrahim-telemetry-worker ./cmd/worker

cd .. && ./ibrahim-ingest-go/bin/ibrahim-ingest       # run from ibrahim-service/: it reads ./.env
```

Configuration is the service's own `.env` — the same variable names, defaults and
bounds as `src/config.ts` (`internal/config`). As there, `.env` is skipped when
`DATABASE_URL` is already exported or `NODE_ENV=test`. Two additions:

| Variable | Default | Purpose |
| --- | --- | --- |
| `ENV_FILE` | `.env` | read a different env file |
| `BULLMQ_PREFIX` | `bull` | BullMQ key prefix. Leave it alone in production; the e2e check sets its own so a running worker never sees test jobs |
| `TELEMETRY_WORKER_CONCURRENCY` | `20` | worker: bulk writes in flight at once (the Node role hardcodes 20) |
| `TELEMETRY_WORKER_HEALTH_PORT` | `3002` | worker: its own `/healthz`; `0` disables. Not `WORKER_HEALTH_PORT` (3001), which the Node worker still holds |
| `BULLMQ_LOCK_DURATION_MS`, `BULLMQ_STALLED_INTERVAL_MS` | `30000` | worker: BullMQ's own defaults. Only the e2e check shortens them |

## Switching pm2 over

`ecosystem.config.cjs` carries a Go entry for each binary.

**Ingest** — one or the other, never both on a host (they bind the same ports):

1. Build so `ibrahim-ingest-go/bin/ibrahim-ingest` exists.
2. In `ecosystem.config.cjs`, comment out the Node `ibrahim-ingest` block and uncomment the Go one. The pm2 name is unchanged, so the reverse proxy needs no change.
3. `pm2 delete ibrahim-ingest && pm2 start ecosystem.config.cjs --only ibrahim-ingest && pm2 save`
4. `curl localhost:4318/readyz`, then watch the `telemetry-ingest` queue drain as usual.

**Telemetry worker** — in two steps, because the two workers can share the queue:

1. Build `bin/ibrahim-telemetry-worker`, uncomment its block, `pm2 start ecosystem.config.cjs --only ibrahim-telemetry-worker`. It now takes jobs alongside `ibrahim-worker`; each job is still processed once. Check `curl localhost:3002/healthz` and that documents keep arriving.
2. When satisfied, add `args: "--exclude telemetry"` to the `ibrahim-worker` block and `pm2 restart ibrahim-worker`. The Node worker keeps every other role, stops consuming `telemetry-ingest`, and removes the `telemetry-discovery` schedule (the Go worker flushes discovery on its own timer).

Rolling back is the same edits in reverse. Nothing is migrated in either direction: a job
either runtime wrote is a job either can process.

## How parity is held

Two layers, both driven by the real TypeScript code rather than by a description of it.

**Golden tests** — `go test ./...`

`testdata/gen-golden.ts` imports `normalize.ts`, `parsers.ts`, `otlp-proto.ts`,
`guards.ts` and `sampling.ts`, feeds them a few hundred hand-written and seeded-random
payloads, and records what they produce in `testdata/golden.json`. The Go tests replay
the inputs and must match **byte for byte**: documents (including key order), protobuf
decoding, export responses, series ids, the sampling hash, `Date.parse`, number
formatting.

Regenerate after changing anything ingest uses under `src/modules/telemetry/`:

```sh
cd ibrahim-service
TZ=UTC NODE_ENV=test npx tsx --tsconfig tsconfig.runtime.json ibrahim-ingest-go/testdata/gen-golden.ts
cd ibrahim-ingest-go && go test ./...
```

A failing test after regenerating is a behaviour the two no longer share — port the
change, do not edit the golden file. For a wider net before a release, generate a
throwaway corpus (`GOLDEN_RANDOM=6000 GOLDEN_OUT=/tmp/soak.json …`) and run
`GOLDEN_FILE=/tmp/soak.json go test ./...`.

**End-to-end** — local Postgres and Redis only; both refuse any other host

```sh
cd ibrahim-service
NODE_ENV=test npx tsx --tsconfig tsconfig.runtime.json ibrahim-ingest-go/testdata/e2e.ts
NODE_ENV=test npx tsx --tsconfig tsconfig.runtime.json ibrahim-ingest-go/testdata/e2e-worker.ts
```

`e2e.ts` builds and starts **ingest**, then drives it over HTTP (JSON, NDJSON, gzip,
protobuf) and gRPC while a Node BullMQ `Worker` consumes what it enqueues. It checks the
documents against the TypeScript normalizer, the job options and hash against what BullMQ
itself writes, credentials, error envelopes, drop rules, sampling, retention tier,
cardinality keys, usage counters, enforced limits (429 / `RESOURCE_EXHAUSTED` +
`RetryInfo`), batch splitting and shedding.

`e2e-worker.ts` builds and starts the **worker** against jobs the installed `bullmq`
added and a stand-in Elasticsearch it can make fail, hang or reject. It checks the bulk
bodies against what the TypeScript enrichment produces, index routing, the live tail,
the discovery rows, partial rejections, retry with backoff, exhausted retries, lock
renewal on a long job, recovery of a job whose worker was killed, graceful shutdown, and
300 jobs split with a Node worker on the same queue with none lost or doubled.

Both seed their own workspace and remove it.

## Upgrading BullMQ

There is no Go BullMQ client, so `internal/bullmq` speaks the Redis protocol directly: it
runs BullMQ's own Lua scripts, embedded verbatim from the installed package, with
arguments packed the way `Scripts` packs them. They are pinned to the `bullmq` version in
`package.json` (currently 5.79.2).

| Script | Used by | For |
| --- | --- | --- |
| `addStandardJob` | ingest | enqueue |
| `moveToActive` | worker | take and lock the next job, promote due delayed jobs |
| `moveToFinished` | worker | complete, or fail for good |
| `moveToDelayed` | worker | failed attempt with retries left (backoff) |
| `extendLocks` | worker | keep the lock of a long job |
| `moveStalledJobsToWait` | worker | recover jobs whose worker died |

When `bullmq` is bumped, re-extract them:

```sh
cd ibrahim-service
node -e "const s=require('./node_modules/bullmq/dist/cjs/scripts');for(const n of ['addStandardJob','moveToActive','moveToFinished','moveToDelayed','extendLocks','moveStalledJobsToWait']){require('fs').writeFileSync('ibrahim-ingest-go/internal/bullmq/'+n+'.lua',s[n].content);console.log(n,s[n].keys+' keys')}"
```

It must still print `9, 11, 14, 12, 1, 9` keys. If a key count or the argument list in a
script's header comment changed, update the matching call in `bullmq.go` / `worker.go`.
Then bump `Version` in `bullmq.go` and run both e2e checks — they are what proves a Node
worker still understands a job Go wrote, and the reverse.

The worker does not implement rate limiters, parent/child flows or job schedulers; the
telemetry queue uses none of them.

## Deliberate differences from the Node ingest

- **Does not bootstrap Elasticsearch templates.** `src/ingest.ts` calls
  `bootstrapEventStore()`; so do the API and the worker, and they keep owning it. A
  second copy of the mappings here would go stale and then overwrite the real ones at
  every start. Ingest's only ES write is the best-effort `telemetry.cardinality_exceeded` event.
- **Malformed OTLP/JSON is skipped, not a 500.** A `null` where an object belongs (a null
  span, a null scope) throws inside the TypeScript normalizer; here that element is
  ignored and the rest of the batch is kept.
- **Free-text dates.** `Date.parse` is reproduced for ISO 8601, its common neighbours and
  the RFC 2822 / ctime family (see `internal/jsv/date.go`, covered by the golden test).
  V8's legacy parser also turns strings such as `"Aug 18 04:11:02"` or `"1.5"` into
  dates in 2001; those are reported unparseable here and the line gets ingest time.
- **Redis down.** ioredis queues commands and the Node request hangs until Redis is
  back; go-redis fails after its retries and the request gets a 500 (gRPC
  `UNAVAILABLE`), which a collector retries from its disk buffer.
- **Discovery flush is a timer, not a BullMQ job.** Node schedules a repeatable job on
  the `telemetry-discovery` queue. The Go worker drains the same Redis window every
  `TELEMETRY_DISCOVERY_INTERVAL_MS` under a Redis lock instead — the job only ever meant
  "one drain per interval", and this avoids a second queue protocol (job schedulers).
- **Elasticsearch retries.** The JS client retries a failed bulk request itself (3 times)
  before the job fails; the Go worker fails the job at once and leaves retrying to the
  job's own attempts and backoff.
- **Failed-job stack.** A failed job's `stacktrace` holds `Error: <message>` per attempt,
  not a JS stack.
- **Logs.** One JSON line per request (`log/slog`), not pino's two; `/healthz` and
  `/readyz` are not logged.
- **A lone UTF-16 surrogate** in a JSON string escape becomes U+FFFD (Go strings cannot hold one).

## Layout

| Path | Port of |
| --- | --- |
| `cmd/ingest` | `src/ingest.ts` |
| `cmd/worker` | the `telemetry` role of `src/worker.ts` |
| `internal/httpapi` | routes and body handling in `telemetry/ingest-routes.ts`, `plugins/error-handler.ts` |
| `internal/grpcapi` | `telemetry/otlp-grpc.ts` |
| `internal/telemetry` | accept core, `normalize.ts`, `parsers.ts`, `guards.ts`, `sampling.ts`, `queue.ts`, `enrich.ts`, `tail.ts`, window + flush of `discovery.ts`, `bulkWrite` |
| `internal/otlp` | `telemetry/otlp-proto.ts` (protobuf → OTLP/JSON shape, responses) |
| `internal/bullmq` | the `bullmq` producer and consumer |
| `internal/es` | the `_bulk` call |
| `internal/store` | the five Postgres lookups (read-only) |
| `internal/events` | `emitEvent` |
| `internal/jsv` | JS value semantics the normalizer depends on: ordered objects, `undefined` vs `null`, `Number()`, `JSON.stringify`, `Date.parse` |
| `internal/config` | the ingest subset of `src/config.ts` |
