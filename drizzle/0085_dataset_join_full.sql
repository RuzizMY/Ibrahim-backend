-- A `full` dataset join: the unmatched rows of both sides survive, which is what
-- a cross-source reconciliation reads ("in Mongo, not in MySQL" and the reverse).
-- Additive: every existing join keeps its kind.
ALTER TYPE "ibrahim"."dataset_join_kind" ADD VALUE IF NOT EXISTS 'full';
