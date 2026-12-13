-- model_list_values and model_route_compliance_tags hold every value of the
-- dropped arrays: the triggers removed here kept both sides equal.
DROP TRIGGER model_route_compliance_tags_to_arrays ON model_route_compliance_tags;
DROP TRIGGER model_routes_arrays_to_rows ON model_routes;
DROP TRIGGER model_list_values_to_arrays ON model_list_values;
DROP TRIGGER models_arrays_to_rows ON models;
DROP FUNCTION keeco_route_rows_to_arrays();
DROP FUNCTION keeco_route_arrays_to_rows();
DROP FUNCTION keeco_route_list(text);
DROP FUNCTION keeco_model_rows_to_arrays();
DROP FUNCTION keeco_model_arrays_to_rows();
DROP FUNCTION keeco_put_model_list(text, text, text[]);
DROP FUNCTION keeco_model_list(text, text);

ALTER TABLE models
  DROP COLUMN legacy_model_ids,
  DROP COLUMN model_types,
  DROP COLUMN model_features;
ALTER TABLE model_routes DROP COLUMN compliance_tags;
