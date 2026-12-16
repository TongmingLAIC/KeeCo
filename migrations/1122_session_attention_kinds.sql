SET LOCAL statement_timeout = '5min';

ALTER TABLE session_items
  DROP COLUMN needs_attention,
  ADD COLUMN needs_attention boolean GENERATED ALWAYS AS (COALESCE(
    (kind = 'question' AND COALESCE(payload #>> '{answered}', '') NOT IN ('true', '1')
      AND COALESCE(payload #>> '{status}', '') NOT IN ('answered', 'resolved', 'cancelled', 'canceled', 'expired'))
    OR (kind = 'call' AND payload #>> '{approval,status}' = 'pending'),
    false)) STORED;
