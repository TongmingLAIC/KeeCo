CREATE TABLE resident_agents (
  id text PRIMARY KEY,
  tenant_id text NOT NULL,
  owner_id text NOT NULL,
  owner_user_id text NOT NULL,
  package_key text NOT NULL,
  package_version text NOT NULL,
  agent_id text NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  installation_id text NOT NULL UNIQUE REFERENCES agent_installations(id) ON DELETE CASCADE,
  home_session_id text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
  quiet_hours text,
  UNIQUE (tenant_id, owner_id, package_key),
  UNIQUE (tenant_id, agent_id),
  FOREIGN KEY (home_session_id, tenant_id) REFERENCES sessions(id, tenant_id) ON DELETE CASCADE
);

CREATE INDEX agent_runs_installation_activity ON agent_runs
  (tenant_id, (binding->'agent'->>'installationId'), id DESC) WHERE session_id IS NOT NULL;

CREATE FUNCTION protect_resident_session() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'sessions' THEN
    IF EXISTS (SELECT 1 FROM resident_agents WHERE home_session_id = NEW.id)
       AND (NEW.owner_type <> OLD.owner_type OR NEW.owner_id <> OLD.owner_id OR NEW.lifecycle <> 'open') THEN
      RAISE EXCEPTION 'resident_session_protected' USING ERRCODE = '23514';
    END IF;
  ELSIF TG_TABLE_NAME = 'session_memberships' THEN
    PERFORM 1 FROM sessions WHERE id = NEW.session_id FOR UPDATE;
    IF EXISTS (SELECT 1 FROM resident_agents r WHERE r.home_session_id = NEW.session_id
      AND (NEW.principal_type <> 'human' OR NEW.principal_id <> r.owner_user_id OR NEW.role <> 'owner')) THEN
      RAISE EXCEPTION 'resident_session_protected' USING ERRCODE = '23514';
    END IF;
  ELSE
    PERFORM 1 FROM sessions WHERE id = NEW.session_id FOR UPDATE;
    IF EXISTS (SELECT 1 FROM resident_agents WHERE home_session_id = NEW.session_id) THEN
      RAISE EXCEPTION 'resident_session_protected' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER resident_session_lifecycle BEFORE UPDATE OF lifecycle, owner_type, owner_id ON sessions
FOR EACH ROW EXECUTE FUNCTION protect_resident_session();
CREATE TRIGGER resident_session_membership BEFORE INSERT OR UPDATE OF status, role, principal_id, principal_type ON session_memberships
FOR EACH ROW WHEN (NEW.status <> 'removed') EXECUTE FUNCTION protect_resident_session();
CREATE TRIGGER resident_session_project BEFORE INSERT OR UPDATE ON project_sessions
FOR EACH ROW EXECUTE FUNCTION protect_resident_session();

CREATE FUNCTION fence_resident_background() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  background boolean;
  resident_status text;
BEGIN
  IF TG_TABLE_NAME = 'session_inputs' THEN
    background := NEW.authority_ceiling #>> '{onBehalfOf,source}' = 'automation';
  ELSE
    background := NEW.binding #>> '{principal,source}' = 'automation';
    IF TG_OP = 'UPDATE' THEN
      IF OLD.session_id IS NOT DISTINCT FROM NEW.session_id THEN
        RETURN NEW;
      END IF;
    END IF;
  END IF;
  IF background AND NEW.session_id IS NOT NULL THEN
    SELECT status INTO resident_status FROM resident_agents
      WHERE tenant_id = NEW.tenant_id AND home_session_id = NEW.session_id FOR SHARE;
    IF resident_status = 'paused' THEN
      RAISE EXCEPTION 'resident_agent_paused' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER resident_session_background BEFORE INSERT ON session_inputs
FOR EACH ROW EXECUTE FUNCTION fence_resident_background();
CREATE TRIGGER resident_run_background BEFORE INSERT OR UPDATE OF session_id ON agent_runs
FOR EACH ROW EXECUTE FUNCTION fence_resident_background();
