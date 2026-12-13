ALTER TABLE model_video_jobs
  DROP CONSTRAINT model_video_job_columns,
  DROP COLUMN state,
  DROP COLUMN reservation_id;
