# Plan 17 — Hardening & Polish (Phase 5 close-out)

> Backend.md: §22 (consolidated security), §23 (NFR verification), §5 (extra channels), §10.2 (PNG export), §16.2 (self-hosted serving)
> Depends on: all previous plans
> Phase: 5

## Goal

Close every §22 security requirement with tests, hit §23 NFR targets, deliver deferred items: notification channels (slack/email/pagerduty), dashboard PNG export, self-hosted model serving, key rotation.

## Tasks

### 1. Security audit vs §22 (checklist — each item gets a test)
- [ ] 22.1 Vault: key rotation runbook + `rotateKeys()` re-wrap job exercised; master key from KMS/env only.
- [ ] 22.2 Secret reveal Admin+ + audit (verify across all secret owners: connectors, git, deploy keys, endpoint jwt secrets).
- [ ] 22.3 TLS egress: sslVerify/sslMode honored — test self-signed rejection when verify on.
- [ ] 22.4 SSRF: single shared guard used by webhook actions, HTTP proxy, bearer sources, API-builder send, state-machine webhooks, model provider URLs; redirect-hop re-check; allowlist override table + admin UI endpoint.
- [ ] 22.5 SQL injection sweep: bound-params-only asserted in endpoints, alert queries, workflow sources, dataset variables; mutate DML-only; DDL only via installer.
- [ ] 22.6 Sandbox escape tests (network, fs, resource bombs) both languages; upgrade python sandbox to container/net-namespace isolation.
- [ ] 22.7 Log scrubbing: all secret-group + env-var values scrubbed in pipeline AND workflow AND deployment logs.
- [ ] 22.8 Rate limits verified on `/x/*`, `/models/*/predict`, all `/hooks/*` ingress; git webhook HMAC.
- [ ] 22.9 RBAC matrix test: role × route table auto-generated from route metadata, denies asserted; row-level workspace_id lint/grep in CI.
- [ ] 22.10 Audit immutability: no update/delete path; DB role for app lacks DELETE on audit_logs.

### 2. NFR verification (§23)
- [ ] Load test: CRUD p95 < 150ms; proxy overhead < 50ms; stream latency < 1s; 100 concurrent workflow runs; alert lag < evaluateEvery+10s; scheduler ±5s. Record results in `docs/nfr-report.md`.
- [ ] Backups: platform DB PITR (wal-g/managed) documented + restore drill; ES snapshot policy daily.

### 3. Deferred features
- [ ] Notification channels: slack (webhook/bot), email_smtp, pagerduty connector drivers → wired into workflow actions + alert channels (replaces plan-06 stubs).
- [ ] Dashboard PNG export (§10.2): async job — headless chromium render of share-link view → S3 → `{url}`; replaces 501 stub.
- [ ] Self-hosted model serving (§16.2 phase 2): inference worker ONNX Runtime + llama.cpp (gguf); upload/path models → `ready`; queue-based predict routing.
- [ ] `ibrahim-internal` built-in read-only ES source auto-registered per workspace (§21) — platform events searchable in Discover.
- [ ] OpenAPI client package published for frontend (§2.3) + typed SDK smoke test.

## Acceptance criteria

- Every §22 item has a passing test referenced in a traceability table (requirement → test file).
- NFR report shows all §23 targets met or documented exceptions with mitigation.
- Alert fires to slack + email + pagerduty fixtures; PNG export returns viewable image; gguf fixture model predicts.
- Discover on `ibrahim-internal` source shows workflow run events with zero config.
