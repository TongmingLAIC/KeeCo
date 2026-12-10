import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { PgRunStore } from '@keeco/agent-runtime';
import { PgRunLedgerPort } from '@keeco/plugin-platform';
import { AgentAuthoringService, SqlAgentPlatformStore } from '@keeco/agent-platform';
import { agentAuthoringTools } from '@keeco/plugins/agents';
import {
  createAgentCreationProvenanceReader,
  createConnectorRunAuthority
} from '@keeco/execution-plane';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';
import { seedAgentCreationDispatch } from './helpers/agent-creation-provenance.js';

const configPath = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
const test = existsSync(configPath) ? it : it.skip;
test('PG consumes the original native and legacy dispatches across pools and refuses revoked provenance', async () => {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Isolated database required');
  const schema = `creation_provenance_${randomBytes(6).toString('hex')}`;
  const database = boundedTestDatabase(config.database, schema);
  const pool = createPool(database, () => {}),
    reader = createPool(database, () => {});
  try {
    await migrate(pool, resolve('migrations'), schema);
    const agents = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
        personalDataOwner: 'accountId'
      }),
      observed = new SqlAgentPlatformStore(postgresEngine(reader, { detached: true }), {
        personalDataOwner: 'accountId'
      });
    for (const legacy of [false, true]) {
      const f = await seedAgentCreationDispatch(new PgRunStore(pool), new PgRunLedgerPort(pool), {
        legacy
      });
      const runReader = new PgRunStore(reader);
      const authority = createConnectorRunAuthority({
        store: runReader,
        hostAuthority: 'account',
        proofActive: async () => true,
        operationOf: () => null
      });
      const creation = createAgentCreationProvenanceReader({
        store: runReader,
        principalOf: authority.principalOf
      });
      const service = new AgentAuthoringService(agents);
      const tool = agentAuthoringTools({
        agents: service,
        creation,
        actor: async () => ({ tenantId: f.principal.tenantId, actor: f.principal.subject.id })
      }).find((entry) => entry.id === 'agent-authoring.create')!;
      await tool.run(f.args, f.run, undefined, f.dispatch);
      const [agent] = await observed.listAgents(f.principal.tenantId);
      const root = await observed.getCreationEvidence(f.principal.tenantId, agent!.id);
      expect(root).toMatchObject({
        schemaVersion: 2,
        creator: { kind: 'account', id: f.principal.accountAuthentication!.accountId },
        execution: {
          kind: legacy ? 'ledger-tool' : 'native-tool',
          runId: f.runId,
          callId: f.dispatch.callId
        }
      });
      const captured = await creation({ run: f.run, arguments: f.args, dispatch: f.dispatch });
      await f.store.cancelRun(f.runId, new Date());
      await expect(
        service.createAgent(
          {
            tenantId: f.principal.tenantId,
            actor: f.principal.subject.id,
            name: 'Revoked creation'
          },
          captured.principal,
          captured.execution
        )
      ).rejects.toThrow('agent_creation_execution_unverifiable');
      await expect(tool.run(f.args, f.run, undefined, f.dispatch)).rejects.toThrow(
        'agent_creation_execution_unverifiable'
      );
      expect(await observed.listAgents(f.principal.tenantId)).toHaveLength(1);
      expect(await observed.getCreationEvidence(f.principal.tenantId, agent!.id)).toEqual(root);
    }
  } finally {
    await reader.end();
    await dropTestSchema(pool, schema);
    await pool.end();
  }
}, 60_000);
