-- PLAN_12 D7 — a panel that reads the platform instead of a dataset.
--
-- One enum value, not one per rollup: which rollup a panel draws lives in
-- `visualizations.config.platform.panel`, so a ninth platform panel ships as a
-- frontend registry entry and never as a migration. Additive — every stored
-- row keeps the type it has.
ALTER TYPE "ibrahim"."viz_type" ADD VALUE IF NOT EXISTS 'platform';
