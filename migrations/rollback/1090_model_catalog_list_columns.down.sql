ALTER TABLE models
  ADD COLUMN legacy_model_ids text[] NOT NULL DEFAULT '{}',
  ADD COLUMN model_types text[] NOT NULL DEFAULT '{}',
  ADD COLUMN model_features text[] NOT NULL DEFAULT '{}';
ALTER TABLE model_routes ADD COLUMN compliance_tags text[] NOT NULL DEFAULT '{}';

UPDATE models m SET
  legacy_model_ids = COALESCE((SELECT array_agg(v.value ORDER BY v.position) FROM model_list_values v
    WHERE v.model_id = m.id AND v.field = 'legacy_model_id'), '{}'::text[]),
  model_types = COALESCE((SELECT array_agg(v.value ORDER BY v.position) FROM model_list_values v
    WHERE v.model_id = m.id AND v.field = 'model_type'), '{}'::text[]),
  model_features = COALESCE((SELECT array_agg(v.value ORDER BY v.position) FROM model_list_values v
    WHERE v.model_id = m.id AND v.field = 'model_feature'), '{}'::text[]);
UPDATE model_routes r SET
  compliance_tags = COALESCE((SELECT array_agg(t.tag ORDER BY t.position)
    FROM model_route_compliance_tags t WHERE t.route_id = r.id), '{}'::text[]);
CREATE INDEX models_legacy_ids_idx ON models USING gin (legacy_model_ids);

CREATE FUNCTION keeco_model_list(target text, kind text) RETURNS text[]
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(array_agg(value ORDER BY position), '{}'::text[])
    FROM model_list_values WHERE model_id = target AND field = kind
$$;

CREATE FUNCTION keeco_put_model_list(target text, kind text, wanted text[]) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  IF wanted IS NOT DISTINCT FROM keeco_model_list(target, kind) THEN RETURN; END IF;
  DELETE FROM model_list_values WHERE model_id = target AND field = kind;
  INSERT INTO model_list_values (model_id, field, position, value)
    SELECT target, kind, item.ordinality - 1, item.value
      FROM unnest(COALESCE(wanted, '{}'::text[])) WITH ORDINALITY AS item(value, ordinality)
     WHERE item.value IS NOT NULL;
END $$;

CREATE FUNCTION keeco_model_arrays_to_rows() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM keeco_put_model_list(NEW.id, 'legacy_model_id', NEW.legacy_model_ids);
  PERFORM keeco_put_model_list(NEW.id, 'model_type', NEW.model_types);
  PERFORM keeco_put_model_list(NEW.id, 'model_feature', NEW.model_features);
  RETURN NULL;
END $$;

CREATE FUNCTION keeco_model_rows_to_arrays() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  target text;
  kind text;
  current text[];
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;
  IF TG_OP = 'UPDATE' AND (OLD.model_id, OLD.field) IS DISTINCT FROM (NEW.model_id, NEW.field) THEN
    RAISE EXCEPTION 'model_list_values rows keep their model and field';
  END IF;
  IF TG_OP = 'DELETE' THEN target := OLD.model_id; kind := OLD.field;
  ELSE target := NEW.model_id; kind := NEW.field; END IF;
  current := keeco_model_list(target, kind);
  IF kind = 'legacy_model_id' THEN
    UPDATE models SET legacy_model_ids = current
     WHERE id = target AND legacy_model_ids IS DISTINCT FROM current;
  ELSIF kind = 'model_type' THEN
    UPDATE models SET model_types = current WHERE id = target AND model_types IS DISTINCT FROM current;
  ELSE
    UPDATE models SET model_features = current
     WHERE id = target AND model_features IS DISTINCT FROM current;
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION keeco_route_list(target text) RETURNS text[]
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(array_agg(tag ORDER BY position), '{}'::text[])
    FROM model_route_compliance_tags WHERE route_id = target
$$;

CREATE FUNCTION keeco_route_arrays_to_rows() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.compliance_tags IS NOT DISTINCT FROM keeco_route_list(NEW.id) THEN RETURN NULL; END IF;
  DELETE FROM model_route_compliance_tags WHERE route_id = NEW.id;
  INSERT INTO model_route_compliance_tags (route_id, position, tag)
    SELECT NEW.id, item.ordinality - 1, item.value
      FROM unnest(COALESCE(NEW.compliance_tags, '{}'::text[])) WITH ORDINALITY AS item(value, ordinality)
     WHERE item.value IS NOT NULL;
  RETURN NULL;
END $$;

CREATE FUNCTION keeco_route_rows_to_arrays() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  target text;
  current text[];
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN target := OLD.route_id; ELSE target := NEW.route_id; END IF;
  IF TG_OP = 'UPDATE' AND OLD.route_id IS DISTINCT FROM NEW.route_id THEN
    RAISE EXCEPTION 'model_route_compliance_tags rows keep their route';
  END IF;
  current := keeco_route_list(target);
  UPDATE model_routes SET compliance_tags = current
   WHERE id = target AND compliance_tags IS DISTINCT FROM current;
  RETURN NULL;
END $$;

CREATE TRIGGER models_arrays_to_rows
  AFTER INSERT OR UPDATE OF legacy_model_ids, model_types, model_features ON models
  FOR EACH ROW EXECUTE FUNCTION keeco_model_arrays_to_rows();
CREATE TRIGGER model_list_values_to_arrays
  AFTER INSERT OR UPDATE OR DELETE ON model_list_values
  FOR EACH ROW EXECUTE FUNCTION keeco_model_rows_to_arrays();
CREATE TRIGGER model_routes_arrays_to_rows
  AFTER INSERT OR UPDATE OF compliance_tags ON model_routes
  FOR EACH ROW EXECUTE FUNCTION keeco_route_arrays_to_rows();
CREATE TRIGGER model_route_compliance_tags_to_arrays
  AFTER INSERT OR UPDATE OR DELETE ON model_route_compliance_tags
  FOR EACH ROW EXECUTE FUNCTION keeco_route_rows_to_arrays();
