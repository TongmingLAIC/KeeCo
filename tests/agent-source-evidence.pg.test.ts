import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { SqlAgentPlatformStore } from '@keeco/agent-platform';
import { agentSourceContract, seedAgentSource } from './helpers/agent-source-evidence.js';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';

const configPath = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
describe.skipIf(!existsSync(configPath))('source evidence in isolated PostgreSQL', () => {
  const schema = `agent_source_${randomBytes(6).toString('hex')}`;
  let pool: Pool;
  let readerPool: Pool;
  beforeAll(async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Isolated database required');
    const database = boundedTestDatabase(config.database, schema);
    pool = createPool(database, () => {});
    readerPool = createPool(database, () => {});
    await migrate(pool, resolve('migrations'), schema);
  }, 60_000);
  afterAll(async () => {
    await readerPool?.end();
    if (pool) {
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  });
  agentSourceContract(
    async () =>
      new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
        personalDataOwner: 'accountId'
      })
  );

  it('rejects a draft changed by a writer that did not maintain its source binding', async () => {
    const store = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
      personalDataOwner: 'accountId'
    });
    const { scope, agent } = await seedAgentSource(store);
    await pool.query(
      'UPDATE agent_drafts SET version=version+1 WHERE tenant_id=$1 AND agent_id=$2',
      [scope.tenantId, agent.id]
    );
    await expect(store.getDraft(scope.tenantId, agent.id)).rejects.toMatchObject({
      code: 'agent_source_evidence_invalid'
    });
  });

  it('preserves source history across readers and atomically rolls back failed updates', async () => {
    const store = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
      personalDataOwner: 'accountId'
    });
    const { scope, agent, author } = await seedAgentSource(store);
    const reader = new SqlAgentPlatformStore(postgresEngine(readerPool, { detached: true }), {
      personalDataOwner: 'accountId'
    });
    const original = (await reader.getDraft(scope.tenantId, agent.id))!;
    const originalAgent = await reader.getAgent(scope.tenantId, agent.id);
    expect(original.sourceEvidence?.creation).not.toBeNull();
    await pool.query(
      "CREATE FUNCTION refuse_source_update() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'source persistence rejected'; END $$"
    );
    await pool.query(
      'CREATE TRIGGER refuse_source_update BEFORE UPDATE OF source_evidence ON agent_drafts FOR EACH ROW EXECUTE FUNCTION refuse_source_update()'
    );
    try {
      await expect(
        author.updateDraft({
          tenantId: scope.tenantId,
          agentId: agent.id,
          expectedVersion: original.version,
          actor: scope.userId,
          avatarRef: '/changed.svg',
          spec: { ...original.spec, instructions: { system: 'Rejected update' } }
        })
      ).rejects.toThrow('source persistence rejected');
      expect(await reader.getDraft(scope.tenantId, agent.id)).toEqual(original);
      expect(await reader.getAgent(scope.tenantId, agent.id)).toEqual(originalAgent);
    } finally {
      await pool.query('DROP TRIGGER refuse_source_update ON agent_drafts');
    }
    await pool.query(
      'UPDATE agent_drafts SET source_evidence=NULL WHERE tenant_id=$1 AND agent_id=$2',
      [scope.tenantId, agent.id]
    );
    const legacy = (await reader.getDraft(scope.tenantId, agent.id))!;
    expect(legacy.sourceEvidence).toBeUndefined();
    await author.updateDraft({
      tenantId: scope.tenantId,
      agentId: agent.id,
      expectedVersion: legacy.version,
      actor: scope.userId,
      spec: legacy.spec
    });
    expect((await reader.getDraft(scope.tenantId, agent.id))?.sourceEvidence).toBeUndefined();
  });
});
