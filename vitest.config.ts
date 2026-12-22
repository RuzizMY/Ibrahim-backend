import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // PANEL_TIMEOUT_MS kept small so the panel-timeout acceptance test (§23) runs fast
    env: {
      NODE_ENV: 'test',
      TELEGRAM_API_BASE: 'http://127.0.0.1:59981',
      PANEL_TIMEOUT_MS: '1500',
      // plan 09: git provider mock + docker-compose minio for artifacts
      GITHUB_API_BASE: 'http://127.0.0.1:59982',
      // GitHub App flow: OAuth code exchange lives on the web host, same mock
      GITHUB_WEB_BASE: 'http://127.0.0.1:59982',
      // localhost, not 127.0.0.1: Docker Desktop publishes minio on the IPv6
      // wildcard, so a hard IPv4 literal can silently reach something else entirely
      S3_ENDPOINT: 'http://localhost:9000',
      S3_ACCESS_KEY: 'ibrahim',
      S3_SECRET_KEY: 'ibrahim-secret',
      S3_BUCKET: 'ibrahim-test',
      // plan 14.2: cloud-account digitalocean driver pointed at an in-process mock
      DO_API_BASE: 'http://127.0.0.1:59984',
      // CLOUDFLARE C0: the Cloudflare client + capability probes hit an in-process
      // mock. Cache and rate limiting are disabled so probe assertions see every
      // call and a long test run cannot exhaust the budget.
      CLOUDFLARE_API_BASE: 'http://127.0.0.1:59985',
      CLOUDFLARE_CACHE_TTL_MS: '0',
      CLOUDFLARE_CAPABILITY_TTL_MS: '0',
      CLOUDFLARE_RATE_LIMIT: '0',
      // PLAN_6 A2: a managed registry must be configured for Magic Deploy to
      // provision at all. Static driver — no registry API is contacted in tests.
      REGISTRY_SERVER: 'registry.test:5000',
      REGISTRY_DRIVER: 'static',
      REGISTRY_USERNAME: 'ibrahim',
      REGISTRY_PASSWORD: 'registry-secret',
      // PLAN_2 P6: smallest part size S3 accepts, so a multi-part resume test moves
      // 5 MiB instead of 8 — the resume path is what is under test, not throughput
      INFRA_TRANSFER_PART_SIZE_BYTES: '5242880',
    },
    hookTimeout: 30000,
    testTimeout: 30000,
    // `npm run test:coverage`. Thresholds are a ratchet floor a few points under the
    // measured baseline (2026-10-23: lines/statements 69.8, functions 71.1, branches 75.0,
    // with MinIO down so 17 files failed); raise them as coverage improves, never lower.
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      exclude: ['src/**/*.d.ts'],
      reporter: ['text-summary', 'lcov', 'json-summary'],
      reportsDirectory: 'coverage',
      thresholds: {
        lines: 65,
        statements: 65,
        functions: 67,
        branches: 70,
      },
    },
  },
})
