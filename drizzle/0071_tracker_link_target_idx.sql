-- TRACKER_SYNC.md §5.4 — an inbound tracker event names a record, not a case: "every case linked to
-- this record" is a lookup by (target_type, target_id). Index only; no column, no table.
CREATE INDEX IF NOT EXISTS "support_case_links_target_idx" ON "ibrahim"."support_case_links" USING btree ("target_type","target_id");
