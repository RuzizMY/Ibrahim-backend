import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { config } from '../config.js'

/**
 * Server-side Supabase client (service-role / secret key — bypasses RLS).
 * Data access still goes through drizzle (src/db); this is for Supabase-native
 * features (storage, auth admin, realtime) when needed. Lazily created so the app
 * boots without Supabase configured.
 */
let client: SupabaseClient | null = null

export function getSupabase(): SupabaseClient {
  if (client) return client
  if (!config.SUPABASE_URL || !config.SUPABASE_SECRET_KEY) {
    throw new Error('Supabase not configured: set SUPABASE_URL and SUPABASE_SECRET_KEY')
  }
  client = createClient(config.SUPABASE_URL, config.SUPABASE_SECRET_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
  return client
}
