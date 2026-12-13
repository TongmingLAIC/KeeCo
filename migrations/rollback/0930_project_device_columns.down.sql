DROP INDEX projects_local_folder;
ALTER TABLE projects
  DROP COLUMN external_history,
  DROP COLUMN folder_revision,
  DROP COLUMN local_inode,
  DROP COLUMN local_device,
  DROP COLUMN local_path;
