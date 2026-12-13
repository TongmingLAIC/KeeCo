-- Usage attempts that reported no price, so a settled reservation can tell
-- whether a later actual bill is still owed.
CREATE TABLE delegation_unpriced_calls (
  tenant_id text NOT NULL,
  usage_key text NOT NULL,
  budget_reference text NOT NULL,
  PRIMARY KEY (tenant_id, budget_reference, usage_key)
);
