import type { SqliteDriverPort } from '@keeco/storage/driver';

export async function applyResidentAgentsSchema(
  db: Pick<SqliteDriverPort, 'migrate'>
): Promise<void> {
  await db.migrate('resident-agents', 1, [
    {
      sql: `CREATE TABLE resident_agents (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, owner_id TEXT NOT NULL, owner_user_id TEXT NOT NULL,
        package_key TEXT NOT NULL, package_version TEXT NOT NULL, agent_id TEXT NOT NULL, installation_id TEXT NOT NULL UNIQUE,
        home_session_id TEXT NOT NULL UNIQUE REFERENCES sessions(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused')),
        quiet_hours TEXT,
        UNIQUE(tenant_id,owner_id,package_key), UNIQUE(tenant_id,agent_id)
      )`
    },
    {
      sql: `CREATE TRIGGER resident_session_lifecycle BEFORE UPDATE OF lifecycle,owner_type,owner_id ON sessions
        WHEN (NEW.lifecycle<>'open' OR NEW.owner_id<>OLD.owner_id OR NEW.owner_type<>OLD.owner_type)
          AND EXISTS(SELECT 1 FROM resident_agents WHERE home_session_id=NEW.id)
        BEGIN SELECT RAISE(ABORT,'resident_session_protected'); END`
    },
    {
      sql: `CREATE TRIGGER resident_session_background BEFORE INSERT ON session_inputs
        WHEN NEW.authority_ceiling->'onBehalfOf'->>'source'='automation'
          AND EXISTS(SELECT 1 FROM resident_agents WHERE tenant_id=NEW.tenant_id AND home_session_id=NEW.session_id AND status='paused')
        BEGIN SELECT RAISE(ABORT,'resident_agent_paused'); END`
    },
    ...['INSERT', 'UPDATE'].flatMap((operation) => [
      {
        sql: `CREATE TRIGGER resident_session_membership_${operation.toLowerCase()} BEFORE ${operation} ON session_memberships
          WHEN NEW.status<>'removed' AND EXISTS(SELECT 1 FROM resident_agents r WHERE r.home_session_id=NEW.session_id
            AND (NEW.principal_type<>'human' OR NEW.principal_id<>r.owner_user_id OR NEW.role<>'owner'))
          BEGIN SELECT RAISE(ABORT,'resident_session_protected'); END`
      },
      {
        sql: `CREATE TRIGGER resident_session_project_${operation.toLowerCase()} BEFORE ${operation} ON project_sessions
          WHEN EXISTS(SELECT 1 FROM resident_agents WHERE home_session_id=NEW.session_id)
          BEGIN SELECT RAISE(ABORT,'resident_session_protected'); END`
      }
    ])
  ]);
}

export async function applyResidentBackgroundFence(
  db: Pick<SqliteDriverPort, 'migrate'>
): Promise<void> {
  await db.migrate('resident-agent-run-guard', 1, [
    {
      sql: `CREATE INDEX agent_runs_installation_activity ON agent_runs
        (tenant_id,(binding->'agent'->>'installationId'),id DESC) WHERE session_id IS NOT NULL`
    },
    ...['INSERT', 'UPDATE OF session_id'].map((event) => ({
      sql: `CREATE TRIGGER resident_run_background_${event.split(' ')[0]!.toLowerCase()}
        BEFORE ${event} ON agent_runs
        WHEN NEW.binding->'principal'->>'source'='automation'
          ${event === 'INSERT' ? '' : 'AND OLD.session_id IS NOT NEW.session_id'}
          AND EXISTS(SELECT 1 FROM resident_agents WHERE tenant_id=NEW.tenant_id AND home_session_id=NEW.session_id AND status='paused')
        BEGIN SELECT RAISE(ABORT,'resident_agent_paused'); END`
    }))
  ]);
}
