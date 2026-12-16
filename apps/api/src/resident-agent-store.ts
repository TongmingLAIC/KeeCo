import {
  defineTable,
  StorageEngineError,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage';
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

export const residentAgentsTable = defineTable({
  name: 'resident_agents',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    owner_id: { type: 'text' },
    owner_user_id: { type: 'text' },
    package_key: { type: 'text' },
    package_version: { type: 'text' },
    agent_id: { type: 'text' },
    installation_id: { type: 'text' },
    home_session_id: { type: 'text' },
    status: { type: 'text' },
    quiet_hours: { type: 'text', nullable: true }
  },
  unique: [
    ['installation_id'],
    ['home_session_id'],
    ['tenant_id', 'owner_id', 'package_key'],
    ['tenant_id', 'agent_id']
  ]
});

const fields = `id,tenant_id AS "tenantId",owner_id AS "ownerId",owner_user_id AS "ownerUserId",
  package_key AS "packageKey",package_version AS "packageVersion",agent_id AS "agentId",
  installation_id AS "installationId",home_session_id AS "homeSessionId",quiet_hours AS "quietHours",status`;
const view = `SELECT ${fields} FROM resident_agents`;
const ownerKey = 'tenant_id=? AND owner_id=? AND package_key=?';
const privateSession = `SELECT s.id FROM sessions s WHERE s.id=? AND s.tenant_id=? AND s.owner_id=?
  AND s.owner_type='human' AND s.lifecycle='open'
  AND EXISTS (SELECT 1 FROM session_memberships m WHERE m.session_id=s.id AND m.tenant_id=s.tenant_id
    AND m.status='active' AND m.role='owner' AND m.principal_type='human' AND m.principal_id=?)
  AND NOT EXISTS (SELECT 1 FROM session_memberships m WHERE m.session_id=s.id AND m.status<>'removed'
    AND (m.principal_type<>'human' OR m.principal_id<>?))
  AND NOT EXISTS (SELECT 1 FROM project_sessions p WHERE p.session_id=s.id)`;
const insertSession = `INSERT INTO sessions (id,tenant_id,workspace_id,owner_type,owner_id,title,title_source,created_at,updated_at)
  VALUES (?,?,?,'human',?,?,'manual',?,?)`;
const insertOwner = `INSERT INTO session_memberships
  (id,session_id,tenant_id,principal_type,principal_id,role,history_grant,status,created_at,updated_at)
  VALUES (?,?,?,'human',?,'owner',TRUE,'active',?,?)`;
const insertBinding = `INSERT INTO resident_agents
  (id,tenant_id,owner_id,owner_user_id,package_key,package_version,agent_id,installation_id,home_session_id)
  SELECT ?,?,?,?,?,?,?,?,s.id FROM (${privateSession}) s WHERE TRUE
  ON CONFLICT (tenant_id,owner_id,package_key) DO UPDATE SET package_version=excluded.package_version
  WHERE resident_agents.agent_id=excluded.agent_id AND resident_agents.installation_id=excluded.installation_id
    AND resident_agents.home_session_id=excluded.home_session_id AND resident_agents.owner_user_id=excluded.owner_user_id RETURNING ${fields}`;

async function find(db: Pick<StorageTransaction, 'query'>, where: string, params: string[]) {
  const row = (await db.query(`${view} WHERE ${where}`, params)).rows[0];
  return (row as unknown as ResidentAgent | undefined) ?? null;
}

export function residentAgentStore(engine: StorageEngine): ResidentAgentStore {
  return {
    get: (owner, key) => find(engine, ownerKey, [owner.tenantId, owner.ownerId, key]),
    byHome: (tenantId, sessionId) =>
      find(engine, 'tenant_id=? AND home_session_id=?', [tenantId, sessionId]),
    byAgent: (tenantId, agentId) => find(engine, 'tenant_id=? AND agent_id=?', [tenantId, agentId]),
    install(input) {
      return engine.transact(async (tx) => {
        const {
          tenantId,
          ownerId,
          ownerUserId,
          packageKey,
          packageVersion,
          agentId,
          installationId
        } = input;
        const key = [tenantId, ownerId, packageKey];
        await tx.lock('resident-agent/' + JSON.stringify(key));
        const current = await find(tx, ownerKey, key);
        const sessionId = current?.homeSessionId ?? input.existingSessionId ?? newEntityId();
        if (!current && !input.existingSessionId) {
          const now = await tx.now();
          await tx.query(insertSession, [
            sessionId,
            tenantId,
            input.workspaceId,
            ownerUserId,
            input.title,
            now,
            now
          ]);
          await tx.query(insertOwner, [newEntityId(), sessionId, tenantId, ownerUserId, now, now]);
        }
        // Membership and project changes also lock the Session before checking the binding.
        try {
          await tx.guard([
            {
              sql: 'SELECT id FROM sessions WHERE id=? AND tenant_id=?',
              params: [sessionId, tenantId],
              expectRows: 1
            }
          ]);
        } catch (error) {
          if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
            throw new Error('resident_agent_binding_conflict', { cause: error });
          throw error;
        }
        const binding = await tx.query(insertBinding, [
          newEntityId(),
          tenantId,
          ownerId,
          ownerUserId,
          packageKey,
          packageVersion,
          agentId,
          installationId,
          sessionId,
          tenantId,
          ownerUserId,
          ownerUserId,
          ownerUserId
        ]);
        if (!binding.rows[0]) throw new Error('resident_agent_binding_conflict');
        return binding.rows[0] as unknown as ResidentAgent;
      });
    },
    async setQuietHours(owner, id, value) {
      await engine.query(
        'UPDATE resident_agents SET quiet_hours=? WHERE tenant_id=? AND owner_id=? AND id=?',
        [value, owner.tenantId, owner.ownerId, id]
      );
    },
    async setStatus(owner, id, status) {
      await engine.query(
        'UPDATE resident_agents SET status=? WHERE tenant_id=? AND owner_id=? AND id=?',
        [status, owner.tenantId, owner.ownerId, id]
      );
    }
  };
}
