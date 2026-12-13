import type { Pool } from 'pg';
import type { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';

export interface ResidentAgentOwner {
  tenantId: string;
  ownerId: string;
  userId: string;
}

export interface ResidentAgent {
  id: string;
  tenantId: string;
  ownerId: string;
  ownerUserId: string;
  packageKey: string;
  packageVersion: string;
  agentId: string;
  installationId: string;
  homeSessionId: string;
  status: 'active' | 'paused';
  quietHours: string | null;
}

type Install = Omit<ResidentAgent, 'id' | 'homeSessionId' | 'status' | 'quietHours'> & {
  existingSessionId?: string | undefined;
  workspaceId: string;
  title: string;
};

export interface ResidentAgentStore {
  get(owner: ResidentAgentOwner, packageKey: string): Promise<ResidentAgent | null>;
  byHome(tenantId: string, sessionId: string): Promise<ResidentAgent | null>;
  byAgent(tenantId: string, agentId: string): Promise<ResidentAgent | null>;
  install(input: Install): Promise<ResidentAgent>;
  setQuietHours(owner: ResidentAgentOwner, id: string, value: string | null): Promise<void>;
  setStatus(owner: ResidentAgentOwner, id: string, status: ResidentAgent['status']): Promise<void>;
}

const view = `SELECT id,tenant_id AS "tenantId",owner_id AS "ownerId",owner_user_id AS "ownerUserId",
  package_key AS "packageKey",package_version AS "packageVersion",agent_id AS "agentId",
  installation_id AS "installationId",home_session_id AS "homeSessionId",quiet_hours AS "quietHours",status FROM resident_agents`;
const ownerKey = 'tenant_id=$1 AND owner_id=$2 AND package_key=$3';
const privateSession = `SELECT s.id FROM sessions s WHERE s.id=$9 AND s.tenant_id=$2 AND s.owner_id=$4
  AND s.owner_type='human' AND s.lifecycle='open'
  AND EXISTS (SELECT 1 FROM session_memberships m WHERE m.session_id=s.id AND m.tenant_id=s.tenant_id
    AND m.status='active' AND m.role='owner' AND m.principal_type='human' AND m.principal_id=$4)
  AND NOT EXISTS (SELECT 1 FROM session_memberships m WHERE m.session_id=s.id AND m.status<>'removed'
    AND (m.principal_type<>'human' OR m.principal_id<>$4))
  AND NOT EXISTS (SELECT 1 FROM project_sessions p WHERE p.session_id=s.id)`;
const insertSession = `INSERT INTO sessions (id,tenant_id,workspace_id,owner_type,owner_id,title,title_source,created_at,updated_at)
  VALUES ($1,$2,$3,'human',$4,$5,'manual',$6,$6)`;
const insertOwner = `INSERT INTO session_memberships
  (id,session_id,tenant_id,principal_type,principal_id,role,history_grant,status,created_at,updated_at)
  VALUES ($1,$2,$3,'human',$4,'owner',TRUE,'active',$5,$5)`;
const insertBinding = `INSERT INTO resident_agents
  (id,tenant_id,owner_id,owner_user_id,package_key,package_version,agent_id,installation_id,home_session_id)
  SELECT $1,$2,$3,$4,$5,$6,$7,$8,s.id FROM (${privateSession}) s WHERE TRUE
  ON CONFLICT (tenant_id,owner_id,package_key) DO UPDATE SET package_version=excluded.package_version
  WHERE resident_agents.agent_id=excluded.agent_id AND resident_agents.installation_id=excluded.installation_id
    AND resident_agents.home_session_id=excluded.home_session_id AND resident_agents.owner_user_id=excluded.owner_user_id`;

type Params = (string | Date | number | null)[];
type Read = (sql: string, params: Params) => Promise<ResidentAgent | null>;

function port(read: Read, install: ResidentAgentStore['install']): ResidentAgentStore {
  return {
    get: (owner, key) => read(`${view} WHERE ${ownerKey}`, [owner.tenantId, owner.ownerId, key]),
    byHome: (tenantId, sessionId) =>
      read(`${view} WHERE tenant_id=$1 AND home_session_id=$2`, [tenantId, sessionId]),
    byAgent: (tenantId, agentId) =>
      read(`${view} WHERE tenant_id=$1 AND agent_id=$2`, [tenantId, agentId]),
    install,
    async setQuietHours(owner, id, value) {
      await read(
        'UPDATE resident_agents SET quiet_hours=$1 WHERE tenant_id=$2 AND owner_id=$3 AND id=$4',
        [value, owner.tenantId, owner.ownerId, id]
      );
    },
    async setStatus(owner, id, status) {
      await read(
        'UPDATE resident_agents SET status=$1 WHERE tenant_id=$2 AND owner_id=$3 AND id=$4',
        [status, owner.tenantId, owner.ownerId, id]
      );
    }
  };
}

function installationStatements(input: Install, current: ResidentAgent | null) {
  const sessionId = current?.homeSessionId ?? input.existingSessionId ?? newEntityId();
  const {
    tenantId,
    ownerId,
    ownerUserId,
    workspaceId,
    title,
    packageKey,
    packageVersion,
    agentId,
    installationId
  } = input;
  const now = new Date();
  return {
    sessionId,
    creation:
      current || input.existingSessionId
        ? []
        : [
            {
              sql: insertSession,
              params: [sessionId, tenantId, workspaceId, ownerUserId, title, now]
            },
            { sql: insertOwner, params: [newEntityId(), sessionId, tenantId, ownerUserId, now] }
          ],
    binding: {
      sql: insertBinding,
      params: [
        newEntityId(),
        tenantId,
        ownerId,
        ownerUserId,
        packageKey,
        packageVersion,
        agentId,
        installationId,
        sessionId
      ]
    }
  };
}

export function pgResidentAgentStore(pool: Pool): ResidentAgentStore {
  const read = async (sql: string, params: Params) =>
    (await pool.query<ResidentAgent>(sql, params)).rows[0] ?? null;
  return port(read, async (input) => {
    const connection = await pool.connect();
    const key = [input.tenantId, input.ownerId, input.packageKey];
    try {
      await connection.query('BEGIN');
      await connection.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))', [
        'resident-agent:' + input.tenantId,
        JSON.stringify(key.slice(1))
      ]);
      const current =
        (await connection.query<ResidentAgent>(`${view} WHERE ${ownerKey}`, key)).rows[0] ?? null;
      const { sessionId, creation, binding } = installationStatements(input, current);
      for (const statement of creation) await connection.query(statement.sql, statement.params);
      await connection.query('SELECT id FROM sessions WHERE id=$1 AND tenant_id=$2 FOR UPDATE', [
        sessionId,
        input.tenantId
      ]);
      if (!(await connection.query(binding.sql, binding.params)).rowCount)
        throw new Error('resident_agent_binding_conflict');
      const result = (await connection.query<ResidentAgent>(`${view} WHERE ${ownerKey}`, key))
        .rows[0]!;
      await connection.query('COMMIT');
      return result;
    } catch (error) {
      await connection.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      connection.release();
    }
  });
}

function sqliteStatement(sql: string, params: Params) {
  const bound: (string | number | null)[] = [];
  return {
    sql: sql.replaceAll(/\$(\d+)/g, (_, index) => {
      const param = params[Number(index) - 1]!;
      bound.push(param instanceof Date ? param.toISOString() : param);
      return '?';
    }),
    params: bound
  };
}

export async function sqliteResidentAgentStore(db: SqliteDatabase): Promise<ResidentAgentStore> {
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
  const read = async (sql: string, params: Params) => {
    const statement = sqliteStatement(sql, params);
    const row = (await db.query(statement.sql, statement.params)).rows[0];
    return (row as unknown as ResidentAgent | undefined) ?? null;
  };
  return port(read, (input) =>
    db.coordinate(
      'resident-agent:' + JSON.stringify([input.tenantId, input.ownerId, input.packageKey]),
      async () => {
        const key = [input.tenantId, input.ownerId, input.packageKey];
        const current = await read(`${view} WHERE ${ownerKey}`, key);
        const { creation, binding } = installationStatements(input, current);
        await db.transaction([
          ...creation.map(({ sql, params }) => sqliteStatement(sql, params)),
          { ...sqliteStatement(binding.sql + ' RETURNING id', binding.params), expectRows: 1 }
        ]);
        return (await read(`${view} WHERE ${ownerKey}`, key))!;
      }
    )
  );
}

export async function sqliteResidentBackgroundFence(db: SqliteDatabase) {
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
