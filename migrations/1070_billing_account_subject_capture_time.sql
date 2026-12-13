-- No reader uses the capture time; the backup keeps it recoverable.
CREATE TABLE billing_account_subjects_created_at_backup (
  user_id text PRIMARY KEY,
  created_at timestamptz NOT NULL
);
INSERT INTO billing_account_subjects_created_at_backup(user_id,created_at)
SELECT user_id,created_at FROM billing_account_subjects;
ALTER TABLE billing_account_subjects DROP COLUMN created_at;
