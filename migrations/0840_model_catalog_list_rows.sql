-- Model identifiers, types, features and route compliance tags as rows every
-- engine filters and joins on. The array columns stay for processes of the
-- previous release; the triggers keep each array and its rows equal in both
-- directions until the arrays are dropped.
CREATE TABLE model_list_values (
  model_id text NOT NULL REFERENCES models(id) ON DELETE CASCADE,
  field text NOT NULL CHECK (field IN ('legacy_model_id', 'model_type', 'model_feature')),
  position bigint NOT NULL,
  value text NOT NULL,
  UNIQUE (model_id, field, position)
);
CREATE INDEX model_list_values_value_idx ON model_list_values (field, value);

CREATE TABLE model_route_compliance_tags (
  route_id text NOT NULL REFERENCES model_routes(id) ON DELETE CASCADE,
  position bigint NOT NULL,
  tag text NOT NULL,
  UNIQUE (route_id, position)
);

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

-- A row written from a trigger is the trigger's own copy of an array.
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

-- Created before the backfill: they lock both tables against writers until it commits.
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

INSERT INTO model_list_values (model_id, field, position, value)
SELECT m.id, list.field, item.ordinality - 1, item.value
  FROM models m
 CROSS JOIN LATERAL (VALUES
   ('legacy_model_id', m.legacy_model_ids),
   ('model_type', m.model_types),
   ('model_feature', m.model_features)) AS list(field, items)
 CROSS JOIN LATERAL unnest(list.items) WITH ORDINALITY AS item(value, ordinality)
 WHERE item.value IS NOT NULL;

INSERT INTO model_route_compliance_tags (route_id, position, tag)
SELECT r.id, item.ordinality - 1, item.value
  FROM model_routes r
 CROSS JOIN LATERAL unnest(r.compliance_tags) WITH ORDINALITY AS item(value, ordinality)
 WHERE item.value IS NOT NULL;

-- A deleted grant must reach the desktop sync stream, which orders by the
-- time a row last changed. A writer that does not stamp it gets the clock.
ALTER TABLE model_grants ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
UPDATE model_grants SET updated_at = created_at;

CREATE FUNCTION keeco_model_grant_stamp() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at THEN
    NEW.updated_at := clock_timestamp();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER model_grants_stamp BEFORE UPDATE ON model_grants
  FOR EACH ROW EXECUTE FUNCTION keeco_model_grant_stamp();
