CREATE TABLE local_project_default_folders (
  project_id text PRIMARY KEY REFERENCES projects(id),
  path text NOT NULL,
  device text NOT NULL,
  inode text NOT NULL,
  source text NOT NULL
);
