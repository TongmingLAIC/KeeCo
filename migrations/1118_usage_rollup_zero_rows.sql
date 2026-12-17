-- A rebuild sums the receipts before it writes, so it never keeps a row whose
-- counters all returned to zero after a receipt moved or left. The live path
-- drops such a row too; the two stay the same table.
CREATE OR REPLACE FUNCTION usage_rollup_add(r usage_rollups, direction integer) RETURNS void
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
  DELETE FROM usage_rollups u
   WHERE u.id = r.id
     AND u.request_count = 0 AND u.prompt_tokens = 0 AND u.completion_tokens = 0 AND u.total_tokens = 0
     AND u.cached_tokens = 0 AND u.implicit_cache_hit_tokens = 0 AND u.explicit_cache_read_tokens = 0
     AND u.explicit_cache_create_tokens = 0 AND u.unpriced_count = 0 AND u.missing_usage_count = 0
     AND u.open_count = 0 AND u.cost_amount = 0 AND u.open_amount = 0 AND u.reserved_cost = 0;
END $$;
