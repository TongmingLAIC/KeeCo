-- Cancellation and artifact retention compare columns; the check keeps them in step with the record.
ALTER TABLE model_video_jobs
  ADD COLUMN state text,
  ADD COLUMN reservation_id text;

UPDATE model_video_jobs
   SET state = record->>'state', reservation_id = COALESCE(record->>'reservationId', '');

ALTER TABLE model_video_jobs
  ALTER COLUMN state SET NOT NULL,
  ALTER COLUMN reservation_id SET NOT NULL,
  ADD CONSTRAINT model_video_job_columns CHECK (
    state = record->>'state' AND reservation_id = COALESCE(record->>'reservationId', '')
  );
