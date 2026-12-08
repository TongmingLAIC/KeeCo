import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { readCandidateSourceChain, SqlAgentPlatformStore } from '@keeco/agent-platform';
import { agentDerivationContract, seedDerivation } from './helpers/agent-derivation-source.js';
import { boundedTestDatabase, dropTestSchema } from './helpers/bounded-test-database.js';
const configPath = '.local/test-database.yaml';
describe.skipIf(!existsSync(configPath))('derivation in isolated PostgreSQL', () => {
  const schema = `agent_derivation_${randomBytes(6).toString('hex')}`;
  let pool: Pool, reader: Pool;
  beforeAll(async () => {
    const config = await loadConfig(configPath);
    if (!config.database) throw new Error('Isolated database required');
    const database = boundedTestDatabase(config.database, schema);
    pool = createPool(database, () => {});
    reader = createPool(database, () => {});
    await migrate(pool, resolve('migrations'), schema);
  }, 60_000);
  afterAll(async () => {
    await reader?.end();
    if (pool) {
      await dropTestSchema(pool, schema);
      await pool.end();
    }
  });
  agentDerivationContract(
    async () =>
      new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
        personalDataOwner: 'accountId'
      })
  );
  it('rolls back the entire derivative when original source persistence fails, then recovers across connections', async () => {
    const store = new SqlAgentPlatformStore(postgresEngine(pool, { detached: true }), {
        personalDataOwner: 'accountId'
      }),
      h = await seedDerivation(store);
    const before = await store.listAgents(h.scope.tenantId);
    await pool.query(
      "CREATE FUNCTION refuse_derivation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.source_evidence ? 'derivations' THEN RAISE EXCEPTION 'derived source unavailable'; END IF; RETURN NEW; END $$"
    );
    await pool.query(
      'CREATE TRIGGER refuse_derivation BEFORE INSERT ON agent_drafts FOR EACH ROW EXECUTE FUNCTION refuse_derivation()'
    );
    try {
      await expect(h.author.createAgent(h.input, h.principal)).rejects.toThrow(
        'derived source unavailable'
      );
    } finally {
      await pool.query('DROP TRIGGER refuse_derivation ON agent_drafts');
    }
    expect(
      await new SqlAgentPlatformStore(postgresEngine(reader, { detached: true }), {
        personalDataOwner: 'accountId'
      }).listAgents(h.scope.tenantId)
    ).toEqual(before);
    const result = await h.author.createAgent(h.input, h.principal);
    const built = await h.builder.build(h.actor, {
      agentId: result.agent.id,
      expectedDraftVersion: 1
    });
    expect(
      await readCandidateSourceChain(
        new SqlAgentPlatformStore(postgresEngine(reader, { detached: true }), {
          personalDataOwner: 'accountId'
        }),
        h.scope.tenantId,
        built.candidate.id
      )
    ).toEqual(await readCandidateSourceChain(store, h.scope.tenantId, built.candidate.id));
  });
});
