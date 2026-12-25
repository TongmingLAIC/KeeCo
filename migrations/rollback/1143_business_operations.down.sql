DO $$
BEGIN
  LOCK TABLE agent_business_operations IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM agent_business_operations) THEN
    RAISE EXCEPTION 'Preserve business operation evidence before rollback';
  END IF;
  DROP TABLE agent_business_operations;
END $$;
