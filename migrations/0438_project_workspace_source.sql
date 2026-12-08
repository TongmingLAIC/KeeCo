-- feat/project-default-workspace: record how a project's working folder came
-- into being. The path authority stays local_path (workspaceSource is
-- provenance only); NULL keeps pre-feature projects exactly as they were.
ALTER TABLE projects
  ADD COLUMN workspace_source text
  CHECK (workspace_source IS NULL OR workspace_source IN (
    'configured-root', 'd-drive', 'largest-drive', 'data-root-fallback', 'user-selected'
  ));
