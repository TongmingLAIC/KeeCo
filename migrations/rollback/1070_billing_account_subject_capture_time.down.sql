ALTER TABLE billing_account_subjects ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
UPDATE billing_account_subjects s SET created_at=b.created_at
FROM billing_account_subjects_created_at_backup b WHERE b.user_id=s.user_id;
DROP TABLE billing_account_subjects_created_at_backup;
