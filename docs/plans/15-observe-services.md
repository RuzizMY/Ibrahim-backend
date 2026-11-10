# Plan 15 — Observe (Service Metrics & SLO)

> Backend.md: §11, Open Decision #2 (ES datastream — chosen lean)
> Depends on: 03, 05
> Phase: 4

## Goal

Monitored services CRUD, metric scraping (prometheus | elasticsearch mapping), ES datastream storage `ibrahim-metrics-*`, computed status from SLO/error budget, summary + timeseries + events APIs.

## DB (§11.2)

`monitored_services` (scrape/slo jsonb, retention_days).

## Tasks

### 1. CRUD
- [ ] `/services` per §11.1 `MonitoredService`: env production|staging, team, scrape prometheus(url,intervalSeconds)|elasticsearch(sourceId,index,mapping), slo `{p95LatencyMs, errorRatePct, uptimePct}`, retentionDays.

### 2. Scraper (scheduler + worker)
- [ ] Prometheus driver: GET url, parse exposition format, extract configured series → normalized points `{serviceId, metric, time, value, labels}`.
- [ ] ES driver: query source index per mapping (field → metric) on interval.
- [ ] Write to `ibrahim-metrics-*` datastream; ILM/retention per service retentionDays; scrape failures recorded (drive status), never crash (NFR 7.3).

### 3. Status & summary (§11.1–11.2)
- [ ] Computed status: `critical` if error budget exhausted or scrape failing; `degraded` if SLO breached in window; else `healthy`.
- [ ] `GET /services/:id/summary?range=15m|1h|6h|24h|7d` → `{status, uptime, requestRate, errorRate, p95Latency, cpuPct, memPct, errorBudget: healthy|burning}` — aggs over datastream.
- [ ] `GET /services/:id/metrics/:metric?range=&step=` metric ∈ cpu|memory|requests|errors|latency|connections → `[{time, value, p50?, p95?, p99?}]` (percentile aggs for latency); **downsampling for 7d+** (§11.2) via larger buckets.
- [ ] `GET /services/:id/events?range=` → deployments (plan-10 events) + alerts touching service (label/service match).
- [ ] Plug `servicesUnhealthy` count into plan-04 overview registry.

## Acceptance criteria

- Prometheus fixture endpoint scraped on interval; points visible in datastream; stopping fixture flips status `critical` (scrape failing).
- Summary math verified against seeded metrics (known error rate/p95); SLO breach in window → `degraded`.
- Timeseries 7d request uses downsampled buckets (assert bucket count ≤ target).
- Latency metric returns p50/p95/p99; events endpoint merges a seeded deployment + alert.
