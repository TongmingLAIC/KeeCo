import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import type { Principal } from '@keeco/contracts';
import { AgentAuthoringService, SqlAgentPlatformStore } from '@keeco/agent-platform';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';

const configPath = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
const test = existsSync(configPath) ? it : it.skip;
test('PG atomically stores creation identity and rolls back agent, draft and editor when evidence cannot persist', async () => {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Isolated test database required');
  const schema = `agent_creation_${randomBytes(6).toString('hex')}`;
  const database = boundedTestDatabase(config.database, schema);
  const pool = createPool(database, () => {});
  const readerPool = createPool(database, () => {});
  try {
    await migrate(pool, resolve('migrations'), schema);
    const store = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
      personalDataOwner: 'accountId'
    });
    const reader = new SqlAgentPlatformStore(postgresEngine(readerPool, { detached: true }), {
      personalDataOwner: 'accountId'
    });
    const scope = { tenantId: newEntityId(), userId: newEntityId() };
    const principal: Principal = {
      kind: 'account',
      accountId: newEntityId(),
      scope,
      proof: { kind: 'session', sessionId: newEntityId() }
    };
    const command = { tenantId: scope.tenantId, actor: scope.userId, name: 'PG root' };
    const service = new AgentAuthoringService(store);
    const { agent } = await service.createAgent(command, principal);
    const evidence = await reader.getCreationEvidence(scope.tenantId, agent.id);
    expect(evidence).toMatchObject({
      creator: { kind: 'account', id: principal.accountId },
      agentId: agent.id,
      scope
    });
    expect(await reader.getCreationEvidence(newEntityId(), agent.id)).toBeNull();
    expect(await reader.getDraft(scope.tenantId, agent.id)).not.toBeNull();
    expect(await reader.getEditorDocument(scope.tenantId, agent.id)).not.toBeNull();
    await pool.query(
      "CREATE FUNCTION refuse_creation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected creation persistence failure'; END $$"
    );
    await pool.query(
      'CREATE TRIGGER refuse_creation BEFORE INSERT ON agent_creation_evidence FOR EACH ROW EXECUTE FUNCTION refuse_creation()'
    );
    await expect(
      service.createAgent({ ...command, name: 'Failed PG root' }, principal)
    ).rejects.toThrow();
    for (const table of [
      'agents',
      'agent_drafts',
      'agent_editor_documents',
      'agent_creation_evidence'
    ]) {
      expect(
        (await readerPool.query(`SELECT count(*)::int AS count FROM ${table}`)).rows[0]?.count
      ).toBe(1);
    }
    await pool.query('DROP TRIGGER refuse_creation ON agent_creation_evidence');
    const legacy = await service.createAgent({
      ...command,
      name: 'Legacy root',
      idempotencyKey: 'legacy-root'
    });
    expect(await reader.getCreationEvidence(scope.tenantId, legacy.agent.id)).toBeNull();
    expect(
      (
        await service.createAgent(
          { ...command, name: 'Legacy root', idempotencyKey: 'legacy-root' },
          principal
        )
      ).replayed
    ).toBe(true);
    expect(await reader.getCreationEvidence(scope.tenantId, legacy.agent.id)).toBeNull();
    const payloads = (await readerPool.query('SELECT payload FROM agent_creation_evidence')).rows;
    expect(JSON.stringify(payloads)).not.toContain(principal.proof.sessionId);
    expect(await reader.getCreationEvidence(scope.tenantId, agent.id)).toEqual(evidence);
    const concurrent = await Promise.all([
      service.createAgent(
        { ...command, name: 'Concurrent PG root', idempotencyKey: 'concurrent-pg-root' },
        principal
      ),
      service.createAgent(
        { ...command, name: 'Concurrent PG root', idempotencyKey: 'concurrent-pg-root' },
        principal
      )
    ]);
    expect(new Set(concurrent.map((item) => item.agent.id)).size).toBe(1);
    expect(concurrent.filter((item) => item.replayed)).toHaveLength(1);
    expect(
      (await readerPool.query('SELECT count(*)::int AS count FROM agent_creation_evidence')).rows[0]
        ?.count
    ).toBe(2);
  } finally {
    await readerPool.end();
    await dropTestSchema(pool, schema);
    await pool.end();
  }
}, 60_000);
