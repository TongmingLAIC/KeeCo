SET LOCAL statement_timeout = '5min';

CREATE INDEX agent_call_correlations_unsettled_tools
  ON agent_call_correlations (pin_capability, run_id)
  WHERE kind = 'tool' AND dispatch_state IN ('in-flight', 'external-unknown');
