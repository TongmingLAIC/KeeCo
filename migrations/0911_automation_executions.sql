-- The automation execution store keeps each occurrence's native Run here.
-- agent_executions stays the projection other readers use; an insert into
-- either table is copied to the other in the same statement, so a writer that
-- predates this table and one that uses it agree on one identity, and a row
-- lives only as long as its projection.
CREATE TABLE automation_executions (
  occurrence_id text PRIMARY KEY REFERENCES automation_runs(id),
  id text NOT NULL REFERENCES agent_executions(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  tenant_id text NOT NULL,
  owner_user_id text NOT NULL,
  native_run_id text NOT NULL,
  workspace_id text NOT NULL,
  agent_id text,
  revision_id text,
  revision_digest text,
  behavior_digest text,
  trigger_id text NOT NULL,
  trigger_kind text NOT NULL,
  created_at timestamptz NOT NULL
);

-- An agent_executions row must carry the same id, or the insert fails; a row
-- without an agent cannot be projected and fails on agent_executions.agent_id.
CREATE FUNCTION automation_execution_projection() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;
  INSERT INTO agent_executions
    (id, tenant_id, agent_id, runtime_revision_id, runtime_revision_digest, agent_plan_digest,
     trigger_id, trigger_kind, created_by, native_run_id, automation_run_id, workspace_id,
     created_at, updated_at)
  VALUES (NEW.id, NEW.tenant_id, NEW.agent_id, NEW.revision_id, NEW.revision_digest,
          NEW.behavior_digest, NEW.trigger_id, NEW.trigger_kind, NEW.owner_user_id,
          NEW.native_run_id, NEW.occurrence_id, NEW.workspace_id, NEW.created_at, NEW.created_at)
  ON CONFLICT DO NOTHING;
  IF NOT EXISTS (SELECT 1 FROM agent_executions
                  WHERE id = NEW.id AND automation_run_id = NEW.occurrence_id) THEN
    RAISE EXCEPTION 'Automation execution identity conflict';
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER automation_execution_projection AFTER INSERT ON automation_executions
  FOR EACH ROW EXECUTE FUNCTION automation_execution_projection();

-- A missing reference is stored as '', which matches no Run or workspace.
CREATE FUNCTION automation_execution_record() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;
  INSERT INTO automation_executions
    (occurrence_id, id, tenant_id, owner_user_id, native_run_id, workspace_id, agent_id,
     revision_id, revision_digest, behavior_digest, trigger_id, trigger_kind, created_at)
  VALUES (NEW.automation_run_id, NEW.id, NEW.tenant_id, NEW.created_by,
          coalesce(NEW.native_run_id, ''), coalesce(NEW.workspace_id, ''), NEW.agent_id,
          NEW.runtime_revision_id, NEW.runtime_revision_digest, NEW.agent_plan_digest,
          NEW.trigger_id, NEW.trigger_kind, NEW.created_at)
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
CREATE TRIGGER automation_execution_record AFTER INSERT ON agent_executions
  FOR EACH ROW WHEN (NEW.automation_run_id IS NOT NULL)
  EXECUTE FUNCTION automation_execution_record();

-- A deleted personal space refuses every write to its rows; they are never read again.
INSERT INTO automation_executions
  (occurrence_id, id, tenant_id, owner_user_id, native_run_id, workspace_id, agent_id,
   revision_id, revision_digest, behavior_digest, trigger_id, trigger_kind, created_at)
SELECT e.automation_run_id, e.id, e.tenant_id, e.created_by, coalesce(e.native_run_id, ''),
       coalesce(e.workspace_id, ''), e.agent_id, e.runtime_revision_id,
       e.runtime_revision_digest, e.agent_plan_digest, e.trigger_id, e.trigger_kind, e.created_at
  FROM agent_executions e
 WHERE e.automation_run_id IS NOT NULL
   AND NOT EXISTS (
     SELECT 1 FROM personal_space_deletions d WHERE d.target_tenant_id = e.tenant_id);

CREATE TRIGGER automation_executions_purge_barrier BEFORE INSERT OR UPDATE ON automation_executions
  FOR EACH ROW EXECUTE FUNCTION reject_purged_tenant_write();
