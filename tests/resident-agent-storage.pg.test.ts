import { postgresEngine } from '@keeco/storage';
import { existsSync } from 'node:fs';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import {
  AgentAdmissionService,
  AgentAuthoringService,
  AgentLifecycleService,
  CandidateConfigurationService,
  NativeAgentBuildService,
  SqlAgentPlatformStore
} from '@keeco/plugins/agents';
import { SqlSkillStore, SkillService } from '@keeco/skills';
import { pgSessionStore } from '@keeco/session';
import { residentAgentStore } from '../apps/api/src/resident-agent-store.js';
import { ResidentAgents } from '../apps/api/src/resident-agents.js';
import { bundledResidentAgents } from '../apps/api/src/bundled-resident-agents.js';
import { openMigratedTestPool } from './helpers/bounded-test-database.js';

const configuration = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';

it.skipIf(!existsSync(configuration))(
  'keeps one resident binding for an owner and fences background admission after pause',
  async () => {
    const config = await loadConfig(configuration);
    if (!config.database) throw new Error('Test database required');
    const cleanup: (() => Promise<unknown>)[] = [];
    try {
      const pool = await openMigratedTestPool(config.database, cleanup);
      const owner = { tenantId: newEntityId(), userId: newEntityId(), ownerId: newEntityId() };
      const workspaceId = newEntityId();
      const sessions = pgSessionStore(pool);
      const store = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
        personalDataOwner: 'accountId'
      });
      const authorize = async () => true;
      const resident = new ResidentAgents({
        sessions,
        store: residentAgentStore(postgresEngine(pool, { detached: true })),
        workspaceId,
        lookupOwner: async (tenantId, userId) =>
          tenantId === owner.tenantId && userId === owner.userId ? owner : null,
        packages: bundledResidentAgents(sessions),
        platform: {
          authoring: new AgentAuthoringService(store),
          lifecycle: new AgentLifecycleService(store),
          builder: new NativeAgentBuildService(store, authorize),
          admission: new AgentAdmissionService(
            store,
            new CandidateConfigurationService(store),
            authorize
          ),
          skills: new SkillService(new SqlSkillStore(postgresEngine(pool, { detached: true })))
        }
      });
      const [first, second] = await Promise.all([
        resident.ensure(owner, 'keeco.kee'),
        resident.ensure(owner, 'keeco.kee')
      ]);
      expect(first).not.toBeNull();
      expect(second).toEqual(first);
      expect(
        await resident.defaultAgent(owner.tenantId, first!.homeSessionId, owner.userId)
      ).toEqual({
        agentId: first!.agentId,
        agentInstallationId: first!.installationId
      });
      await expect(
        resident.defaultAgent(owner.tenantId, first!.homeSessionId, newEntityId())
      ).rejects.toThrow();
      await expect(
        sessions.addMembership({
          tenantId: owner.tenantId,
          sessionId: first!.homeSessionId,
          principalType: 'agent',
          principalId: newEntityId(),
          role: 'viewer',
          historyGrant: false,
          now: new Date()
        })
      ).rejects.toThrow('resident_session_protected');
      await resident.setStatus(owner, first!, 'paused');
      await expect(
        pool.query(
          `INSERT INTO session_inputs(id,session_id,tenant_id,input_seq,actor_type,actor_id,authority_ceiling,kind,content)
       VALUES($1,$2,$3,1,'service','execution-entry',$4,'advance','{}')`,
          [
            newEntityId(),
            first!.homeSessionId,
            owner.tenantId,
            JSON.stringify({ onBehalfOf: { userId: owner.userId, source: 'automation' } })
          ]
        )
      ).rejects.toThrow('resident_agent_paused');
      expect(
        await resident.defaultAgent(owner.tenantId, first!.homeSessionId, owner.userId)
      ).not.toBeNull();
    } finally {
      for (const release of cleanup) await release();
    }
  },
  60_000
);
