import { defineConfig } from 'drizzle-kit'

// Load .env so db:generate/db:migrate target the same database the app uses.
if (!process.env.MIGRATION_DATABASE_URL && !process.env.DATABASE_URL) {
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
// MIGRATION_DATABASE_URL: the same database over a DIRECT / session-mode connection
// (Supabase port 5432). The app may run on the transaction pooler (:6543) — prepared
// statements are switched off there — but migrations must not: the pooler can drop the
// search_path startup parameter (tables would land in `public`), and drizzle-kit runs
// every pending migration in one long transaction. Unset = DATABASE_URL.
// See docs/MIGRATIONS.md "How migrations run here".
const base = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL || 'postgres://localhost:5432/ibrahim'
try {
  if (new URL(base).port === '6543') {
    console.warn(
      'drizzle.config: the migration URL is on port 6543 (transaction pooler). Set MIGRATION_DATABASE_URL ' +
        'to the direct/session connection (port 5432) — see docs/MIGRATIONS.md.',
    )
  }
} catch {
  /* not a parseable URL — drizzle-kit reports it */
}
const url = base.includes('?')
  ? `${base}&search_path=${searchPath}`
  : `${base}?search_path=${searchPath}`

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema',
  out: './drizzle',
  dbCredentials: { url },
})
