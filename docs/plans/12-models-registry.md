# Plan 12 — Models Registry & Prediction API

> Backend.md: §16
> Depends on: 02 (vault, object storage from 00)
> Phase: 4 (provider-proxy; self-hosted serving deferred to plan 17/phase 5)

## Goal

Model registry CRUD with versions, upload to object storage, provider-proxied prediction endpoint `/models/:slug/predict` with schema validation, stats, rate limits.

## DB (§16.2)

`models` (slug uniq per ws, source/inputs/outputs jsonb, api_enabled, status), `model_versions`.

## Tasks

### 1. Registry
- [x] CRUD `/models`; source union: provider (openai|anthropic|hf|replicate|bedrock|vertex + model id + credRef) | upload (uploadRef) | path.
- [x] `POST /models/uploads` multipart → S3 → `{uploadRef}` (size cap, content-type check).
- [x] `POST /models/:id/versions {version, source}`; current version pointer on model.
- [x] `POST /:id/enable-api | /disable-api`; status rules (§16.2): provider kind → `ready`; upload/path → `deploying`/queued until phase-5 serving lands.
- [x] `GET /models/:id/stats` → `{predictions24h, p95LatencyMs, errorRate}` from event-store prediction logs.

### 2. Prediction runtime (§16.1–16.2)
- [x] `POST /models/:slug/predict` — Bearer API token scope `predict:models` (§4.3); rate limit per model (§22.8).
- [x] Input validation against `inputs` SchemaField[]: reject unknown fields, enforce required, type-check per FieldType; binary fields (image|audio|video|file) as base64 or multipart.
- [x] Provider drivers behind one interface: map validated inputs → provider request, provider response → declared `outputs` schema; credentials from vault; timeout + upstream error mapping (502 `provider_error` envelope).
- [x] Response shape `{ outputs: {...}, model: "<slug>@<version>", latency_ms }` (matches frontend sample).
- [x] Prediction logging to event store with payload **sampling**, not full bodies (PII — §16.2).

## Acceptance criteria

- Provider model (mock OpenAI server): predict returns mapped outputs + `model: "slug@version"` + latency.
- Unknown field → 400 `validation_error` listing field; missing required → 400; image field accepts base64 and multipart equivalently.
- Token without `predict:models` scope → 403; disabled api → 404/409.
- Upload model: file lands in S3, status `deploying`, predict → 409 `model_not_ready`.
- Rate limit enforced per model; stats reflect traffic; event-store log entries sampled (assert not every payload stored).
