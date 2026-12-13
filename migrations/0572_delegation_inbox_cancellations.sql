-- A cancel that arrives before its order, kept so the order is barred on arrival.
CREATE TABLE delegation_inbox_cancellations (
  tenant_id text NOT NULL,
  order_key text NOT NULL,
  requested_at bigint NOT NULL,
  PRIMARY KEY (tenant_id, order_key)
);
