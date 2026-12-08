-- Usage statistics read hourly rollups of the receipts. A receipt's rollup row
-- follows its own columns and its request's settled reservation cost. Writers
-- that change rollup_revision move the contribution themselves; for every
-- other writer the triggers below move it.
ALTER TABLE usage_events ADD COLUMN rollup_revision integer;
ALTER TABLE monthly_quota_reservations ADD COLUMN rollup_revision bigint NOT NULL DEFAULT 0;
ALTER TABLE usage_outbox
  ADD COLUMN tenant_id text,
  ADD COLUMN request_id text,
  ADD COLUMN account_id text,
  ADD COLUMN subject_user_id text;

CREATE FUNCTION usage_outbox_columns() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.tenant_id := coalesce(NEW.tenant_id, NEW.event->>'tenantId');
  NEW.request_id := coalesce(NEW.request_id, NEW.event->>'requestId');
  NEW.account_id := coalesce(NEW.account_id, NEW.event->>'accountId');
  NEW.subject_user_id := coalesce(NEW.subject_user_id, NEW.event->>'subjectUserId');
  RETURN NEW;
END $$;
CREATE TRIGGER usage_outbox_columns BEFORE INSERT ON usage_outbox
  FOR EACH ROW EXECUTE FUNCTION usage_outbox_columns();
UPDATE usage_outbox SET tenant_id = event->>'tenantId', request_id = event->>'requestId',
  account_id = event->>'accountId', subject_user_id = event->>'subjectUserId';

CREATE TABLE usage_rollups (
  id text PRIMARY KEY,
  tenant_id text NOT NULL,
  hour text NOT NULL,
  subject_user_id text NOT NULL,
  account_id text NOT NULL,
  provider_id text NOT NULL,
  model_catalog_id text NOT NULL,
  model_id text NOT NULL,
  agent_id text NOT NULL,
  agent_name text NOT NULL,
  status text NOT NULL,
  operation text NOT NULL,
  instance_id text NOT NULL,
  application_id text NOT NULL,
  team_id text NOT NULL,
  currency text NOT NULL,
  exempt bigint NOT NULL,
  latency_bucket bigint NOT NULL,
  request_count bigint NOT NULL,
  prompt_tokens bigint NOT NULL,
  completion_tokens bigint NOT NULL,
  total_tokens bigint NOT NULL,
  cached_tokens bigint NOT NULL,
  implicit_cache_hit_tokens bigint NOT NULL,
  explicit_cache_read_tokens bigint NOT NULL,
  explicit_cache_create_tokens bigint NOT NULL,
  unpriced_count bigint NOT NULL,
  missing_usage_count bigint NOT NULL,
  open_count bigint NOT NULL,
  cost_amount numeric(38,12) NOT NULL,
  open_amount numeric(38,12) NOT NULL,
  reserved_cost numeric(38,12) NOT NULL,
  last_at timestamptz
);
CREATE INDEX usage_rollups_tenant_hour_idx ON usage_rollups (tenant_id, hour);

-- Exact below 8 ms, then eight buckets per power of two.
CREATE FUNCTION usage_rollup_latency_bucket(ms bigint) RETURNS bigint
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  v bigint;
  e integer := 3;
BEGIN
  IF ms IS NULL THEN RETURN -1; END IF;
  v := least(greatest(ms, 0), 2147483647);
  IF v < 8 THEN RETURN v; END IF;
  WHILE (v >> (e + 1)) > 0 LOOP e := e + 1; END LOOP;
  RETURN 8 + (e - 3) * 8 + ((v >> (e - 3)) - 8);
END $$;

-- One receipt's contribution; the id is the dimensions joined by chr(31).
CREATE FUNCTION usage_rollup_row(e usage_events, reserved numeric) RETURNS usage_rollups
LANGUAGE plpgsql STABLE AS $$
DECLARE
  r usage_rollups;
  amount numeric := coalesce(e.cost_decimal, e.cost_micros::numeric / 1000000);
  detail jsonb := coalesce(e.usage_detail::jsonb, '{}'::jsonb);
  anthropic boolean := e.protocol LIKE 'anthropic.%';
  has_cache boolean := detail ?| ARRAY['cacheReadTokens', 'implicitCacheHitTokens', 'explicitCacheReadTokens'];
  generic bigint := (detail->>'cacheReadTokens')::bigint;
  unpriced boolean := amount IS NULL OR nullif(trim(e.currency), '') IS NULL;
  is_open boolean := reserved IS NULL AND NOT (amount IS NULL OR nullif(trim(e.currency), '') IS NULL);
BEGIN
  r.tenant_id := e.tenant_id;
  r.hour := to_char(e.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24');
  r.subject_user_id := coalesce(e.subject_user_id, '');
  r.account_id := coalesce(e.account_id, '');
  r.provider_id := coalesce(e.provider_id, '');
  r.model_catalog_id := coalesce(e.model_catalog_id, '');
  r.model_id := e.model_id;
  r.agent_id := coalesce(e.legacy_agent_id, '');
  r.agent_name := coalesce(e.legacy_agent_name, '');
  r.status := e.status;
  r.operation := coalesce(e.legacy_operation, '');
  r.instance_id := coalesce(e.legacy_instance_id, '');
  r.application_id := coalesce(e.legacy_application_id, '');
  r.team_id := coalesce(e.legacy_team_id, '');
  r.currency := coalesce(e.currency, '');
  r.exempt := CASE WHEN e.legacy_quota_exempt THEN 1 ELSE 0 END;
  r.latency_bucket := usage_rollup_latency_bucket(e.legacy_latency_ms);
  r.id := concat_ws(chr(31), r.tenant_id, r.hour, r.subject_user_id, r.account_id, r.provider_id, r.model_catalog_id, r.model_id, r.agent_id, r.agent_name, r.status, r.operation, r.instance_id, r.application_id, r.team_id, r.currency, r.exempt::text, r.latency_bucket::text);
  r.request_count := 1;
  r.prompt_tokens := e.prompt_tokens;
  r.completion_tokens := e.completion_tokens;
  r.total_tokens := e.total_tokens;
  r.implicit_cache_hit_tokens := CASE WHEN has_cache
    THEN coalesce((detail->>'implicitCacheHitTokens')::bigint, CASE WHEN anthropic THEN 0 ELSE generic END, 0)
    ELSE coalesce(e.legacy_implicit_cache_hit_tokens, 0) END;
  r.explicit_cache_read_tokens := CASE WHEN has_cache
    THEN coalesce((detail->>'explicitCacheReadTokens')::bigint, CASE WHEN anthropic THEN generic ELSE 0 END, 0)
    ELSE coalesce(e.legacy_explicit_cache_read_tokens, 0) END;
  r.cached_tokens := CASE WHEN has_cache
    THEN r.implicit_cache_hit_tokens + r.explicit_cache_read_tokens
    ELSE coalesce(e.legacy_cached_tokens, 0) END;
  r.explicit_cache_create_tokens := coalesce((detail->>'cacheWriteTokens')::bigint,
    coalesce(e.legacy_explicit_cache_create_5m_tokens, 0) + coalesce(e.legacy_explicit_cache_create_1h_tokens, 0));
  r.unpriced_count := CASE WHEN unpriced THEN 1 ELSE 0 END;
  r.missing_usage_count := CASE WHEN e.error_code = 'usage_unavailable' OR e.legacy_has_usage IS FALSE THEN 1 ELSE 0 END;
  r.open_count := CASE WHEN is_open THEN 1 ELSE 0 END;
  r.cost_amount := coalesce(amount, 0);
  r.open_amount := CASE WHEN is_open THEN amount ELSE 0 END;
  r.reserved_cost := coalesce(reserved, 0);
  r.last_at := e.created_at;
  RETURN r;
END $$;

CREATE FUNCTION usage_rollup_add(r usage_rollups, direction integer) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO usage_rollups AS u (id, tenant_id, hour, subject_user_id, account_id, provider_id, model_catalog_id, model_id, agent_id, agent_name, status, operation, instance_id, application_id, team_id, currency, exempt, latency_bucket, request_count, prompt_tokens, completion_tokens, total_tokens, cached_tokens, implicit_cache_hit_tokens, explicit_cache_read_tokens, explicit_cache_create_tokens, unpriced_count, missing_usage_count, open_count, cost_amount, open_amount, reserved_cost, last_at)
    VALUES (r.id,
      r.tenant_id,
      r.hour,
      r.subject_user_id,
      r.account_id,
      r.provider_id,
      r.model_catalog_id,
      r.model_id,
      r.agent_id,
      r.agent_name,
      r.status,
      r.operation,
      r.instance_id,
      r.application_id,
      r.team_id,
      r.currency,
      r.exempt,
      r.latency_bucket,
      direction * r.request_count,
      direction * r.prompt_tokens,
      direction * r.completion_tokens,
      direction * r.total_tokens,
      direction * r.cached_tokens,
      direction * r.implicit_cache_hit_tokens,
      direction * r.explicit_cache_read_tokens,
      direction * r.explicit_cache_create_tokens,
      direction * r.unpriced_count,
      direction * r.missing_usage_count,
      direction * r.open_count,
      direction * r.cost_amount,
      direction * r.open_amount,
      direction * r.reserved_cost,
      CASE WHEN direction > 0 THEN r.last_at END)
    ON CONFLICT (id) DO UPDATE SET
      request_count = u.request_count + EXCLUDED.request_count,
      prompt_tokens = u.prompt_tokens + EXCLUDED.prompt_tokens,
      completion_tokens = u.completion_tokens + EXCLUDED.completion_tokens,
      total_tokens = u.total_tokens + EXCLUDED.total_tokens,
      cached_tokens = u.cached_tokens + EXCLUDED.cached_tokens,
      implicit_cache_hit_tokens = u.implicit_cache_hit_tokens + EXCLUDED.implicit_cache_hit_tokens,
      explicit_cache_read_tokens = u.explicit_cache_read_tokens + EXCLUDED.explicit_cache_read_tokens,
      explicit_cache_create_tokens = u.explicit_cache_create_tokens + EXCLUDED.explicit_cache_create_tokens,
      unpriced_count = u.unpriced_count + EXCLUDED.unpriced_count,
      missing_usage_count = u.missing_usage_count + EXCLUDED.missing_usage_count,
      open_count = u.open_count + EXCLUDED.open_count,
      cost_amount = u.cost_amount + EXCLUDED.cost_amount,
      open_amount = u.open_amount + EXCLUDED.open_amount,
      reserved_cost = u.reserved_cost + EXCLUDED.reserved_cost,
      last_at = CASE WHEN EXCLUDED.last_at IS NOT NULL AND (u.last_at IS NULL OR u.last_at < EXCLUDED.last_at)
        THEN EXCLUDED.last_at ELSE u.last_at END;
END $$;

CREATE FUNCTION usage_rollup_reserved(tenant text, request text) RETURNS numeric
LANGUAGE sql STABLE AS $$
  SELECT actual_cost FROM monthly_quota_reservations
   WHERE tenant_id = tenant AND request_id = request AND state = 'settled'
$$;

CREATE FUNCTION usage_events_rollup() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.rollup_revision IS NULL THEN
      PERFORM usage_rollup_add(usage_rollup_row(NEW, usage_rollup_reserved(NEW.tenant_id, NEW.request_id)), 1);
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.rollup_revision IS NOT DISTINCT FROM OLD.rollup_revision THEN
      PERFORM usage_rollup_add(usage_rollup_row(OLD, usage_rollup_reserved(OLD.tenant_id, OLD.request_id)), -1);
      PERFORM usage_rollup_add(usage_rollup_row(NEW, usage_rollup_reserved(NEW.tenant_id, NEW.request_id)), 1);
    END IF;
  ELSE
    PERFORM usage_rollup_add(usage_rollup_row(OLD, usage_rollup_reserved(OLD.tenant_id, OLD.request_id)), -1);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER usage_events_rollup AFTER INSERT OR UPDATE OR DELETE ON usage_events
  FOR EACH ROW EXECUTE FUNCTION usage_events_rollup();

CREATE FUNCTION monthly_quota_reservations_rollup() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  old_cost numeric;
  new_cost numeric := CASE WHEN NEW.state = 'settled' THEN NEW.actual_cost END;
  receipt usage_events;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.rollup_revision <> OLD.rollup_revision THEN RETURN NULL; END IF;
    old_cost := CASE WHEN OLD.state = 'settled' THEN OLD.actual_cost END;
  END IF;
  IF old_cost IS NOT DISTINCT FROM new_cost THEN RETURN NULL; END IF;
  SELECT * INTO receipt FROM usage_events WHERE tenant_id = NEW.tenant_id AND request_id = NEW.request_id;
  IF FOUND THEN
    PERFORM usage_rollup_add(usage_rollup_row(receipt, old_cost), -1);
    PERFORM usage_rollup_add(usage_rollup_row(receipt, new_cost), 1);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER monthly_quota_reservations_rollup AFTER INSERT OR UPDATE ON monthly_quota_reservations
  FOR EACH ROW EXECUTE FUNCTION monthly_quota_reservations_rollup();

INSERT INTO usage_rollups (id, tenant_id, hour, subject_user_id, account_id, provider_id, model_catalog_id, model_id, agent_id, agent_name, status, operation, instance_id, application_id, team_id, currency, exempt, latency_bucket, request_count, prompt_tokens, completion_tokens, total_tokens, cached_tokens, implicit_cache_hit_tokens, explicit_cache_read_tokens, explicit_cache_create_tokens, unpriced_count, missing_usage_count, open_count, cost_amount, open_amount, reserved_cost, last_at)
SELECT (x.r).id,
  (x.r).tenant_id,
  (x.r).hour,
  (x.r).subject_user_id,
  (x.r).account_id,
  (x.r).provider_id,
  (x.r).model_catalog_id,
  (x.r).model_id,
  (x.r).agent_id,
  (x.r).agent_name,
  (x.r).status,
  (x.r).operation,
  (x.r).instance_id,
  (x.r).application_id,
  (x.r).team_id,
  (x.r).currency,
  (x.r).exempt,
  (x.r).latency_bucket,
  sum((x.r).request_count),
  sum((x.r).prompt_tokens),
  sum((x.r).completion_tokens),
  sum((x.r).total_tokens),
  sum((x.r).cached_tokens),
  sum((x.r).implicit_cache_hit_tokens),
  sum((x.r).explicit_cache_read_tokens),
  sum((x.r).explicit_cache_create_tokens),
  sum((x.r).unpriced_count),
  sum((x.r).missing_usage_count),
  sum((x.r).open_count),
  sum((x.r).cost_amount),
  sum((x.r).open_amount),
  sum((x.r).reserved_cost),
  max((x.r).last_at)
  FROM (SELECT usage_rollup_row(e, s.actual_cost) AS r FROM usage_events e
          LEFT JOIN monthly_quota_reservations s ON s.tenant_id = e.tenant_id
           AND s.request_id = e.request_id AND s.state = 'settled' OFFSET 0) x
 GROUP BY (x.r).id, (x.r).tenant_id, (x.r).hour, (x.r).subject_user_id, (x.r).account_id, (x.r).provider_id, (x.r).model_catalog_id, (x.r).model_id, (x.r).agent_id, (x.r).agent_name, (x.r).status, (x.r).operation, (x.r).instance_id, (x.r).application_id, (x.r).team_id, (x.r).currency, (x.r).exempt, (x.r).latency_bucket;
