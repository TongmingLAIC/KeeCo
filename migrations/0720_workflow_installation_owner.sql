-- A personal-local host keys an installation by its host owner, an account host
-- by the account: exactly one of the two identifies the owner of a row.
ALTER TABLE workflow_account_installations ALTER COLUMN account_id DROP NOT NULL;
ALTER TABLE workflow_account_installations ADD COLUMN owner_id text;
ALTER TABLE workflow_account_installations
  ADD CONSTRAINT workflow_account_installations_owner_workflow UNIQUE (owner_id, workflow_id);
ALTER TABLE workflow_account_installations
  ADD CONSTRAINT workflow_account_installations_one_owner
  CHECK ((account_id IS NULL) <> (owner_id IS NULL));
