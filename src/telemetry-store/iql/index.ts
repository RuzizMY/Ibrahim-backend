/**
 * docs/CLICKHOUSE.md §5 — Ibrahim Query Language. Pure: no store, no client, no config. The
 * telemetry read path decides what a refusal does (lint mode falls back, strict mode refuses);
 * this module only says what a query means and whether it is allowed.
 */
export { IQL_REASONS, IqlError, type IqlNode, type IqlReason, type MatchKind } from './ast.js'
export { parseIql } from './parse.js'
export { checkIql } from './check.js'
export { knownFields, lookupField, TEXT_FIELDS, type FieldClass, type FieldDef, type IqlSignal } from './fields.js'
export { compileIqlToEs, type EsCompileOptions } from './es.js'
export { auditQuery, compileCheck, stripModifiers, type AuditNote, type QueryAudit } from './audit.js'
