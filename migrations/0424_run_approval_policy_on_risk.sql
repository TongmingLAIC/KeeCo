-- Risk-only confirmation is a fourth live policy choice, next to the three
-- that 0261 allowed. Each call in that mode still waits for its own review.
ALTER TABLE agent_runs DROP CONSTRAINT agent_runs_approval_policy_mode;
ALTER TABLE agent_runs ADD CONSTRAINT agent_runs_approval_policy_mode CHECK (
  approval_policy IS NULL OR (
    approval_policy ?& ARRAY['mode', 'revision', 'updatedAt', 'updatedBy']
    AND approval_policy->>'mode' IN ('always_ask', 'on_demand', 'on_risk', 'full_access')
    AND (approval_policy->>'revision')::bigint > 0
  )
);
