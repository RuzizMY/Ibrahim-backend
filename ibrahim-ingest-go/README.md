# ibrahim-ingest-go

The telemetry ingest process (`src/ingest.ts`, pm2 app `ibrahim-ingest`) ported to Go.

It is a drop-in for the Node process: same ports, same routes, same credentials, same
Redis keys, same BullMQ queue. It only **produces** jobs — the Node worker
(`src/worker.ts`, role `telemetry`) still consumes `telemetry-ingest` and writes to
Elasticsearch. `ibrahim-worker` and `ibrahim-api` are untouched.

The TypeScript ingest stays in the repo and stays the reference. Run one or the other,
never both on one host (they bind the same ports).

## Build and run

```sh
cd ibrahim-ingest-go
go build -o bin/ibrahim-ingest ./cmd/ingest          # this machine
GOOS=linux GOARCH=amd64 go build -o bin/ibrahim-ingest ./cmd/ingest   # for the server

cd .. && ./ibrahim-ingest-go/bin/ibrahim-ingest       # run from ibrahim-service/: it reads ./.env
```

Configuration is the service's own `.env` — the same variable names, defaults and
bounds as `src/config.ts` (`internal/config`). As there, `.env` is skipped when
`DATABASE_URL` is already exported or `NODE_ENV=test`. Two additions:

| Variable | Default | Purpose |
| --- | --- | --- |
| `ENV_FILE` | `.env` | read a different env file |
| `BULLMQ_PREFIX` | `bull` | BullMQ key prefix. Leave it alone in production; the e2e check sets its own so a running worker never sees test jobs |

## Switching pm2 over

`ecosystem.config.cjs` has the Go entry next to the Node one, commented out. On the server:

1. Build the binary (above) so `ibrahim-ingest-go/bin/ibrahim-ingest` exists.
2. In `ecosystem.config.cjs`, comment out the Node `ibrahim-ingest` block and uncomment the Go one. The pm2 name is unchanged, so the reverse proxy and anything watching the process need no change.
3. `pm2 delete ibrahim-ingest && pm2 start ecosystem.config.cjs --only ibrahim-ingest && pm2 save`
4. Check `curl localhost:4318/readyz`, then watch the `telemetry-ingest` queue drain as usual.

Rolling back is the same edit in reverse. Nothing is migrated in either direction: jobs
either process wrote are the same jobs.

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

**End-to-end** — local Postgres and Redis only; it refuses any other host

```sh
cd ibrahim-service
NODE_ENV=test npx tsx --tsconfig tsconfig.runtime.json ibrahim-ingest-go/testdata/e2e.ts
```

Builds and starts the binary, then drives it over HTTP (JSON, NDJSON, gzip, protobuf)
and gRPC while a **Node BullMQ `Worker`** consumes what it enqueues. It checks the
documents against the TypeScript normalizer, the job options and hash against what
BullMQ itself writes, credentials, error envelopes, drop rules, sampling, retention
tier, cardinality keys, usage counters, enforced limits (429 / `RESOURCE_EXHAUSTED` +
`RetryInfo`), batch splitting and shedding. It seeds its own workspace and removes it.

## Upgrading BullMQ

There is no Go BullMQ client, so `internal/bullmq` speaks the Redis protocol directly:
it runs BullMQ's own `addStandardJob` Lua script, embedded verbatim from the installed
package, with arguments packed the way `Scripts.addJob` packs them. That script is
pinned to the `bullmq` version in `package.json` (currently 5.79.2).

When `bullmq` is bumped:

```sh
cd ibrahim-service
node -e "const s=require('./node_modules/bullmq/dist/cjs/scripts');const k=Object.keys(s).find(n=>n==='addStandardJob');require('fs').writeFileSync('ibrahim-ingest-go/internal/bullmq/addStandardJob.lua',s[k].content);console.log(s[k].keys+' keys')"
```

It must still print `9 keys`; if the key count or the argument list in the script's
header comment changed, update `AddBulk` / `packArgs` to match. Then bump `Version` in
`bullmq.go` and run the e2e check — that is what proves a Node worker still understands
a job Go wrote.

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
- **Logs.** One JSON line per request (`log/slog`), not pino's two; `/healthz` and
  `/readyz` are not logged.
- **A lone UTF-16 surrogate** in a JSON string escape becomes U+FFFD (Go strings cannot hold one).

## Layout

| Path | Port of |
| --- | --- |
| `cmd/ingest` | `src/ingest.ts` |
| `internal/httpapi` | routes and body handling in `telemetry/ingest-routes.ts`, `plugins/error-handler.ts` |
| `internal/grpcapi` | `telemetry/otlp-grpc.ts` |
| `internal/telemetry` | accept core, `normalize.ts`, `parsers.ts`, `guards.ts`, `sampling.ts`, producer half of `queue.ts` |
| `internal/otlp` | `telemetry/otlp-proto.ts` (protobuf → OTLP/JSON shape, responses) |
| `internal/bullmq` | the `bullmq` producer calls ingest makes |
| `internal/store` | the five Postgres lookups (read-only) |
| `internal/events` | `emitEvent` |
| `internal/jsv` | JS value semantics the normalizer depends on: ordered objects, `undefined` vs `null`, `Number()`, `JSON.stringify`, `Date.parse` |
| `internal/config` | the ingest subset of `src/config.ts` |
