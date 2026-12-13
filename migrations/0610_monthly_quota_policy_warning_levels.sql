-- Warning thresholds as JSON, which every storage engine reads and writes alike.
-- Processes of the previous release still write the integer array, so both
-- columns stay in step until the array is dropped.
ALTER TABLE monthly_quota_policies ADD COLUMN warning_levels jsonb;
UPDATE monthly_quota_policies SET warning_levels=to_jsonb(warning_thresholds);

CREATE FUNCTION sync_monthly_quota_policy_warning_levels() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.warning_levels IS NULL THEN
      NEW.warning_levels := to_jsonb(NEW.warning_thresholds);
    ELSIF NEW.warning_thresholds IS NULL THEN
      NEW.warning_thresholds := ARRAY(SELECT jsonb_array_elements_text(NEW.warning_levels)::integer);
    END IF;
  ELSIF NEW.warning_levels IS DISTINCT FROM OLD.warning_levels THEN
    NEW.warning_thresholds := ARRAY(SELECT jsonb_array_elements_text(NEW.warning_levels)::integer);
  ELSIF NEW.warning_thresholds IS DISTINCT FROM OLD.warning_thresholds THEN
    NEW.warning_levels := to_jsonb(NEW.warning_thresholds);
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER monthly_quota_policy_warning_levels BEFORE INSERT OR UPDATE ON monthly_quota_policies
FOR EACH ROW EXECUTE FUNCTION sync_monthly_quota_policy_warning_levels();
