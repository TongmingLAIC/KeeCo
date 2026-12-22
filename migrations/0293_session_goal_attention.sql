-- Paused continuation diagnostics are durable state, separate from consent.
-- Existing goals retain their status, budget and authorization.
ALTER TABLE session_goals ADD COLUMN IF NOT EXISTS attention jsonb;
