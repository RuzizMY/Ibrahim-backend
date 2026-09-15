// Barrel for feature schemas. Each plan adds ONE line here (append-only — safe for
// parallel waves): export * from './schema/<feature>.js'
//
// NOTE: this barrel lives OUTSIDE src/db/schema/ on purpose. drizzle-kit loads every
// file in that folder via CJS require, which cannot resolve relative ".js" ESM
// specifiers — so files inside src/db/schema/ may only import bare packages
// (drizzle-orm, uuid, ...), never app code or each other.
export * from './schema/alerts.js'
export * from './schema/api-builder.js'
export * from './schema/api-catalog.js'
export * from './schema/applications.js'
export * from './schema/assistant.js'
export * from './schema/apps.js'
export * from './schema/auth.js'
export * from './schema/cloud-accounts.js'
export * from './schema/dashboards.js'
export * from './schema/deployments.js'
export * from './schema/infra.js'
export * from './schema/k8s.js'
export * from './schema/models.js'
export * from './schema/observe.js'
export * from './schema/pages.js'
export * from './schema/pipelines.js'
export * from './schema/data-sources.js'
export * from './schema/query-proxy.js'
export * from './schema/remediation.js'
export * from './schema/saved-searches.js'
export * from './schema/shedding.js'
export * from './schema/state-machines.js'
export * from './schema/telemetry.js'
export * from './schema/workflows.js'
export * from './schema/support.js'
export * from './schema/sql-scripts.js'
export * from './schema/workspace-limits.js'
