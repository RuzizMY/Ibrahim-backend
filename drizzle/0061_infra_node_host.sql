-- What the machine IS, beside what it is DOING.
--
-- `infra_nodes` stored four percentages and a container list, which answers "is it
-- busy" but never "can it take more": 90% of two cores and 90% of sixty-four are
-- the same number and a different decision. The agent already knows its core count,
-- total memory and load average; this is where that lands.
--
-- One nullable jsonb rather than columns: it is a report from the host, degrades a
-- field at a time (a Windows agent has no load average), and every node that exists
-- keeps NULL and renders exactly as it does today.
ALTER TABLE "ibrahim"."infra_nodes" ADD COLUMN IF NOT EXISTS "host" jsonb;
--> statement-breakpoint
-- The other half of "what is running here". A host that deploys with pm2, systemd or
-- a plain process has no containers at all, and a container list would answer the
-- capacity question with an empty table. The agent already had `ps` in its `collect`
-- action; this is the top of that output, on every heartbeat.
ALTER TABLE "ibrahim"."infra_nodes" ADD COLUMN IF NOT EXISTS "processes" jsonb;
