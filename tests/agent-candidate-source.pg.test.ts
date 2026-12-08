import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { NativeAgentBuildService, SqlAgentPlatformStore } from '@keeco/agent-platform';
import { candidateSourceContract } from './helpers/agent-candidate-source.js';
import { seedAgentSource } from './helpers/agent-source-evidence.js';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';

const configPath = process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml';
describe.skipIf(!existsSync(configPath))('candidate source in isolated PostgreSQL', () => {
  const schema = `candidate_source_${randomBytes(6).toString('hex')}`;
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
  candidateSourceContract(
    async () =>
      new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
        personalDataOwner: 'accountId'
      })
  );
  it('atomically rolls back native bytes and binding if candidate provenance cannot persist', async () => {
    const store = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
      personalDataOwner: 'accountId'
    });
    const reader = new SqlAgentPlatformStore(postgresEngine(readerPool, { detached: true }), {
      personalDataOwner: 'accountId'
    });
    const { scope, agent } = await seedAgentSource(store);
    await pool.query(
      "CREATE FUNCTION refuse_candidate_source() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'candidate source unavailable'; END $$"
    );
    await pool.query(
      'CREATE TRIGGER refuse_candidate_source BEFORE INSERT ON agent_candidates FOR EACH ROW EXECUTE FUNCTION refuse_candidate_source()'
    );
    const builder = new NativeAgentBuildService(store, async () => true);
    try {
      await expect(
        builder.build(scope, { agentId: agent.id, expectedDraftVersion: 1 })
      ).rejects.toThrow('candidate source unavailable');
      expect(await reader.listCandidates(scope.tenantId, agent.id)).toEqual([]);
      for (const table of ['agent_artifact_revisions', 'agent_candidate_artifacts'])
        expect(
          (
            await readerPool.query(
              `SELECT count(*)::int AS n FROM ${table} WHERE tenant_id=$1 AND agent_id=$2`,
              [scope.tenantId, agent.id]
            )
          ).rows[0]?.n
        ).toBe(0);
    } finally {
      await pool.query('DROP TRIGGER refuse_candidate_source ON agent_candidates');
    }
    const built = await builder.build(scope, { agentId: agent.id, expectedDraftVersion: 1 });
    expect(await reader.getCandidate(scope.tenantId, built.candidate.id)).toEqual(built.candidate);
    await pool.query(
      "UPDATE agent_candidates SET source_evidence=jsonb_set(source_evidence,'{draftVersion}','999'::jsonb) WHERE id=$1",
      [built.candidate.id]
    );
    await expect(reader.getCandidate(scope.tenantId, built.candidate.id)).rejects.toMatchObject({
      code: 'agent_source_evidence_invalid'
    });
  });
});
