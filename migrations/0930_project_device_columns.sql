-- One project store serves the Web host and devices. A device binds a local
-- folder and marks projects observed from an external app; the Web host keeps
-- the defaults.
ALTER TABLE projects
  ADD COLUMN local_path text,
  ADD COLUMN local_device text,
  ADD COLUMN local_inode text,
  ADD COLUMN folder_revision integer NOT NULL DEFAULT 0,
  ADD COLUMN external_history boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX projects_local_folder
  ON projects(tenant_id, owner_user_id, local_path) WHERE local_path IS NOT NULL;
