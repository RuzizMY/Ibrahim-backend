import { defineConfig } from 'drizzle-kit'

// Load .env so db:generate/db:migrate target the same DATABASE_URL the app uses.
if (!process.env.DATABASE_URL) {
  try {
    process.loadEnvFile()
  } catch {
    /* no .env file — fall back to the ambient env / localhost default */
  }
}

// Migrations apply into the `ibrahim` schema via search_path on the connection URL.
// The schema must exist first: run `CREATE SCHEMA IF NOT EXISTS ibrahim;` once
// (Supabase SQL editor or psql) before `npm run db:migrate`.
// search_path includes public because drizzle-kit pins enum types to "public"
// (CREATE TYPE "public"."..."); tables are unqualified so they land in `ibrahim`
// (first entry), enums resolve via public. Matches runtime search_path in src/db.
const schema = process.env.DB_SCHEMA ?? 'ibrahim'
const searchPath = `${schema},public`
const base = process.env.DATABASE_URL ?? 'postgres://localhost:5432/ibrahim'
const url = base.includes('?')
  ? `${base}&search_path=${searchPath}`
  : `${base}?search_path=${searchPath}`

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema',
  out: './drizzle',
  dbCredentials: { url },
})
